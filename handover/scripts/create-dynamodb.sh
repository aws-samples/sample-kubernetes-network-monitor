#!/bin/bash

# DynamoDB表创建脚本

set -e

# 检查环境变量
if [ -z "$AWS_REGION" ]; then
    echo "❌ 请设置AWS_REGION环境变量"
    echo "示例: export AWS_REGION=your-region"
    exit 1
fi

echo "创建DynamoDB表..."
echo "使用AWS区域: $AWS_REGION"

# 创建 node-info 表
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
    --region $AWS_REGION > /dev/null 2>&1 || echo "node-info表已存在"

# 创建 connectivity-details 表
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
    --region $AWS_REGION > /dev/null 2>&1 || echo "connectivity-details表已存在"

echo "✅ DynamoDB表创建完成"
