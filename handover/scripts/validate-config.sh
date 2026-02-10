#!/bin/bash

# 配置验证脚本 - 检查部署前的配置是否正确

set -euo pipefail

RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

print_status() {
    if [ "$2" = "OK" ]; then
        echo -e "${GREEN}✅ $1${NC}"
    elif [ "$2" = "WARN" ]; then
        echo -e "${YELLOW}⚠️  $1${NC}"
    else
        echo -e "${RED}❌ $1${NC}"
    fi
}

echo "🔍 验证部署配置..."

# 1. 检查环境变量
echo "1. 检查环境变量..."
if [ -n "${AWS_ACCOUNT_ID:-}" ]; then
    print_status "AWS_ACCOUNT_ID: $AWS_ACCOUNT_ID" "OK"
else
    print_status "AWS_ACCOUNT_ID 未设置" "ERROR"
fi

if [ -n "${AWS_REGION:-}" ]; then
    print_status "AWS_REGION: $AWS_REGION" "OK"
else
    print_status "AWS_REGION 未设置" "ERROR"
fi

if [ -n "${CLUSTER_NAME:-}" ]; then
    print_status "CLUSTER_NAME: $CLUSTER_NAME" "OK"
else
    print_status "CLUSTER_NAME 未设置" "WARN"
fi

# 2. 检查配置文件中的占位符
echo "2. 检查配置文件..."
if grep -q "YOUR_ACCOUNT_ID" k8s/*.yaml; then
    print_status "配置文件中仍有 YOUR_ACCOUNT_ID 占位符" "ERROR"
else
    print_status "配置文件中的账户ID已更新" "OK"
fi

if grep -q "YOUR_REGION" k8s/*.yaml; then
    print_status "配置文件中仍有 YOUR_REGION 占位符" "ERROR"
else
    print_status "配置文件中的区域已更新" "OK"
fi

# 3. 检查AWS CLI
echo "3. 检查AWS CLI..."
if command -v aws &> /dev/null; then
    print_status "AWS CLI 已安装" "OK"
    if aws sts get-caller-identity &> /dev/null; then
        print_status "AWS CLI 已配置" "OK"
    else
        print_status "AWS CLI 未配置或无权限" "ERROR"
    fi
else
    print_status "AWS CLI 未安装" "ERROR"
fi

# 4. 检查kubectl
echo "4. 检查kubectl..."
if command -v kubectl &> /dev/null; then
    print_status "kubectl 已安装" "OK"
    if kubectl cluster-info &> /dev/null; then
        print_status "kubectl 已连接到集群" "OK"
    else
        print_status "kubectl 未连接到集群" "ERROR"
    fi
else
    print_status "kubectl 未安装" "ERROR"
fi

echo "✅ 配置验证完成"
