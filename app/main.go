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
	v1 "k8s.io/api/core/v1"
	networkingv1 "k8s.io/api/networking/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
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

type NetworkMonitor struct {
	nodeIP       string
	podIP        string
	nodeName     string
	clusterName  string
	nodeGroup    string
	namespace    string
	cronSchedule string
	port         string
	ec2Region    string
	ec2AccessKey string
	dynamoClient *dynamodb.Client
	k8sClient    *kubernetes.Clientset
	ec2Client    *ec2.Client
	cmdTimeout   string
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

func main() {
	monitor := &NetworkMonitor{
		nodeIP:       os.Getenv("NODE_IP"),
		podIP:        os.Getenv("POD_IP"),
		nodeName:     os.Getenv("NODE_NAME"),
		clusterName:  os.Getenv("CLUSTER_NAME"),
		nodeGroup:    getEnvOrDefault("NODEGROUP", "primary"),
		namespace:    getEnvOrDefault("NAMESPACE", "monitoring"),
		cronSchedule: getEnvOrDefault("CRON_SCHEDULE", "0 1 * * *"),
		port:         getEnvOrDefault("PORT", "8080"),
		ec2Region:    getEnvOrDefault("EC2_REGION", "eu-central-1"),
		cmdTimeout:   getEnvOrDefault("CMD_TIMEOUT", "10"),
	}

	if monitor.nodeIP == "" || monitor.podIP == "" || monitor.nodeName == "" || monitor.clusterName == "" {
		log.Fatal("Missing required environment variables: NODE_IP, POD_IP, NODE_NAME, CLUSTER_NAME")
	}

	log.Printf("Starting network monitor...")
	log.Printf("Node IP: %s", sanitizeLogInput(monitor.nodeIP))
	log.Printf("Pod IP: %s", sanitizeLogInput(monitor.podIP))
	log.Printf("Node Name: %s", sanitizeLogInput(monitor.nodeName))
	log.Printf("Node Group: %s", sanitizeLogInput(monitor.nodeGroup))
	log.Printf("Cluster Name: %s", sanitizeLogInput(monitor.clusterName))
	log.Printf("Cron Schedule: %s", sanitizeLogInput(monitor.cronSchedule))

	if err := monitor.initialize(); err != nil {
		log.Fatalf("Failed to initialize: %v", err)
	}

	log.Printf("=== INITIAL execution ===")
	go monitor.executeTestSequence("INITIAL")

	go monitor.startHealthServer()

	select {}
}

func (m *NetworkMonitor) initialize() error {
	// Check for AKSK in environment variables
	accessKey := os.Getenv("AWS_ACCESS_KEY_ID")
	secretKey := os.Getenv("AWS_SECRET_ACCESS_KEY")

	ec2AccessKey := os.Getenv("EC2_ACCESS_KEY_ID")
	ec2SecretKey := os.Getenv("EC2_SECRET_ACCESS_KEY")

	var cfg aws.Config
	var ec2Cfg aws.Config
	var err error

	if accessKey != "" && secretKey != "" {
		// Use AKSK credentials
		log.Println("Using AKSK credentials from environment variables")
		cfg, err = config.LoadDefaultConfig(context.TODO(),
			config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
				accessKey,
				secretKey,
				"",
			)),
		)
	} else {
		// Use default credentials (IAM role)
		log.Println("Using default AWS credentials (IAM role)")
		cfg, err = config.LoadDefaultConfig(context.TODO())
	}

	if ec2AccessKey != "" && ec2SecretKey != "" {
		// Use AKSK credentials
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
		// Use AKSK credentials
		log.Println("Using AKSK credentials from environment variables")
		m.ec2AccessKey = ec2AccessKey
		ec2Cfg, err = config.LoadDefaultConfig(context.TODO(),
			config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
				accessKey,
				secretKey,
				"",
			)),
		)
	} else {
		// Use default credentials (IAM role)
		log.Println("Using default AWS EC2 credentials (IAM role)")
		ec2Cfg, err = config.LoadDefaultConfig(context.TODO())
	}

	if err != nil {
		return fmt.Errorf("failed to load AWS config: %v", err)
	}
	m.dynamoClient = dynamodb.NewFromConfig(cfg)
	ec2Cfg.Region = m.ec2Region
	m.ec2Client = ec2.NewFromConfig(ec2Cfg)

	config, err := rest.InClusterConfig()
	if err != nil {
		return fmt.Errorf("failed to get in-cluster config: %v", err)
	}
	m.k8sClient, err = kubernetes.NewForConfig(config)
	if err != nil {
		return fmt.Errorf("failed to create k8s client: %v", err)
	}

	return nil
}

func (m *NetworkMonitor) executeTestSequence(triggerType string) {
	log.Printf("Starting test sequence (trigger: %s)", sanitizeLogInput(triggerType))

	log.Printf("Step 1: Reporting node info...")
	if err := m.reportNodeInfo(); err != nil {
		log.Printf("Failed to report node info: %v", sanitizeLogInput(err.Error()))
		return
	}
	log.Printf("Node info reported to DynamoDB: %s", m.nodeIP)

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

func (m *NetworkMonitor) reportNodeInfo() error {
	today := time.Now().Format("2006-01-02")
	timestamp := time.Now().Format("2006-01-02 15:04:05")

	// 先读取现有记录以保留data_source字段
	existingItem, err := m.dynamoClient.GetItem(context.TODO(), &dynamodb.GetItemInput{
		TableName: aws.String("node-info"),
		Key: map[string]types.AttributeValue{
			"date":    &types.AttributeValueMemberS{Value: today},
			"node_ip": &types.AttributeValueMemberS{Value: m.nodeIP},
		},
	})

	// 构建新的item，保留原有的data_source
	item := map[string]types.AttributeValue{
		"date":           &types.AttributeValueMemberS{Value: today},
		"node_ip":        &types.AttributeValueMemberS{Value: m.nodeIP},
		"cluster_name":   &types.AttributeValueMemberS{Value: m.clusterName},
		"node_name":      &types.AttributeValueMemberS{Value: m.nodeName},
		"pod_ip":         &types.AttributeValueMemberS{Value: m.podIP},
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

	// 如果存在原记录且有data_source字段，则保留它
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
func (m *NetworkMonitor) getCurrentInstanceID() string {
	// 尝试通过EC2 API根据节点IP查找实例ID
	if m.ec2Client != nil {
		input := &ec2.DescribeInstancesInput{
			Filters: []ec2types.Filter{
				{
					Name:   aws.String("private-ip-address"),
					Values: []string{m.nodeIP},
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

// 点对点连通性测试
func (m *NetworkMonitor) testP2PConnectivity(targetIP string) map[string]interface{} {
	// 检查是否是URL（外网测试）
	if strings.HasPrefix(targetIP, "http://") || strings.HasPrefix(targetIP, "https://") {
		return m.testInternetConnectivity(targetIP)
	}

	// Validate IP address
	if !validateIP(targetIP) {
		return map[string]interface{}{
			"success": false,
			"error":   "Invalid IP address format",
		}
	}

	log.Printf("Starting P2P connectivity test from %s to %s", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetIP))

	// 执行连通性测试
	start := time.Now()
	url := fmt.Sprintf("http://%s:%s/health", targetIP, m.port)

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(url)
	latency := time.Since(start)

	result := map[string]interface{}{
		"success":    false,
		"sourceIP":   m.nodeIP,
		"sourcePod":  m.podIP,
		"targetIP":   targetIP,
		"targetPod":  targetIP,
		"latency_ms": float64(latency.Nanoseconds()) / 1000000,
		"timestamp":  time.Now().Format("2006-01-02 15:04:05"),
	}

	if err != nil {
		result["error"] = html.EscapeString(err.Error())
		log.Printf("P2P test %s -> %s failed: %v", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetIP), sanitizeLogInput(err.Error()))
	} else {
		defer resp.Body.Close()
		if resp.StatusCode == 200 {
			result["success"] = true
			result["status_code"] = resp.StatusCode
			log.Printf("P2P test %s -> %s success: %.2fms", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetIP), result["latency_ms"])
		} else {
			result["error"] = fmt.Sprintf("HTTP %d", resp.StatusCode)
			result["status_code"] = resp.StatusCode
			log.Printf("P2P test %s -> %s failed: HTTP %d", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetIP), resp.StatusCode)
		}
	}

	return result
}

func (m *NetworkMonitor) testInternetConnectivity(targetURL string) map[string]interface{} {
	log.Printf("Starting internet connectivity test from %s to %s", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetURL))

	start := time.Now()
	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Get(targetURL)
	latency := time.Since(start)

	result := map[string]interface{}{
		"success":    false,
		"sourceIP":   m.nodeIP,
		"sourcePod":  m.podIP,
		"targetURL":  targetURL,
		"latency_ms": float64(latency.Nanoseconds()) / 1000000,
		"timestamp":  time.Now().Format("2006-01-02 15:04:05"),
	}

	if err != nil {
		result["error"] = html.EscapeString(err.Error())
		log.Printf("Internet test %s -> %s failed: %v", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetURL), sanitizeLogInput(err.Error()))
	} else {
		defer resp.Body.Close()
		result["success"] = true
		result["status_code"] = resp.StatusCode
		log.Printf("Internet test %s -> %s success: %.2fms (HTTP %d)", sanitizeLogInput(m.nodeIP), sanitizeLogInput(targetURL), result["latency_ms"], resp.StatusCode)
	}

	return result
}

func (m *NetworkMonitor) runConnectivityTest(triggerType string) error {
	peers, err := m.getPeerPods()
	if err != nil {
		return fmt.Errorf("failed to get peer pods: %v", err)
	}

	if len(peers) == 0 {
		log.Printf("No peer pods found")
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
			sanitizeLogInput(m.podIP), sanitizeLogInput(peer.IP), result.Success, result.LatencyMs)
	}

	// 保存详细连通性结果到connectivity-details表
	if err := m.saveConnectivityDetails(results, triggerType); err != nil {
		return fmt.Errorf("failed to save connectivity details: %v", err)
	}

	// 更新node-info表的连通性状态
	status := m.calculateConnectivityStatus(successCount, len(peers))
	return m.updateConnectivityStatus(status, successCount, len(peers), triggerType)
}

func (m *NetworkMonitor) saveConnectivityDetails(results []ConnectivityResult, triggerType string) error {
	today := time.Now().Format("2006-01-02")

	// 计算统计信息
	totalTests := len(results)
	successfulTests := 0
	var validLatencies []float64

	// 构建结果数组
	var connectivityResults []map[string]interface{}
	for _, result := range results {
		if result.Success {
			successfulTests++
			if result.LatencyMs > 0 {
				validLatencies = append(validLatencies, result.LatencyMs)
			}
		}

		connectivityResults = append(connectivityResults, map[string]interface{}{
			"target_node":  result.TargetNode,
			"source_ip":    result.SourceIP,
			"target_ip":    result.TargetIP,
			"success":      result.Success,
			"latency_ms":   result.LatencyMs,
			"timestamp":    result.Timestamp,
			"error":        result.Error,
			"trigger_type": triggerType,
		})
	}

	// 计算平均延迟
	avgLatency := 0.0
	if len(validLatencies) > 0 {
		sum := 0.0
		for _, latency := range validLatencies {
			sum += latency
		}
		avgLatency = sum / float64(len(validLatencies))
	}

	// 计算成功率
	successRate := 0.0
	if totalTests > 0 {
		successRate = (float64(successfulTests) / float64(totalTests)) * 100
	}

	// 将结果数组转换为JSON字符串
	resultsJSON, err := json.Marshal(connectivityResults)
	if err != nil {
		return fmt.Errorf("failed to marshal connectivity results: %v", err)
	}

	// 保存到connectivity-details表
	_, err = m.dynamoClient.PutItem(context.TODO(), &dynamodb.PutItemInput{
		TableName: aws.String("connectivity-details"),
		Item: map[string]types.AttributeValue{
			"node_ip":              &types.AttributeValueMemberS{Value: m.nodeIP},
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

	log.Printf("Connectivity details saved to table for node: %s, tests: %d, successful: %d",
		sanitizeLogInput(m.nodeIP), totalTests, successfulTests)
	return nil
}

func (m *NetworkMonitor) updateConnectivityStatus(status string, successCount, totalCount int, triggerType string) error {
	today := time.Now().Format("2006-01-02")
	timestamp := time.Now().Format("2006-01-02 15:04:05")

	_, err := m.dynamoClient.UpdateItem(context.TODO(), &dynamodb.UpdateItemInput{
		TableName: aws.String("node-info"),
		Key: map[string]types.AttributeValue{
			"date":    &types.AttributeValueMemberS{Value: today},
			"node_ip": &types.AttributeValueMemberS{Value: m.nodeIP},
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

	log.Printf("Connectivity results updated in node-info table for node: %s, status: %s, trigger: %s",
		sanitizeLogInput(m.nodeIP), sanitizeLogInput(status), sanitizeLogInput(triggerType))
	return nil
}

func (m *NetworkMonitor) calculateConnectivityStatus(successCount, totalCount int) string {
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

type PeerPod struct {
	IP       string
	NodeName string
	NodeIP   string
}

func (m *NetworkMonitor) getPeerPods() ([]PeerPod, error) {
	// 获取指定命名空间下的Pod，不使用标签选择器
	pods, err := m.k8sClient.CoreV1().Pods(m.namespace).List(context.TODO(), metav1.ListOptions{})
	if err != nil {
		return nil, err
	}

	var peers []PeerPod
	var allMonitoringPods []string

	for _, pod := range pods.Items {
		// 检查Pod是否是监控Pod（通过标签判断）
		isMonitoringPod := false

		if labels := pod.Labels; labels != nil {
			// 检查是否有network-monitor相关标签，但排除frontend
			if app := labels["app"]; app == "network-monitor" {
				isMonitoringPod = true
			}
		}

		if isMonitoringPod {
			allMonitoringPods = append(allMonitoringPods, fmt.Sprintf("%s(%s:%s)",
				pod.Name, pod.Status.PodIP, string(pod.Status.Phase)))

			// 只包含有IP且不是自己的Pod进行测试
			if pod.Status.PodIP != "" && pod.Status.PodIP != m.podIP {
				peers = append(peers, PeerPod{
					IP:       pod.Status.PodIP,
					NodeName: pod.Spec.NodeName,
					NodeIP:   pod.Status.HostIP,
				})
			}
		}
	}

	// Sanitize pod list for logging
	sanitizedPods := make([]string, len(allMonitoringPods))
	for i, pod := range allMonitoringPods {
		sanitizedPods[i] = sanitizeLogInput(pod)
	}
	log.Printf("Found %d total monitoring pods: %v", len(allMonitoringPods), sanitizedPods)
	log.Printf("Will test connectivity to %d peer pods (excluding self)", len(peers))
	for _, peer := range peers {
		log.Printf("  - Target: %s (Node: %s)", sanitizeLogInput(peer.IP), sanitizeLogInput(peer.NodeName))
	}

	return peers, nil
}

func (m *NetworkMonitor) testConnectivity(peer PeerPod, timestamp string) ConnectivityResult {
	start := time.Now()
	url := fmt.Sprintf("http://%s:%s/health", peer.IP, m.port)

	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Get(url)

	result := ConnectivityResult{
		SourceIP:   m.podIP,
		TargetIP:   peer.IP,
		TargetNode: peer.NodeName,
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

func (m *NetworkMonitor) setupCronSchedule() {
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

func (m *NetworkMonitor) getNextCronTime() time.Time {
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

func (m *NetworkMonitor) startHealthServer() {
	log.Printf("Starting health server on :%s", m.port)

	http.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		response := map[string]interface{}{
			"status":  "ok",
			"node":    html.EscapeString(m.nodeName),
			"pod_ip":  html.EscapeString(m.podIP),
			"node_ip": html.EscapeString(m.nodeIP),
			"cluster": html.EscapeString(m.clusterName),
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Failed to encode health response: %v", sanitizeLogInput(err.Error()))
		}
	})

	// 点对点连通性测试端点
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

		// 支持IP地址或URL
		if !strings.HasPrefix(request.TargetIP, "http://") && !strings.HasPrefix(request.TargetIP, "https://") {
			// 验证IP格式
			if !validateIP(request.TargetIP) {
				http.Error(w, "Invalid IP address format", http.StatusBadRequest)
				return
			}
		}

		// 执行点对点连通性测试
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
			"node":    html.EscapeString(m.nodeName),
			"time":    time.Now().Format("2006-01-02 15:04:05"),
		}
		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(response); err != nil {
			log.Printf("Failed to encode trigger-test response: %v", sanitizeLogInput(err.Error()))
		}
	})

	// Pod状态检查端点
	http.HandleFunc("/pod-status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var request struct {
			SourceIP string `json:"sourceIP"`
			TargetIP string `json:"targetIP"`
		}

		if err := json.NewDecoder(r.Body).Decode(&request); err != nil {
			http.Error(w, "Invalid JSON", http.StatusBadRequest)
			return
		}

		if request.SourceIP == "" || request.TargetIP == "" {
			http.Error(w, "sourceIP and targetIP are required", http.StatusBadRequest)
			return
		}

		// 获取Pod状态
		result := m.checkPodStatus(request.SourceIP, request.TargetIP)

		w.Header().Set("Content-Type", "application/json")
		if err := json.NewEncoder(w).Encode(result); err != nil {
			log.Printf("Failed to encode pod-status response: %v", sanitizeLogInput(err.Error()))
		}
	})

	// Ping测试端点
	http.HandleFunc("/ping", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var req struct {
			Target string `json:"target"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid JSON", http.StatusBadRequest)
			return
		}

		result := m.performPingTest(req.Target)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})

	// Pod状态检查端点
	http.HandleFunc("/check-pod-status", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var req struct {
			PodIP string `json:"podIP"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid JSON", http.StatusBadRequest)
			return
		}

		result := m.checkPodStatusDetailed(req.PodIP)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})

	// NetworkPolicies检查端点
	http.HandleFunc("/check-network-policies", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
			return
		}

		var req struct {
			SourcePodIP string `json:"sourcePodIP"`
			TargetPodIP string `json:"targetPodIP"`
		}
		if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
			http.Error(w, "Invalid JSON", http.StatusBadRequest)
			return
		}

		result := m.checkNetworkPolicies(req.SourcePodIP, req.TargetPodIP)
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(result)
	})

	if err := http.ListenAndServe(":"+m.port, nil); err != nil {
		log.Fatalf("Failed to start health server: %v", err)
	}
}

func getEnvOrDefault(key, defaultValue string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return defaultValue
}

// performPingTest 执行ping测试
func (m *NetworkMonitor) performPingTest(target string) map[string]interface{} {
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

	// 并发执行3个命令
	wg.Add(3)

	// 执行ping命令
	go func() {
		defer wg.Done()
		timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, "ping", "-c", "1", "-W", m.cmdTimeout, target).CombinedOutput()
		if err != nil {
			log.Printf("ping_error:" + err.Error())
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			mu.Lock()
			details["ping_error"] = err.Error()
			mu.Unlock()
			pingErr = err
		}
		mu.Lock()
		details["ping"] = string(output)
		mu.Unlock()
	}()

	// 执行telnet命令 (测试80端口)
	go func() {
		defer wg.Done()
		timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
		defer cancel()
		output, err := exec.CommandContext(ctx, "telnet", target, m.port).CombinedOutput()
		if err != nil {
			log.Printf("telnet_error:" + err.Error())
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			mu.Lock()
			details["telnet_error"] = err.Error()
			mu.Unlock()
		}
		mu.Lock()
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
		if err != nil {
			log.Printf("mtr_error:" + err.Error())
			if errors.Is(ctx.Err(), context.DeadlineExceeded) {
				err = fmt.Errorf("执行超时")
			}
			mu.Lock()
			details["mtr_error"] = err.Error()
			mu.Unlock()
		}
		mu.Lock()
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

// checkPodStatusDetailed 详细检查Pod状态
func (m *NetworkMonitor) checkPodStatusDetailed(podIP string) map[string]interface{} {
	if !validateIP(podIP) {
		return map[string]interface{}{
			"healthy": false,
			"message": "无效的Pod IP地址",
			"details": map[string]interface{}{"podIP": podIP},
		}
	}

	// 通过K8s API获取Pod信息
	pods, err := m.k8sClient.CoreV1().Pods("").List(context.TODO(), metav1.ListOptions{
		FieldSelector: fmt.Sprintf("status.podIP=%s", podIP),
	})

	if err != nil {
		return map[string]interface{}{
			"healthy": false,
			"message": fmt.Sprintf("无法查询Pod信息: %v", err),
			"details": map[string]interface{}{"error": err.Error()},
		}
	}

	if len(pods.Items) == 0 {
		return map[string]interface{}{
			"healthy": false,
			"message": fmt.Sprintf("未找到IP为 %s 的Pod", podIP),
			"details": map[string]interface{}{"podIP": podIP},
		}
	}

	pod := pods.Items[0]
	healthy := pod.Status.Phase == "Running"

	// 检查CNI状态
	cniStatus := m.checkCNIStatus(podIP)

	return map[string]interface{}{
		"healthy": healthy && cniStatus["healthy"].(bool),
		"message": fmt.Sprintf("Pod %s 状态: %s", pod.Name, pod.Status.Phase),
		"details": map[string]interface{}{
			"podName":   pod.Name,
			"namespace": pod.Namespace,
			"phase":     pod.Status.Phase,
			"nodeName":  pod.Spec.NodeName,
			"cniStatus": cniStatus,
		},
	}
}

// checkNetworkPolicies 检查NetworkPolicies
func (m *NetworkMonitor) checkNetworkPolicies(sourcePodIP, targetPodIP string) map[string]interface{} {
	// 获取源Pod和目标Pod信息
	sourcePod, err := m.getPodByIP(sourcePodIP)
	if err != nil {
		return map[string]interface{}{
			"success": false,
			"message": fmt.Sprintf("无法获取源Pod信息: %v", err),
			"details": map[string]interface{}{"error": err.Error()},
		}
	}

	targetPod, err := m.getPodByIP(targetPodIP)
	if err != nil {
		return map[string]interface{}{
			"success": false,
			"message": fmt.Sprintf("无法获取目标Pod信息: %v", err),
			"details": map[string]interface{}{"error": err.Error()},
		}
	}

	// 获取目标Pod命名空间的NetworkPolicies
	networkPolicies, err := m.k8sClient.NetworkingV1().NetworkPolicies(targetPod.Namespace).List(context.TODO(), metav1.ListOptions{})
	if err != nil {
		if strings.Contains(err.Error(), "networkpolicies.networking.k8s.io is forbidden") {
			return map[string]interface{}{
				"success": true,
				"message": "无权限查询NetworkPolicies, 默认成功",
				"details": map[string]interface{}{
					"sourcePod": fmt.Sprintf("%s/%s", sourcePod.Namespace, sourcePod.Name),
					"targetPod": fmt.Sprintf("%s/%s", targetPod.Namespace, targetPod.Name),
				},
			}
		}
		return map[string]interface{}{
			"success": false,
			"message": fmt.Sprintf("无法获取NetworkPolicies: %v", err),
			"details": map[string]interface{}{"error": err.Error()},
		}
	}

	var matchingPolicies []map[string]interface{}
	isBlocked := false

	for _, policy := range networkPolicies.Items {
		// 检查策略是否匹配目标Pod
		if m.podMatchesSelector(targetPod, &policy.Spec.PodSelector) {
			policyInfo := map[string]interface{}{
				"name":      policy.Name,
				"namespace": policy.Namespace,
				"type":      []string{},
			}

			// 检查Ingress规则
			if len(policy.Spec.Ingress) > 0 {
				policyInfo["type"] = append(policyInfo["type"].([]string), "Ingress")
				allowed := m.checkIngressRules(sourcePod, targetPod, policy.Spec.Ingress)
				policyInfo["ingressAllowed"] = allowed
				if !allowed {
					isBlocked = true
				}
			}

			// 检查Egress规则
			if len(policy.Spec.Egress) > 0 {
				policyInfo["type"] = append(policyInfo["type"].([]string), "Egress")
				allowed := m.checkEgressRules(sourcePod, targetPod, policy.Spec.Egress)
				policyInfo["egressAllowed"] = allowed
				if !allowed {
					isBlocked = true
				}
			}

			matchingPolicies = append(matchingPolicies, policyInfo)
		}
	}

	return map[string]interface{}{
		"success": !isBlocked,
		"message": fmt.Sprintf("NetworkPolicies检查完成，匹配策略: %d个，通信被阻塞: %v", len(matchingPolicies), isBlocked),
		"details": map[string]interface{}{
			"sourcePod":        fmt.Sprintf("%s/%s", sourcePod.Namespace, sourcePod.Name),
			"targetPod":        fmt.Sprintf("%s/%s", targetPod.Namespace, targetPod.Name),
			"matchingPolicies": matchingPolicies,
			"blocked":          isBlocked,
		},
	}
}

// getPodByIP 根据IP获取Pod信息
func (m *NetworkMonitor) getPodByIP(podIP string) (*v1.Pod, error) {
	pods, err := m.k8sClient.CoreV1().Pods("").List(context.TODO(), metav1.ListOptions{})
	if err != nil {
		return nil, err
	}

	for _, pod := range pods.Items {
		if pod.Status.PodIP == podIP {
			return &pod, nil
		}
	}

	return nil, fmt.Errorf("未找到IP为%s的Pod", podIP)
}

// podMatchesSelector 检查Pod是否匹配选择器
func (m *NetworkMonitor) podMatchesSelector(pod *v1.Pod, selector *metav1.LabelSelector) bool {
	if selector == nil || len(selector.MatchLabels) == 0 {
		return true // 空选择器匹配所有Pod
	}

	for key, value := range selector.MatchLabels {
		if podValue, exists := pod.Labels[key]; !exists || podValue != value {
			return false
		}
	}

	return true
}

// checkIngressRules 检查Ingress规则
func (m *NetworkMonitor) checkIngressRules(sourcePod, targetPod *v1.Pod, ingressRules []networkingv1.NetworkPolicyIngressRule) bool {
	if len(ingressRules) == 0 {
		return false // 没有规则意味着拒绝所有
	}

	for _, rule := range ingressRules {
		if len(rule.From) == 0 {
			return true // 空From意味着允许所有
		}

		for _, from := range rule.From {
			// 检查PodSelector
			if from.PodSelector != nil {
				if m.podMatchesSelector(sourcePod, from.PodSelector) {
					return true
				}
			}

			// 检查NamespaceSelector
			if from.NamespaceSelector != nil {
				if m.namespaceMatchesSelector(sourcePod.Namespace, from.NamespaceSelector) {
					return true
				}
			}

			// 检查IPBlock
			if from.IPBlock != nil {
				if m.ipMatchesBlock(sourcePod.Status.PodIP, from.IPBlock) {
					return true
				}
			}
		}
	}

	return false
}

// checkEgressRules 检查Egress规则
func (m *NetworkMonitor) checkEgressRules(sourcePod, targetPod *v1.Pod, egressRules []networkingv1.NetworkPolicyEgressRule) bool {
	if len(egressRules) == 0 {
		return false // 没有规则意味着拒绝所有
	}

	for _, rule := range egressRules {
		if len(rule.To) == 0 {
			return true // 空To意味着允许所有
		}

		for _, to := range rule.To {
			// 检查PodSelector
			if to.PodSelector != nil {
				if m.podMatchesSelector(targetPod, to.PodSelector) {
					return true
				}
			}

			// 检查NamespaceSelector
			if to.NamespaceSelector != nil {
				if m.namespaceMatchesSelector(targetPod.Namespace, to.NamespaceSelector) {
					return true
				}
			}

			// 检查IPBlock
			if to.IPBlock != nil {
				if m.ipMatchesBlock(targetPod.Status.PodIP, to.IPBlock) {
					return true
				}
			}
		}
	}

	return false
}

// namespaceMatchesSelector 检查命名空间是否匹配选择器
func (m *NetworkMonitor) namespaceMatchesSelector(namespaceName string, selector *metav1.LabelSelector) bool {
	namespace, err := m.k8sClient.CoreV1().Namespaces().Get(context.TODO(), namespaceName, metav1.GetOptions{})
	if err != nil {
		return false
	}

	if selector == nil || len(selector.MatchLabels) == 0 {
		return true
	}

	for key, value := range selector.MatchLabels {
		if nsValue, exists := namespace.Labels[key]; !exists || nsValue != value {
			return false
		}
	}

	return true
}

// ipMatchesBlock 检查IP是否匹配IPBlock
func (m *NetworkMonitor) ipMatchesBlock(ip string, ipBlock *networkingv1.IPBlock) bool {
	// 简化实现，实际应该使用CIDR匹配
	if ipBlock.CIDR == "" {
		return false
	}

	// 检查IP是否在CIDR范围内
	_, cidr, err := net.ParseCIDR(ipBlock.CIDR)
	if err != nil {
		return false
	}

	ipAddr := net.ParseIP(ip)
	if ipAddr == nil {
		return false
	}

	inRange := cidr.Contains(ipAddr)

	// 检查except列表
	for _, except := range ipBlock.Except {
		_, exceptCidr, err := net.ParseCIDR(except)
		if err != nil {
			continue
		}
		if exceptCidr.Contains(ipAddr) {
			return false
		}
	}

	return inRange
}

// 辅助方法
func (m *NetworkMonitor) checkCNIStatus(podIP string) map[string]interface{} {
	// 检查Pod的网络接口状态
	timeout, _ := strconv.ParseInt(m.cmdTimeout, 10, 64)
	ctx, cancel := context.WithTimeout(context.Background(), time.Duration(timeout)*time.Second)
	defer cancel()

	// 先执行 ip addr show
	ipCmd := exec.CommandContext(ctx, "ip", "addr", "show")
	ipOutput, err := ipCmd.Output()
	if err != nil {
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			err = fmt.Errorf("执行超时")
		}
		return map[string]interface{}{
			"healthy": false,
			"message": fmt.Sprintf("CNI状态检查失败: %v", err),
		}
	}

	// 在输出中查找podIP
	lines := strings.Split(string(ipOutput), "\n")
	var result []string
	for i, line := range lines {
		if strings.Contains(line, podIP) {
			start := i - 5
			if start < 0 {
				start = 0
			}
			end := i + 6
			if end > len(lines) {
				end = len(lines)
			}
			result = lines[start:end]
			break
		}
	}

	output := strings.Join(result, "\n")
	return map[string]interface{}{
		"healthy": strings.Contains(string(ipOutput), podIP),
		"message": "CNI状态检查完成",
		"output":  output,
	}
}

// checkPodStatus 检查指定IP的Pod状态
func (m *NetworkMonitor) checkPodStatus(sourceIP, targetIP string) map[string]interface{} {
	// 获取所有命名空间的Pod
	pods, err := m.k8sClient.CoreV1().Pods("").List(context.TODO(), metav1.ListOptions{})
	if err != nil {
		return map[string]interface{}{
			"name":    "Pod状态检查",
			"status":  "failed",
			"message": fmt.Sprintf("无法获取Pod列表: %v", err),
			"tool":    "kubectl get pods",
		}
	}

	sourceFound := false
	targetFound := false

	// 检查Pod IP
	for _, pod := range pods.Items {
		if pod.Status.PodIP == sourceIP {
			sourceFound = true
		}
		if pod.Status.PodIP == targetIP {
			targetFound = true
		}
	}

	if sourceFound && targetFound {
		return map[string]interface{}{
			"name":    "Pod状态检查",
			"status":  "passed",
			"message": "源Pod和目标Pod状态正常",
			"tool":    "kubectl get pods",
		}
	}

	return map[string]interface{}{
		"name":    "Pod状态检查",
		"status":  "failed",
		"message": "Pod状态异常或IP不匹配",
		"tool":    "kubectl get pods",
	}
}
