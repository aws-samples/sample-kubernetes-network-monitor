# K8s网络监控系统

基于Go语言开发的Kubernetes网络连通性监控系统，通过DaemonSet部署在每个节点上，自动监控Pod间网络连通性。

## 项目结构

```
├── app/                    # Go后端应用
├── frontend/              # Web前端应用  
├── terraform/             # 基础设施代码
├── handover/              # 🎯 完整部署包
│   ├── deploy.sh          # 主部署脚本
│   ├── scripts/           # 部署脚本
│   │   ├── build-and-push.sh       # 构建和推送镜像
│   │   ├── setup-iam.sh            # IAM角色和策略创建（可选）
│   │   ├── create-dynamodb.sh       # DynamoDB表创建
│   │   ├── verify-deployment.sh     # 部署验证
│   │   └── validate-config.sh      # 配置验证
│   └── k8s/              # Kubernetes配置
│       ├── namespace.yaml          # 命名空间
│       ├── rbac.yaml               # RBAC配置
│       ├── backend-daemonset.yaml  # 后端DaemonSet
│       ├── backend-primary.yaml    # nodegroup=primary的后端DaemonSet
│       ├── backend-secondary.yaml  # nodegroup=secondary的后端DaemonSet
│       ├── backend-tertiary.yaml   # nodegroup=tertiary的后端DaemonSet
│       └── frontend.yaml           # 前端部署和服务
└── README.md             # 项目说明
```

## 功能特性

- 🚀 **自动部署**: 通过DaemonSet确保每个节点运行一个监控Pod
- 📊 **连通性监控**: 自动测试Pod间HTTP连通性和延迟
- 💾 **数据持久化**: 测试结果存储到DynamoDB
- ⏰ **多种触发方式**: 初始化、定时调度、手动触发
- 🔍 **状态追踪**: 直观显示连通性测试整体状态
- 🌐 **API接口**: 提供健康检查和手动触发接口

## 系统架构

### 应用层
- **Go应用**: 网络监控核心逻辑
- **健康检查服务**: HTTP端点 `:8080/health`
- **手动触发接口**: HTTP端点 `:8080/trigger-test`

### 基础设施层
- **EKS集群**: Kubernetes运行环境
- **DynamoDB**: 数据存储
- **ECR**: 容器镜像仓库
- **VPC网络**: 跨可用区部署

## 快速部署

### 第一步：权限配置

#### 设置环境变量（推荐）

```bash
# 设置基本环境变量
export AWS_ACCOUNT_ID=your-account-id
export AWS_REGION=your-region
export CLUSTER_NAME=your-cluster-name

# 设置镜像标签
export BACKEND_TAG=v2.5
export FRONTEND_TAG=latest

# 获取OIDC URL（仅EKS需要）
export OIDC_ISSUER=$(aws eks describe-cluster --name $CLUSTER_NAME --query "cluster.identity.oidc.issuer" --output text)
```

#### 节点IAM权限配置

本系统需要访问DynamoDB来存储监控数据。使用IRSA（ServiceAccount IAM角色）配置AWS权限过程如下：

1. 创建IAM角色和策略
```bash
./handover/scripts/setup-iam.sh
```

2. 为ServiceAccount添加注解：
```bash
kubectl annotate serviceaccount network-monitor -n monitoring \
  eks.amazonaws.com/role-arn=arn:aws:iam::${AWS_ACCOUNT_ID}:role/NetworkMonitorRole
```

### 第二步：构建和推送镜像

#### 使用自动化脚本构建

```bash
# 进入handover目录
cd handover

# 执行构建脚本
chmod +x scripts/build-and-push.sh
./scripts/build-and-push.sh ${AWS_ACCOUNT_ID} ${AWS_REGION}
```

### 第三步：配置修改

#### 批量替换配置

```bash
# 在k8s目录下执行
cd k8s
sed -i "s|YOUR_ACCOUNT_ID|$AWS_ACCOUNT_ID|g" *.yaml
sed -i "s|YOUR_REGION|$AWS_REGION|g" *.yaml
sed -i "s|YOUR_AWS_REGION|$AWS_REGION|g" *.yaml
sed -i "s|YOUR_CLUSTER_NAME|$CLUSTER_NAME|g" *.yaml
sed -i "s|YOUR_TAG|$BACKEND_TAG|g" backend-daemonset.yaml
sed -i "s|YOUR_TAG|$FRONTEND_TAG|g" frontend.yaml
```

#### 修改节点选择器（如需要）

```bash
# 如果您的节点标签不是nodegroup，请修改
# 例如使用environment标签：
sed -i 's|nodeSelector:|nodeSelector:\n  environment: prod|g' backend-daemonset.yaml
```

### 第四步：分步部署

```bash
# 1. 准备环境
aws sts get-caller-identity
kubectl cluster-info

# 2. 创建DynamoDB表
./scripts/create-dynamodb.sh

# 3. 创建命名空间
kubectl apply -f k8s/namespace.yaml

# 4. 部署RBAC配置
kubectl apply -f k8s/rbac.yaml

# 5. 部署后端DaemonSet
kubectl apply -f k8s/backend-daemonset.yaml

# 6. 部署前端
kubectl apply -f k8s/frontend.yaml

# 7. 验证部署
./scripts/verify-deployment.sh
```

### 一键部署（可选）

```bash
cd handover
chmod +x deploy.sh scripts/*.sh
./deploy.sh
```

### 单机代理二进制文件部署（可选）

```bash
cd app
GOOS=linux GOARCH=amd64 go build -o host_network_monitor host/main.go
 
#运行
export PORT=8080 && export NODEGROUP=${NODEGROUP} && export PEER_HOSTS=${PEER_HOSTS} && export AWS_REGION=us-east-1 && export AWS_ACCESS_KEY_ID=${YOUR_ACCESS_KEY_ID} && export AWS_SECRET_ACCESS_KEY=${YOUR_ACCESS_KEY} && ./host_network_monitor
```

## AWS权限配置

### EKS + IAM角色（推荐）

1. **创建OIDC身份提供商**
   ```bash
   aws iam create-open-id-connect-provider \
       --url $OIDC_ISSUER \
       --thumbprint-list 9e99a48a9960b14926bb7f3b02e22da2b0ab7280 \
       --client-id-list sts.amazonaws.com
   ```

2. **创建IAM策略和角色**
   ```bash
   # 使用自动化脚本
   ./scripts/setup-iam.sh
   ```

3. **配置ServiceAccount**
   ```yaml
   # 在k8s/rbac.yaml中取消注释
   annotations:
     eks.amazonaws.com/role-arn: arn:aws:iam::$AWS_ACCOUNT_ID:role/NetworkMonitorRole
   ```

## 客户已有K8s环境的资源识别

如果您使用的是已有的K8s集群，以下资源可能已经存在，**无需重复创建**：

### 可跳过的K8s初始化资源

1. **Namespace（命名空间）**
    - 检查命令: `kubectl get namespace monitoring`
    - 跳过条件: 如果已有 `monitoring` 命名空间

2. **ClusterRole（集群角色）**
    - 检查命令: `kubectl get clusterrole network-monitor`
    - 跳过条件: 如果已有类似的集群角色

3. **ClusterRoleBinding（集群角色绑定）**
    - 检查命令: `kubectl get clusterrolebinding network-monitor`
    - 跳过条件: 如果已有绑定

### 必须创建的应用资源

- **ServiceAccount** - 需要特定IAM注解
- **DaemonSets** - 应用特有工作负载
- **Frontend Deployment & Service** - 应用服务
- **DynamoDB表** - 应用数据存储

## 故障排除

### 常见问题

1. **IAM权限错误**
    - 检查OIDC提供商是否正确创建
    - 验证ServiceAccount注解是否正确

2. **Pod启动失败**
    - 检查镜像是否存在且可访问
    - 验证节点选择器是否匹配

3. **DynamoDB访问失败**
    - 确认表已创建
    - 检查IAM策略权限

### 日志查看

```bash
# 查看后端日志
kubectl logs -l app=network-monitor -n monitoring

# 查看前端日志
kubectl logs -l app=network-monitor-frontend -n monitoring

# 重新部署
kubectl delete -f k8s/backend-daemonsets.yaml
kubectl apply -f k8s/backend-daemonsets.yaml
```

## 访问信息

```bash
# 获取前端URL
kubectl get svc network-monitor-frontend-service -n monitoring

# 测试后端健康检查
POD_NAME=$(kubectl get pods -n monitoring -l app=network-monitor -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n monitoring $POD_NAME -- wget -qO- http://localhost:8080/health
```

## 清理资源

```bash
# 删除Kubernetes资源
kubectl delete namespace monitoring

# 删除DynamoDB表
aws dynamodb delete-table --table-name node-info --region $AWS_REGION
aws dynamodb delete-table --table-name connectivity-details --region $AWS_REGION

# 删除IAM资源
aws iam detach-role-policy --role-name NetworkMonitorRole --policy-arn arn:aws:iam::$AWS_ACCOUNT_ID:policy/NetworkMonitorDynamoDBPolicy
aws iam delete-role --role-name NetworkMonitorRole
aws iam delete-policy --policy-arn arn:aws:iam::$AWS_ACCOUNT_ID:policy/NetworkMonitorDynamoDBPolicy
```

## 技术栈

- **语言**: Go 1.24
- **容器**: Docker + Alpine Linux
- **编排**: Kubernetes (EKS)
- **存储**: DynamoDB
- **网络**: VPC + 私有子网
- **基础设施**: Terraform
- **镜像仓库**: ECR

## Security

See [CONTRIBUTING](CONTRIBUTING.md#security-issue-notifications) for more information.

## License

This library is licensed under the MIT-0 License. See the LICENSE file.

