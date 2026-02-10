# 构建阶段
FROM golang:1.24-alpine AS builder

WORKDIR /app

# 设置Go代理
ENV GOPROXY=https://goproxy.cn,direct

# 复制依赖文件
COPY go.mod go.sum ./

# 下载依赖
RUN go mod download

# 复制源代码
COPY main.go ./

# 更新依赖
RUN go mod tidy

# 构建应用
RUN CGO_ENABLED=0 GOOS=linux GOARCH=amd64 go build -o network-monitor main.go

# 运行阶段
FROM alpine:latest

# 安装CA证书和网络诊断工具
RUN apk --no-cache add ca-certificates iputils busybox-extras mtr

WORKDIR /root/

# 从构建阶段复制二进制文件
COPY --from=builder /app/network-monitor .

# 创建非root用户
RUN adduser -D -s /bin/sh appuser

# 切换到非root用户
USER appuser

# 暴露端口
EXPOSE 8080

# 运行应用
CMD ["./network-monitor"]
