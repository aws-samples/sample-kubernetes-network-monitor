#!/bin/bash

# 部署验证脚本

set -e

NAMESPACE="monitoring"

# 检查环境变量
if [ -z "$AWS_REGION" ]; then
    echo "⚠️  AWS_REGION环境变量未设置，使用默认区域检查"
    AWS_REGION="us-west-2"
fi

echo "验证部署状态..."

# 1. 检查Pod状态
echo "1. 检查Pod状态..."
kubectl get pods -n $NAMESPACE -o wide

# 2. 检查服务状态
echo "2. 检查服务状态..."
kubectl get svc -n $NAMESPACE

# 3. 测试后端健康检查
echo "3. 测试后端健康检查..."
POD_NAME=$(kubectl get pods -n $NAMESPACE -l app=network-monitor -o jsonpath='{.items[0].metadata.name}')
kubectl exec -n $NAMESPACE $POD_NAME -- wget -qO- http://localhost:8080/health

# 4. 测试前端API
echo "4. 测试前端API..."
FRONTEND_URL=$(kubectl get svc network-monitor-frontend-service -n $NAMESPACE -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || echo "")
if [ ! -z "$FRONTEND_URL" ]; then
    echo "前端URL: http://$FRONTEND_URL"
    curl -s "http://$FRONTEND_URL/api/nodes" | head -100
else
    echo "前端LoadBalancer未就绪"
fi

# 5. 检查DynamoDB表
echo "5. 检查DynamoDB表..."
aws dynamodb list-tables --region $AWS_REGION --query 'TableNames[?contains(@, `node-info`) || contains(@, `connectivity-details`)]' --output table

echo "✅ 验证完成"
