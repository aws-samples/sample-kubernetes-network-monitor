# K8s网络监控系统 - 部署指南

## 前置要求

### 1. AWS IAM权限配置（必需）

系统需要访问DynamoDB存储监控数据。必须为EKS节点IAM角色添加DynamoDB访问权限。

#### 自动配置脚本

```bash
# 找到节点IAM角色并添加DynamoDB权限
NODE_ROLE=$(aws iam list-roles --query "Roles[?contains(RoleName, 'node-group-role')].RoleName" --output text | head -1)
echo "节点IAM角色: $NODE_ROLE"

# 创建DynamoDB权限策略
cat > /tmp/dynamodb-policy.json << 'EOF'
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Action": [
                "dynamodb:PutItem",
                "dynamodb:GetItem",
                "dynamodb:Query",
                "dynamodb:Scan",
                "dynamodb:UpdateItem"
            ],
            "Resource": [
                "arn:aws:dynamodb:*:*:table/node-info",
                "arn:aws:dynamodb:*:*:table/connectivity-details"
            ]
        }
    ]
}
EOF

# 添加策略到节点角色
aws iam put-role-policy \
  --role-name $NODE_ROLE \
  --policy-name DynamoDBAccess \
  --policy-document file:///tmp/dynamodb-policy.json

echo "✅ DynamoDB权限已添加到节点角色"
```

#### 手动配置步骤

1. 在AWS控制台找到EKS节点组的IAM角色
2. 添加内联策略，名称：`DynamoDBAccess`
3. 使用上述JSON策略内容

#### 所需权限说明

| 权限 | 用途 |
|------|------|
| `dynamodb:PutItem` | 写入节点信息和连通性测试结果 |
| `dynamodb:GetItem` | 读取现有节点信息 |
| `dynamodb:Query` | 查询特定日期的节点数据 |
| `dynamodb:Scan` | 扫描所有节点数据 |
| `dynamodb:UpdateItem` | 更新节点连通性状态 |

#### 访问的DynamoDB表

- `node-info`: 存储节点基本信息和连通性状态
- `connectivity-details`: 存储详细的连通性测试结果

### 2. Kubernetes配置要求

#### hostNetwork配置

Pod必须启用 `hostNetwork: true` 才能访问节点的EC2 Instance Metadata Service (IMDS)获取IAM凭证。

在 `backend-daemonset.yaml` 和 `frontend.yaml` 中确保：

```yaml
spec:
  template:
    spec:
      hostNetwork: true  # 必需
      serviceAccountName: network-monitor
```

#### DynamoDB表创建

使用提供的脚本创建表：

```bash
cd handover
./scripts/create-dynamodb.sh
```

或手动创建：

```bash
# 创建 node-info 表
aws dynamodb create-table \
  --table-name node-info \
  --attribute-definitions \
    AttributeName=date,AttributeType=S \
    AttributeName=node_ip,AttributeType=S \
  --key-schema \
    AttributeName=date,KeyType=HASH \
    AttributeName=node_ip,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST \
  --region us-west-2

# 创建 connectivity-details 表
aws dynamodb create-table \
  --table-name connectivity-details \
  --attribute-definitions \
    AttributeName=node_ip,AttributeType=S \
    AttributeName=date,AttributeType=S \
  --key-schema \
    AttributeName=node_ip,KeyType=HASH \
    AttributeName=date,KeyType=RANGE \
  --billing-mode PAY_PER_REQUEST \
  --region us-west-2
```

### 3. 环境变量

确保以下环境变量正确配置：

| 变量名 | 说明 | 示例值 |
|--------|------|--------|
| `AWS_REGION` | AWS区域 | `us-west-2` |
| `CLUSTER_NAME` | EKS集群名称 | `your-cluster-name` |
| `NODE_IP` | 节点IP（自动注入） | `10.0.10.115` |
| `POD_IP` | Pod IP（自动注入） | `10.0.10.207` |
| `NODE_NAME` | 节点名称（自动注入） | `ip-10-0-10-115.us-west-2.compute.internal` |

## 快速部署

### 方式一：使用部署脚本

```bash
cd handover
chmod +x deploy.sh scripts/*.sh

# 设置环境变量
export AWS_ACCOUNT_ID=your-account-id
export AWS_REGION=your-region
export CLUSTER_NAME=your-cluster-name

# 执行部署
./deploy.sh
```

### 方式二：手动部署

```bash
# 1. 配置IAM权限（见上文）

# 2. 创建DynamoDB表
./scripts/create-dynamodb.sh

# 3. 构建和推送镜像
./scripts/build-and-push.sh

# 4. 部署到Kubernetes
kubectl apply -f k8s/namespace.yaml
kubectl apply -f k8s/rbac.yaml
kubectl apply -f k8s/backend-daemonset.yaml
kubectl apply -f k8s/frontend.yaml

# 5. 验证部署
./scripts/verify-deployment.sh
```

## 验证部署

### 检查Pod状态

```bash
kubectl get pods -n monitoring
```

预期输出：
```
NAME                                        READY   STATUS    RESTARTS   AGE
network-monitor-xxxxx                       1/1     Running   0          2m
network-monitor-frontend-xxxxxx-xxxxx       1/1     Running   0          2m
```

### 检查日志

```bash
# Backend日志
kubectl logs -n monitoring -l app=network-monitor --tail=20

# Frontend日志
kubectl logs -n monitoring -l app=network-monitor-frontend --tail=20
```

成功的日志应该显示：
- Backend: `Node info reported to DynamoDB`
- Frontend: `Server running on port 5000`

### 测试API

```bash
# 获取Frontend URL
FRONTEND_URL=$(kubectl get svc network-monitor-frontend-service -n monitoring -o jsonpath='{.status.loadBalancer.ingress[0].hostname}')

# 测试API
curl http://${FRONTEND_URL}/api/nodes | jq '.success'
```

应该返回 `true`

## 故障排查

### 问题1: Pod无法访问DynamoDB

**症状**: 日志显示 `CredentialsError` 或 `no EC2 IMDS role found`

**解决方案**:
1. 确认节点IAM角色有DynamoDB权限
2. 确认Pod配置了 `hostNetwork: true`
3. 重启Pod: `kubectl rollout restart daemonset/network-monitor -n monitoring`

### 问题2: Frontend显示 "Invalid region in config"

**症状**: Frontend日志显示 `ConfigError: Invalid region`

**解决方案**:
```bash
kubectl set env deployment/network-monitor-frontend AWS_REGION=us-west-2 -n monitoring
```

### 问题3: 镜像拉取失败

**症状**: Pod状态为 `ImagePullBackOff`

**解决方案**:
1. 确认ECR仓库存在
2. 确认镜像已推送
3. 检查镜像名称和标签是否正确

## 清理资源

```bash
# 删除Kubernetes资源
kubectl delete namespace monitoring

# 删除DynamoDB表
aws dynamodb delete-table --table-name node-info --region us-west-2
aws dynamodb delete-table --table-name connectivity-details --region us-west-2

# 删除IAM策略（可选）
NODE_ROLE=$(aws iam list-roles --query "Roles[?contains(RoleName, 'node-group-role')].RoleName" --output text | head -1)
aws iam delete-role-policy --role-name $NODE_ROLE --policy-name DynamoDBAccess
```

## 安全说明

- ✅ 使用节点IAM角色，遵循最小权限原则
- ✅ 仅授予必需的DynamoDB操作权限
- ✅ 限制资源访问到特定的DynamoDB表
- ✅ 使用 `hostNetwork` 访问IMDS，避免额外的IRSA配置
- ✅ 所有代码已修复39个安全漏洞（详见 `安全修复总结.md`）

## 参考文档

- [README.md](README.md) - 项目概述
