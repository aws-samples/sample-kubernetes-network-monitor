#!/bin/bash

set -e

echo "🗑️ 准备销毁EKS集群..."

# 确认销毁
read -p "⚠️ 这将删除所有资源，确定要继续吗? (y/N): " -n 1 -r
echo
if [[ ! $REPLY =~ ^[Yy]$ ]]; then
    echo "❌ 销毁已取消"
    exit 1
fi

# 再次确认
read -p "🚨 最后确认，这将删除EKS集群和所有相关资源! (yes/no): " -r
echo
if [[ ! $REPLY == "yes" ]]; then
    echo "❌ 销毁已取消"
    exit 1
fi

echo "🏗️ 开始销毁资源..."
terraform destroy -auto-approve

echo "✅ 所有资源已销毁完成!"
