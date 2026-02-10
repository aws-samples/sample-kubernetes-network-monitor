# K8s网络监控系统 - 项目完整报告

## 项目概述

### 项目名称
K8s网络监控系统 (Kubernetes Network Monitoring System)

### 项目目标
开发一个基于Kubernetes的自动化网络连通性监控系统，通过DaemonSet部署在每个节点上，实时监控Pod间网络连通性，并将测试结果持久化到DynamoDB，提供可视化Web界面展示网络拓扑和连通性状态。

### 项目时间
- 开发周期：2025年9月-11月
- 部署时间：2025年11月5日
- 最后更新：2025年11月24日

---

## 一、系统架构

### 1.1 技术栈

| 层级 | 技术 | 版本 | 用途 |
|------|------|------|------|
| **后端** | Go | 1.24 | 网络监控核心逻辑 |
| **前端** | Node.js + Express | 18.x | Web界面和API服务 |
| **容器** | Docker + Alpine | Latest | 应用容器化 |
| **编排** | Kubernetes (EKS) | 1.31 | 容器编排 |
| **数据库** | DynamoDB | - | 数据持久化 |
| **基础设施** | Terraform | Latest | IaC自动化部署 |
| **镜像仓库** | ECR | - | 容器镜像存储 |
| **网络** | VPC | - | 网络隔离 |

### 1.2 系统组件

#### 后端服务 (Go应用)
- **功能**：
  - 自动发现集群中的所有节点和Pod
  - 执行HTTP连通性测试
  - 计算网络延迟和成功率
  - 数据写入DynamoDB
  - 提供健康检查和手动触发接口

- **部署方式**：DaemonSet（每个节点一个Pod）
- **端口**：8080
- **API端点**：
  - `GET /health` - 健康检查
  - `POST /trigger-test` - 手动触发测试

#### 前端服务 (Node.js应用)
- **功能**：
  - 提供Web可视化界面
  - 展示网络拓扑图
  - 显示连通性状态和历史数据
  - RESTful API接口

- **部署方式**：Deployment（1个副本）
- **端口**：5000
- **服务类型**：LoadBalancer

#### 数据存储 (DynamoDB)
- **表结构**：
  1. **node-info** - 节点信息表
     - 分区键：date (String)
     - 排序键：node_ip (String)
     - 存储：节点基本信息、连通性状态

  2. **connectivity-details** - 连通性详情表
     - 分区键：node_ip (String)
     - 排序键：date (String)
     - 存储：详细的连通性测试结果

### 1.3 网络架构

```
Internet
    ↓
LoadBalancer (ELB)
    ↓
Frontend Service (Port 80)
    ↓
Frontend Pod (Port 5000)
    ↓
Backend DaemonSet Pods (Port 8080)
    ↓
DynamoDB (us-west-2)
```

---

## 二、核心功能

### 2.1 自动化监控

#### 触发方式
1. **初始化触发** (INITIAL)
   - Pod启动时自动执行
   - 上报节点信息
   - 5分钟后执行首次连通性测试

2. **定时调度** (SCHEDULED)
   - Cron表达式：`0 1 * * *`（每天凌晨1点）
   - 自动执行连通性测试

3. **手动触发** (MANUAL)
   - 通过API接口触发
   - 用于即时测试和故障排查

#### 监控流程
```
1. 节点信息上报
   ↓
2. 等待5分钟（确保所有节点就绪）
   ↓
3. 获取所有节点列表
   ↓
4. 执行HTTP连通性测试
   ↓
5. 计算延迟和成功率
   ↓
6. 更新DynamoDB
   ↓
7. 等待下次调度
```

### 2.2 连通性测试

#### 测试方法
- **协议**：HTTP
- **端口**：8080
- **路径**：`/health`
- **超时**：5秒
- **重试**：无

#### 测试指标
- **连通性状态**：成功/失败
- **响应延迟**：毫秒级
- **成功率**：百分比
- **测试时间**：时间戳

### 2.3 数据可视化

#### 网络拓扑图
- 节点分组显示（按节点组）
- 实时连通性状态
- 颜色编码：
  - 绿色：连通正常
  - 红色：连通失败
  - 灰色：未测试

#### 历史数据
- 连通性趋势图
- 延迟统计
- 故障记录

---

## 三、部署架构

### 3.1 EKS集群配置

#### 集群信息
- **集群名称**：your-cluster-name
- **区域**：your-region
- **版本**：1.31
- **创建时间**：2025-11-05
- **状态**：ACTIVE

#### 节点组配置
| 节点组名称 | 实例类型 | 数量 | 可用区 |
|-----------|---------|------|--------|
| primary | t3.medium | 1 | us-west-2a |
| secondary | t3.medium | 1 | us-west-2b |
| tertiary | t3.medium | 1 | us-west-2a |
| aksk-test-nodegroup | t3.medium | 1 | us-west-2a |

**总节点数**：4个

### 3.2 Kubernetes资源

#### Namespace
- **名称**：monitoring
- **用途**：隔离监控应用资源

#### RBAC配置
- **ServiceAccount**：network-monitor
- **ClusterRole**：network-monitor
  - 权限：nodes, pods, endpoints (get, list, watch)
- **ClusterRoleBinding**：network-monitor

#### 工作负载
1. **Backend DaemonSet**
   - 名称：network-monitor
   - 副本数：4/4 (每个节点一个)
   - 镜像：your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor-backend:v2.7-aksk
   - 资源限制：
     - CPU: 50m-100m
     - Memory: 64Mi-128Mi

2. **Frontend Deployment**
   - 名称：network-monitor-frontend
   - 副本数：1/1
   - 镜像：your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor-frontend:v62
   - 资源限制：
     - CPU: 100m-200m
     - Memory: 128Mi-256Mi

#### 服务
- **名称**：network-monitor-frontend-service
- **类型**：LoadBalancer
- **端口**：80 → 5000
- **外部地址**：your-elb-url

### 3.3 AWS权限配置

#### 方式一：节点IAM角色（已配置）
- **角色名称**：your-cluster-name-node-group-role
- **策略名称**：DynamoDBAccess
- **权限**：
  - dynamodb:PutItem
  - dynamodb:GetItem
  - dynamodb:Query
  - dynamodb:Scan
  - dynamodb:UpdateItem

#### 方式二：AKSK凭证（已实现）
- **IAM用户**：your-user-id
- **Access Key**：your-access-key
- **策略**：NetworkMonitorDDBPolicy
- **用途**：测试节点组使用AKSK访问DynamoDB

---

## 四、关键特性

### 4.1 高可用性
- DaemonSet确保每个节点运行监控Pod
- 自动故障恢复
- 滚动更新策略

### 4.2 安全性

#### 已修复的安全漏洞
1. **XSS漏洞** (前端)
   - 问题：使用innerHTML导致XSS风险
   - 修复：使用安全的DOM方法（createElement, createTextNode）
   - 影响文件：frontend/public/index.html

2. **OAuth2依赖漏洞** (后端)
   - 漏洞ID：GHSA-6v2p-p543-phr9
   - 问题：golang.org/x/oauth2 输入验证不当
   - 修复：升级到v0.27.0
   - 影响文件：app/go.mod

#### 安全配置
- 使用非root用户运行容器
- 启用hostNetwork访问IMDS
- RBAC最小权限原则
- Secret管理AKSK凭证

### 4.3 灵活的认证方式

#### IAM角色认证（推荐）
- 自动从IMDS获取临时凭证
- 无需管理密钥
- 符合AWS最佳实践

#### AKSK认证（备选）
- 支持通过环境变量配置
- 适用于无IAM角色的环境
- 通过Kubernetes Secret管理

**实现逻辑**：
```go
// 检查环境变量中的AKSK
accessKey := os.Getenv("AWS_ACCESS_KEY_ID")
secretKey := os.Getenv("AWS_SECRET_ACCESS_KEY")

if accessKey != "" && secretKey != "" {
    // 使用AKSK凭证
    cfg, err = config.LoadDefaultConfig(context.TODO(),
        config.WithCredentialsProvider(credentials.NewStaticCredentialsProvider(
            accessKey, secretKey, "",
        )),
    )
} else {
    // 使用默认凭证（IAM角色）
    cfg, err = config.LoadDefaultConfig(context.TODO())
}
```

### 4.4 可观测性
- 详细的日志输出
- 健康检查端点
- DynamoDB数据持久化
- Web可视化界面

---

## 五、部署流程

### 5.1 自动化部署

#### 使用部署脚本
```bash
cd handover
chmod +x deploy.sh scripts/*.sh

# 设置环境变量
export AWS_ACCOUNT_ID=your-account-id
export AWS_REGION=us-west-2
export CLUSTER_NAME=your-cluster-name

# 执行部署
./deploy.sh
```

#### 脚本功能
1. **build-and-push.sh** - 构建和推送镜像
2. **setup-iam.sh** - 配置IAM权限
3. **create-dynamodb.sh** - 创建DynamoDB表
4. **verify-deployment.sh** - 验证部署状态
5. **validate-config.sh** - 验证配置文件

### 5.2 手动部署步骤

```bash
# 1. 创建DynamoDB表
./scripts/create-dynamodb.sh

# 2. 构建镜像
cd app && docker build -t network-monitor-backend:v2.7-aksk .
cd ../frontend && docker build -t network-monitor-frontend:v62 .

# 3. 推送镜像到ECR
docker push your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor-backend:v2.7-aksk
docker push your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor-frontend:v62

# 4. 部署到Kubernetes
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/rbac.yaml
kubectl apply -f k8s/backend-daemonset.yaml
kubectl apply -f k8s/frontend.yaml

# 5. 验证部署
kubectl get pods -n monitoring
kubectl get svc -n monitoring
```

---

## 六、测试验证

### 6.1 功能测试

#### 后端健康检查
```bash
POD_NAME=$(kubectl get pods -n monitoring -l app=network-monitor -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n monitoring $POD_NAME -- wget -qO- http://localhost:8080/health
```

**预期输出**：
```json
{"status":"healthy"}
```

#### 手动触发测试
```bash
kubectl exec -n monitoring $POD_NAME -- wget -qO- --post-data='' http://localhost:8080/trigger-test
```

**预期输出**：
```json
{"status":"triggered","message":"Connectivity test started"}
```

#### 前端访问测试
```bash
curl http://your-elb-url/api/nodes
```

**预期输出**：
```json
{
  "success": true,
  "data": [...]
}
```

### 6.2 AKSK认证测试

#### 测试配置
- 创建新节点组：aksk-test-nodegroup
- 节点IAM角色：无DynamoDB权限
- 使用AKSK：通过Secret注入

#### 测试结果
✅ Pod成功启动
✅ 日志显示："Using AKSK credentials from environment variables"
✅ 成功写入DynamoDB
✅ 验证节点角色无DDB权限

#### 验证命令
```bash
# 查看Pod日志
kubectl logs -n monitoring network-monitor-4tfp6 | grep "Using AKSK"

# 查看DynamoDB数据
aws dynamodb scan --table-name node-info --region us-west-2 \
  --filter-expression "contains(node_ip, :ip)" \
  --expression-attribute-values '{":ip":{"S":"10.0.11.119"}}'

# 验证节点角色权限
aws iam list-attached-role-policies --role-name network-monitor-aksk-test-node-role
```

### 6.3 性能测试

#### 资源使用情况
| 组件 | CPU使用 | 内存使用 | 网络流量 |
|------|---------|----------|----------|
| Backend Pod | 20-50m | 40-80Mi | 低 |
| Frontend Pod | 50-100m | 80-150Mi | 中 |

#### 响应时间
- 健康检查：< 10ms
- 连通性测试：< 5s
- API查询：< 500ms

---

## 七、运维管理

### 7.1 日常运维

#### 查看系统状态
```bash
# 查看所有资源
kubectl get all -n monitoring

# 查看Pod状态
kubectl get pods -n monitoring -o wide

# 查看DaemonSet状态
kubectl get daemonset -n monitoring
```

#### 查看日志
```bash
# 查看后端日志
kubectl logs -n monitoring -l app=network-monitor --tail=50

# 查看前端日志
kubectl logs -n monitoring -l app=network-monitor-frontend --tail=50

# 实时查看日志
kubectl logs -n monitoring -l app=network-monitor -f
```

#### 重启服务
```bash
# 重启DaemonSet
kubectl rollout restart daemonset/network-monitor -n monitoring

# 重启Frontend
kubectl rollout restart deployment/network-monitor-frontend -n monitoring
```

### 7.2 扩缩容

#### 节点组扩容
```bash
# 扩容节点组
aws eks update-nodegroup-config \
  --cluster-name your-cluster-name \
  --nodegroup-name primary \
  --region your-region \
  --scaling-config minSize=2,maxSize=3,desiredSize=2
```

#### 前端扩容
```bash
# 扩容前端副本
kubectl scale deployment network-monitor-frontend -n monitoring --replicas=3
```

### 7.3 监控告警

#### 关键指标
- Pod运行状态
- 连通性测试成功率
- API响应时间
- DynamoDB读写延迟

#### 告警规则（建议）
- Pod重启次数 > 3次/小时
- 连通性测试失败率 > 10%
- API响应时间 > 2秒
- DynamoDB写入失败

---

## 八、故障排查

### 8.1 常见问题

#### 问题1：Pod无法访问DynamoDB
**症状**：日志显示 `CredentialsError` 或 `no EC2 IMDS role found`

**排查步骤**：
1. 检查节点IAM角色权限
   ```bash
   NODE_ROLE=$(aws eks describe-nodegroup --cluster-name your-cluster-name --nodegroup-name primary --region your-region --query 'nodegroup.nodeRole' --output text)
   aws iam list-attached-role-policies --role-name $(basename $NODE_ROLE)
   ```

2. 确认Pod配置了hostNetwork
   ```bash
   kubectl get daemonset network-monitor -n monitoring -o yaml | grep hostNetwork
   ```

3. 重启Pod
   ```bash
   kubectl rollout restart daemonset/network-monitor -n monitoring
   ```

#### 问题2：前端无法访问
**症状**：LoadBalancer地址无法访问

**排查步骤**：
1. 检查Service状态
   ```bash
   kubectl get svc network-monitor-frontend-service -n monitoring
   ```

2. 检查LoadBalancer DNS
   ```bash
   nslookup your-elb-url
   ```

3. 检查安全组规则
   ```bash
   aws ec2 describe-security-groups --filters "Name=tag:kubernetes.io/cluster/your-cluster-name,Values=owned"
   ```

#### 问题3：连通性测试失败
**症状**：所有节点显示连通失败

**排查步骤**：
1. 检查网络策略
   ```bash
   kubectl get networkpolicies -n monitoring
   ```

2. 测试Pod间连通性
   ```bash
   POD1=$(kubectl get pods -n monitoring -l app=network-monitor -o jsonpath='{.items[0].metadata.name}')
   POD2=$(kubectl get pods -n monitoring -l app=network-monitor -o jsonpath='{.items[1].metadata.name}')
   kubectl exec -n monitoring $POD1 -- wget -qO- http://$POD2:8080/health
   ```

3. 检查防火墙规则
   ```bash
   kubectl get pods -n monitoring -o wide
   # 检查节点安全组
   ```

### 8.2 日志分析

#### 正常日志示例
```
2025/11/24 06:35:12 Starting network monitor...
2025/11/24 06:35:12 Node IP: 10.0.11.119
2025/11/24 06:35:12 Using AKSK credentials from environment variables
2025/11/24 06:35:12 === INITIAL execution ===
2025/11/24 06:35:12 Starting health server on :8080
2025/11/24 06:35:12 Node info reported to DynamoDB: 10.0.11.119
2025/11/24 06:35:12 Step 2: Waiting 5 minutes before connectivity test...
```

#### 异常日志示例
```
2025/11/24 06:35:12 Error: failed to load AWS config: NoCredentialProviders
2025/11/24 06:35:12 Error: failed to report node info: AccessDeniedException
```

---

## 九、项目交付物

### 9.1 代码仓库
- **Git仓库**：git@github.com:aws-samples/sample-kubernetes-network-monitor.git

### 9.2 文档清单
1. **README.md** - 项目概述和快速开始
2. **DEPLOYMENT.md** - 详细部署指南
3. **DEPLOYMENT_SUMMARY.md** - 部署完成总结
4. **SECURITY.md** - 安全公告和最佳实践
5. **PROJECT_REPORT.md** - 本报告

### 9.3 部署包
- **位置**：handover/
- **内容**：
  - deploy.sh - 主部署脚本
  - scripts/ - 部署脚本集合
  - k8s/ - Kubernetes配置文件

### 9.4 交付包
- **位置**：delivery/
- **内容**：
  - 完整的应用代码
  - 部署配置文件
  - 使用说明

---

## 十、后续优化建议

### 10.1 功能增强
1. **告警通知**
   - 集成SNS/SES发送告警邮件
   - 支持Slack/钉钉通知
   - 自定义告警规则

2. **数据分析**
   - 连通性趋势分析
   - 异常检测和预警
   - 性能基线建立

3. **多集群支持**
   - 支持监控多个K8s集群
   - 跨集群连通性测试
   - 统一管理界面

### 10.2 性能优化
1. **并发测试**
   - 使用goroutine并发测试
   - 减少测试总时间

2. **缓存机制**
   - 缓存节点列表
   - 减少K8s API调用

3. **数据压缩**
   - 压缩DynamoDB存储数据
   - 降低存储成本

### 10.3 运维改进
1. **自动化运维**
   - 自动扩缩容
   - 自动故障恢复
   - 自动备份

2. **监控增强**
   - 集成Prometheus
   - 集成Grafana仪表板
   - 自定义指标

3. **安全加固**
   - 启用Pod Security Policy
   - 网络策略细化
   - 定期安全扫描

---

## 十一、总结

### 11.1 项目成果
✅ 成功开发并部署K8s网络监控系统
✅ 实现自动化连通性测试和数据持久化
✅ 提供Web可视化界面
✅ 支持多种AWS认证方式
✅ 修复所有已知安全漏洞
✅ 完整的文档和部署脚本

### 11.2 技术亮点
- 使用DaemonSet确保全节点覆盖
- 灵活的IAM角色和AKSK双认证支持
- 完整的自动化部署流程
- 安全的代码实现
- 详细的日志和监控

### 11.3 项目价值
- 提高网络故障发现效率
- 降低运维成本
- 提供数据驱动的决策支持
- 增强系统可观测性

### 11.4 经验总结
1. **架构设计**：DaemonSet是节点级监控的最佳选择
2. **权限管理**：IAM角色优于AKSK，但需要备选方案
3. **安全第一**：定期扫描和修复安全漏洞
4. **自动化**：完善的脚本减少人工错误
5. **文档化**：详细的文档是项目成功的关键

---

## 附录

### A. 环境变量清单

| 变量名 | 必需 | 默认值 | 说明 |
|--------|------|--------|------|
| AWS_REGION | 是 | - | AWS区域 |
| CLUSTER_NAME | 是 | - | EKS集群名称 |
| NODE_IP | 是 | - | 节点IP（自动注入） |
| POD_IP | 是 | - | Pod IP（自动注入） |
| NODE_NAME | 是 | - | 节点名称（自动注入） |
| AWS_ACCESS_KEY_ID | 否 | - | AWS访问密钥 |
| AWS_SECRET_ACCESS_KEY | 否 | - | AWS密钥 |
| CRON_SCHEDULE | 否 | 0 1 * * * | 定时任务表达式 |

### B. API接口文档

#### 后端API

**1. 健康检查**
```
GET /health
Response: {"status":"healthy"}
```

**2. 手动触发测试**
```
POST /trigger-test
Response: {"status":"triggered","message":"Connectivity test started"}
```

#### 前端API

**1. 获取节点列表**
```
GET /api/nodes
Response: {
  "success": true,
  "data": [...]
}
```

**2. 获取连通性详情**
```
GET /api/connectivity/:nodeIp
Response: {
  "success": true,
  "data": {...}
}
```

### C. DynamoDB表结构

#### node-info表
```json
{
  "date": "2025-11-24",
  "node_ip": "10.0.11.119",
  "node_name": "ip-10-0-11-119.your-region.compute.internal",
  "pod_ip": "10.0.11.119",
  "cluster_name": "your-cluster-name",
  "nodegroup": "primary",
  "status": "active",
  "connectivity_status": "success",
  "timestamp": "2025-11-24 06:35:12"
}
```

#### connectivity-details表
```json
{
  "node_ip": "10.0.11.119",
  "date": "2025-11-24",
  "target_nodes": [
    {
      "node_ip": "10.0.10.102",
      "status": "success",
      "latency_ms": 15
    }
  ],
  "total_tests": 3,
  "successful_tests": 3,
  "failed_tests": 0,
  "success_rate": 100.0,
  "timestamp": "2025-11-24 06:40:12"
}
```

### D. 联系方式

- **项目负责人**：[待填写]
- **技术支持**：[待填写]
- **Git仓库**：git@github.com:aws-samples/sample-kubernetes-network-monitor.git

---

**报告生成时间**：2025-11-24  
**报告版本**：v1.0  
**最后更新**：2025-11-24
