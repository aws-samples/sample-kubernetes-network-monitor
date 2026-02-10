# EKS集群部署

这个Terraform配置用于部署用于网络监控测试的EKS集群。

## 架构组件

- **VPC**: 10.0.0.0/16 CIDR
- **公有子网**: 2个，用于NAT网关和负载均衡器
- **私有子网**: 2个，用于EKS节点
- **EKS集群**: Kubernetes 1.28
- **节点组**: 3个t3.medium实例
- **DynamoDB表**: node-info 和 network-connectivity
- **IAM角色**: 包含DynamoDB访问权限

## 部署步骤

### 1. 准备环境

```bash
# 安装必要工具
brew install terraform kubectl awscli

# 配置AWS凭证
aws configure
```

### 2. 配置变量

```bash
# 复制配置文件
cp terraform.tfvars.example terraform.tfvars

# 编辑配置（可选）
vim terraform.tfvars
```

### 3. 部署集群

```bash
# 使用部署脚本
chmod +x deploy.sh
./deploy.sh

# 或手动执行
terraform init
terraform plan
terraform apply
```

### 4. 验证部署

```bash
# 检查节点
kubectl get nodes

# 检查DynamoDB表
aws dynamodb list-tables
```

## 清理资源

```bash
# 使用销毁脚本
chmod +x destroy.sh
./destroy.sh

# 或手动执行
terraform destroy
```

## 成本估算

基于默认配置（us-west-2区域）：
- EKS集群: ~$73/月
- 3个t3.medium实例: ~$100/月
- NAT网关: ~$45/月
- DynamoDB: 按需付费
- **总计**: ~$220/月

## 注意事项

1. 确保AWS账户有足够的权限创建EKS、VPC、IAM等资源
2. 部署完成后记得更新kubeconfig
3. 测试完成后及时销毁资源以避免费用
4. DynamoDB表使用按需付费模式，适合测试环境
