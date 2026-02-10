#!/bin/bash

# 网络监控系统一键部署脚本（可选使用）
# 推荐使用README中的分步部署方式

set -e

NAMESPACE="monitoring"

echo "🚀 开始一键部署网络监控系统..."
echo "⚠️  推荐使用README中的分步部署方式以便更好地控制和排错"
echo ""

read -p "是否继续一键部署？(y/N): " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "已取消部署。请参考README进行分步部署。"
    exit 0
fi

# 1. 创建DynamoDB表
echo "1️⃣ 创建DynamoDB表..."
./scripts/create-dynamodb.sh

# 2. 创建命名空间
echo "2️⃣ 创建命名空间..."
kubectl apply -f k8s/namespace.yaml

# 3. 部署RBAC配置
echo "3️⃣ 部署RBAC配置..."
kubectl apply -f k8s/rbac.yaml

# 4. 部署后端DaemonSets
echo "4️⃣ 部署后端DaemonSet..."
kubectl apply -f k8s/backend-daemonset.yaml

# 5. 部署前端
echo "5️⃣ 部署前端..."
kubectl apply -f k8s/frontend.yaml

# 6. 等待Pod就绪
echo "6️⃣ 等待Pod就绪..."
echo "等待后端Pod..."
kubectl wait --for=condition=ready pod -l app=network-monitor -n $NAMESPACE --timeout=300s
kubectl wait --for=condition=ready pod -l app=network-monitor-frontend -n $NAMESPACE --timeout=300s

# 7. 验证部署
echo "7️⃣ 验证部署..."
./scripts/verify-deployment.sh

echo "✅ 一键部署完成！"
echo ""
echo "📋 注意事项："
echo "   - 如需IAM权限，请手动运行: ./scripts/setup-iam.sh"
echo "   - 确保K8s集群有访问DynamoDB的权限"
echo "   - 如有问题，请使用分步部署方式进行排错"
