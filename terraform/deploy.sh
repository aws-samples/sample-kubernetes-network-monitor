#!/bin/bash

set -e

echo "🚀 开始部署EKS集群..."

# 检查AWS CLI配置
if ! aws sts get-caller-identity > /dev/null 2>&1; then
    echo "❌ AWS CLI未配置或无权限，请先运行 aws configure"
    exit 1
fi

# 初始化Terraform
echo "📦 初始化Terraform..."
terraform init

# 验证配置
echo "🔍 验证Terraform配置..."
terraform validate

# 查看执行计划
echo "📋 查看执行计划..."
terraform plan

# 确认部署
read -p "是否继续部署? (y/N): " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "❌ 部署已取消"
    exit 1
fi

# 执行部署
echo "🏗️ 开始部署..."
terraform apply -auto-approve

# 获取集群信息
echo "📝 获取集群信息..."
CLUSTER_NAME=$(terraform output -raw cluster_name)
AWS_REGION=$(terraform output -raw aws_region || echo "us-west-2")

# 更新kubeconfig
echo "⚙️ 更新kubeconfig..."
aws eks update-kubeconfig --region $AWS_REGION --name $CLUSTER_NAME

# 验证集群连接
echo "✅ 验证集群连接..."
kubectl get nodes

echo "🎉 EKS集群部署完成!"
echo "集群名称: $CLUSTER_NAME"
echo "区域: $AWS_REGION"
echo ""
echo "下一步:"
echo "1. 构建并推送监控镜像"
echo "2. 部署DaemonSet: kubectl apply -f ../network-monitor-daemonset.yaml"
