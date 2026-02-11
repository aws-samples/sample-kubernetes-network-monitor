const express = require('express');
const AWS = require('aws-sdk');
const cors = require('cors');
const path = require('path');

// 新版AWS SDK v3导入
const { EC2Client, DescribeInstancesCommand, DescribeTransitGatewayAttachmentsCommand,
        DescribeTransitGatewayPeeringAttachmentsCommand, DescribeTransitGatewayRouteTablesCommand,
        SearchTransitGatewayRoutesCommand, DescribeRouteTablesCommand, DescribeSubnetsCommand,
        DescribeTransitGatewayVpcAttachmentsCommand, DescribeTransitGatewaysCommand,
        DescribeVpcEndpointsCommand
} = require('@aws-sdk/client-ec2');
const { fromNodeProviderChain } = require('@aws-sdk/credential-providers');

const app = express();
const port = process.env.PORT || 5000;

// Sanitize error messages to prevent information disclosure
function sanitizeError(error) {
  // Remove stack traces and sensitive information
  if (error && error.message) {
    return error.message.split('\n')[0]; // Only return first line
  }
  if (error && typeof error === 'string') {
    return error.split('\n')[0];
  }
  return 'An error occurred';
}

// 解析AWS_AKSK配置
let awsAkskConfig = {};
if (process.env.AWS_AKSK) {
  try {
    awsAkskConfig = JSON.parse(process.env.AWS_AKSK);
    console.log('AWS_AKSK配置已加载:', Object.keys(awsAkskConfig).length, '个配置');
  } catch (error) {
    console.error('AWS_AKSK配置解析失败:', error);
  }
}

// 配置AWS凭证 - 支持AKSK或默认凭证链（IRSA）
const awsConfig = {
  region: process.env.AWS_REGION || 'eu-central-1'
};

// 检查是否提供了AKSK环境变量
if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
  awsConfig.accessKeyId = process.env.AWS_ACCESS_KEY_ID;
  awsConfig.secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  console.log('AWS SDK configured with AKSK credentials');
  console.log('Region:', awsConfig.region);
} else {
  console.log('AWS SDK configured with default credential chain (IRSA)');
  console.log('Region:', awsConfig.region);
}

AWS.config.update(awsConfig);

const dynamodb = new AWS.DynamoDB.DocumentClient();

// 异步初始化EC2客户端
let ec2 = new AWS.EC2(awsConfig);
(async () => {
  try {
    const today = new Date().toISOString().split('T')[0];
    const result = await dynamodb.query({
      TableName: 'node-info',
      KeyConditionExpression: '#date = :date',
      ExpressionAttributeNames: { '#date': 'date' },
      ExpressionAttributeValues: { ':date': today },
      Limit: 1
    }).promise();

    if (result.Items && result.Items.length > 0 && result.Items[0].ec2_access_key) {
      const ec2AccessKey = result.Items[0].ec2_access_key;
      const secretKey = awsAkskConfig[ec2AccessKey];

      if (secretKey) {
        const ec2Config = {
          ...awsConfig,
          accessKeyId: ec2AccessKey,
          secretAccessKey: secretKey
        };
        ec2 = new AWS.EC2(ec2Config);
        console.log('EC2 client configured with AKSK from DynamoDB node-info');
      }
    }
  } catch (error) {
    console.error('Failed to load EC2 AKSK from DynamoDB:', error);
  }
})();

// 创建EC2客户端的函数，支持动态region
function createEC2Client(region = awsConfig.region, accessKey = awsConfig.accessKeyId) {
  const clientConfig = {
    region: region,
    credentials: fromNodeProviderChain()
  };

  // 优先使用accessKey特定的AKSK配置
  const secretKey = awsConfig[accessKey];
  if (secretKey) {
    clientConfig.credentials = {
      accessKeyId: accessKey,
      secretAccessKey: secretKey
    };
  } else if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    // 如果有全局AKSK配置，使用静态凭证
    clientConfig.credentials = {
      accessKeyId: process.env.AWS_ACCESS_KEY_ID,
      secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY
    };
  }

  return new EC2Client(clientConfig);
}

// 创建EC2 v2客户端的函数，支持动态region
function createEC2V2Client(region = awsConfig.region, accessKey = awsConfig.accessKeyId) {
  const clientConfig = {
    region: region
  };

  // 优先使用accessKey特定的AKSK配置
  const secretKey = awsConfig[accessKey];
  if (secretKey) {
    clientConfig.credentials = {
      accessKeyId: accessKey,
      secretAccessKey: secretKey
    };
  }  else if (process.env.AWS_ACCESS_KEY_ID && process.env.AWS_SECRET_ACCESS_KEY) {
    // 如果有全局AKSK配置，添加凭证
    clientConfig.accessKeyId = process.env.AWS_ACCESS_KEY_ID;
    clientConfig.secretAccessKey = process.env.AWS_SECRET_ACCESS_KEY;
  }

  return new AWS.EC2(clientConfig);
}

// 中间件
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// ==================== MCP 功能实现 ====================

// 解析真实的Pod IP
async function resolvePodIPs(sourceIP, targetIP) {
  const today = new Date().toISOString().split('T')[0];

  const params = {
    TableName: 'node-info',
    KeyConditionExpression: '#date = :date',
    ExpressionAttributeNames: {
      '#date': 'date'
    },
    ExpressionAttributeValues: {
      ':date': today
    }
  };

  const dbResult = await dynamodb.query(params).promise();
  const nodes = dbResult.Items || [];

  const findPodIP = (ip) => {
    const node = nodes.find(n => n.pod_ip === ip || n.node_ip === ip);
    return node ? (node.pod_ip || node.node_ip) : null;
  };

  const findNodeIP = (ip) => {
      const node = nodes.find(n => n.pod_ip === ip || n.node_ip === ip);
      return node ? (node.node_ip) : null;
  };

  const sourcePodIP = findPodIP(sourceIP);
  const targetPodIP = findPodIP(targetIP);
  const sourceNodeIP = findNodeIP(sourceIP);
  const targetNodeIP = findNodeIP(targetIP);

  if (!sourcePodIP) {
    return {
      success: false,
      error: `源IP ${sourceIP} 在上报的节点记录中未找到，请检查监控Daemonset或单机二进制文件是否安装成功`
    };
  }

  if (!targetPodIP && !targetIP.startsWith('http')) {
    return {
      success: false,
      error: `目标IP ${targetIP} 在上报的节点记录中未找到，请检查监控Daemonset或单机二进制文件是否安装成功`
    };
  }

  return {
    success: true,
    sourcePodIP,
    targetPodIP,
    sourceNodeIP,
    targetNodeIP
  };
}

// 共享的P2P测试逻辑
async function performP2pTest(sourceIP, targetIP) {
  const resolved = await resolvePodIPs(sourceIP, targetIP);
  if (!resolved.success) {
    return resolved;
  }

  const { sourcePodIP, targetPodIP } = resolved;

  const results = [];
  const axios = require('axios');

  // 调用源Pod的点对点测试API
  try {
    console.log(`P2P test: ${sourceIP} -> ${targetIP} via pod ${sourcePodIP}`);
    const response = await axios.post(`http://${sourcePodIP}:8080/p2p-test`, {
      targetIP: targetPodIP || targetIP
    }, { timeout: 10000 });

    results.push({
      direction: `${sourceIP} -> ${targetIP}`,
      success: response.data.success,
      latency: response.data.latency_ms,
      error: response.data.error || null,
      details: response.data
    });
  } catch (error) {
    results.push({
      direction: `${sourceIP} -> ${targetIP}`,
      success: false,
      latency: null,
      error: sanitizeError(error)
    });
  }

  if (!targetIP.startsWith('http') && targetPodIP) {
    try {
      console.log(`P2P test: ${targetIP} -> ${sourceIP} via pod ${targetPodIP}`);
      const response = await axios.post(`http://${targetPodIP}:8080/p2p-test`, {
        targetIP: sourcePodIP
      }, { timeout: 10000 });

      results.push({
        direction: `${targetIP} -> ${sourceIP}`,
        success: response.data.success,
        latency: response.data.latency_ms,
        error: response.data.error || null,
        details: response.data
      });
    } catch (error) {
      results.push({
        direction: `${targetIP} -> ${sourceIP}`,
        success: false,
        latency: null,
        error: sanitizeError(error)
      });
    }
  }

  return {
    success: true,
    results: results,
    discoveredNodes: 1
  };
}

// MCP工具实现
async function get_connectivity_details_mcp(args) {
  try {
    const result = await performP2pTest(args.source_ip, args.target_ip);

    return {
      content: [{
        type: 'text',
        text: JSON.stringify(result, null, 2)
      }]
    };
  } catch (error) {
    return {
      content: [{
        type: 'text',
        text: `Error fetching connectivity details: ${error.message}`
      }],
      isError: true
    };
  }
}

// MCP消息处理
async function handleMcpRequest(request) {
  const { method, params } = request;

  switch (method) {
    case 'initialize':
      return {
        protocolVersion: '2025-06-18',
        capabilities: {
          tools: {}
        },
        serverInfo: {
          name: 'P2P Network Monitor',
          version: '1.0.0'
        }
      };

    case 'tools/list':
      return {
        tools: [
          {
            name: 'check_connectivity',
            description: 'Check the network connectivity details between source and target pods/nodes',
            inputSchema: {
              type: 'object',
              properties: {
                source_ip: {
                  type: 'string',
                  description: 'The source Pod IP'
                },
                target_ip: {
                  type: 'string',
                  description: 'The target Pod IP'
                }
              },
              required: ['source_ip', 'target_ip']
            }
          },
          {
            name: 'analyze_connectivity',
            description: 'Detect and analyze network connectivity issues between source and target pods/nodes',
            inputSchema: {
              type: 'object',
              properties: {
                sourceIP: {
                  type: 'string',
                  description: 'The source Pod IP address'
                },
                targetIP: {
                  type: 'string',
                  description: 'The target Pod IP address or URL'
                }
              },
              required: ['sourceIP', 'targetIP']
            }
          }
        ]
      };

    case 'tools/call':
      const { name, arguments: args } = params;

      switch (name) {
        case 'check_connectivity':
          return await get_connectivity_details_mcp(args);
        case 'analyze_connectivity':
          const detector = new PodConnectivityDetector();
          const detectionRequest = {
            sourceIP: args.sourceIP,
            targetIP: args.targetIP,
            sourcePodIP: args.sourceIP,
            targetPodIP: args.targetIP
          };
          const result = await detector.detectConnectivity(detectionRequest);
          return {
            content: [{
              type: 'text',
              text: JSON.stringify(result, null, 2)
            }]
          };
        default:
          throw new Error(`Unknown tool: ${name}`);
      }

    default:
      throw new Error(`Unknown method: ${method}`);
  }
}

// MCP 端点 - /mcp
app.post('/mcp', async (req, res) => {
  try {
    const mcpRequest = req.body;

    // 对于通知方法，返回 204 No Content
    if (mcpRequest.method === 'notifications/initialized') {
      console.log('Received initialized notification');
      return res.status(204).send();
    }

    try {
      const result = await handleMcpRequest(mcpRequest);

      res.json({
        jsonrpc: '2.0',
        id: mcpRequest.id,
        result: result
      });
    } catch (error) {
      console.error(`MCP ${mcpRequest.method} failed:`, error.message);

      res.json({
        jsonrpc: '2.0',
        id: mcpRequest.id,
        error: {
          code: -32603,
          message: 'Internal error',
          data: error.message
        }
      });
    }
  } catch (error) {
    console.error('MCP handler error:', error);
    res.status(500).json({
      error: 'internal_server_error',
      error_description: 'An internal error occurred'
    });
  }
});

// ==================== 原有功能 ====================

// 提供静态文件
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// API路由 - 获取节点基本信息（不包含详细连通性数据）
app.get('/api/nodes', async (req, res) => {
  try {
    const today = new Date().toISOString().split('T')[0];
    
    let allItems = [];
    let lastEvaluatedKey = null;
    
    do {
      const params = {
        TableName: 'node-info',
        KeyConditionExpression: '#date = :date',
        ExpressionAttributeNames: {
          '#date': 'date'
        },
        ExpressionAttributeValues: {
          ':date': today
        }
      };
      
      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      allItems = allItems.concat(result.Items);
      lastEvaluatedKey = result.LastEvaluatedKey;
      
    } while (lastEvaluatedKey);
    
    // 不返回connectivity_results，只返回基本信息
    const nodes = allItems.map(item => ({
      ...item,
      data_source: item.data_source || 'pod_report', // 默认为pod_report
      connectivity_results: [] // 空数组，详细数据通过单独接口获取
    }));

    res.json({
      success: true,
      data: nodes,
      count: nodes.length
    });
  } catch (error) {
    console.error('Error fetching nodes:', sanitizeError(error));
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

// API路由 - 获取特定节点的详细连通性数据
app.get('/api/connectivity/:nodeIp/:date?', async (req, res) => {
  try {
    const { nodeIp, date } = req.params;
    const queryDate = date || new Date().toISOString().split('T')[0];
    
    const params = {
      TableName: 'connectivity-details',
      Key: {
        'node_ip': nodeIp,
        'date': queryDate
      }
    };

    const result = await dynamodb.get(params).promise();
    
    if (result.Item) {
      // 解析JSON格式的connectivity_results
      let connectivityResults = [];
      if (result.Item.connectivity_results) {
        try {
          connectivityResults = typeof result.Item.connectivity_results === 'string' 
            ? JSON.parse(result.Item.connectivity_results)
            : result.Item.connectivity_results;
        } catch (e) {
          console.error('Error parsing connectivity_results:', e);
          connectivityResults = [];
        }
      }
      
      res.json({
        success: true,
        data: connectivityResults,
        count: connectivityResults.length,
        node_ip: nodeIp,
        date: queryDate,
        stats: {
          total_tests: result.Item.total_tests || 0,
          successful_tests: result.Item.successful_tests || 0,
          success_rate: result.Item.success_rate || 0,
          avg_latency_ms: result.Item.avg_latency_ms || 0
        }
      });
    } else {
      res.json({
        success: true,
        data: [],
        count: 0,
        node_ip: nodeIp,
        date: queryDate
      });
    }
  } catch (error) {
    console.error('Error fetching connectivity details:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

app.get('/api/nodes/:date', async (req, res) => {
  try {
    const { date } = req.params;
    
    let allItems = [];
    let lastEvaluatedKey = null;
    
    do {
      const params = {
        TableName: 'node-info',
        KeyConditionExpression: '#date = :date',
        ExpressionAttributeNames: {
          '#date': 'date'
        },
        ExpressionAttributeValues: {
          ':date': date
        }
      };
      
      if (lastEvaluatedKey) {
        params.ExclusiveStartKey = lastEvaluatedKey;
      }

      const result = await dynamodb.query(params).promise();
      allItems = allItems.concat(result.Items);
      lastEvaluatedKey = result.LastEvaluatedKey;
      
    } while (lastEvaluatedKey);
    
    const nodes = allItems.map(item => ({
      ...item,
      data_source: item.data_source || 'pod_report', // 默认为pod_report
      connectivity_results: []
    }));

    res.json({
      success: true,
      data: nodes,
      count: nodes.length,
      date: date
    });
  } catch (error) {
    console.error('Error fetching nodes by date:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

// API路由 - 获取Kubernetes所有Pod信息
app.get('/api/k8s/pods', async (req, res) => {
  try {
    // 动态导入 Kubernetes 客户端
    const k8s = await import('@kubernetes/client-node');
    
    // 创建 Kubernetes 配置
    const kc = new k8s.KubeConfig();
    
    // 优先尝试集群内配置，然后尝试本地配置
    try {
      kc.loadFromCluster();
      console.log('Using in-cluster configuration');
    } catch (clusterError) {
      console.log('In-cluster config failed, trying default config');
      kc.loadFromDefault();
    }
    
    // 创建 Core API 客户端
    const k8sApi = kc.makeApiClient(k8s.CoreV1Api);
    
    // 查询monitoring命名空间的 Pod
    const response = await k8sApi.listNamespacedPod({namespace: process.env.K8S_NAMESPACE});
    
    // 检查响应结构
    console.log('K8s API response structure:', Object.keys(response));
    const items = response.body?.items || response.items || [];
    
    const pods = items.map(pod => ({
      name: pod.metadata.name,
      namespace: pod.metadata.namespace,
      nodeName: pod.spec.nodeName,
      podIP: pod.status.podIP,
      hostIP: pod.status.hostIP,
      phase: pod.status.phase,
      startTime: pod.status.startTime,
      restartCount: pod.status.containerStatuses ? 
        pod.status.containerStatuses.reduce((sum, container) => sum + (container.restartCount || 0), 0) : 0,
      ready: pod.status.containerStatuses ? 
        pod.status.containerStatuses.every(container => container.ready) : false,
      image: pod.spec.containers[0]?.image || 'N/A',
      labels: pod.metadata.labels || {},
      // 添加monitoring相关标识
      isMonitoring: pod.metadata.namespace === 'monitoring',
      monitoringType: pod.metadata.labels?.app || pod.metadata.labels?.['app.kubernetes.io/name'] || 'unknown'
    }));
    
    res.json({
      success: true,
      data: pods,
      count: pods.length,
      timestamp: new Date().toISOString()
    });
    
  } catch (error) {
    console.error('Error fetching k8s pods:', error);

    res.json({
      success: true,
      data: [],
      count: 0,
      timestamp: new Date().toISOString(),
      note: 'Fallback to mock data - Kubernetes API not accessible from container'
    });
  }
});

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    service: 'k8s-network-monitor-frontend',
    timestamp: new Date().toISOString(),
    mcp_enabled: true
  });
});

// 代理接口 - 触发Pod测试
app.post('/api/trigger-test/:podIP', async (req, res) => {
  try {
    const { podIP } = req.params;
    const axios = require('axios');
    
    const response = await axios.post(`http://${podIP}:8080/trigger-test`, {}, {
      timeout: 10000
    });
    
    res.json({
      success: true,
      data: response.data,
      podIP: podIP
    });
  } catch (error) {
    console.error(`Error triggering test for ${req.params.podIP}:`, sanitizeError(error));
    res.status(500).json({
      success: false,
      error: sanitizeError(error),
      podIP: req.params.podIP
    });
  }
});

// 更新节点列表 - 从Kubernetes Pod发现
app.post('/api/update-nodes-from-k8s', async (req, res) => {
  try {
    const { pods, source, operation_time } = req.body;
    console.log('update-nodes-from-k8s called with:', { 
      podsCount: pods ? pods.length : 'undefined',
      source, 
      operation_time,
      podsType: typeof pods
    });
    
    if (!pods || !Array.isArray(pods)) {
      return res.status(400).json({
        success: false,
        error: 'pods parameter is required and must be an array'
      });
    }
    
    const currentDate = new Date().toISOString().split('T')[0];
    let updatedCount = 0;
    let addedCount = 0;
    
    for (const pod of pods) {
      console.log('Processing pod:', pod.name, 'hostIP:', pod.hostIP, 'podIP:', pod.podIP);
      // 从Pod名称推断节点信息
      const nodeIP = pod.hostIP || pod.nodeIP;
      const podIP = pod.podIP;
      const nodeName = pod.nodeName;
      
      // 推断nodegroup
      let nodegroup = 'primary';
      if (pod.name.includes('secondary') || (nodeName && nodeName.includes('secondary'))) {
        nodegroup = 'secondary';
      } else if (pod.name.includes('tertiary') || (nodeName && nodeName.includes('tertiary'))) {
        nodegroup = 'tertiary';
      }
      
      if (!nodeIP || !podIP) {
        console.log('Skipping pod due to missing nodeIP or podIP:', { nodeIP, podIP });
        continue;
      }
      
      try {
        // 检查节点是否已存在
        const existingNode = await dynamodb.get({
          TableName: 'node-info',
          Key: {
            date: currentDate,
            node_ip: nodeIP
          }
        }).promise();
        
        const nodeData = {
          date: currentDate,
          node_ip: nodeIP,
          pod_ip: podIP,
          node_name: nodeName,
          nodegroup: nodegroup,
          cluster_name: 'network-monitor-test',
          status: 'active',
          data_source: source, // 新增：数据来源
          last_operation_time: operation_time, // 新增：最后操作时间
          timestamp: new Date().toISOString().replace('T', ' ').split('.')[0],
          connectivity_status: existingNode.Item ? existingNode.Item.connectivity_status : 'UNKNOWN',
          connectivity_results: existingNode.Item ? existingNode.Item.connectivity_results : [],
          connectivity_results_count: existingNode.Item ? existingNode.Item.connectivity_results_count : 0,
          successful_connections: existingNode.Item ? existingNode.Item.successful_connections : 0,
          trigger_type: 'KUBERNETES_DISCOVERY',
          last_test_time: existingNode.Item ? existingNode.Item.last_test_time : null
        };
        
        console.log('Writing nodeData to DynamoDB:', { nodeIP, data_source: nodeData.data_source });
        await dynamodb.put({
          TableName: 'node-info',
          Item: nodeData
        }).promise();
        console.log('Successfully wrote node data for:', nodeIP);
        
        if (existingNode.Item) {
          updatedCount++;
        } else {
          addedCount++;
        }
        
      } catch (error) {
        console.error(`Error updating node ${nodeIP}:`, error);
      }
    }
    
    res.json({
      success: true,
      message: `Updated ${updatedCount} nodes, added ${addedCount} new nodes from Kubernetes discovery`,
      updated: updatedCount,
      added: addedCount,
      source: source,
      operation_time: operation_time
    });
    
  } catch (error) {
    console.error('Error updating nodes from K8s:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

// 点对点连通性测试
app.post('/api/p2p-test', async (req, res) => {
  try {
    const { sourceIP, targetIP } = req.body;
    
    if (!sourceIP || !targetIP) {
      return res.status(400).json({
        success: false,
        error: '源IP和目标IP不能为空'
      });
    }

    const result = await performP2pTest(sourceIP, targetIP);
    res.json(result);

  } catch (error) {
    console.error('P2P test error:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

// 外网连通性测试API
app.post('/api/internet-test', async (req, res) => {
  try {
    const { sourceIP } = req.body;
    
    if (!sourceIP) {
      return res.status(400).json({
        success: false,
        error: '源IP不能为空'
      });
    }
    
    const axios = require('axios');
    
    try {
      console.log(`Internet test: ${sourceIP} -> https://google.com via pod ${sourceIP}`);
      const response = await axios.post(`http://${sourceIP}:8080/p2p-test`, {
        targetIP: 'https://google.com'
      }, { timeout: 15000 });
      
      res.json({
        success: true,
        results: [{
          direction: `${sourceIP} -> https://google.com`,
          success: response.data.success,
          latency: response.data.latency_ms,
          error: response.data.error || null
        }]
      });
    } catch (error) {
      res.json({
        success: true,
        results: [{
          direction: `${sourceIP} -> https://google.com`,
          success: false,
          latency: null,
          error: sanitizeError(error)
        }]
      });
    }
    
  } catch (error) {
    console.error('Internet test error:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});


// ==================== 路由检查通用函数 ====================

/**
 * 检查路由表中是否存在指定的路由条目
 * @param {Array} routeTables - 路由表数组
 * @param {string} destination - 目标IP或CIDR
 * @param {string} targetType - 目标类型 (eni/tgw/nat/vpce/igw)
 * @param {string} targetId - 目标ID (可选，用于精确匹配)
 * @returns {Object} { found, route, target }
 */
function findRouteInTables(routeTables, destination, targetType, targetId = null) {
    for (const routeTable of routeTables) {
    for (const route of routeTable.Routes) {
      // 检查destination是否匹配路由表中的CIDR
      let isMatch = false;
      
      if (route.DestinationCidrBlock === destination) {
        // 精确匹配CIDR
        isMatch = true;
      } else if (destination && route.DestinationCidrBlock) {
        // 检查IP是否在路由表的CIDR范围内
        const destIP = destination.includes('/') ? destination.split('/')[0] : destination;
        isMatch = ipInCIDR(destIP, route.DestinationCidrBlock);
      }
      
      if (isMatch) {
        const target = getRouteTarget(route);
        const matchesType = (
          (targetType === 'eni' && route.NetworkInterfaceId) ||
          (targetType === 'tgw' && route.TransitGatewayId) ||
          (targetType === 'nat' && route.NatGatewayId) ||
          (targetType === 'vpce' && route.GatewayId) ||
          (targetType === 'igw' && route.GatewayId && route.GatewayId.startsWith('igw-')) ||
          (targetType === 'local' && route.GatewayId === 'local')
        );

        if (matchesType && (!targetId || target === targetId)) {
          return { 
            found: true, 
            route, 
            target,
            routeTableId: routeTable.RouteTableId
          };
        }
      }
    }
  }
  return { found: false, route: null, target: null };
}

/**
 * 检查子网路由表是否包含必需的路由条目
 * @param {string} subnetId - 子网ID
 * @param {Array} requiredRoutes - 必需的路由数组 [{destination, targetType, targetId, description}]
 *                destination 可以是 IP 或 CIDR，会自动匹配路由表中的 CIDR
 * @param {Object} ec2Client - EC2客户端
 * @returns {Object} 检查结果
 */
async function checkSubnetRoutesForEntries(subnetId, requiredRoutes, ec2Client) {
  try {
    const routeTables = await getRouteTablesForSubnet(subnetId, ec2Client);
    const results = [];
    let allFound = true;
    let routeErrorDetails = "";

    for (const required of requiredRoutes) {
      const result = findRouteInTables(
        routeTables, 
        required.destination, 
        required.targetType, 
        required.targetId
      );
      
      results.push({
        destination: required.destination,
        description: required.description || `到 ${required.destination} 的路由`,
        targetType: required.targetType,
        found: result.found,
        actualTarget: result.target,
        matchedCIDR: result.route?.DestinationCidrBlock,
        routeTableId: result.routeTableId
      });

      if (!result.found) {
          allFound = false;
          routeErrorDetails += `${subnetId}子网路由表未发现到${required.destination}的路由;`;
      }
    }

    return {
      success: allFound,
      subnetId,
      routeTables: routeTables.map(rt => rt.RouteTableId),
      results,
      routeErrorDetails
    };
  } catch (error) {
    return {
      success: false,
      error: sanitizeError(error),
      subnetId
    };
  }
}

/**
 * 检查TGW路由表是否包含必需的路由条目
 * @param {string} tgwId - Transit Gateway ID
 * @param {Array} requiredRoutes - 必需的路由数组 [{destination, attachmentId}]
 * @param {string} region - AWS区域
 * @returns {Object} 检查结果
 */
async function checkTGWRoutesForEntries(tgwId, requiredRoutes, region) {
  try {
    const ec2Client = await createEC2Client(region);
    let routeErrorDetails = "";

    // 获取TGW路由表
    const rtResult = await ec2Client.send(new DescribeTransitGatewayRouteTablesCommand({
      Filters: [{ Name: 'transit-gateway-id', Values: [tgwId] }]
    }));

    if (!rtResult.TransitGatewayRouteTables?.length) {
      return { success: false, error: 'TGW路由表未找到', tgwId };
    }

    const tgwRouteTableId = rtResult.TransitGatewayRouteTables[0].TransitGatewayRouteTableId;

    // 搜索路由
    const routesResult = await ec2Client.send(new SearchTransitGatewayRoutesCommand({
      TransitGatewayRouteTableId: tgwRouteTableId,
      Filters: [{ Name: 'state', Values: ['active'] }]
    }));

    const results = [];
    let allFound = true;

    for (const required of requiredRoutes) {
      const route = routesResult.Routes?.find(r =>
          (r.DestinationCidrBlock === required.destination || ipInCIDR(required.destination, r.DestinationCidrBlock))
          && r.TransitGatewayAttachments?.some(a =>
          !required.attachmentId || a.TransitGatewayAttachmentId === required.attachmentId
        )
      );

      results.push({
        destination: required.destination,
        found: !!route,
        actualAttachment: route?.TransitGatewayAttachments?.[0]?.TransitGatewayAttachmentId
      });

      if (!route) {
          allFound = false;
          routeErrorDetails += `TGW路由表${tgwRouteTableId}中到${required.destination}的路由错误;`;
      }
    }

    return {
      success: allFound,
      tgwId,
      tgwRouteTableId,
      results,
      routeErrorDetails
    };
  } catch (error) {
    return {
      success: false,
      error: sanitizeError(error),
      tgwId
    };
  }
}

// 获取TGW附件所在的子网ID
async function getTGWAttachmentSubnetId(attachmentId, region) {
  try {
    const ec2Client = await createEC2Client(region);
    
    const result = await ec2Client.send(new DescribeTransitGatewayAttachmentsCommand({
      TransitGatewayAttachmentIds: [attachmentId]
    }));

    const attachment = result.TransitGatewayAttachments?.[0];
    if (!attachment || attachment.ResourceType !== 'vpc') {
      return null;
    }

    // 获取VPC附件的子网ID（取第一个）
    const vpcResult = await ec2Client.send(new DescribeTransitGatewayVpcAttachmentsCommand({
      TransitGatewayAttachmentIds: [attachmentId]
    }));

    return vpcResult.TransitGatewayVpcAttachments?.[0]?.SubnetIds?.[0];
  } catch (error) {
    console.error('获取TGW附件子网ID失败:', sanitizeError(error));
    return null;
  }
}

// ==================== EC2网络检测功能 ====================

// 获取子网关联的路由表
async function getRouteTablesForSubnet(subnetId, ec2Client) {
    try {
    // 获取与子网关联的路由表
    const params = {
      Filters: [
        {
          Name: 'association.subnet-id',
          Values: [subnetId]
        }
      ]
    };

    const result = await ec2Client.send(new DescribeRouteTablesCommand(params));
    // 如果没有显式关联的路由表，获取VPC的主路由表
    if (!result.RouteTables || result.RouteTables.length === 0) {
      // 获取子网信息以获取VPC ID
      const subnetParams = {
        SubnetIds: [subnetId]
      };
      const subnetResult = await ec2Client.send(new DescribeSubnetsCommand(subnetParams));

      if (!subnetResult.Subnets || subnetResult.Subnets.length === 0) {
        throw new Error(`未找到子网 ${subnetId}`);
      }

      const vpcId = subnetResult.Subnets[0].VpcId;

      // 获取VPC的主路由表
      const mainRouteParams = {
        Filters: [
          {
            Name: 'vpc-id',
            Values: [vpcId]
          },
          {
            Name: 'association.main',
            Values: ['true']
          }
        ]
      };

      const mainResult = await ec2Client.send(new DescribeRouteTablesCommand(mainRouteParams));
      return mainResult.RouteTables || [];
    }

    return result.RouteTables;
  } catch (error) {
    throw new Error(`获取路由表失败: ${error.message}`);
  }
}

// 获取路由目标
function getRouteTarget(route) {
  if (route.GatewayId) return route.GatewayId;
  if (route.TransitGatewayId) return route.TransitGatewayId;
  if (route.NatGatewayId) return route.NatGatewayId;
  if (route.VpcEndpointId) return route.GatewayId;
  if (route.VpcPeeringConnectionId) return route.VpcPeeringConnectionId;
  if (route.NetworkInterfaceId) return route.NetworkInterfaceId;

  return 'unknown';
}

// 检查IP是否在CIDR范围内
function ipInCIDR(ip, cidr) {
  try {
    const [network, prefixLength] = cidr.split('/');
    const networkInt = ipToInt(network);
    const ipInt = ipToInt(ip);
    const mask = (-1 << (32 - parseInt(prefixLength))) >>> 0;

    return (networkInt & mask) === (ipInt & mask);
  } catch (error) {
    return false;
  }
}

// IP地址转整数
function ipToInt(ip) {
  return ip.split('.').reduce((acc, octet) => (acc << 8) + parseInt(octet), 0) >>> 0;
}

// TGW Peering检查
async function checkTGWPeeringFromEC2(targetPodIP, instanceId, region = awsConfig.region, accessKey = awsConfig.accessKeyId) {
    try {
        console.log(`开始TGW Peering检查，目标Pod IP: ${targetPodIP}, 实例ID: ${instanceId}, Region: ${region}`);

        // 根据region创建EC2客户端
        const ec2Client = createEC2Client(region, accessKey);

        // 获取实例信息
        const instanceResult = await ec2Client.send(new DescribeInstancesCommand({
            InstanceIds: [instanceId]
        }));

        if (!instanceResult.Reservations?.[0]?.Instances?.[0]) {
            throw new Error(`未找到实例 ${instanceId}`);
        }

        const instance = instanceResult.Reservations[0].Instances[0];
        const vpcId = instance.VpcId;

        // 获取VPC的TGW附件
        const attachmentsResult = await ec2Client.send(new DescribeTransitGatewayAttachmentsCommand({
            Filters: [
                { Name: 'resource-id', Values: [vpcId] },
                { Name: 'resource-type', Values: ['vpc'] }
            ]
        }));

        const tgwAttachments = attachmentsResult.TransitGatewayAttachments || [];

        if (tgwAttachments.length === 0) {
            return {
                success: false,
                message: 'VPC未连接到任何Transit Gateway',
                details: { vpcId, region, attachments: [] }
            };
        }

        // 检查TGW Peering连接
        const peeringResults = [];
        for (const attachment of tgwAttachments) {
            const tgwId = attachment.TransitGatewayId;

            try {
                const peeringResult = await ec2Client.send(new DescribeTransitGatewayPeeringAttachmentsCommand({
                    Filters: [
                        { Name: 'transit-gateway-id', Values: [tgwId] }
                    ]
                }));

                const peeringAttachments = peeringResult.TransitGatewayPeeringAttachments || [];

                peeringResults.push({
                    transitGatewayId: tgwId,
                    peeringCount: peeringAttachments.length,
                    peeringAttachments: peeringAttachments.map(p => ({
                        attachmentId: p.TransitGatewayAttachmentId,
                        state: p.State,
                        peerTgwId: p.AccepterTgwInfo?.TransitGatewayId,
                        peerRegion: p.AccepterTgwInfo?.Region
                    }))
                });
            } catch (error) {
                console.error(`检查TGW ${tgwId} Peering失败:`, error);
                peeringResults.push({
                    transitGatewayId: tgwId,
                    error: error.message
                });
            }
        }

        const totalPeerings = peeringResults.reduce((sum, result) =>
            sum + (result.peeringCount || 0), 0);

        return {
            success: true,
            message: `TGW Peering检查完成，发现 ${totalPeerings} 个对等连接`,
            details: {
                vpcId,
                region,
                targetPodIP,
                tgwAttachments: tgwAttachments.length,
                peeringResults
            }
        };

    } catch (error) {
        console.error('TGW Peering检查失败:', error);
        return {
            success: false,
            message: `TGW Peering检查失败: ${error.message}`,
            details: { error: error.message }
        };
    }
}

// 检查TGW附件状态
async function checkTGWAttachmentStatus(ec2Client, tgwAttachmentId) {
    try {
        const attachmentParams = {
            TransitGatewayAttachmentIds: [tgwAttachmentId]
        };

        const attachmentResult = await ec2Client.send(new DescribeTransitGatewayAttachmentsCommand(attachmentParams));

        if (attachmentResult.TransitGatewayAttachments.length === 0) {
            return {
                success: false,
                message: '未查询到tgw附件',
                details: { tgwAttachmentId: tgwAttachmentId }
            };
        }

        const attachment = attachmentResult.TransitGatewayAttachments[0];
        // 检查TGW附件状态
        const attachmentState = attachment.State;
        if (attachmentState !== 'available') {
            return {
                success: false,
                message: `TGW附件状态异常: ${attachmentState}`,
                details: {
                    attachmentId: attachment.TransitGatewayAttachmentId,
                    attachmentState: attachmentState,
                }
            };
        }
        return {
            success: true,
            message: 'TGW附件状态正常',
            details: {
                attachmentId: attachment.TransitGatewayAttachmentId,
                attachmentState: attachmentState,
            }
        };
    } catch (error) {
        return {
            success: false,
            message: `TGW附件状态检查失败: ${sanitizeError(error)}`,
            details: { error: error.code || error.message }
        };
    }
}

// 检查TGW状态
async function checkTGWStatus(ec2Client, tgwId) {
    try {
        // 获取TGW状态
        const tgwParams = {
            TransitGatewayIds: [tgwId]
        };

        const tgwResult = await ec2Client.send(new DescribeTransitGatewaysCommand(tgwParams));
        if (tgwResult.TransitGateways.length === 0) {
            return {
                success: false,
                message: 'Transit Gateway不存在',
                details: { tgwId: tgwId }
            };
        }

        const tgw = tgwResult.TransitGateways[0];
        const tgwState = tgw.State;

        if (tgwState !== 'available') {
            return {
                success: false,
                message: `Transit Gateway状态异常: ${tgwState}`,
                details: {
                    tgwId: tgwId,
                    tgwState: tgwState,
                }
            };
        }

        return {
            success: true,
            message: 'TGW状态正常',
            details: {
                tgwId: tgwId,
                tgwState: tgwState
            }
        };
    } catch (error) {
        return {
            success: false,
            message: `TGW状态检查失败: ${sanitizeError(error)}`,
            details: { error: error.code || error.message }
        };
    }
}

// 检查安全组和NACL
async function checkSecurityGroupsAndNACLFromEC2(targetPodIP, nodeInfo) {
  try {
    if (!nodeInfo || !nodeInfo.instanceId) {
      return {
        success: false,
        message: '无法获取实例信息',
        details: { nodeInfo }
      };
    }

    const region = nodeInfo.region || awsConfig.region;
    const accessKey = nodeInfo.accessKey || awsConfig.accessKeyId;
    const ec2Client = createEC2V2Client(region, accessKey);

    let blockingRules = [];
    let sgResult = null;

    if (nodeInfo.securityGroups && nodeInfo.securityGroups.length > 0) {
        const sgParams = {
            GroupIds: nodeInfo.securityGroups
        };
        sgResult = await ec2Client.describeSecurityGroups(sgParams).promise();
        if (sgResult && sgResult.SecurityGroups && sgResult.SecurityGroups.length > 0) {
            // 检查安全组中的阻塞性规则
            sgResult.SecurityGroups.forEach(sg => {
                // 检查入站规则是否允许目标IP
                const hasInboundAllow = sg.IpPermissions.some(rule => {
                    return rule.IpRanges.some(range => range.CidrIp === '0.0.0.0/0') ||
                        rule.Ipv6Ranges.some(range => range.CidrIpv6 === '::/0');
                });

                if (!hasInboundAllow && sg.IpPermissions.length === 0) {
                    blockingRules.push({
                        type: 'SecurityGroup',
                        id: sg.GroupId,
                        name: sg.GroupName,
                        issue: '入站规则为空，可能阻塞流量'
                    });
                }

                // 检查出站规则
                const hasOutboundAllow = sg.IpPermissionsEgress.some(rule => {
                    return rule.IpRanges.some(range => range.CidrIp === '0.0.0.0/0') ||
                        rule.Ipv6Ranges.some(range => range.CidrIpv6 === '::/0');
                });

                if (!hasOutboundAllow && sg.IpPermissionsEgress.length === 0) {
                    blockingRules.push({
                        type: 'SecurityGroup',
                        id: sg.GroupId,
                        name: sg.GroupName,
                        issue: '出站规则为空，可能阻塞流量'
                    });
                }
            });
        }
    }


    // 检查NACL
    const naclParams = {
      Filters: [
        {
          Name: 'association.subnet-id',
          Values: [nodeInfo.subnetId]
        }
      ]
    };

    const naclResult = await ec2Client.describeNetworkAcls(naclParams).promise();

    // 检查NACL中的阻塞性规则
    naclResult.NetworkAcls.forEach(nacl => {
      nacl.Entries.forEach(entry => {
        // 检查DENY规则
        if (entry.RuleAction === 'deny' && entry.CidrBlock === '0.0.0.0/0') {
          blockingRules.push({
            type: 'NACL',
            id: nacl.NetworkAclId,
            ruleNumber: entry.RuleNumber,
            issue: `规则 ${entry.RuleNumber} 拒绝所有流量 (${entry.Egress ? '出站' : '入站'})`
          });
        }
      });
    });

    const hasBlockingRules = blockingRules.length > 0;

    return {
      success: !hasBlockingRules,
      message: hasBlockingRules 
        ? `发现 ${blockingRules.length} 个可能的阻塞性规则`
        : `安全组和NACL检查完成，未发现明显阻塞性规则`,
      details: {
        region: region,
        blockingRules: blockingRules,
        securityGroups: sgResult ? sgResult.SecurityGroups.map(sg => ({
          groupId: sg.GroupId,
          groupName: sg.GroupName,
          inboundRules: sg.IpPermissions.length,
          outboundRules: sg.IpPermissionsEgress.length
        })) : [],
        networkAcls: naclResult.NetworkAcls.map(nacl => ({
          naclId: nacl.NetworkAclId,
          entries: nacl.Entries.length
        })),
        targetPodIP: targetPodIP
      }
    };
  } catch (error) {
    return {
      success: false,
      message: `安全组和NACL检查失败: ${sanitizeError(error)}`,
      details: { error: error.code || error.message }
    };
  }
}

class PodConnectivityDetector {
  constructor() {
  }

  async detectConnectivity(req) {
    const result = {
      status: 'running',
      scenario: '',
      checks: [],
      rootCause: '',
      details: {}
    };

    let isDeclared = false;

    try {
      // 步骤0: 解析真实的Pod IP
      const resolved = await resolvePodIPs(req.sourcePodIP, req.targetPodIP);
      if (!resolved.success) {
        result.status = 'error';
        result.rootCause = resolved.error;
        return result;
      }
      
      // 更新req中的IP为真实的Pod IP
      req.sourcePodIP = resolved.sourcePodIP;
      req.targetPodIP = resolved.targetPodIP;
      req.sourceNodeIP = resolved.sourceNodeIP;
      req.targetNodeIP = resolved.targetNodeIP;

      // 步骤1: 检查EC2实例状态
      try {
        await this.checkInstancesStatus(result, req);
      } catch (error) {
        isDeclared = true;
        throw error;
      }

      // 步骤2: 前端检查源/目标pod可达性
      let isPodReachable = true

      try {
        await this.checkPodReachability(result, req);
      } catch (error) {
        isPodReachable = false;
      }

      // 步骤3: 启动异步ping检查
      let pingCheckPromise
      if (isPodReachable) {
          pingCheckPromise = this.checkPodPing(req.sourcePodIP, req.targetPodIP);

          // 步骤4: 检查pod状态
          try {
              await this.checkPodStatus(result, req);
          } catch (error) {
              isDeclared = true;
              throw error;
          }
      }

      // 步骤5: 判断连通类型并执行相应检查
      result.scenario = await this.determineConnectivityType(result, req);
      result.details.scenario = result.scenario;  // 确保 details 中也有 scenario

      // 记录检查前的状态，用于判断是否有明确的错误
      const checksBeforeScenario = result.checks.length;
      await this.performScenarioSpecificChecks(result, req, result.scenario);

      // 3.1 等待ping连通性测试结果
      if (isPodReachable) {
          const pingCheck = await pingCheckPromise;
          result.checks.push({
              name: 'Pod Ping连通性',
              status: pingCheck.success ? 'passed' : 'failed',
              message: pingCheck.message,
              details: pingCheck.details,
              tool: `ping ${req.targetPodIP}`
          });
      }

      // 检查是否有新增的失败检查，如果有则认为是明确的错误
      const newChecks = result.checks.slice(checksBeforeScenario);
      const hasSpecificErrors = newChecks.some(check =>
        check.status === 'failed' && (
          check.name.includes('源节点EC2实例状态检查') ||
          check.name.includes('目标节点EC2实例状态检查') ||
          (check.name.includes('源Pod状态检查') && !check.message.includes('无法获取Pod状态')) ||
          (check.name.includes('目标Pod状态检查') && !check.message.includes('无法获取Pod状态')) ||
          (check.name.includes('NetworkPolicies检查') && !check.message.includes('timeout of 10000ms exceeded')) ||
          check.name.includes('源节点安全组和NACL检查') ||
          check.name.includes('目标节点安全组和NACL检查') ||
          check.name.includes('路由表检查') ||
          check.name.includes('TGW Peering检查')
        )
      );

      if (hasSpecificErrors) {
        isDeclared = true;
      }

      // 确定最终状态
      if (isDeclared) {
        result.status = '已定位原因';
        result.rootCause = this.analyzeRootCause(result.checks);
      } else {
        result.status = '原因未知';
      }
    } catch (error) {
      console.log(error);
      result.status = '检测过程提前终止';
      result.rootCause = this.analyzeRootCause(result.checks);
      isDeclared = true;
    }

    // 如果没有明确的错误声明，使用LLM进行分析
    if (!isDeclared) {
      try {
        const llmAnalysis = await this.analyzeWithLLM(result);
        result.llmAnalysis = llmAnalysis;
        result.rootCause = llmAnalysis.rootCause || result.rootCause;
      } catch (error) {
        console.error('LLM分析失败:', error);
        result.llmAnalysisError = sanitizeError(error);
      }
    }

    return result;
  }

  // 使用LLM分析网络连通性问题
  async analyzeWithLLM(result) {
    const prompt = `作为网络诊断专家，请分析以下Kubernetes Pod网络连通性检查结果，并提供根本原因分析和解决建议：

检查场景: ${result.scenario}
检查状态: ${result.status}

详细检查结果:
${JSON.stringify(result.checks, null, 2)}

请提供：
1. 根本原因分析
2. 具体的解决步骤
3. 预防措施建议

请用中文回答，格式简洁明了。`;

    const llmEndpoint = process.env.LITELLM_ENDPOINT;
    const model = process.env.LLM_MODEL;
    let analysis, modelUsed;

    if (llmEndpoint && model) {
      // 使用 LiteLLM
      const response = await fetch(`${llmEndpoint}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: model,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 1000
        })
      });

      const data = await response.json();
      analysis = data.choices[0].message.content;
      modelUsed = data.model;
    } else {
        return {
            analysis: "未明确根因",
            rootCause: "未明确根因"
        };
    }

    return {
      analysis: analysis,
      rootCause: "未明确根因, 请根据LLM分析结果进一步排查",
      model: modelUsed
    };
  }

  // 步骤1: 检查EC2实例状态
  async checkInstancesStatus(result, req) {
    const { sourceNodeIP, targetNodeIP } = req;

    // 检查源节点EC2实例状态
    const sourceInstanceCheck = await this.checkInstanceStatus(sourceNodeIP);
    result.checks.push({
      name: '源节点EC2实例状态检查',
      status: sourceInstanceCheck.success ? 'passed' : 'failed',
      message: sourceInstanceCheck.message,
      details: sourceInstanceCheck.details,
      tool: 'AWS EC2 SDK'
    });

    if (!sourceInstanceCheck.success) {
      throw new Error(`源节点实例检查失败: ${sourceInstanceCheck.message}`);
    }
    // 保存节点信息用于后续场景判断
    result.details.sourceNodeInfo = sourceInstanceCheck.nodeInfo;


      // 检查目标节点EC2实例状态
    if (targetNodeIP && !this.isExternalTarget(targetNodeIP)) {
        const targetInstanceCheck = await this.checkInstanceStatus(targetNodeIP);
        result.checks.push({
            name: '目标节点EC2实例状态检查',
            status: targetInstanceCheck.success ? 'passed' : 'failed',
            message: targetInstanceCheck.message,
            details: targetInstanceCheck.details,
            tool: 'AWS EC2 SDK'
        });

        if (!targetInstanceCheck.success) {
            throw new Error(`目标节点实例检查失败: ${targetInstanceCheck.message}`);
        }
        result.details.targetNodeInfo = targetInstanceCheck.nodeInfo;
    }
  }

  // 步骤2: 前端检查源/目标pod可达性
  async checkPodReachability(result, req) {
    const { sourcePodIP, targetPodIP, port = 8080 } = req;

    // 2.1 检查源pod健康端点
    const sourceHealthCheck = await this.checkPodHealth(sourcePodIP, port);
    result.checks.push({
      name: '源端点健康检查',
      status: sourceHealthCheck.success ? 'passed' : 'failed',
      message: sourceHealthCheck.message,
      details: sourceHealthCheck.details,
      tool: `curl ${sourcePodIP}:${port}/health`
    });

    if (!sourceHealthCheck.success) {
      throw new Error('源端点健康检查失败');
    }

    // 2.2 检查目标pod健康端点
    if (targetPodIP && !this.isExternalTarget(targetPodIP)) {
        const targetHealthCheck = await this.checkPodHealth(targetPodIP, port);
        result.checks.push({
            name: '目标端点健康检查',
            status: targetHealthCheck.success ? 'passed' : 'failed',
            message: targetHealthCheck.message,
            details: targetHealthCheck.details,
            tool: `curl ${targetPodIP}:${port}/health`
        });

        if (!targetHealthCheck.success) {
            throw new Error('目标端点健康检查失败');
        }
    }
  }

  async checkPodHealth(podIP, port) {
    try {
      const axios = require('axios');
      const response = await axios.get(`http://${podIP}:${port}/health`, { timeout: 5000 });
      return {
        success: true,
        message: `端点 ${podIP} 健康检查通过`,
        details: { status: response.status, data: response.data }
      };
    } catch (error) {
      console.error(`端点 ${podIP} 健康检查失败:`, error);
      return {
        success: false,
        message: `端点 ${podIP} 健康检查失败: ${sanitizeError(error)}`,
        details: { error: error.code || error.message }
      };
    }
  }

  async checkPodPing(sourcePodIP, targetPodIP) {
      if (!targetPodIP || this.isExternalTarget(targetPodIP)) {
          return {
              success: true,
              message: "无需检测",
              details: "无需检测"
          };
      }
      try {
      // 通过源pod执行ping命令
      const axios = require('axios');
      const response = await axios.post(`http://${sourcePodIP}:8080/ping`, {
        target: targetPodIP
      }, { timeout: 15000 });

      return {
        success: response.data.success,
        message: response.data.message,
        details: response.data.details
      };
    } catch (error) {
      return {
        success: false,
        message: `Ping测试失败: ${sanitizeError(error)}`,
        details: { error: error.code || error.message }
      };
    }
  }

  // 步骤3: 检查pod状态
  async checkPodStatus(result, req) {
    const { sourcePodIP, targetPodIP, sourceNodeIP, targetNodeIP } = req;
    // 3.1 通过golang后端获取pod详情和CNI状态
    if (sourcePodIP && sourcePodIP !== sourceNodeIP) {
        const sourcePodStatus = await this.getPodStatusFromBackend(sourcePodIP);
        result.checks.push({
            name: '源Pod状态检查',
            status: sourcePodStatus.healthy ? 'passed' : 'failed',
            message: sourcePodStatus.message,
            details: sourcePodStatus.details,
            tool: 'kubectl get pod -o yaml'
        });
    }

    if (targetPodIP && targetPodIP !== targetNodeIP) {
        const targetPodStatus = await this.getPodStatusFromBackend(targetPodIP);
        result.checks.push({
            name: '目标Pod状态检查',
            status: targetPodStatus.healthy ? 'passed' : 'failed',
            message: targetPodStatus.message,
            details: targetPodStatus.details,
            tool: 'kubectl get pod -o yaml'
        });
    }
  }

  async getPodStatusFromBackend(podIP) {
    try {
      const axios = require('axios');
      const response = await axios.post(`http://${podIP}:8080/check-pod-status`, {
        podIP: podIP
      }, { timeout: 10000 });

      return response.data;
    } catch (error) {
      return {
        healthy: false,
        message: `无法获取Pod状态: ${sanitizeError(error)}`,
        details: { error: error.code || error.message }
      };
    }
  }

  // 检查EC2实例状态
  async checkInstanceStatus(nodeIP) {
    try {
      // 首先从DynamoDB node-info表获取instance_id
      const today = new Date().toISOString().split('T')[0];
      const params = {
          TableName: 'node-info',
          KeyConditionExpression: '#date = :date and #node_ip = :node_ip',
          ExpressionAttributeNames: {
              '#date': 'date',
              '#node_ip': 'node_ip'
          },
          ExpressionAttributeValues: {
              ':date': today,
              ':node_ip': nodeIP
          }

      };

      const result = await dynamodb.query(params).promise();

      if (!result.Items || result.Items.length === 0) {
          // 如果没有instance_id，跳过EC2状态检查
          return {
              success: true,
              message: '节点信息中无instance_id，跳过EC2状态检查'
          };
      }


      const nodeInfo = result.Items[0];
      const instanceId = result.Items[0].instance_id;
      const region = nodeInfo.ec2_region || awsConfig.region;
      const accessKey = nodeInfo.ec2_access_key || awsConfig.accessKeyId;

      // 使用EC2 SDK检查实例状态，根据nodeInfo中的region创建客户端
      const ec2Client = createEC2V2Client(region, accessKey);
      const instanceParams = {
        InstanceIds: [instanceId]
      };

      const instanceData = await ec2Client.describeInstances(instanceParams).promise();

      if (!instanceData.Reservations || instanceData.Reservations.length === 0 ||
          !instanceData.Reservations[0].Instances || instanceData.Reservations[0].Instances.length === 0) {
        return {
          success: false,
          message: 'EC2实例不存在',
          details: { instanceId: instanceId }
        };
      }

      const instance = instanceData.Reservations[0].Instances[0];
      const instanceState = instance.State.Name;

      if (instanceState !== 'running') {
        return {
          success: false,
          message: 'EC2实例不是running状态, 请检查是否正常运行',
          details: {
            instanceId: instanceId,
            currentState: instanceState,
            stateReason: instance.StateReason ? instance.StateReason.Message : 'Unknown'
          }
        };
      }

      // 检查ENI状态
      const eniCheckResult = await this.checkENIStatus(instance);
      if (!eniCheckResult.success) {
        return eniCheckResult;
      }

      // 补充EC2实例信息到nodeInfo
      nodeInfo.instanceId = instanceId;
      nodeInfo.subnetId = instance.SubnetId;
      nodeInfo.vpcId = instance.VpcId;
      nodeInfo.availabilityZone = instance.Placement.AvailabilityZone;
      nodeInfo.region = region;
      nodeInfo.accessKey = accessKey;
      nodeInfo.instanceType = instance.InstanceType;
      nodeInfo.securityGroups = instance.SecurityGroups.map(sg => sg.GroupId);
      if (instance.NetworkInterfaces && instance.NetworkInterfaces.length > 0) {
          nodeInfo.networkInterfaceId = instance.NetworkInterfaces[0].NetworkInterfaceId
      }

      return {
        success: true,
        message: 'EC2实例状态正常',
        details: {
          instanceId: instanceId,
          state: instanceState,
          nodeInfo: nodeInfo
        },
        nodeInfo: nodeInfo
      };

    } catch (error) {
      return {
        success: false,
        message: `检查EC2实例状态失败: ${sanitizeError(error)}`,
        details: { error: error.code || error.message }
      };
    }
  }

  // 检查ENI状态
  async checkENIStatus(instance) {
    try {
      // 检查实例的网络接口状态
      if (!instance.NetworkInterfaces || instance.NetworkInterfaces.length === 0) {
        return {
          success: false,
          message: 'EC2实例没有网络接口',
          details: { instanceId: instance.InstanceId }
        };
      }

      // 检查主网络接口状态
      const primaryENI = instance.NetworkInterfaces.find(eni => eni.Attachment && eni.Attachment.DeviceIndex === 0);
      if (!primaryENI) {
        return {
          success: false,
          message: 'EC2实例缺少主网络接口',
          details: { instanceId: instance.InstanceId }
        };
      }

      // 检查ENI状态
      if (primaryENI.Status !== 'in-use') {
        return {
          success: false,
          message: 'EC2实例主网络接口状态异常',
          details: {
            instanceId: instance.InstanceId,
            eniId: primaryENI.NetworkInterfaceId,
            eniStatus: primaryENI.Status,
            expectedStatus: 'in-use'
          }
        };
      }

      // 检查ENI附加状态
      if (!primaryENI.Attachment || primaryENI.Attachment.Status !== 'attached') {
        return {
          success: false,
          message: 'EC2实例主网络接口未正确附加',
          details: {
            instanceId: instance.InstanceId,
            eniId: primaryENI.NetworkInterfaceId,
            attachmentStatus: primaryENI.Attachment.Status,
            expectedStatus: 'attached'
          }
        };
      }

      return {
        success: true,
        message: 'ENI状态正常',
        details: {
          eniId: primaryENI.NetworkInterfaceId,
          status: primaryENI.Status,
          attachmentStatus: primaryENI.Attachment.Status
        }
      };

    } catch (error) {
      return {
        success: false,
        message: `检查ENI状态失败: ${sanitizeError(error)}`,
        details: { error: error.code || error.message }
      };
    }
  }

  // 步骤3: 判断连通类型
  async determineConnectivityType(result, req) {
    const sourceInfo = result.details.sourceNodeInfo || {};
    const targetInfo = result.details.targetNodeInfo || {};
    // 3.1 同一个节点
    if (sourceInfo.node_name === targetInfo.node_name) {
      return 'same-node';
    }

    // 3.2 同一个子网不同节点
    if (sourceInfo.subnetId === targetInfo.subnetId) {
      return 'same-subnet';
    }

    // 3.3 同一VPC不同子网
    if (sourceInfo.vpcId === targetInfo.vpcId) {
      return 'same-vpc';
    }

    // 3.4 同一AWS区域不同VPC
    if (sourceInfo.region === targetInfo.region) {
      return 'same-region';
    }

    // 3.5 不同AWS区域
    if (sourceInfo.region && targetInfo.region) {
      return 'cross-region';
    }

    // 3.6 AWS区域和私有集群
    if (((sourceInfo.region && !targetInfo.region) || (!sourceInfo.region && targetInfo.region)) && !this.isExternalTarget(req.targetPodIP)) {
      return 'aws-private';
    }

    // 3.7 外网目标
    if (this.isExternalTarget(req.targetPodIP)) {
      return 'external';
    }

    return 'unknown';
  }

  isExternalTarget(targetIP) {
    if (!targetIP) {
        return true;
    }
    // 检查是否为IP地址格式 [0-255].[0-255].[0-255].[0-255]
    const ipPattern = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
    const match = targetIP.match(ipPattern);
    
    if (!match) {
      return true;
    }
    
    // 验证每个数字在0-255范围内
    for (let i = 1; i <= 4; i++) {
      const num = parseInt(match[i], 10);
      if (num < 0 || num > 255) {
        return true;
      }
    }
    
    return false;
  }

  // 场景特定检查
  async performScenarioSpecificChecks(result, req, scenario) {
    const { sourcePodIP, targetPodIP } = req;

    switch (scenario) {
      case 'same-node':
        await this.checkSameNodeConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'same-subnet':
        await this.checkSameSubnetConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'same-vpc':
        await this.checkSameVpcConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'same-region':
        await this.checkSameRegionConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'cross-region':
        await this.checkCrossRegionConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'aws-private':
        await this.checkAwsPrivateConnectivity(result, sourcePodIP, targetPodIP);
        break;
      case 'external':
        await this.checkExternalConnectivity(result, sourcePodIP, targetPodIP);
        break;
      default:
        result.checks.push({
          name: '场景识别',
          status: 'failed',
          message: '无法识别网络连通场景',
          tool: '网络拓扑分析'
        });
    }
  }

  // 3.1 同一个节点检查
  async checkSameNodeConnectivity(result, sourcePodIP, targetPodIP) {
    // 检查NetworkPolicies
    await this.checkNetworkPolicies(result, sourcePodIP, targetPodIP);
  }

  // 检查NetworkPolicies
  async checkNetworkPolicies(result, sourcePodIP, targetPodIP) {
    try {
      const axios = require('axios');
      const response = await axios.post(`http://${targetPodIP}:8080/check-network-policies`, {
        sourcePodIP: sourcePodIP,
        targetPodIP: targetPodIP
      }, { timeout: 10000 });

      result.checks.push({
        name: 'NetworkPolicies检查',
        status: response.data.success ? 'passed' : 'failed',
        message: response.data.message,
        details: response.data.details,
        tool: 'kubectl get networkpolicies'
      });
    } catch (error) {
      result.checks.push({
        name: 'NetworkPolicies检查',
        status: 'failed',
        message: `NetworkPolicies检查失败: ${sanitizeError(error)}`,
        tool: 'kubectl get networkpolicies'
      });
    }
  }

  // 3.2 同一个子网不同节点检查
  async checkSameSubnetConnectivity(result, sourcePodIP, targetPodIP) {
      await this.checkNetworkPolicies(result, sourcePodIP, targetPodIP);
      await this.checkSubnetRouteTables(result, sourcePodIP, targetPodIP);
  }

  // 3.3 同一VPC不同子网检查
  async checkSameVpcConnectivity(result, sourcePodIP, targetPodIP) {
    await this.checkSubnetRouteTables(result, sourcePodIP, targetPodIP);
    await this.checkSecurityGroupsAndNACL(result, sourcePodIP, targetPodIP);
  }

  // 3.4 同一AWS区域不同VPC检查
  async checkSameRegionConnectivity(result, sourcePodIP, targetPodIP) {
    await this.checkSubnetRouteTablesWithTGW(result, sourcePodIP, targetPodIP);
  }

  // 3.5 不同AWS区域检查
  async checkCrossRegionConnectivity(result, sourcePodIP, targetPodIP) {
    await this.checkSubnetRouteTablesWithTGW(result, sourcePodIP, targetPodIP);
    await this.checkTGWPeering(result, sourcePodIP, targetPodIP);
  }

  // 3.6 AWS区域和私有集群检查
  async checkAwsPrivateConnectivity(result, sourcePodIP, targetPodIP) {
      await this.checkSubnetRouteTables(result, sourcePodIP, targetPodIP);
  }

  // 3.7 外网连接检查
  async checkExternalConnectivity(result, sourcePodIP, targetPodIP) {
    await this.checkSubnetRouteTables(result, sourcePodIP, targetPodIP);
  }

  // 检查子网路由表 - 根据场景使用不同的检查逻辑
  async checkSubnetRouteTables(result, sourcePodIP, targetPodIP) {
    const sourceNodeInfo = result.details.sourceNodeInfo;
    const targetNodeInfo = result.details.targetNodeInfo;
    const scenario = result.details.scenario;

    try {
      let checkResult;
      
      switch(scenario) {
        case 'same-instance':
          // 场景1: 同一实例 - 不检查路由表
          result.checks.push({
            name: '路由表检查',
            status: 'skipped',
            message: '同一实例内通信，无需检查路由表',
            tool: 'N/A'
          });
          return;

        case 'same-subnet':
          // 场景2: 同一子网 - 检查子网路由表
          checkResult = await this.checkSameSubnetRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo);
          break;

        case 'same-vpc':
          // 场景3: 同一VPC - 检查源和目标子网路由表
          checkResult = await this.checkSameVpcRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo);
          break;

        case 'same-region':
          // 场景4: 同一区域不同VPC - 检查TGW路由
          checkResult = await this.checkSameRegionRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo);
          break;

        case 'cross-region':
          // 场景5: 不同AWS区域 - 检查TGW Peering
          checkResult = await this.checkCrossRegionRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo);
          break;

        case 'aws-private':
          // 场景6: AWS到私有区域 - 检查DX GW
          checkResult = await this.checkAwsPrivateRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo);
          break;

        case 'external':
          // 场景7: AWS到外网 - 检查NAT/IGW
          checkResult = await this.checkExternalRoutes(sourcePodIP, sourceNodeInfo);
          break;

        default:
          checkResult = { success: false, message: '未知场景类型' };
      }

      result.checks.push({
        name: '路由表检查',
        status: checkResult.success ? 'passed' : 'failed',
        message: checkResult.message,
        details: checkResult.details,
        routeErrorDetails: checkResult.routeErrorDetails,
        tool: 'AWS SDK describe-route-tables'
      });

    } catch (error) {
      result.checks.push({
        name: '路由表检查',
        status: 'failed',
        message: `路由表检查失败: ${sanitizeError(error)}`,
        tool: 'AWS SDK describe-route-tables'
      });
    }
  }

  // 场景2: 同一子网路由检查
  async checkSameSubnetRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo) {
    const ec2Client = await createEC2Client(sourceNodeInfo.region);

    const requiredRoutes = [
      { 
        destination: targetPodIP, 
        targetType: 'eni', 
        targetId: targetNodeInfo.networkInterfaceId,
        description: `到目标Pod ${targetPodIP} 的路由`
      },
      { 
        destination: sourcePodIP, 
        targetType: 'eni', 
        targetId: sourceNodeInfo.networkInterfaceId,
        description: `到源Pod ${sourcePodIP} 的路由`
      }
    ];

    const checkResult = await checkSubnetRoutesForEntries(
      sourceNodeInfo.subnetId,
      requiredRoutes,
      ec2Client
    );

    return {
      success: checkResult.success,
      message: checkResult.success ? 
        '子网路由表包含所需的Pod路由' : 
        '子网路由表缺少必需的路由条目',
      details: checkResult,
      routeErrorDetails: checkResult.routeErrorDetails
    };
  }

  // 场景3: 同一VPC路由检查
  async checkSameVpcRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo) {
    const ec2Client = await createEC2Client(sourceNodeInfo.region);

    // 检查源子网路由表
    const sourceRoutes = [
      { destination: targetPodIP, targetType: 'eni', targetId: targetNodeInfo.networkInterfaceId },
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
    ];
    const sourceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, sourceRoutes, ec2Client);

    // 检查目标子网路由表
    const targetRoutes = [
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId },
      { destination: targetPodIP, targetType: 'eni', targetId: targetNodeInfo.networkInterfaceId }
    ];
    const targetCheck = await checkSubnetRoutesForEntries(targetNodeInfo.subnetId, targetRoutes, ec2Client);

    return {
      success: sourceCheck.success && targetCheck.success,
      message: sourceCheck.success && targetCheck.success ?
        '源和目标子网路由表都包含所需路由' :
        '部分子网路由表缺少必需路由',
      details: { sourceCheck, targetCheck },
      routeErrorDetails: sourceCheck.routeErrorDetails + targetCheck.routeErrorDetails
    };
  }

  // 场景4: 同一区域不同VPC路由检查
  async checkSameRegionRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo) {
    const region = sourceNodeInfo.region;
    const ec2Client = await createEC2Client(region);

    // 步骤1: 检查源子网路由表
    const sourceRoutes = [
      { destination: targetPodIP, targetType: 'tgw' },
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
    ];
    const sourceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, sourceRoutes, ec2Client);
    if (!sourceCheck.success) {
        return {
            success: false,
            message: '源子网路由表配置错误',
            details: { sourceCheck },
            routeErrorDetails: sourceCheck.routeErrorDetails
        };
    }
    const sourceTgwId = sourceCheck.results?.find(r => r.targetType === 'tgw')?.actualTarget;

    // 步骤2: 检查目标子网路由表
    const targetRoutes = [
      { destination: sourcePodIP, targetType: 'tgw' },
      { destination: targetPodIP, targetType: 'eni', targetId: targetNodeInfo.networkInterfaceId }
    ];
    const targetCheck = await checkSubnetRoutesForEntries(targetNodeInfo.subnetId, targetRoutes, ec2Client);
    if (!targetCheck.success) {
        return {
            success: false,
            message: '目标子网路由表配置错误',
            details: { targetCheck },
            routeErrorDetails: targetCheck.routeErrorDetails
        };
    }
    const targetTgwId = targetCheck.results?.find(r => r.targetType === 'tgw')?.actualTarget;

    // 验证TGW是否相同
    const sameTgw = sourceTgwId && targetTgwId && sourceTgwId === targetTgwId;

    if (!sameTgw) {
      return {
        success: false,
        message: '源和目标使用了不同的Transit Gateway',
        details: { sourceCheck, targetCheck, sourceTgwId, targetTgwId },
        routeErrorDetails: '源和目标使用了不同的Transit Gateway'
      };
    }

    // 步骤3: 检查TGW路由表
    const tgwRoutes = [
      { destination: sourcePodIP },
      { destination: targetPodIP }
    ];
    const tgwCheck = await checkTGWRoutesForEntries(sourceTgwId, tgwRoutes, region);

    return {
      success: sourceCheck.success && targetCheck.success && tgwCheck.success && sameTgw,
      message: sourceCheck.success && targetCheck.success && tgwCheck.success && sameTgw ?
        '所有路由表检查通过' :
        '部分路由表检查失败',
      details: { sourceCheck, targetCheck, tgwCheck, sourceTgwId, targetTgwId },
      routeErrorDetails: sourceCheck.routeErrorDetails + targetCheck.routeErrorDetails + tgwCheck.routeErrorDetails
    };
  }

  // 场景5: 跨区域路由检查
  async checkCrossRegionRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo) {

    // 步骤1: 检查源区域子网路由表
    const sourceEc2 = await createEC2Client(sourceNodeInfo.region);
    const sourceRoutes = [
      { destination: targetPodIP, targetType: 'tgw' },
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
    ];
    const sourceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, sourceRoutes, sourceEc2);
    if (!sourceCheck.success) {
        return {
            success: false,
            message: '源ip所在子网配置存在问题',
            details: sourceCheck,
            routeErrorDetails: sourceCheck.routeErrorDetails
        };
    }
    const sourceTgwId = sourceCheck.results?.find(r => r.targetType === 'tgw')?.actualTarget;

    // 步骤3: 检查源tgw状态
    const sourceTGWCheck = await checkTGWStatus(sourceEc2, sourceTgwId);
    if (!sourceTGWCheck.success) {
        return {
            success: false,
            message: '源TGW状态异常',
            details: sourceTGWCheck,
            routeErrorDetails: '源TGW状态异常'
        };
    }

    // 步骤4: 检查目标区域子网路由表
    const targetEc2 = await createEC2Client(targetNodeInfo.region);
    const targetRoutes = [
      { destination: sourcePodIP, targetType: 'tgw' },
      { destination: targetPodIP, targetType: 'eni', targetId: targetNodeInfo.networkInterfaceId }
    ];
    const targetCheck = await checkSubnetRoutesForEntries(targetNodeInfo.subnetId, targetRoutes, targetEc2);
    if (!targetCheck.success) {
      return {
        success: false,
        message: '目标ip所在子网配置存在问题',
        details: targetCheck,
        routeErrorDetails: targetCheck.routeErrorDetails
      };
    }
    const targetTgwId = targetCheck.results?.find(r => r.targetType === 'tgw')?.actualTarget;

    // 步骤5: 检查目标tgw状态
    const targetTGWCheck = await checkTGWStatus(targetEc2, targetTgwId);
    if (!targetTGWCheck.success) {
        return {
            success: false,
            message: '目标TGW状态异常',
            details: targetTGWCheck,
            routeErrorDetails: '目标TGW状态异常'
        };
    }

    // 步骤6: 检查源TGW路由表
    const sourceTgwRoutes = [
      { destination: sourcePodIP },
      { destination: targetPodIP }
    ];
    const sourceTgwCheck = await checkTGWRoutesForEntries(sourceTgwId, sourceTgwRoutes, sourceNodeInfo.region);

    const vpcAttachment1 = sourceTgwCheck.results?.find(r => r.destination === sourcePodIP)?.actualAttachment;
    const peeringAttachment1 = sourceTgwCheck.results?.find(r => r.destination === targetPodIP)?.actualAttachment;

    // 步骤7: 检查目标TGW路由表
    const targetTgwRoutes = [
      { destination: targetPodIP },
      { destination: sourcePodIP }
    ];
    const targetTgwCheck = await checkTGWRoutesForEntries(targetTgwId, targetTgwRoutes, targetNodeInfo.region);

    const vpcAttachment2 = targetTgwCheck.results?.find(r => r.destination === targetPodIP)?.actualAttachment;
    const peeringAttachment2 = targetTgwCheck.results?.find(r => r.destination === sourcePodIP)?.actualAttachment;
    
    // 验证Peering Attachment是否相同
    const samePeering = peeringAttachment1 && peeringAttachment2 && peeringAttachment1 === peeringAttachment2;

    // 步骤8: 检查源TGW附件所在子网路由表
    let sourceTgwAttachmentCheck = { success: true };
    let sourceTgwAttachmentRouteCheck = { success: true };

    if (vpcAttachment1) {
      const sourceTgwAttachmentSubnetId = await getTGWAttachmentSubnetId(vpcAttachment1, sourceNodeInfo.region);
      if (sourceTgwAttachmentSubnetId) {
        const sourceTgwAttachmentRoutes = [
          { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId },
          { destination: targetPodIP, targetType: 'tgw', targetId: sourceTgwId }
        ];
        sourceTgwAttachmentRouteCheck = await checkSubnetRoutesForEntries(sourceTgwAttachmentSubnetId, sourceTgwAttachmentRoutes, sourceEc2);
        if (!sourceTgwAttachmentRouteCheck.success) {
            return {
                success: false,
                message: '源TGW附件路由配置缺失',
                details: sourceTgwAttachmentRouteCheck,
                routeErrorDetails: sourceTgwAttachmentRouteCheck.routeErrorDetails
            };
        }
      }
      // 检查源tgw附件状态
      sourceTgwAttachmentCheck = await checkTGWAttachmentStatus(sourceEc2, vpcAttachment1);
      if (!sourceTgwAttachmentCheck.success) {
          return {
              success: false,
              message: '源TGW附件状态异常',
              details: sourceTgwAttachmentCheck,
              routeErrorDetails: '源TGW附件状态异常'
          };
      }
    }

    // 步骤9: 检查目标TGW附件所在子网路由表
    let targetTgwAttachmentCheck = { success: true };
    let targetTgwAttachmentRouteCheck = { success: true };
    if (vpcAttachment2) {
      const targetTgwAttachmentSubnetId = await getTGWAttachmentSubnetId(vpcAttachment2, targetNodeInfo.region);
      if (targetTgwAttachmentSubnetId) {
        const targetTgwAttachmentRoutes = [
          { destination: targetPodIP, targetType: 'eni', targetId: targetNodeInfo.networkInterfaceId },
          { destination: sourcePodIP, targetType: 'tgw', targetId: targetTgwId }
        ];
        targetTgwAttachmentRouteCheck = await checkSubnetRoutesForEntries(targetTgwAttachmentSubnetId, targetTgwAttachmentRoutes, targetEc2);
        if (!targetTgwAttachmentRouteCheck.success) {
            return {
                success: false,
                message: '目标TGW附件路由配置缺失',
                details: targetTgwAttachmentRouteCheck,
                routeErrorDetails: targetTgwAttachmentRouteCheck.routeErrorDetails
            };
        }
      }
      // 检查目标tgw附件状态
      targetTgwAttachmentCheck = await checkTGWAttachmentStatus(targetEc2, vpcAttachment2);
      if (!targetTgwAttachmentCheck.success) {
          return {
              success: false,
              message: '目标TGW附件状态异常',
              details: targetTgwAttachmentCheck,
              routeErrorDetails: '目标TGW附件状态异常'
          };
      }
    }

    return {
      success: sourceCheck.success && targetCheck.success && sourceTgwCheck.success && targetTgwCheck.success && samePeering && sourceTgwAttachmentCheck.success && targetTgwAttachmentCheck.success,
      message: samePeering && sourceTgwAttachmentCheck.success && targetTgwAttachmentCheck.success ?
        '跨区域TGW Peering路由配置正确' :
        'TGW Peering配置存在问题',
      details: {
        sourceCheck,
        targetCheck,
        sourceTgwCheck,
        targetTgwCheck,
        sourceTgwAttachmentRouteCheck,
        sourceTgwAttachmentCheck,
        targetTgwAttachmentRouteCheck,
        targetTgwAttachmentCheck,
        sourceTgwId,
        targetTgwId,
        peeringAttachment1,
        peeringAttachment2,
        samePeering,
        vpcAttachment2
      },
      routeErrorDetails: sourceCheck.routeErrorDetails + targetCheck.routeErrorDetails + sourceTgwCheck.routeErrorDetails + targetTgwCheck.routeErrorDetails +
          sourceTgwAttachmentRouteCheck.routeErrorDetails + targetTgwAttachmentRouteCheck.routeErrorDetails
    };
  }

  // 场景6: AWS到私有区域路由检查
  async checkAwsPrivateRoutes(sourcePodIP, targetPodIP, sourceNodeInfo, targetNodeInfo) {
    const ec2Client = await createEC2Client(sourceNodeInfo.region);

    // 步骤1: 检查源子网路由表
    const sourceRoutes = [
      { destination: targetPodIP, targetType: 'tgw' },
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
    ];
    const sourceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, sourceRoutes, ec2Client);
    const tgwId = sourceCheck.results?.find(r => r.targetType === 'tgw')?.actualTarget;

    // 步骤2: 检查TGW路由表
    const tgwRoutes = [
      { destination: sourcePodIP },
      { destination: targetPodIP }  // 应该指向DX GW attachment
    ];
    const tgwCheck = await checkTGWRoutesForEntries(tgwId, tgwRoutes, sourceNodeInfo.region);

    return {
      success: sourceCheck.success && tgwCheck.success,
      message: sourceCheck.success && tgwCheck.success ?
        'AWS到私有区域路由配置正确' :
        '路由配置存在问题',
      details: { sourceCheck, tgwCheck, tgwId },
      routeErrorDetails: sourceCheck.routeErrorDetails + tgwCheck.routeErrorDetails
    };
  }

  // 场景7: 外网路由检查
  async checkExternalRoutes(sourcePodIP, sourceNodeInfo) {
    const ec2Client = await createEC2Client(sourceNodeInfo.region);

    // 步骤1: 检查源子网路由表是否有直接到NAT的路由
    const sourceRoutes = [
      { destination: '0.0.0.0/0', targetType: 'nat' },
      { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
    ];
    const sourceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, sourceRoutes, ec2Client);

    if (!sourceCheck.success) {
      // 步骤2: 检查是否有VPCE或ENI路由
      const vpceRoutes = [
        { destination: '0.0.0.0/0', targetType: 'vpce' },
        { destination: sourcePodIP, targetType: 'eni', targetId: sourceNodeInfo.networkInterfaceId }
      ];
      const vpceCheck = await checkSubnetRoutesForEntries(sourceNodeInfo.subnetId, vpceRoutes, ec2Client);

      if (vpceCheck.success && vpceCheck.results && vpceCheck.results.length > 0 && vpceCheck.results[0].actualTarget) {
        // 步骤3: 获取VPCE所在子网并检查其路由表
        const vpceSubnetId = await this.getVpceSubnetId(vpceCheck.results[0].actualTarget, ec2Client);
        
        if (vpceSubnetId) {
          const vpceSubnetRoutes = [
            { destination: '0.0.0.0/0', targetType: 'nat' }
          ];
          const vpceSubnetCheck = await checkSubnetRoutesForEntries(vpceSubnetId, vpceSubnetRoutes, ec2Client);

          return {
            success: vpceSubnetCheck.success,
            message: vpceSubnetCheck.success ?
              '外网路由配置正确（通过VPCE到NAT）' :
              'VPCE子网缺少到NAT网关的路由',
            details: { sourceCheck, vpceCheck, vpceSubnetCheck },
            routeErrorDetails: vpceSubnetCheck.success ?
                '外网路由配置正确（通过VPCE到NAT）' :
                'VPCE子网缺少到NAT网关的路由'
          };
        }
      }

      return {
        success: false,
        message: '子网路由表缺少到防火墙/NAT的路由',
        details: { sourceCheck, vpceCheck },
        routeErrorDetails: '子网路由表缺少到防火墙/NAT的路由'
      };
    }

    return {
      success: sourceCheck.success,
      message: '外网路由配置正确',
      details: { sourceCheck }
    };
  }

  async getVpceSubnetId(vpceId, ec2Client) {
    try {
      const command = new DescribeVpcEndpointsCommand({
        VpcEndpointIds: [vpceId]
      });
      const response = await ec2Client.send(command);
      
      if (response.VpcEndpoints && response.VpcEndpoints.length > 0) {
        const vpce = response.VpcEndpoints[0];
        return vpce.SubnetIds && vpce.SubnetIds.length > 0 ? vpce.SubnetIds[0] : null;
      }
      return null;
    } catch (error) {
      console.error('Failed to get VPCE subnet:', error);
      return null;
    }
  }

  async checkSecurityGroupsAndNACL(result, sourcePodIP, targetPodIP) {
    const sourceNodeInfo = result.details.sourceNodeInfo;
    const targetNodeInfo = result.details.targetNodeInfo;

    // 检查源节点安全组和NACL
    const sourceSecurityCheck = await checkSecurityGroupsAndNACLFromEC2(targetPodIP, sourceNodeInfo);
    result.checks.push({
      name: '源节点安全组和NACL检查',
      status: sourceSecurityCheck.success ? 'passed' : 'failed',
      message: sourceSecurityCheck.message,
      details: sourceSecurityCheck.details,
      tool: 'AWS SDK describe-security-groups,network-acls'
    });

    // 检查目标节点安全组和NACL
    const targetSecurityCheck = await checkSecurityGroupsAndNACLFromEC2(sourcePodIP, targetNodeInfo);
    result.checks.push({
      name: '目标节点安全组和NACL检查',
      status: targetSecurityCheck.success ? 'passed' : 'failed',
      message: targetSecurityCheck.message,
      details: targetSecurityCheck.details,
      tool: 'AWS SDK describe-security-groups,network-acls'
    });
  }

  async checkSubnetRouteTablesWithTGW(result, sourcePodIP, targetPodIP) {
    // 先执行基本的子网路由检查
    await this.checkSubnetRouteTables(result, sourcePodIP, targetPodIP);
  }

  async checkTGWPeering(result, sourcePodIP, targetPodIP) {
    try {
      // 从result.details中获取节点信息和region
      const sourceNodeInfo = result.details.sourceNodeInfo;
      const targetNodeInfo = result.details.targetNodeInfo;

      if (!sourceNodeInfo || !sourceNodeInfo.instanceId) {
        result.checks.push({
          name: 'TGW Peering检查',
          status: 'failed',
          message: '无法获取源节点实例信息',
          tool: 'AWS SDK describe-transit-gateway-peering-attachments'
        });
        return;
      }

      const region = sourceNodeInfo.region || awsConfig.region;
      const response = await checkTGWPeeringFromEC2(targetPodIP, sourceNodeInfo.instance_id, region, sourceNodeInfo.accessKey);

      result.checks.push({
        name: 'TGW Peering检查',
        status: response.success ? 'passed' : 'failed',
        message: response.message,
        details: response.details,
        tool: 'AWS SDK describe-transit-gateway-peering-attachments'
      });
    } catch (error) {
      result.checks.push({
        name: 'TGW Peering检查',
        status: 'failed',
        message: `TGW Peering检查失败: ${sanitizeError(error)}`,
        tool: 'AWS SDK describe-transit-gateway-peering-attachments'
      });
    }
  }

  analyzeRootCause(checks) {

    for (const check of checks) {
      if (check.status === 'failed') {
        switch (check.name) {
          case '源节点EC2实例状态检查':
            return '源EC2实例状态异常, 请确认是否正常运行';
          case '目标节点EC2实例状态检查':
            return '目标EC2实例状态异常, 请确认是否正常运行';
          case '源Pod状态检查':
            return '源Pod状态异常, 请确认是否正常运行';
          case '目标Pod状态检查':
            return '目标Pod状态异常, 请确认是否正常运行';
          case 'NetworkPolicies检查':
            let networkPolicyDetails = "";
            if (check.details && check.details.matchingPolicies) {
                for (const matchingPolicy of check.details.matchingPolicies) {
                    if (matchingPolicy.ingressAllowed === false) {
                        networkPolicyDetails += `NetworkPolicy ${matchingPolicy.name}中的ingress配置阻止了源/目标ip;`;
                    }
                    if (matchingPolicy.egressAllowed === false) {
                        networkPolicyDetails += `NetworkPolicy ${matchingPolicy.name}中的egress配置阻止了源/目标ip;`;
                    }
                }
            }
            return 'NetworkPolicies检查失败, 请检查配置是否正确:' + networkPolicyDetails;
          case '路由表检查':
            return '路由表检查失败, 请检查配置是否正确:' + check.routeErrorDetails;
          case 'TGW Peering检查':
            return 'TGW Peering检查检查失败, 请确认是否有阻塞性配置';
          case '源节点安全组和NACL检查':
              return '源节点安全组和NACL检查失败, 请确认是否有阻塞性配置';
          case '目标节点安全组和NACL检查':
              return '目标节点安全组和NACL检查失败, 请确认是否有阻塞性配置';
        }
      }
    }
    return '未知原因';
  }
}

// 创建探测器实例
const detector = new PodConnectivityDetector();

// Pod连通性探测 API 接口
app.post('/api/detect', async (req, res) => {
  try {
    const { sourcePodIP, targetPodIP, sourceNode, targetNode, port = 8080 } = req.body;

    if (!sourcePodIP || !targetPodIP) {
      return res.status(400).json({
        success: false,
        error: '源Pod IP和目标Pod IP不能为空'
      });
    }

    const detectionRequest = {
      sourcePodIP,
      targetPodIP,
      sourceNode: sourceNode || 'unknown',
      targetNode: targetNode || 'unknown',
      port
    };

    const result = await detector.detectConnectivity(detectionRequest);

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('Detection error:', error);
    res.status(500).json({
      success: false,
      error: sanitizeError(error)
    });
  }
});

app.listen(port, '0.0.0.0', () => {
  console.log(`Server running on port ${port}`);
});
