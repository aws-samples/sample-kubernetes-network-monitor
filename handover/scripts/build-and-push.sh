#!/bin/bash

# 构建和推送前后端镜像脚本
# 使用方法: ./build-and-push.sh YOUR_ACCOUNT_ID YOUR_REGION

set -e

# 检查参数
if [ $# -ne 2 ]; then
    echo "使用方法: $0 <AWS_ACCOUNT_ID> <AWS_REGION>"
    echo "示例: $0 your-account-id your-region"
    exit 1
fi

ACCOUNT_ID=$1
REGION=$2
REGISTRY="${ACCOUNT_ID}.dkr.ecr.${REGION}.amazonaws.com"

echo "🚀 开始构建和推送镜像..."
echo "账户ID: $ACCOUNT_ID"
echo "区域: $REGION"
echo "镜像仓库: $REGISTRY"

# 1. 登录ECR
echo "1️⃣ 登录ECR..."
aws ecr get-login-password --region $REGION | docker login --username AWS --password-stdin $REGISTRY

# 2. 创建ECR仓库（如果不存在）
echo "2️⃣ 创建ECR仓库..."
aws ecr create-repository --repository-name network-monitor --region $REGION 2>/dev/null || echo "后端仓库已存在"
aws ecr create-repository --repository-name network-monitor-frontend --region $REGION 2>/dev/null || echo "前端仓库已存在"

# 3. 构建后端镜像
echo "3️⃣ 构建后端镜像..."
cd ../app
docker build --platform linux/amd64 -t ${REGISTRY}/network-monitor:v2.5 .

# 4. 构建前端镜像
echo "4️⃣ 构建前端镜像..."
cd ../frontend
docker build --platform linux/amd64 -t ${REGISTRY}/network-monitor-frontend:latest .

# 5. 推送镜像
echo "5️⃣ 推送镜像..."
docker push ${REGISTRY}/network-monitor:v2.5
docker push ${REGISTRY}/network-monitor-frontend:latest

# 6. 验证镜像
echo "6️⃣ 验证镜像..."
aws ecr list-images --repository-name network-monitor --region $REGION --query 'imageIds[0].imageTag' --output text
aws ecr list-images --repository-name network-monitor-frontend --region $REGION --query 'imageIds[0].imageTag' --output text

echo "✅ 镜像构建和推送完成！"
echo ""
echo "📋 下一步："
echo "   1. 修改 handover/k8s/*.yaml 中的镜像地址为:"
echo "      ${REGISTRY}/network-monitor:v2.5"
echo "      ${REGISTRY}/network-monitor-frontend:latest"
echo "   2. 完成其他配置修改"
echo "   3. 执行部署: cd handover && ./deploy.sh"
