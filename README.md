# 🔥 phoenixChat

轻量、极速、无 Nitro 付费墙的自托管 Discord 替代品。

## 核心特性

- **零 Nitro 限制**：所有功能完全免费开放，不限画质、不限表情权限、单文件支持 100MB 上传。
- **全局通用自制表情包**：支持上传 PNG / JPG / GIF / WebP / SVG，上传后在**所有服务器和私信**中均可直接输入 `:表情名:` 或通过表情面板发送，单发自动放大为大号贴纸，也可作为消息 Reaction 回应。
- **无发文长度限制**：彻底告别 Discord 的 2000 字上限，支持任意长度文章、日志、完整 Markdown 与代码块。
- **低延迟语音、视频与 1080p 屏幕共享**：基于 WebRTC 原生点对点架构，支持实时语音频道、麦克风静音/听筒静音、发言高亮指示、摄像头视频与 1080p 60fps 屏幕共享。
- **完整社区功能**：多服务器管理、邀请码加入、文字/语音频道、1对1 私信、消息回复/编辑/删除/置顶/搜索、实时在线状态与输入提示、Ctrl+V 直接粘贴截图发送。
- **极致轻量**：纯 Node.js + 原生 SQLite (`node:sqlite`) + WebSocket，零 Electron 内存开销，单命令启动。

## 快速启动（本地 / 局域网和朋友一起用）

需要 **Node.js 22+**。

```bash
npm install
npm start
```

启动后终端会打印本机地址和局域网地址，例如：
- 本机访问：`http://localhost:3000`
- 局域网访问：`http://192.168.x.x:3000`

同一局域网（或通过 Tailscale / ZeroTier 虚拟局域网）的朋友直接打开局域网地址注册账号，即可自动进入默认服务器 **Phoenix HQ**（邀请码 `PHOENIX`）。

> **语音/摄像头/屏幕共享权限提示**：浏览器通常仅在 `localhost` 或 `HTTPS` 下允许调用麦克风与屏幕共享。局域网多设备联机时，建议使用 [Tailscale HTTPS](https://tailscale.com/kb/1153/enabling-https)、Caddy 自动 HTTPS 或在 Chrome 地址栏打开 `chrome://flags/#unsafely-treat-insecure-origin-as-secure` 将你的局域网地址加入白名单。

## 后续上线公网（可选）

### 方式 1：Cloudflare Tunnel（无需公网 IP，自动 HTTPS）
```bash
cloudflared tunnel --url http://localhost:3000
```

### 方式 2：Docker 部署到 VPS
```bash
docker build -t phoenixchat .
docker run -d -p 3000:3000 -v $(pwd)/data:/app/data --name phoenixchat phoenixchat
```

所有聊天记录、用户数据和上传的表情/文件均保存在 `data/` 目录中，备份该目录即可完整迁移。
