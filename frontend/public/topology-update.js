// 更新的拓扑图绘制方法 - 支持nodegroup圆圈分组

// 替换原有的 calculateNodePositions 方法
function calculateNodePositions(width, height) {
    const centerX = width / 2;
    const centerY = height / 2;
    const nodeCount = this.filteredNodes.length;
    
    if (nodeCount === 0) return;
    
    // 根据缩放级别确定详细程度
    this.updateDetailLevel();
    
    // 按nodegroup分组
    const nodegroupGroups = this.groupNodesByNodegroup();
    const groupKeys = Object.keys(nodegroupGroups);
    
    this.topologyNodes = [];
    this.nodegroupPanels = [];
    
    if (this.topologyLayout === 'cluster' && groupKeys.length > 1) {
        // 集群布局 - 为每个nodegroup创建圆圈分组
        groupKeys.forEach((nodegroup, groupIndex) => {
            const groupNodes = nodegroupGroups[nodegroup];
            const groupNodeCount = groupNodes.length;
            
            // 计算组的中心位置
            let groupCenterX, groupCenterY;
            if (groupKeys.length === 2) {
                // 两个组：左右分布
                groupCenterX = groupIndex === 0 ? width * 0.3 : width * 0.7;
                groupCenterY = centerY;
            } else {
                // 多个组：圆形分布
                const groupRadius = Math.min(width, height) * 0.25;
                const groupAngle = (groupIndex / groupKeys.length) * 2 * Math.PI;
                groupCenterX = centerX + groupRadius * Math.cos(groupAngle);
                groupCenterY = centerY + groupRadius * Math.sin(groupAngle);
            }
            
            // 计算组内节点的圆圈半径
            const nodeRadius = Math.max(80, Math.min(150, groupNodeCount * 15));
            
            // 在组内圆形排列节点
            groupNodes.forEach((node, nodeIndex) => {
                let x, y;
                if (groupNodeCount === 1) {
                    x = groupCenterX;
                    y = groupCenterY;
                } else {
                    const angle = (nodeIndex / groupNodeCount) * 2 * Math.PI;
                    x = groupCenterX + nodeRadius * Math.cos(angle);
                    y = groupCenterY + nodeRadius * Math.sin(angle);
                }
                
                this.topologyNodes.push({
                    ...node,
                    x: x,
                    y: y,
                    radius: parseInt(this.nodeSize) || 20,
                    nodegroup: nodegroup,
                    isVisible: true,
                    groupCenterX: groupCenterX,
                    groupCenterY: groupCenterY,
                    groupRadius: nodeRadius + 40
                });
            });
            
            // 创建nodegroup圆圈面板
            this.nodegroupPanels.push({
                nodegroup: nodegroup,
                centerX: groupCenterX,
                centerY: groupCenterY,
                radius: nodeRadius + 40,
                nodeCount: groupNodeCount,
                healthyCount: groupNodes.filter(n => n.connectivity_status === 'ALL_SUCCESS').length
            });
        });
    } else {
        // 其他布局保持原有逻辑
        this.topologyNodes = this.filteredNodes.map((node, index) => {
            let x, y;
            
            if (this.topologyLayout === 'circle') {
                const radius = Math.min(width, height) * 0.35;
                const angle = (index / nodeCount) * 2 * Math.PI;
                x = centerX + radius * Math.cos(angle);
                y = centerY + radius * Math.sin(angle);
            } else if (this.topologyLayout === 'grid') {
                const cols = Math.ceil(Math.sqrt(nodeCount));
                const rows = Math.ceil(nodeCount / cols);
                const cellWidth = width * 0.8 / cols;
                const cellHeight = height * 0.8 / rows;
                const startX = width * 0.1;
                const startY = height * 0.1;
                
                const col = index % cols;
                const row = Math.floor(index / cols);
                x = startX + col * cellWidth + cellWidth / 2;
                y = startY + row * cellHeight + cellHeight / 2;
            } else {
                const nodegroup = node.nodegroup || 'primary';
                const isPrimary = nodegroup === 'primary';
                
                const groupCenterX = isPrimary ? width * 0.3 : width * 0.7;
                const groupCenterY = height * 0.5;
                
                const groupNodes = this.filteredNodes.filter(n => (n.nodegroup || 'primary') === nodegroup);
                const groupIndex = groupNodes.findIndex(n => n.node_ip === node.node_ip);
                
                if (groupNodes.length === 1) {
                    x = groupCenterX;
                    y = groupCenterY;
                } else {
                    const radius = Math.min(100, width * 0.15);
                    const angle = (groupIndex / groupNodes.length) * 2 * Math.PI;
                    x = groupCenterX + radius * Math.cos(angle);
                    y = groupCenterY + radius * Math.sin(angle);
                }
            }
            
            return {
                ...node,
                x: x,
                y: y,
                radius: parseInt(this.nodeSize) || 20,
                nodegroup: node.nodegroup || 'primary',
                isVisible: true
            };
        });
    }
}

// 新增的绘制nodegroup圆圈的方法
function drawNodegroupCircles(ctx) {
    if (this.topologyLayout !== 'cluster' || this.nodegroupPanels.length === 0) return;
    
    this.nodegroupPanels.forEach(panel => {
        // 绘制nodegroup圆圈背景
        const gradient = ctx.createRadialGradient(
            panel.centerX, panel.centerY, 0,
            panel.centerX, panel.centerY, panel.radius
        );
        
        if (panel.nodegroup === 'primary') {
            gradient.addColorStop(0, 'rgba(76, 175, 80, 0.05)');
            gradient.addColorStop(0.7, 'rgba(76, 175, 80, 0.1)');
            gradient.addColorStop(1, 'rgba(76, 175, 80, 0.2)');
        } else {
            gradient.addColorStop(0, 'rgba(33, 150, 243, 0.05)');
            gradient.addColorStop(0.7, 'rgba(33, 150, 243, 0.1)');
            gradient.addColorStop(1, 'rgba(33, 150, 243, 0.2)');
        }
        
        // 填充圆圈背景
        ctx.fillStyle = gradient;
        ctx.beginPath();
        ctx.arc(panel.centerX, panel.centerY, panel.radius, 0, 2 * Math.PI);
        ctx.fill();
        
        // 绘制圆圈边框
        ctx.strokeStyle = panel.nodegroup === 'primary' ? '#4CAF50' : '#2196F3';
        ctx.lineWidth = 3;
        ctx.setLineDash([10, 5]);
        ctx.globalAlpha = 0.6;
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.globalAlpha = 1;
        
        // 绘制nodegroup标签
        const labelY = panel.centerY - panel.radius - 20;
        const labelX = panel.centerX;
        
        // 标签背景
        const labelBg = panel.nodegroup === 'primary' ? '#4CAF50' : '#2196F3';
        const labelWidth = 140;
        const labelHeight = 30;
        
        // 绘制标签背景矩形
        ctx.fillStyle = labelBg;
        ctx.fillRect(labelX - labelWidth/2, labelY - labelHeight/2, labelWidth, labelHeight);
        
        // 标签文字
        ctx.fillStyle = '#fff';
        ctx.font = 'bold 14px Arial';
        ctx.textAlign = 'center';
        ctx.fillText(
            `${panel.nodegroup.toUpperCase()}`,
            labelX, labelY - 5
        );
        
        // 健康状态信息
        ctx.font = '12px Arial';
        ctx.fillText(
            `${panel.healthyCount}/${panel.nodeCount} 健康`,
            labelX, labelY + 8
        );
        
        // 在圆圈底部显示统计信息
        const statsY = panel.centerY + panel.radius + 15;
        ctx.fillStyle = panel.nodegroup === 'primary' ? '#4CAF50' : '#2196F3';
        ctx.font = 'bold 12px Arial';
        ctx.textAlign = 'center';
        
        const successRate = panel.nodeCount > 0 ? Math.round((panel.healthyCount / panel.nodeCount) * 100) : 0;
        ctx.fillText(`成功率: ${successRate}%`, labelX, statsY);
    });
}

// 更新的drawTopology方法
function drawTopology() {
    this.$nextTick(() => {
        const canvas = this.$refs.topologyCanvas;
        if (!canvas) return;
        
        const ctx = canvas.getContext('2d');
        const rect = canvas.getBoundingClientRect();
        canvas.width = rect.width;
        canvas.height = rect.height;
        
        // Clear canvas
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        
        if (this.filteredNodes.length === 0) {
            ctx.fillStyle = '#fff';
            ctx.font = '18px Arial';
            ctx.textAlign = 'center';
            ctx.fillText('暂无节点数据', canvas.width / 2, canvas.height / 2);
            return;
        }
        
        // Apply zoom and pan transformations
        ctx.save();
        ctx.translate(this.panX, this.panY);
        ctx.scale(this.zoomLevel, this.zoomLevel);
        
        // Calculate node positions based on layout
        this.calculateNodePositions(canvas.width, canvas.height);
        
        // Draw nodegroup circles first (background)
        this.drawNodegroupCircles(ctx);
        
        // Draw connections if enabled
        if (this.showConnections !== 'none') {
            this.drawConnections(ctx);
        }
        
        // Draw nodes on top
        this.drawNodes(ctx);
        
        ctx.restore();
        
        // Draw mini map
        this.drawMiniMap();
    });
}
