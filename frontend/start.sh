#!/bin/bash

# K8s网络监控前端启动脚本 (Node.js版本)

set -e

echo "🚀 启动K8s网络监控前端 (Node.js + Vue.js)..."

# 检查AWS凭证
if [ ! -f ~/.aws/credentials ]; then
    echo "⚠️  警告: 未找到AWS凭证文件 ~/.aws/credentials"
    echo "请确保已配置AWS凭证或设置环境变量"
fi

# 构建并启动容器
echo "🔨 构建前端镜像..."
docker-compose build

echo "🎯 启动前端服务..."
docker-compose up -d

echo "✅ 前端服务已启动!"
echo "🌐 访问地址: http://localhost:5000"
echo ""
echo "📋 管理命令:"
echo "  查看日志: docker-compose logs -f"
echo "  查看状态: docker-compose ps"
echo "  停止服务: docker-compose down"
