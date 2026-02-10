package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"log"
	"net"
	"net/http"
	"os"
	"os/exec"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/config"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb"
	"github.com/aws/aws-sdk-go-v2/service/dynamodb/types"
	"github.com/aws/aws-sdk-go-v2/service/ec2"
	ec2types "github.com/aws/aws-sdk-go-v2/service/ec2/types"
)

// sanitizeLogInput removes newlines and control characters to prevent log injection
func sanitizeLogInput(input string) string {
	// Remove newlines and carriage returns
	input = strings.ReplaceAll(input, "\n", "")
	input = strings.ReplaceAll(input, "\r", "")
	// Remove other control characters
	re := regexp.MustCompile(`[\x00-\x1F\x7F]`)
	return re.ReplaceAllString(input, "")
}

// validateIP validates if the input is a valid IP address
func validateIP(ip string) bool {
	return net.ParseIP(ip) != nil
}

func getEnvOrDefault(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

type ConnectivityResult struct {
	SourceIP   string  `json:"source_ip"`
	TargetIP   string  `json:"target_ip"`
	TargetNode string  `json:"target_node"`
	Success    bool    `json:"success"`
	LatencyMs  float64 `json:"latency_ms"`
	Timestamp  string  `json:"timestamp"`
	Error      string  `json:"error,omitempty"`
}

type HostNetworkMonitor struct {
	hostIP       string
	hostName     string
	cronSchedule string
	port         string
	nodeGroup    string
	cmdTimeout   string
	ec2Region    string
	ec2AccessKey string
	dynamoClient *dynamodb.Client
	ec2Client    *ec2.Client
}

func main() {
	// Check if running on Linux
	if runtime.GOOS != "linux" {
		log.Fatal("This application only supports Linux hosts")
	}

	monitor := &HostNetworkMonitor{
		hostIP:       getHostIP(),
		hostName:     getHostName(),
		nodeGroup:    getEnvOrDefault("NODEGROUP", "primary"),
		cronSchedule: getEnvOrDefault("CRON_SCHEDULE", "0 1 * * *"),
		port:         getEnvOrDefault("PORT", "8080"),
		cmdTimeout:   getEnvOrDefault("CMD_TIMEOUT", "5"),
		ec2Region:    getEnvOrDefault("EC2_REGION", "us-east-1"),
	}

	if monitor.hostIP == "" || monitor.hostName == "" {
		log.Fatal("Failed to get host IP or hostname")
	}

	log.Printf("Starting network monitor on Linux host...")
	log.Printf("Host IP: %s", sanitizeLogInput(monitor.hostIP))
	log.Printf("Host Name: %s", sanitizeLogInput(monitor.hostName))
	log.Printf("Node Group: %s", sanitizeLogInput(monitor.nodeGroup))
	log.Printf("Cron Schedule: %s", sanitizeLogInput(monitor.cronSchedule))

	if err := monitor.initialize(); err != nil {
		log.Fatalf("Failed to initialize: %v", err)
	}

	log.Printf("=== INITIAL execution ===")
	go monitor.executeTestSequence("INITIAL")

	go monitor.startHealthServer()

	select {}
}

func (m *HostNetworkMonitor) initialize() error {
	accessKey := os.Getenv("AWS_ACCESS_KEY_ID")
	secretKey := os.Getenv("AWS_SECRET_ACCESS_KEY")

	ec2AccessKey := os.Getenv("EC2_ACCESS_KEY_ID")
	ec2SecretKey := os.Getenv("EC2_SECRET_ACCESS_KEY")

	var cfg aws.Config
	var ec2Cfg aws.Config
	var err error

	if accessKey != "" && secretKey != "" {
		log.Println("Using AKSK credentials from environment variables")
		cfg, err = config.LoadDefaultConfig(context.TODO(),
			config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
				accessKey,
				secretKey,
				"",
			)),
		)
	} else {
		log.Println("Using default AWS credentials (IAM role)")
		cfg, err = config.LoadDefaultConfig(context.TODO())
	}

	if ec2AccessKey != "" && ec2SecretKey != "" {
		log.Println("Using EC2 AKSK credentials from environment variables")
		m.ec2AccessKey = ec2AccessKey
		ec2Cfg, err = config.LoadDefaultConfig(context.TODO(),
			config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
				ec2AccessKey,
				ec2SecretKey,
				"",
			)),
		)
	} else if accessKey != "" && secretKey != "" {
		log.Println("Using AKSK credentials for EC2")
		m.ec2AccessKey = accessKey
		ec2Cfg, err = config.LoadDefaultConfig(context.TODO(),
			config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
				accessKey,
				secretKey,
				"",
			)),
		)
	} else {
		log.Println("Using default AWS EC2 credentials (IAM role)")
		ec2Cfg, err = config.LoadDefaultConfig(context.TODO())
	}

	if err != nil {
		return fmt.Errorf("failed to load AWS config: %v", err)
	}
	m.dynamoClient = dynamodb.NewFromConfig(cfg)
	m.ec2Client = ec2.NewFromConfig(ec2Cfg, func(o *ec2.Options) {
		o.Region = m.ec2Region
	})

	return nil
}

func (m *HostNetworkMonitor) executeTestSequence(triggerType string) {
	log.Printf("Starting test sequence (trigger: %s)", sanitizeLogInput(triggerType))

	log.Printf("Step 1: Reporting host info...")
	if err := m.reportHostInfo(); err != nil {
		log.Printf("Failed to report host info: %v", sanitizeLogInput(err.Error()))
		return
	}
	log.Printf("Host info reported to DynamoDB: %s", m.hostIP)

	log.Printf("Step 2: Waiting 5 minutes before connectivity test...")
	time.Sleep(5 * time.Minute)

	log.Printf("Step 3: Running connectivity test...")
	if err := m.runConnectivityTest(triggerType); err != nil {
		log.Printf("Failed to run connectivity test: %v", sanitizeLogInput(err.Error()))
		return
	}

	if triggerType == "INITIAL" {
		log.Printf("=== Setting up cron schedule: %s ===", sanitizeLogInput(m.cronSchedule))
		m.setupCronSchedule()
	}
}

func (m *HostNetworkMonitor) reportHostInfo() error {
	today := time.Now().Format("2006-01-02")
	timestamp := time.Now().Format("2006-01-02 15:04:05")

	existingItem, err := m.dynamoClient.GetItem(context.TODO(), &dynamodb.GetItemInput{
		TableName: aws.String("node-info"),
		Key: map[string]types.AttributeValue{
			"date":    &types.AttributeValueMemberS{Value: today},
			"node_ip": &types.AttributeValueMemberS{Value: m.hostIP},
		},
	})

	item := map[string]types.AttributeValue{
		"date":           &types.AttributeValueMemberS{Value: today},
		"node_ip":        &types.AttributeValueMemberS{Value: m.hostIP},
		"node_name":      &types.AttributeValueMemberS{Value: m.hostName},
		"nodegroup":      &types.AttributeValueMemberS{Value: m.nodeGroup},
		"timestamp":      &types.AttributeValueMemberS{Value: timestamp},
		"status":         &types.AttributeValueMemberS{Value: "active"},
		"ec2_region":     &types.AttributeValueMemberS{Value: m.ec2Region},
		"ec2_access_key": &types.AttributeValueMemberS{Value: m.ec2AccessKey},
	}

	// 尝试获取当前节点的实例ID
	if instanceID := m.getCurrentInstanceID(); instanceID != "" {
		item["instance_id"] = &types.AttributeValueMemberS{Value: instanceID}
	}

	if err == nil && existingItem.Item != nil {
		if dataSource, exists := existingItem.Item["data_source"]; exists {
			item["data_source"] = dataSource
		}
		if lastOpTime, exists := existingItem.Item["last_operation_time"]; exists {
			item["last_operation_time"] = lastOpTime
		}
	}

	_, err = m.dynamoClient.PutItem(context.TODO(), &dynamodb.PutItemInput{
		TableName: aws.String("node-info"),
		Item:      item,
	})

	return err
}

// getCurrentInstanceID 获取当前EC2实例的实例ID
func (m *HostNetworkMonitor) getCurrentInstanceID() string {
	// 尝试通过EC2 API根据节点IP查找实例ID
	if m.ec2Client != nil {
		input := &ec2.DescribeInstancesInput{
			Filters: []ec2types.Filter{
				{
					Name:   aws.String("private-ip-address"),
					Values: []string{m.hostIP},
				},
				{
					Name:   aws.String("instance-state-name"),
					Values: []string{"running"},
				},
			},
		}

		result, err := m.ec2Client.DescribeInstances(context.TODO(), input)
		if err == nil {
			for _, reservation := range result.Reservations {
				for _, instance := range reservation.Instances {
					if instance.InstanceId != nil {
						return *instance.InstanceId
					}
				}
			}
		} else {
			log.Printf("Failed to describe instances: %v", err)
		}
	}

	// 如果都获取不到，返回空字符串
	return ""
}

func (m *HostNetworkMonitor) testP2PConnectivity(targetIP string) map[string]interface{} {
	if strings.HasPrefix(targetIP, "http://") || strings.HasPrefix(targetIP, "https://") {
		return m.testInternetConnectivity(targetIP)
	}

	if !validateIP(targetIP) {
		return map[string]interface{}{
			"success": false,
			"error":   "Invalid IP address format",
		}
	}

	log.Printf("Starting P2P connectivity test from %s to %s", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetIP))

	start := time.Now()
	url := fmt.Sprintf("http://%s:%s/health", targetIP, m.port)

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(url)
	latency := time.Since(start)

	result := map[string]interface{}{
		"success":    false,
		"sourceIP":   m.hostIP,
		"targetIP":   targetIP,
		"latency_ms": float64(latency.Nanoseconds()) / 1000000,
		"timestamp":  time.Now().Format("2006-01-02 15:04:05"),
	}

	if err != nil {
		result["error"] = html.EscapeString(err.Error())
		log.Printf("P2P test %s -> %s failed: %v", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetIP), sanitizeLogInput(err.Error()))
	} else {
		defer resp.Body.Close()
		if resp.StatusCode == 200 {
			result["success"] = true
			result["status_code"] = resp.StatusCode
			log.Printf("P2P test %s -> %s success: %.2fms", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetIP), result["latency_ms"])
		} else {
			result["error"] = fmt.Sprintf("HTTP %d", resp.StatusCode)
			result["status_code"] = resp.StatusCode
			log.Printf("P2P test %s -> %s failed: HTTP %d", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetIP), resp.StatusCode)
		}
	}

	return result
}

func (m *HostNetworkMonitor) testInternetConnectivity(targetURL string) map[string]interface{} {
	log.Printf("Starting internet connectivity test from %s to %s", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetURL))

	start := time.Now()
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(targetURL)
	latency := time.Since(start)

	result := map[string]interface{}{
		"success":    false,
		"sourceIP":   m.hostIP,
		"targetURL":  targetURL,
		"latency_ms": float64(latency.Nanoseconds()) / 1000000,
		"timestamp":  time.Now().Format("2006-01-02 15:04:05"),
	}

	if err != nil {
		result["error"] = html.EscapeString(err.Error())
		log.Printf("Internet test %s -> %s failed: %v", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetURL), sanitizeLogInput(err.Error()))
	} else {
		defer resp.Body.Close()
		result["success"] = true
		result["status_code"] = resp.StatusCode
		log.Printf("Internet test %s -> %s success: %.2fms (HTTP %d)", sanitizeLogInput(m.hostIP), sanitizeLogInput(targetURL), result["latency_ms"], resp.StatusCode)
	}

	return result
}

func (m *HostNetworkMonitor) runConnectivityTest(triggerType string) error {
	peers := m.getPeerHosts()

	if len(peers) == 0 {
		log.Printf("No peer hosts found")
		return m.updateConnectivityStatus("NO_PEERS", 0, 0, triggerType)
	}

	log.Printf("Testing connectivity to %d peers (trigger: %s)", len(peers), sanitizeLogInput(triggerType))

	var results []ConnectivityResult
	successCount := 0
	timestamp := time.Now().Format("2006-01-02 15:04:05")

	for _, peer := range peers {
		result := m.testConnectivity(peer, timestamp)
		results = append(results, result)
		if result.Success {
			successCount++
		}
		log.Printf("Test %s -> %s: success=%t, latency=%.2fms",
			sanitizeLogInput(m.hostIP), sanitizeLogInput(peer), result.Success, result.LatencyMs)
	}

	if err := m.saveConnectivityDetails(results, triggerType); err != nil {
		return fmt.Errorf("failed to save connectivity details: %v", err)
	}

	status := m.calculateConnectivityStatus(successCount, len(peers))
	return m.updateConnectivityStatus(status, successCount, len(peers), triggerType)
}

func (m *HostNetworkMonitor) saveConnectivityDetails(results []ConnectivityResult, triggerType string) error {
	today := time.Now().Format("2006-01-02")

	totalTests := len(results)
	successfulTests := 0
	var validLatencies []float64

	var connectivityResults []map[string]interface{}
	for _, result := range results {
		if result.Success {
			successfulTests++
			if result.LatencyMs > 0 {
				validLatencies = append(validLatencies, result.LatencyMs)
			}
		}

		connectivityResults = append(connectivityResults, map[string]interface{}{
			"target_host":  result.TargetNode,
			"source_ip":    result.SourceIP,
			"target_ip":    result.TargetIP,
			"success":      result.Success,
			"latency_ms":   result.LatencyMs,
			"timestamp":    result.Timestamp,
			"error":        result.Error,
			"trigger_type": triggerType,
		})
	}

	avgLatency := 0.0
	if len(validLatencies) > 0 {
		sum := 0.0
		for _, latency := range validLatencies {
			sum += latency
		}
		avgLatency = sum / float64(len(validLatencies))
	}

	successRate := 0.0
	if totalTests > 0 {
		successRate = (float64(successfulTests) / float64(totalTests)) * 100
	}

	resultsJSON, err := json.Marshal(connectivityResults)
	if err != nil {
		return fmt.Errorf("failed to marshal connectivity results: %v", err)
	}

	_, err = m.dynamoClient.PutItem(context.TODO(), &dynamodb.PutItemInput{
		TableName: aws.String("connectivity-details"),
		Item: map[string]types.AttributeValue{
			"node_ip":              &types.AttributeValueMemberS{Value: m.hostIP},
			"date":                 &types.AttributeValueMemberS{Value: today},
			"connectivity_results": &types.AttributeValueMemberS{Value: string(resultsJSON)},
			"total_tests":          &types.AttributeValueMemberN{Value: fmt.Sprintf("%d", totalTests)},
			"successful_tests":     &types.AttributeValueMemberN{Value: fmt.Sprintf("%d", successfulTests)},
			"success_rate":         &types.AttributeValueMemberN{Value: fmt.Sprintf("%.1f", successRate)},
			"avg_latency_ms":       &types.AttributeValueMemberN{Value: fmt.Sprintf("%.2f", avgLatency)},
			"timestamp":            &types.AttributeValueMemberS{Value: time.Now().Format("2006-01-02 15:04:05")},
		},
	})

	if err != nil {
		return fmt.Errorf("failed to save connectivity details: %v", err)
	}

	log.Printf("Connectivity details saved to table for host: %s, tests: %d, successful: %d",
		sanitizeLogInput(m.hostIP), totalTests, successfulTests)
	return nil
}

func (m *HostNetworkMonitor) updateConnectivityStatus(status string, successCount, totalCount int, triggerType string) error {
	today := time.Now().Format("2006-01-02")
	timestamp := time.Now().Format("2006-01-02 15:04:05")

	_, err := m.dynamoClient.UpdateItem(context.TODO(), &dynamodb.UpdateItemInput{
		TableName: aws.String("node-info"),
		Key: map[string]types.AttributeValue{
			"date":    &types.AttributeValueMemberS{Value: today},
			"node_ip": &types.AttributeValueMemberS{Value: m.hostIP},
		},
		UpdateExpression: aws.String("SET connectivity_status = :status, successful_connections = :success, connectivity_results_count = :total, last_test_time = :test_time, trigger_type = :trigger"),
		ExpressionAttributeValues: map[string]types.AttributeValue{
			":status":    &types.AttributeValueMemberS{Value: status},
			":success":   &types.AttributeValueMemberN{Value: strconv.Itoa(successCount)},
			":total":     &types.AttributeValueMemberN{Value: strconv.Itoa(totalCount)},
			":test_time": &types.AttributeValueMemberS{Value: timestamp},
			":trigger":   &types.AttributeValueMemberS{Value: triggerType},
		},
	})

	if err != nil {
		return fmt.Errorf("failed to update connectivity results: %v", err)
	}

	log.Printf("Connectivity results updated in node-info table for host: %s, status: %s, trigger: %s",
		sanitizeLogInput(m.hostIP), sanitizeLogInput(status), sanitizeLogInput(triggerType))
	return nil
}

func (m *HostNetworkMonitor) calculateConnectivityStatus(successCount, totalCount int) string {
	if totalCount == 0 {
		return "NO_PEERS"
	}
	if successCount == totalCount {
		return "ALL_SUCCESS"
	}
	if successCount == 0 {
		return "ALL_FAILED"
	}
	return fmt.Sprintf("PARTIAL_SUCCESS_%d_%d", successCount, totalCount)
}

func (m *HostNetworkMonitor) getPeerHosts() []string {
	// Read peer hosts from environment variable or configuration file
	peerHostsEnv := os.Getenv("PEER_HOSTS")
	if peerHostsEnv == "" {
		log.Printf("No PEER_HOSTS environment variable found")
		return []string{}
	}

	peers := strings.Split(peerHostsEnv, ",")
	var validPeers []string

	for _, peer := range peers {
		peer = strings.TrimSpace(peer)
		if peer != "" && peer != m.hostIP {
			validPeers = append(validPeers, peer)
		}
	}

	log.Printf("Found %d peer hosts: %v", len(validPeers), validPeers)
	return validPeers
}

func (m *HostNetworkMonitor) testConnectivity(peerIP string, timestamp string) ConnectivityResult {
	start := time.Now()
	url := fmt.Sprintf("http://%s:%s/health", peerIP, m.port)

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(url)

	result := ConnectivityResult{
		SourceIP:   m.hostIP,
		TargetIP:   peerIP,
		TargetNode: peerIP,
		Timestamp:  timestamp,
		LatencyMs:  float64(time.Since(start).Nanoseconds()) / 1000000,
	}

	if err != nil {
		result.Success = false
		result.Error = html.EscapeString(err.Error())
		result.LatencyMs = 0
	} else {
		defer resp.Body.Close()
		result.Success = resp.StatusCode == 200
		if resp.StatusCode != 200 {
			result.Error = fmt.Sprintf("HTTP %d", resp.StatusCode)
		}
	}

	return result
}

func (m *HostNetworkMonitor) setupCronSchedule() {
	nextRun := m.getNextCronTime()
	duration := time.Until(nextRun)
	log.Printf("Next scheduled test at: %s (in %s) - Cron: %s",
		nextRun.Format("2006-01-02 15:04:05"), duration, m.cronSchedule)

	time.AfterFunc(duration, func() {
		m.executeTestSequence("SCHEDULED")
		ticker := time.NewTicker(24 * time.Hour)
		go func() {
			for range ticker.C {
				m.executeTestSequence("SCHEDULED")
			}
		}()
	})
}

func (m *HostNetworkMonitor) getNextCronTime() time.Time {
	now := time.Now()
	parts := strings.Fields(m.cronSchedule)
	if len(parts) != 5 {
		log.Printf("Invalid cron format, using default 01:00")
		return time.Date(now.Year(), now.Month(), now.Day()+1, 1, 0, 0, 0, now.Location())
	}

	hour, _ := strconv.Atoi(parts[1])
	minute, _ := strconv.Atoi(parts[0])

	next := time.Date(now.Year(), now.Month(), now.Day(), hour, minute, 0, 0, now.Location())
	if next.Before(now) {
		next = next.Add(24 * time.Hour)
	}

	return next
}

func (m *HostNetworkMonitor) startHealthServer() {
	log.Printf("Starting health server on :%s", m.port)

	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		response := map[string]interface{}{
			"status":    "ok",
			"host_name": html.EscapeString(m.hostName),
			"host_ip":   html.EscapeString(m.hostIP),
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Failed to encode health response: %v", sanitizeLogInput(err.Error()))
		}
	})

	http.HandleFunc("/p2p-test", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var request struct {
			TargetIP string `json:"targetIP"`
		}

		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "Invalid JSON", http.StatusBadRequest)
			return
		}

		if request.TargetIP == "" {
			http.Error(w, "targetIP is required", http.StatusBadRequest)
			return
		}

		if !strings.HasPrefix(request.TargetIP, "http://") && !strings.HasPrefix(request.TargetIP, "https://") {
			if !validateIP(request.TargetIP) {
				http.Error(w, "Invalid IP address format", http.StatusBadRequest)
				return
			}
		}

		result := m.testP2PConnectivity(request.TargetIP)

		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(result); err != nil {
			log.Printf("Failed to encode p2p-test response: %v", sanitizeLogInput(err.Error()))
		}
	})

	http.HandleFunc("/trigger-test", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		go m.executeTestSequence("MANUAL_TRIGGER")

		response := map[string]interface{}{
			"status":  "triggered",
			"message": "Connectivity test started",
			"host":    html.EscapeString(m.hostName),
			"time":    time.Now().Format("2006-01-02 15:04:05"),
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Failed to encode trigger-test response: %v", sanitizeLogInput(err.Error()))
		}
	})

	http.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var request struct {
			Target string `json:"target"`
		}

		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "Invalid request body", http.StatusBadRequest)
			return
		}

		if !validateIP(request.Target) {
			http.Error(w, "Invalid IP address", http.StatusBadRequest)
			return
		}

		result := m.performPingTest(request.Target)

		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(result); err != nil {
			log.Printf("Failed to encode ping response: %v", sanitizeLogInput(err.Error()))
		}
	})

	if err := http.ListenAndServe(":"+m.port, nil); err != nil {
		log.Fatalf("Failed to start health server: %v", err)
	}
}

func (m *HostNetworkMonitor) performPingTest(target string) map[string]interface{} {
	if !validateIP(target) {
		return map[string]interface{}{
			"success": false,
			"message": "无效的IP地址",
			"details": map[string]interface{}{"target": target},
		}
	}

	details := map[string]interface{}{"target": target}
	var wg sync.WaitGroup
	var mu sync.Mutex
	var pingErr error

	wg.Add(3)

	// 执行ping命令
	go func() {
		defer wg.Done()
		timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, "ping", "-c", "1", "-W", "1", target).CombinedOutput()
		mu.Lock()
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			details["ping_error"] = err.Error()
			pingErr = err
		}
		details["ping"] = string(output)
		mu.Unlock()
	}()

	// 执行telnet命令
	go func() {
		defer wg.Done()
		timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, "telnet", target, m.port).CombinedOutput()
		mu.Lock()
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			details["telnet_error"] = err.Error()
		}
		details["telnet"] = string(output)
		mu.Unlock()
	}()

	// 执行mtr命令
	go func() {
		defer wg.Done()
		timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, "mtr", "-r", "-c", "1", "-n", target).CombinedOutput()
		mu.Lock()
		if err != nil {
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			details["mtr_error"] = err.Error()
		}
		details["mtr"] = string(output)
		mu.Unlock()
	}()

	wg.Wait()

	success := pingErr == nil
	message := fmt.Sprintf("Ping %s 成功", target)
	if !success {
		message = fmt.Sprintf("Ping失败: %v", pingErr)
	}

	return map[string]interface{}{
		"success": success,
		"message": message,
		"details": details,
	}
}

func getHostIP() string {
	if ip := os.Getenv("HOST_IP"); ip != "" {
		return ip
	}

	// Try to get IP from network interfaces
	addrs, err := net.InterfaceAddrs()
	if err != nil {
		log.Printf("Failed to get interface addresses: %v", err)
		return ""
	}

	for _, addr := range addrs {
		if ipnet, ok := addr.(*net.IPNet); ok && !ipnet.IP.IsLoopback() {
			if ipnet.IP.To4() != nil {
				return ipnet.IP.String()
			}
		}
	}

	return ""
}

func getHostName() string {
	if name := os.Getenv("HOST_NAME"); name != "" {
		return name
	}

	hostname, err := os.Hostname()
	if err != nil {
		log.Printf("Failed to get hostname: %v", err)
		return ""
	}

	return hostname
}
