# K8s网络监控应用

这个目录包含K8s网络监控系统的Go应用代码。

## 文件结构

```
app/
├── main.go          # 主应用程序
├── Dockerfile       # 容器构建文件
├── go.mod          # Go模块依赖
├── go.sum          # Go依赖校验
├── build.sh        # 构建脚本
└── README.md       # 本文档
```

## 功能特性

- **网络连通性监控**: 自动测试Pod间HTTP连通性和延迟
- **三种执行模式**: 
  - `INITIAL`: Pod初始化后执行
  - `SCHEDULED`: 基于cron定时执行
  - `MANUAL_TRIGGER`: 通过API手动触发
- **统一执行流程**: 上报节点信息 → 等待5分钟 → 连通性测试
- **DynamoDB集成**: 测试结果持久化存储
- **API接口**: 健康检查和手动触发端点

## 构建和部署

### 本地构建
```bash
# 构建最新版本
./build.sh

# 构建指定版本
./build.sh v1.0.0
```

### 手动构建
```bash
# 构建镜像
docker buildx build --platform linux/amd64 -t network-monitor:latest .

# 推送到ECR
docker tag network-monitor:latest your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor:latest
docker push your-account-id.dkr.ecr.us-west-2.amazonaws.com/network-monitor:latest
```

## 环境变量

| 变量名 | 描述 | 默认值 |
|--------|------|--------|
| `NODE_IP` | 节点IP地址 | 从K8s字段获取 |
| `POD_IP` | Pod IP地址 | 从K8s字段获取 |
| `NODE_NAME` | 节点名称 | 从K8s字段获取 |
| `CLUSTER_NAME` | 集群名称 | 需要配置 |
| `AWS_REGION` | AWS区域 | us-west-2 |
| `CRON_SCHEDULE` | Cron调度表达式 | "0 1 * * *" |

## API接口

### 健康检查
```bash
GET /health
```

### 手动触发测试
```bash
POST /trigger-test
```

## 开发

### 依赖管理
```bash
# 下载依赖
go mod download

# 更新依赖
go mod tidy
```

### 本地运行
```bash
# 设置环境变量
export NODE_IP=127.0.0.1
export POD_IP=127.0.0.1
export NODE_NAME=local-node
export CLUSTER_NAME=local-cluster
export CRON_SCHEDULE="0 1 * * *"

# 运行应用
go run main.go
```
