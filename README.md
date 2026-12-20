<p align="center">
  <img src="assets/logo-banner.svg" alt="AWS Panel" width="560" />
</p>

<p align="center">
  <strong>轻量级个人自托管 AWS 云资源管理面板</strong><br/>
  纯 Rust（Axum + 自研 SigV4 签名引擎）后端 · React + Ant Design Pro 前端 · 本地 AES-256-GCM 加密存储
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Backend-Rust%20%2B%20Axum%200.8-orange?style=flat-square&logo=rust" alt="Rust" />
  <img src="https://img.shields.io/badge/Frontend-React%2018%20%2B%20Ant%20Design%20Pro-1677ff?style=flat-square&logo=antdesign" alt="Ant Design Pro" />
  <img src="https://img.shields.io/badge/Encryption-AES--256--GCM-10b981?style=flat-square" alt="AES-256-GCM" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" />
</p>

---

## 功能特性

- **EC2 实例全生命周期管理**
  - **极简抽屉式开机**：内置 4 种场景预设（轻量 Linux / 一键 HTTP 代理 / 一键 Socks5 代理 / Windows 桌面），自动按架构防呆过滤 ARM/Windows 冲突，展示参考月费。
  - **开机进度追踪与连通性探测**：创建后自动轮询直至分配公网 IP，并支持一键测试 SSH / HTTP / Socks5 代理连通性。
  - **完整运维能力**：启停/重启/终止、防误删保护开关、无停机换 IPv4、弹性 IP 分配、双栈 IPv6 自动配置、安全组防火墙可视化管理（含一键放行全端口与按端口增删）、重装系统、编辑 UserData、Windows 密码本地 RSA 解密、托管密钥加密保存与下载。
  - **配额与地区管理**：一键检测 8 项核心 EC2 Service Quotas（自动仅列出已开启地区）；内置 AWS 地区启停管理（基于 `account:ListRegions` / `EnableRegion` / `DisableRegion`），支持查看全部/已开启/未开启地区并一键开启或关闭选装地区。
  - **全区资源扫描**：并发扫描常用区或全部已启用区域，自动揪出遗忘实例与未绑定收费弹性 IP（支持一键释放）。
- **Lightsail 轻量应用服务器**
  - 支持区域实例列表、带 `root / Administrator` 密码开机脚本创建实例、下载默认 SSH 私钥与解密 Windows RDP 密码、静态 IP 绑定/解绑、防火墙端口增删与一键放行全部端口。
- **CloudFront CDN**
  - 查看分发列表、一键创建自定义源站分发、快速启用/禁用、缓存刷新（Invalidation）与删除。
- **VPC 网络管理**
  - 查看 VPC / 子网 / 路由表 / 网关、一键创建默认 VPC 或自定义双栈 VPC、一键开启 IPv6、安全组全放行与清理。
- **Cost Explorer 费用与新用户赠金**
  - 按天 / 按月、按服务维度查询消费明细；支持手动刷新查询 **AWS 新用户免费赠金（Free Tier Credits）剩余额度与预计到期时间**（自动使用免费 Billing/FreeTier API，避免无谓消耗付费查询额度）。
- **全站收藏置顶与交互体验**
  - 支持对 **AWS 地区**、**EC2 实例机型**、**Lightsail 套餐**、**Lightsail 镜像** 一键点击星标收藏并置顶，双端持久化同步。
  - 支持 **跟随系统 / 亮色 / 暗色** 三态主题切换、中英文切换、单页路由持久化与按账户隔离的会话缓存。
- **单用户安全与系统管理**
  - 面向个人独自使用：内置单管理员登录认证（HMAC 签名 HttpOnly Cookie + 会话版本轮换 + 一键注销其他设备会话）与 **可选 TOTP 两步验证（2FA）**（兼容 Google Authenticator / 1Password / Bitwarden / Authy，支持二维码绑定与 8 个一次性恢复码）。
  - 网络设置支持后端直连或自定义 HTTP / HTTPS / SOCKS5 代理 + 多线路出站 IP 检测。
  - 本地配置（账户密钥、模板、托管私钥、收藏项、审计日志）统一使用 **AES-256-GCM** 加密存储，支持一键导出密文备份与完整操作审计日志。

---

## 技术栈

| 层级 | 技术选型 |
| --- | --- |
| 后端 | Rust + Axum 0.8 + Tokio + Reqwest（`native-tls` + `socks`）+ 纯 Rust AWS SigV4 引擎 + `roxmltree` + `aes-gcm` + `rsa` |
| 前端 | React 18 + TypeScript + Vite 6 + Ant Design 5 + Ant Design Pro Components |
| 存储 | 本地单文件加密存储 `data/store.enc.json`（密钥 `data/master.key`） |

---

## 快速开始

### 环境要求

- **Rust** 1.80+（含 `cargo`）
- **Node.js** 18+（含 `npm`）

### 1. 配置环境变量

```bash
cp .env.example .env
```

编辑 `.env`（`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` 也可留空，启动后在 Web 页面的「账户管理」中添加）：

```env
AWS_ACCESS_KEY_ID=your_access_key_id
AWS_SECRET_ACCESS_KEY=your_secret_access_key
AWS_REGION=ap-southeast-1

REQUIRE_AUTH=true
ADMIN_USERNAME=admin
ADMIN_PASSWORD=your_strong_password

BIND_ADDR=127.0.0.1:3001
```

### 2. 构建前端并启动后端

```bash
# 构建前端静态资源
cd frontend
npm install
npm run build

# 编译并运行后端（同时托管前端静态页面）
cd ../backend
cargo run --release
```

启动后访问 `http://127.0.0.1:3001` 即可。

Windows 用户也可直接使用根目录脚本：

```powershell
.\start.ps1 -RebuildFrontend -Release
```

---

## 生产部署（Linux systemd + Nginx）

推荐仅监听回环地址 `127.0.0.1:<port>`，并通过 Nginx / Caddy 配合 HTTPS 反向代理对外提供服务。

### systemd 示例（`/etc/systemd/system/awspanel.service`）

```ini
[Unit]
Description=AWS Panel Self-Hosted Console
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=awspanel
Group=awspanel
WorkingDirectory=/opt/awspanel
EnvironmentFile=/opt/awspanel/.env
ExecStart=/opt/awspanel/awspanel-backend
Restart=on-failure
RestartSec=3

[Install]
WantedBy=multi-user.target
```

### Nginx 反向代理示例

```nginx
server {
    listen 443 ssl http2;
    server_name aws.example.com;

    # ssl_certificate ...
    # ssl_certificate_key ...

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

---

## 安全提示

- 请务必开启 `REQUIRE_AUTH=true` 并设置高强度 `ADMIN_PASSWORD`，避免面板裸露在公网。
- 切勿将 `.env`、`data/master.key`、`data/store.enc.json` 提交到任何代码仓库（已在 `.gitignore` 中排除）。
- 导出配置备份时，密文由服务端 `data/master.key` 加密，恢复时需同时保留原 `master.key`。

## 免责声明

本项目为独立开源工具，与 Amazon Web Services (AWS) 无任何官方隶属关系。请在合规前提下使用并自行保管好您的 AWS 访问凭证。

## License

[MIT](./LICENSE)
