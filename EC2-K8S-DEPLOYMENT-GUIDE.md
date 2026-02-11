# EC2自建K8s集群部署指南
## Kubernetes网络监控系统完整部署方案

---

## 📋 目录

1. [部署前准备](#1-部署前准备)
2. [环境检查](#2-环境检查)
3. [AWS资源准备](#3-aws资源准备)
4. [镜像构建与推送](#4-镜像构建与推送)
5. [Kubernetes资源部署](#5-kubernetes资源部署)
6. [部署验证](#6-部署验证)
7. [访问与使用](#7-访问与使用)
8. [监控与维护](#8-监控与维护)
9. [故障排查](#9-故障排查)

---

## 1. 部署前准备

### 1.1 基础环境要求

#### 服务器要求
- **操作系统**: Ubuntu 20.04+ / CentOS 7+ / Amazon Linux 2
- **CPU**: 最低2核心（推荐4核心）
- **内存**: 最低4GB（推荐8GB）
- **磁盘**: 最低20GB可用空间
- **网络**: 节点间需要互通，能访问AWS API

#### K8s集群要求
- **Kubernetes版本**: 1.24+（推荐1.28+）
- **网络插件**: Calico / Flannel / Weave Net
- **节点数量**: 最低1个节点（推荐3+个节点）
- **存储类**: 不需要（使用DynamoDB）

#### 客户端工具版本
```bash
# 检查工具版本
kubectl version --client         # >= 1.24
docker --version                 # >= 20.10
aws --version                    # >= 2.0
git --version                    # >= 2.0
```

### 1.2 AWS权限要求

#### 必需的AWS权限

**方案一：使用IAM用户AKSK（推荐用于EC2自建K8s）**
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:GetItem",
        "dynamodb:UpdateItem",
        "dynamodb:Query",
        "dynamodb:Scan",
        "dynamodb:CreateTable",
        "dynamodb:DescribeTable"
      ],
      "Resource": [
        "arn:aws:dynamodb:*:*:table/node-info",
        "arn:aws:dynamodb:*:*:table/connectivity-details"
      ]
    },
    {
      "Effect": "Allow",
      "Action": [
        "ec2:DescribeInstances",
        "ec2:DescribeSubnets",
        "ec2:DescribeRouteTables",
        "ec2:DescribeSecurityGroups",
        "ec2:DescribeNetworkAcls",
        "ec2:DescribeTransitGateways",
        "ec2:DescribeTransitGatewayRouteTables",
        "ec2:DescribeTransitGatewayAttachments",
        "ec2:DescribeTransitGatewayPeeringAttachments",
        "ec2:DescribeTransitGatewayVpcAttachments",
        "ec2:DescribeVpcEndpoints",
        "ec2:SearchTransitGatewayRoutes"
      ],
      "Resource": "*"
    }
  ]
}
```

**方案二：使用EC2实例角色（更安全）**
- 将上述策略附加到EC2实例的IAM角色
- 无需在K8s中配置AKSK

### 1.3 网络要求

#### 端口开放清单
```
# Pod内部通信
8080/TCP    - 后端DaemonSet健康检查和P2P测试
5000/TCP    - 前端服务

# 对外访问（可选）
80/TCP      - 前端LoadBalancer服务（如使用）
443/TCP     - HTTPS访问（如配置）

# AWS服务访问
443/TCP     - DynamoDB API
443/TCP     - ECR API
```

#### 安全组配置示例
```bash
# 允许节点间8080端口通信（后端DaemonSet）
aws ec2 authorize-security-group-ingress --group-id sg-xxxxx --protocol tcp --port 8080 --source-group sg-xxxxx

# 允许访问前端服务
aws ec2 authorize-security-group-ingress --group-id sg-xxxxx --protocol tcp --port 5000 --cidr 10.0.0.0/8
```

## 3. AWS资源准备

### 3.1 创建IAM用户和访问密钥（如果使用AKSK方式）

```bash
# 创建IAM用户
aws iam create-user --user-name k8s-network-monitor

# 创建IAM策略
cat > /tmp/network-monitor-policy.json << 'EOF'
...
EOF

aws iam create-policy \
  --policy-name NetworkMonitorPolicy \
  --policy-document file:///tmp/network-monitor-policy.json

# 附加策略到用户
aws iam attach-user-policy \
  --user-name k8s-network-monitor \
  --policy-arn arn:aws:iam::${AWS_ACCOUNT_ID}:policy/NetworkMonitorPolicy

# 创建访问密钥
aws iam create-access-key --user-name k8s-network-monitor

# ⚠️ 保存输出的AccessKeyId和SecretAccessKey
```

### 3.2 创建DynamoDB表

```bash
cd $PROJECT_ROOT/handover

# 创建node-info表
echo "创建 node-info 表..."
aws dynamodb create-table \
    --table-name node-info \
    --attribute-definitions \
        AttributeName=date,AttributeType=S \
        AttributeName=node_ip,AttributeType=S \
    --key-schema \
        AttributeName=date,KeyType=HASH \
        AttributeName=node_ip,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST \
    --region $AWS_REGION \
    --tags Key=Project,Value=NetworkMonitor Key=Environment,Value=Production

# 创建connectivity-details表
echo "创建 connectivity-details 表..."
aws dynamodb create-table \
    --table-name connectivity-details \
    --attribute-definitions \
        AttributeName=node_ip,AttributeType=S \
        AttributeName=date,AttributeType=S \
    --key-schema \
        AttributeName=node_ip,KeyType=HASH \
        AttributeName=date,KeyType=RANGE \
    --billing-mode PAY_PER_REQUEST \
    --region $AWS_REGION \
    --tags Key=Project,Value=NetworkMonitor Key=Environment,Value=Production

# 验证表创建成功
aws dynamodb describe-table --table-name node-info --region $AWS_REGION --query "Table.TableStatus"
aws dynamodb describe-table --table-name connectivity-details --region $AWS_REGION --query "Table.TableStatus"

echo "✅ DynamoDB表创建完成"
```

---

## 4. 镜像构建与推送

### 4.1 克隆项目代码

```bash
# 克隆项目到本地
cd $HOME
git clone <项目仓库地址> network-monitor
cd network-monitor
```

### 4.2 构建后端镜像

```bash
cd $PROJECT_ROOT/app

# 登录ECR
aws ecr get-login-password --region us-east-1 | docker login --username AWS --password-stdin your-account-id.dkr.ecr.us-east-1.amazonaws.com
    
# 构建Docker镜像
docker buildx build --platform linux/amd64 -t your-account-id.dkr.ecr.us-east-1.amazonaws.com/network-monitor:v2.0 . --push
# 推送Docker镜像
docker push your-account-id.dkr.ecr.us-east-1.amazonaws.com/network-monitor:v2.0
```
如需在主机上运行，执行以下命令：
```bash
cd $PROJECT_ROOT/app
# 构建二进制命令
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o host_network_monitor main.go
```

### 4.3 构建前端镜像

```bash
cd $PROJECT_ROOT/frontend

# 构建Docker镜像
docker buildx build --platform linux/amd64 -t your-account-id.dkr.ecr.us-east-1.amazonaws.com/network-monitor-frontend:v2.0 . --push
# 推送Docker镜像
docker push your-account-id.dkr.ecr.us-east-1.amazonaws.com/network-monitor-frontend:v2.0
```

## 5. Kubernetes资源部署

### 5.1 创建Namespace

```bash
cd $PROJECT_ROOT/handover/k8s
kubectl apply -f namespace.yaml
```

### 5.2 创建RBAC资源

```bash
cd $PROJECT_ROOT/handover/k8s
kubectl apply -f rbac.yaml
```


### 5.5 部署后端DaemonSet
修改backend-daemonset.yaml中的环境变量，新增了EC2_REGION（默认eu-central-1）、NODEGROUP（默认primary）、EC2_ACCESS_KEY_ID（默认AWS那个）、EC2_SECRET_ACCESS_KEY（默认AWS那个）、CMD_TIMEOUT（默认10s）
```bash

cd $PROJECT_ROOT/handover/k8s
kubectl apply -f backend-daemonset.yaml
```

### 5.6 部署前端服务
修改backend-daemonset.yaml中的环境变量，新增了AWS_AKSK（按{ak:sk}写）、LITELLM_ENDPOINT、LLM_MODEL
```bash
cd $PROJECT_ROOT/handover/k8s
kubectl apply -f frontend.yaml
```

### 5.7 部署mcp
在dify tools中将前端url/mcp添加为server即可

### 5.8 在主机上运行二进制包
export PORT=8080 && export NODEGROUP=primary && export AWS_REGION=your-dynamodb-region && export EC2_REGION=your-ec2-region && export AWS_ACCESS_KEY_ID=xxx && export AWS_SECRET_ACCESS_KEY=xxx && ./host_network_monitor &

---

## 6. 部署验证

### 6.1 检查所有资源状态

```bash
# 检查Namespace
kubectl get namespace $NAMESPACE

# 检查后端DaemonSet
kubectl get daemonset -n $NAMESPACE
kubectl get pods -n $NAMESPACE -l app=network-monitor -o wide

# 检查前端Deployment
kubectl get deployment -n $NAMESPACE
kubectl get pods -n $NAMESPACE -l app=network-monitor-frontend -o wide

# 检查Service
kubectl get svc -n $NAMESPACE

# 检查Pod日志（最近20行）...
kubectl logs -n $NAMESPACE $BACKEND_POD --tail=20

# 前端日志
kubectl logs -n $NAMESPACE $FRONTEND_POD --tail=20

# 测试后端健康检查
kubectl exec -n $NAMESPACE $BACKEND_POD -- wget -qO- http://localhost:8080/health

# 检查DynamoDB表
aws dynamodb describe-table --table-name node-info --query "Table.TableStatus" --output text
aws dynamodb describe-table --table-name connectivity-details --query "Table.TableStatus" --output text
```

### 6.2 检查Pod详细状态

```bash
# 如果Pod未能正常启动，查看详细信息
kubectl describe pod -n ${K8S_NAMESPACE} -l app=network-monitor
kubectl describe pod -n ${K8S_NAMESPACE} -l app=network-monitor-frontend

# 查看事件
kubectl get events -n ${K8S_NAMESPACE} --sort-by='.lastTimestamp'
```

### 6.3 业务验证
- [ ] 在点对点测试弹窗中输入列表中存在的node ip或pod ip，可以得到双向的检测结果
- [ ] 在点对点测试弹窗中输入列表中不存在的ip，会返回报错对应ip未运行后端pod或二进制包
- [ ] 新增NetworkPolicy只允许后端pod被前端pod访问，然后检测同节点/子网的两个端点，会返回连通失败并提示被NetworkPolicy阻止
- [ ] 跨子网/VPC/区域的情况下修改子网/tgw路由表，缺失某些cidr，然后检测跨子网/VPC/区域的两个端点，会返回连通失败并提示路由表中的一些配置错误
- [ ] 恢复造成问题的配置，在之前连通失败的地方再次点击根因分析，会返回未明确根因, 请根据LLM分析结果进一步排查
- [ ] Dify mcp tools配置server url为前端url/mcp后可连通，在agent中可验证check_connectivity、 analyze_connectivity两个tool能返回正确结果
---

## 7. 访问与使用

### 7.1 访问前端界面

#### 方法1：通过NodePort访问

```bash
# 获取NodePort端口
NODE_PORT=$(kubectl get svc network-monitor-frontend-service -n ${K8S_NAMESPACE} -o jsonpath='{.spec.ports[0].nodePort}')

# 获取节点IP
NODE_IP=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="ExternalIP")].address}')

# 如果没有ExternalIP，使用InternalIP
if [ -z "$NODE_IP" ]; then
    NODE_IP=$(kubectl get nodes -o jsonpath='{.items[0].status.addresses[?(@.type=="InternalIP")].address}')
fi

echo "前端访问地址: http://${NODE_IP}:${NODE_PORT}"

# 在浏览器中打开
# 或使用curl测试
curl http://${NODE_IP}:${NODE_PORT}/health
```

#### 方法2：通过Port-Forward访问（本地测试）

```bash
kubectl port-forward -n ${K8S_NAMESPACE} svc/network-monitor-frontend-service 8080:80

# 在浏览器中访问: http://localhost:8080
```

#### 方法3：配置LoadBalancer（可选）

```bash
# 修改Service类型为LoadBalancer
kubectl patch svc network-monitor-frontend-service -n ${K8S_NAMESPACE} -p '{"spec":{"type":"LoadBalancer"}}'

# 等待LoadBalancer创建完成（适用于支持LoadBalancer的环境）
kubectl get svc network-monitor-frontend-service -n ${K8S_NAMESPACE} -w
```

### 7.2 测试API功能

```bash
# 获取前端Pod名称
FRONTEND_POD=$(kubectl get pods -n ${K8S_NAMESPACE} -l app=network-monitor-frontend -o jsonpath='{.items[0].metadata.name}')

# 测试获取节点信息API
kubectl exec -n ${K8S_NAMESPACE} $FRONTEND_POD -- curl -s http://localhost:5000/api/nodes | jq .

# 测试P2P连通性测试API
kubectl exec -n ${K8S_NAMESPACE} $FRONTEND_POD -- curl -s -X POST \
  -H "Content-Type: application/json" \
  -d '{"sourceIP":"10.0.1.10","targetIP":"10.0.1.20"}' \
  http://localhost:5000/api/p2p-test | jq .
```

### 7.3 手动触发网络测试

```bash
# 获取后端Pod名称
BACKEND_POD=$(kubectl get pods -n ${K8S_NAMESPACE} -l app=network-monitor -o jsonpath='{.items[0].metadata.name}')

# 手动触发连通性测试
kubectl exec -n ${K8S_NAMESPACE} $BACKEND_POD -- \
  curl -s -X POST http://localhost:8080/trigger-test | jq .
```

---

## 8. 监控与维护

### 8.1 日志管理

```bash
# 实时查看后端日志
kubectl logs -f -n ${K8S_NAMESPACE} -l app=network-monitor

# 实时查看前端日志
kubectl logs -f -n ${K8S_NAMESPACE} -l app=network-monitor-frontend

# 查看特定Pod的历史日志
kubectl logs -n ${K8S_NAMESPACE} <pod-name> --previous

# 导出日志到文件
kubectl logs -n ${K8S_NAMESPACE} -l app=network-monitor > backend-logs.txt
kubectl logs -n ${K8S_NAMESPACE} -l app=network-monitor-frontend > frontend-logs.txt
```

### 8.2 资源监控

```bash
# 查看Pod资源使用情况
kubectl top pods -n ${K8S_NAMESPACE}

# 查看节点资源使用情况
kubectl top nodes

# 查看详细的资源配置
kubectl describe pod -n ${K8S_NAMESPACE} -l app=network-monitor
```

---

## 9. 故障排查

### 9.1 常见问题及解决方案

#### 问题1: Pod无法启动 - ImagePullBackOff

**症状:**
```bash
kubectl get pods -n monitoring
# NAME                     READY   STATUS             RESTARTS   AGE
# network-monitor-xxxxx    0/1     ImagePullBackOff   0          2m
```

**排查步骤:**
```bash
# 1. 查看Pod详细信息
kubectl describe pod <pod-name> -n monitoring

# 2. 检查镜像是否存在
aws ecr describe-images --repository-name network-monitor --region $AWS_REGION

# 3. 验证ECR登录
aws ecr get-login-password --region $AWS_REGION | \
    docker login --username AWS --password-stdin $ECR_REGISTRY

# 4. 检查ImagePullSecrets（如果使用）
kubectl get secret -n monitoring
```

**解决方案:**
```bash
# 如果需要ImagePullSecret
kubectl create secret docker-registry ecr-credentials \
  --docker-server=$ECR_REGISTRY \
  --docker-username=AWS \
  --docker-password=$(aws ecr get-login-password --region $AWS_REGION) \
  -n monitoring

# 在DaemonSet中添加imagePullSecrets
kubectl patch daemonset network-monitor -n monitoring -p '
spec:
  template:
    spec:
      imagePullSecrets:
      - name: ecr-credentials
'
```

#### 问题2: Pod启动失败 - CrashLoopBackOff

**症状:**
```bash
# Pod不断重启
kubectl get pods -n monitoring -w
```

**排查步骤:**
```bash
# 1. 查看Pod日志
kubectl logs <pod-name> -n monitoring --previous

# 2. 查看事件
kubectl describe pod <pod-name> -n monitoring

# 3. 进入Pod调试（如果可以）
kubectl exec -it <pod-name> -n monitoring -- /bin/sh
```

**常见原因:**
- AWS凭证配置错误
- DynamoDB表不存在
- 网络不通（无法访问AWS API）
- 资源限制过低

**解决方案:**
```bash
# 检查AWS凭证
kubectl get secret aws-credentials -n monitoring -o yaml

# 测试DynamoDB连接
kubectl run aws-cli --rm -it --image=amazon/aws-cli -- \
  dynamodb describe-table --table-name node-info --region $AWS_REGION

# 增加资源限制
kubectl patch daemonset network-monitor -n monitoring -p '
spec:
  template:
    spec:
      containers:
      - name: network-monitor
        resources:
          limits:
            memory: "512Mi"
            cpu: "500m"
'
```

#### 问题3: 无法访问DynamoDB

**症状:**
```bash
# Pod日志显示DynamoDB访问错误
kubectl logs <pod-name> -n monitoring | grep -i dynamodb
```

**排查步骤:**
```bash
# 1. 检查网络连通性
kubectl run -it --rm debug --image=alpine --restart=Never -- \
  sh -c "apk add curl && curl -I https://dynamodb.$AWS_REGION.amazonaws.com"

# 2. 验证IAM权限
aws sts get-caller-identity

# 3. 检查DynamoDB表
aws dynamodb list-tables --region $AWS_REGION
```

**解决方案:**
```bash
# 如果是网络问题，检查安全组和路由
# 如果是权限问题，重新创建IAM策略
# 如果是表不存在，重新创建表
cd $PROJECT_ROOT/handover
./scripts/create-dynamodb.sh
```

#### 问题4: 节点间无法通信

**症状:**
```bash
# 连通性测试全部失败
```

**排查步骤:**
```bash
# 1. 检查Pod间网络
POD1=$(kubectl get pods -n monitoring -o jsonpath='{.items[0].metadata.name}')
POD2=$(kubectl get pods -n monitoring -o jsonpath='{.items[1].metadata.name}')

POD1_IP=$(kubectl get pod $POD1 -n monitoring -o jsonpath='{.status.podIP}')
POD2_IP=$(kubectl get pod $POD2 -n monitoring -o jsonpath='{.status.podIP}')

kubectl exec $POD1 -n monitoring -- ping -c 3 $POD2_IP

# 2. 检查NetworkPolicies
kubectl get networkpolicies -n monitoring

# 3. 检查安全组规则
aws ec2 describe-security-groups --group-ids <sg-id>
```

**解决方案:**
```bash
# 添加安全组规则允许8080端口
aws ec2 authorize-security-group-ingress \
  --group-id <sg-id> \
  --protocol tcp \
  --port 8080 \
  --source-group <sg-id>
```

#### 问题5: 前端无法访问

**症状:**
```bash
# 浏览器无法打开前端页面
```

**排查步骤:**
```bash
# 1. 检查Service状态
kubectl get svc -n monitoring

# 2. 检查前端Pod状态
kubectl get pods -n monitoring -l app=network-monitor-frontend

# 3. 测试Service连通性
kubectl run -it --rm debug --image=curlimages/curl --restart=Never -- \
  curl http://network-monitor-frontend-service.monitoring.svc.cluster.local/health

# 4. 检查NodePort
kubectl get svc network-monitor-frontend-service -n monitoring \
  -o jsonpath='{.spec.ports[0].nodePort}'
```

### 9.2 调试工具
运行以下pod
```
containers:
- name: debug
  image: nicolaka/netshoot
  command: ["/bin/bash"]
  args: ["-c", "while true; do sleep 30; done"]

# 在调试Pod中可以使用的工具:
# ping, curl, wget, nslookup, dig, traceroute, mtr, iperf, netstat, ss, tcpdump等
```

---

## 📚 附录

### A. 完整环境变量清单

| 变量名 | 必需 | 默认值 | 说明 |
|--------|------|--------|------|
| **后端DaemonSet** | | | |
| NODE_NAME | 是 | - | 节点名称（自动注入） |
| POD_IP | 是 | - | Pod IP（自动注入） |
| NODE_IP | 是 | - | 节点IP（自动注入） |
| AWS_REGION | 是 | - | AWS区域 |
| EC2_REGION | 是 | - | EC2实例所在区域 |
| CLUSTER_NAME | 是 | - | K8s集群名称 |
| AWS_ACCESS_KEY_ID | 否* | - | AWS访问密钥ID |
| AWS_SECRET_ACCESS_KEY | 否* | - | AWS密钥 |
| EC2_ACCESS_KEY_ID | 否 | - | EC2检测用访问密钥ID |
| EC2_SECRET_ACCESS_KEY | 否 | - | EC2检测用密钥 |
| K8S_NAMESPACE | 是 | monitoring | K8s命名空间 |
| NODEGROUP | 否 | primary | 节点组名称 |
| PORT | 否 | 8080 | 服务端口 |
| CRON_SCHEDULE | 否 | 0 1 * * * | 定时任务调度 |
| CMD_TIMEOUT | 否 | 10 | 命令超时时间（秒） |
| **前端Deployment** | | | |
| PORT | 否 | 5000 | 前端服务端口 |
| AWS_REGION | 是 | - | AWS区域 |
| K8S_NAMESPACE | 是 | monitoring | K8s命名空间 |
| AWS_ACCESS_KEY_ID | 否* | - | AWS访问密钥ID |
| AWS_SECRET_ACCESS_KEY | 否* | - | AWS密钥 |
| AWS_AKSK | 否 | - | 跨账号AKSK配置（JSON） |
| LITELLM_ENDPOINT | 否 | - | LiteLLM服务端点 |
| LLM_MODEL | 否 | - | LLM模型名称 |

*注：如果使用EC2实例角色，则AKSK不是必需的

### B. 端口使用清单

| 端口 | 组件 | 协议 | 用途 |
|------|------|------|------|
| 8080 | 后端DaemonSet | TCP | 健康检查、P2P测试、API接口 |
| 5000 | 前端服务 | TCP | Web界面、RESTful API |
| 4000 | LiteLLM（可选） | TCP | LLM推理服务 |

### C. AWS API调用清单

**DynamoDB:**
- CreateTable
- DescribeTable
- PutItem
- GetItem
- UpdateItem
- Query
- Scan

**EC2:**
- DescribeInstances
- DescribeSubnets
- DescribeRouteTables
- DescribeSecurityGroups
- DescribeNetworkAcls
- DescribeTransitGateways
- DescribeTransitGatewayRouteTables
- DescribeTransitGatewayAttachments
- DescribeTransitGatewayPeeringAttachments
- DescribeTransitGatewayVpcAttachments
- DescribeVpcEndpoints
- SearchTransitGatewayRoutes

**ECR:**
- GetAuthorizationToken
- BatchCheckLayerAvailability
- GetDownloadUrlForLayer
- BatchGetImage

### D. 故障代码速查表

| 错误代码 | 含义 | 解决方案 |
|---------|------|---------|
| ImagePullBackOff | 无法拉取镜像 | 检查ECR登录、镜像是否存在 |
| CrashLoopBackOff | Pod不断崩溃 | 查看日志、检查配置 |
| Error: no such host | DNS解析失败 | 检查网络、CoreDNS |
| AccessDenied | AWS权限不足 | 检查IAM策略 |
| ResourceNotFound | DynamoDB表不存在 | 创建DynamoDB表 |
| Timeout | 连接超时 | 检查网络、安全组 |


## 📝 变更日志

| 日期 | 版本 | 变更内容 |
|------|------|---------|
| 2025-02-10 | v1.0 | 初始版本，完整部署方案 |

---

## ✅ 部署检查清单

部署完成后，请确认以下项目：

- [ ] AWS凭证已正确配置
- [ ] DynamoDB表已创建（node-info, connectivity-details）
- [ ] ECR仓库已创建
- [ ] 镜像已构建并推送到ECR
- [ ] Kubernetes Namespace已创建
- [ ] RBAC资源已部署
- [ ] Secret已创建并包含正确的凭证
- [ ] 后端DaemonSet已部署，所有节点上有Pod运行
- [ ] 前端Deployment已部署，Pod状态为Running
- [ ] Service已创建，可以访问前端界面
- [ ] 健康检查正常（/health端点返回200）
- [ ] 连通性测试功能正常
- [ ] 数据已写入DynamoDB
- [ ] 日志无ERROR级别错误
- [ ] 网络策略已配置（如需要）
- [ ] 监控告警已配置（如需要）

---

**部署愉快！如有问题，请参考第10章节的故障排查指南。**
