#!/bin/bash

# K8s网络监控应用构建脚本

set -e

ECR_URI="your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor"
TAG=${1:-latest}

echo "构建K8s网络监控应用..."
echo "镜像: $ECR_URI:$TAG"

# 构建并推送镜像
docker buildx build --platform linux/amd64 -t $ECR_URI:$TAG . --push

echo "构建完成: $ECR_URI:$TAG"
