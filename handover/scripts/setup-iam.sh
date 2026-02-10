#!/bin/bash

# IAM设置脚本 - 创建OIDC提供商、IAM角色和策略

set -euo pipefail  # 更严格的错误处理

# 验证函数
validate_aws_cli() {
    if ! command -v aws &> /dev/null; then
        echo "❌ AWS CLI 未安装"
        exit 1
    fi
    
    if ! aws sts get-caller-identity &> /dev/null; then
        echo "❌ AWS CLI 未配置或无权限"
        exit 1
    fi
}

# 检查必需的环境变量
if [ -z "$CLUSTER_NAME" ] || [ -z "$AWS_REGION" ] || [ -z "$AWS_ACCOUNT_ID" ] || [ -z "$OIDC_ISSUER" ]; then
    echo "❌ 请设置以下环境变量："
    echo "export CLUSTER_NAME=your-cluster-name"
    echo "export AWS_REGION=your-aws-region"
    echo "export AWS_ACCOUNT_ID=your-account-id"
    echo "export OIDC_ISSUER=your-oidc-issuer-url"
    echo ""
    echo "获取OIDC URL命令："
    echo "aws eks describe-cluster --name YOUR_CLUSTER_NAME --query \"cluster.identity.oidc.issuer\" --output text"
    exit 1
fi

NAMESPACE="monitoring"
SERVICE_ACCOUNT="network-monitor"

# 验证AWS CLI
validate_aws_cli

echo "设置IAM角色和策略..."
echo "集群名称: $CLUSTER_NAME"
echo "AWS区域: $AWS_REGION"
echo "账户ID: $AWS_ACCOUNT_ID"

# 1. 创建OIDC身份提供商
echo "创建OIDC身份提供商..."
OIDC_ID=$(echo $OIDC_ISSUER | cut -d '/' -f 5)
aws iam create-open-id-connect-provider \
    --url $OIDC_ISSUER \
    --thumbprint-list 9e99a48a9960b14926bb7f3b02e22da2b0ab7280 \
    --client-id-list sts.amazonaws.com \
    --region $AWS_REGION 2>/dev/null || echo "OIDC提供商已存在"

# 2. 创建IAM策略
echo "创建IAM策略..."
cat > /tmp/network-monitor-policy.json << EOF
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
                "dynamodb:UpdateItem",
                "dynamodb:DeleteItem"
            ],
            "Resource": [
                "arn:aws:dynamodb:${AWS_REGION}:${AWS_ACCOUNT_ID}:table/node-info",
                "arn:aws:dynamodb:${AWS_REGION}:${AWS_ACCOUNT_ID}:table/connectivity-details"
            ]
        }
    ]
}
EOF

aws iam create-policy \
    --policy-name NetworkMonitorDynamoDBPolicy \
    --policy-document file:///tmp/network-monitor-policy.json \
    --region $AWS_REGION 2>/dev/null || echo "策略已存在"

# 3. 创建IAM角色
echo "创建IAM角色..."
cat > /tmp/trust-policy.json << EOF
{
    "Version": "2012-10-17",
    "Statement": [
        {
            "Effect": "Allow",
            "Principal": {
                "Federated": "arn:aws:iam::${AWS_ACCOUNT_ID}:oidc-provider/oidc.eks.${AWS_REGION}.amazonaws.com/id/${OIDC_ID}"
            },
            "Action": "sts:AssumeRoleWithWebIdentity",
            "Condition": {
                "StringEquals": {
                    "oidc.eks.${AWS_REGION}.amazonaws.com/id/${OIDC_ID}:sub": "system:serviceaccount:${NAMESPACE}:${SERVICE_ACCOUNT}",
                    "oidc.eks.${AWS_REGION}.amazonaws.com/id/${OIDC_ID}:aud": "sts.amazonaws.com"
                }
            }
        }
    ]
}
EOF

aws iam create-role \
    --role-name NetworkMonitorRole \
    --assume-role-policy-document file:///tmp/trust-policy.json \
    --region $AWS_REGION 2>/dev/null || echo "角色已存在"

# 4. 附加策略到角色
echo "附加策略到角色..."
aws iam attach-role-policy \
    --role-name NetworkMonitorRole \
    --policy-arn arn:aws:iam::${AWS_ACCOUNT_ID}:policy/NetworkMonitorDynamoDBPolicy \
    --region $AWS_REGION

# 清理临时文件
rm -f /tmp/network-monitor-policy.json /tmp/trust-policy.json

echo "✅ IAM设置完成"
echo "📋 下一步: 在 k8s/rbac.yaml 中取消注释并设置IAM角色注解："
echo "annotations:"
echo "  eks.amazonaws.com/role-arn: arn:aws:iam::${AWS_ACCOUNT_ID}:role/NetworkMonitorRole"
