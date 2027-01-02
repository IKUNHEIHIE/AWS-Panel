# AWS-Panel：开源自托管 AWS 云资源管理面板（EC2 / Lightsail / CloudFront）

<p align="center">
  <img src="assets/logo-banner.svg" alt="AWS Panel" width="560" />
</p>

<p align="center">
  <strong>轻量级个人自托管 AWS 云资源管理面板</strong><br/>
  纯 Rust（Axum + 自研 SigV4 签名引擎）后端 · React + Ant Design Pro 前端 · 本地 AES-256-GCM 加密存储
</p>

<p align="center">
  <a href="https://github.com/IKUNHEIHIE/AWS-Panel/actions/workflows/ci.yml">
    <img src="https://img.shields.io/github/actions/workflow/status/IKUNHEIHIE/AWS-Panel/ci.yml?branch=main&style=flat-square&label=CI" alt="CI" />
  </a>
  <img src="https://img.shields.io/badge/Backend-Rust%20%2B%20Axum%200.8-orange?style=flat-square&logo=rust" alt="Rust" />
  <img src="https://img.shields.io/badge/Frontend-React%2018%20%2B%20Ant%20Design%20Pro-1677ff?style=flat-square&logo=antdesign" alt="Ant Design Pro" />
  <img src="https://img.shields.io/badge/Encryption-AES--256--GCM-10b981?style=flat-square" alt="AES-256-GCM" />
  <img src="https://img.shields.io/badge/Docker-Ready-2496ed?style=flat-square&logo=docker" alt="Docker" />
  <img src="https://img.shields.io/badge/License-MIT-blue?style=flat-square" alt="MIT License" />
</p>

AWS-Panel 是一个面向个人运维和开发者的独立开源 AWS 多账户管理工具，支持 EC2、Lightsail、CloudFront、VPC、弹性 IP、EBS 价格参考与 Cost Explorer 费用查看。后端采用 Rust / Axum，前端采用 React / Ant Design Pro，支持 Docker Compose 自托管部署。

**English:** AWS-Panel is an open-source, self-hosted AWS management dashboard for EC2, Lightsail, CloudFront, VPC, Elastic IPs, and Cost Explorer. Built with Rust (Axum) and React.

- 项目介绍页（GitHub Pages 启用后可访问）：[中文](https://ikunheihie.github.io/AWS-Panel/) · [English](https://ikunheihie.github.io/AWS-Panel/en/) · [站点源码](./docs/index.html)
- [开发计划](./ROADMAP.md) · [版本发布](https://github.com/IKUNHEIHIE/AWS-Panel/releases) · [问题反馈](https://github.com/IKUNHEIHIE/AWS-Panel/issues)

---

## 功能特性

- **Azure 账户与虚拟机（公有云）**
  - 「账户 → Azure 账户」可添加、验证、编辑和移除服务主体，支持粘贴包含 `appId`、`tenant`、`password` 的标准 JSON。客户端密钥沿用面板加密存储，支持按账户选择出口代理。移除本地账户不影响云端资源。
  - 添加或编辑账户无需填写区域代码。「实例分布」只统计当前标签页已缓存的虚拟机，按区域汇总各订阅的实例数，不会主动查询。部分订阅有结果时显示已查数量，全部订阅都已查询且为空时才显示「暂无实例」。
  - 创建虚拟机、申请公网 IP 和查看配额时，依次优先使用当前页面筛选的区域、当前账户和订阅上次手选的区域、缓存中虚拟机最多的区域、旧账户保存的默认区域。不可用区域自动跳过，无匹配时从下拉列表选择。手选记录仅保存在当前标签页。
  - 「Azure → 虚拟机」按账户、订阅和区域查看虚拟机、运行状态及 IP。订阅返回免费服务有效期时，列表显示本地到期日期。免费服务候选标记仅供参考，剩余时数、磁盘额度和赠金请在 Azure 门户分别核对。切换 Azure 账户不改变 AWS 服务选择。
  - 「流量 (30天)」随虚拟机列表查询和缓存，统计查询时刻往前 30 天的入站与出站总和。悬停或点按数字查看分项。默认使用 [Azure Monitor 虚拟机指标](https://learn.microsoft.com/zh-cn/azure/azure-monitor/reference/supported-metrics/microsoft-compute-virtualmachines-metrics)，包含所有网卡的内外网流量。仅能读取旧版指标时会标明「仅计费流量」，实际费用以账单为准。缺少监控读取权限、超时或数据不完整时合计显示 `-`，不影响实例操作。升级后若仍显示旧缓存，点击「查询实例」即可刷新。
  - 虚拟机和公网 IP 列表按账户与订阅在当前标签页缓存，显示上次查询时间。首次没有缓存时查询，切页、切回账户或重新加载标签页时复用已有结果。虚拟机查询会同时更新成功读取的公网 IP 列表。面板中的相关操作结束后更新受影响的列表，批量任务合并刷新。云端操作前仍会核实资源状态和归属。
  - 在 Azure 门户或其他标签页修改资源后，请点击「查询实例」或「查询公网 IP」获取最新状态。查询失败会保留上次成功结果并提示错误，需手动重试。退出登录会清空列表缓存。
  - 「订阅与配额」默认展示区域总 vCPU、Spot、已使用及免费候选机型系列的配额，也可选择机型或搜索「全部配额」。机型系列按 Azure 返回的规格信息匹配，未显示或无法匹配不代表没有限制。创建时对能匹配的区域、机型系列或 Spot vCPU 配额给出参考提示。配额和规格按账户、订阅及区域缓存，可手动刷新；实际分配结果还取决于库存和策略。配额标识不等同于优惠类型或赠金余额。
  - 「创建实例」每次打开都会生成虚拟机名、新资源组名和 20 位随机密码。可分别修改或重新生成，也可切换到已有资源组或 SSH 公钥。默认新建资源组需要订阅级资源组写入权限。使用密码登录时，自动生成和手动填写的密码都会在创建成功后加密保存在面板中。
  - 点击「创建并启动」直接提交增量 ARM 部署，支持 Ubuntu、Debian、SSH 公钥或密码、系统盘、可用区、Spot 和初始化脚本。规格根据区域和订阅加载，实际可用性受配额、策略和库存限制。面板不保存初始化脚本，使用 SSH 公钥创建时不会托管密码。提交超时后请跟踪原部署编号，核实结果后再决定是否重试。
  - 创建时优先选择当前区域支持高级 SSD 的 `Standard_B2ats_v2`（x64），其次为 `Standard_B2pts_v2`（Arm64）。两者都不可用时留空，可换区或手动选择。默认使用对应架构的 Ubuntu 22.04 LTS、64 GiB 高级 SSD（P6）、随机密码和自动可用区，关闭 Spot 和公网 IPv4。预设按 [Azure 免费服务清单](https://azure.microsoft.com/zh-cn/pricing/free-services/) 匹配，免费期已过或用量超出额度时仍可能产生费用。
  - 「启动」仅对已停止或已解除分配的实例可用。「更多」提供重启、关机、解除分配和删除。关机后计算资源仍计费，解除分配后磁盘和公网 IP 等仍可能计费。操作状态由后端跟踪，若面板服务重启导致进度不可用，请在 Azure 门户核查。
  - 删除前必须输入虚拟机名称，可逐项选择系统盘、数据盘、网卡和公网 IP。Azure 设置为联动删除的资源须明确确认。共享或归属不明的资源默认保留，无法安全分离时阻止操作。虚拟网络和安全组保留，请核对清理结果。
  - 勾选多台虚拟机可批量启动、关机、解除分配、重启或删除。删除须逐台确认。任务逐台展示结果，失败项可单独复核重试。若机器已删除但关联资源清理失败，可仅重试待清理项。
  - 「防火墙」展示网卡与子网关联的网络安全组（NSG），支持 SSH、HTTP、HTTPS 快捷配置。点击「一键放行全部端口」并确认后，面板在所选安全组中新增一条允许所有 IPv4 和 IPv6 来源、所有协议及端口的入站规则。共享安全组会影响其他关联资源，须输入组名确认。其他安全组和系统防火墙仍独立生效。可删除新增规则撤销放行。
  - 「更多 → 分配ipv6」为已有的普通单网卡虚拟机新建并绑定标准静态公网 IPv6，适用于无公网 IP 或仅有公网 IPv4 的机器。面板保留 IPv4 和防火墙规则，优先复用已有的私有 IPv6 配置。需要扩展虚拟网络或子网时，确认框会列出新增的地址段。扩展会影响共享网络，后续绑定失败时保留新增网段。任务完成后可复制地址。公网访问还需系统和防火墙允许 IPv6。
  - 「更多 → 分配 IPv4」可为只有公网 IPv6 或没有公网地址的普通单网卡虚拟机新建并绑定标准静态公网 IPv4。确认前显示主网卡、私网 IPv4 和预估月费，保留 IPv6、子网和安全组。任务完成后可复制新地址。标准公网 IPv4 即使解绑也可能持续计费，已有空闲地址可在「Azure → 公网 IP」直接绑定。
  - 「更多 → 更换公网 IPv4」支持普通单网卡的 IPv4 和双栈配置，需有区域、可用区和 SKU 匹配的空闲标准静态 IPv4。原 IPv6 绑定不变，旧 IPv4 保留，可切回或在「Azure → 公网 IP」释放。该页面可申请、绑定、解绑和释放标准静态 IPv6 或 IPv4。从公网 IP 页面绑定空闲 IPv6 需要网卡已有 IPv6 配置，空闲公网 IPv4 可能持续计费。
  - 公网 IP 绑定时选择目标虚拟机，解绑时自动显示关联的虚拟机。解绑会保留地址，释放后可能无法找回。在「公网 IP」和「费用优化」中操作地址时，核对弹窗并点击相应按钮即可，无需手动输入名称或地址。
  - 「更多 → 调整规格」列出 Azure 返回的可选规格，提供可用的计算价格差额和中断提示。升降配可能重启虚拟机并丢失临时盘数据，实际可用性取决于库存和配额。
  - 「更多 → 重置密码」通过 VMAccess 重置运行中的 Linux 管理员密码，可能改变 SSH 登录方式。云端成功后才替换本地托管凭证。「更多 → 重装系统」使用原镜像重建受支持的 Linux 系统盘，保留数据盘。请先备份，逐项核对旧系统盘去留、凭证与虚拟机名称。分离后保留的旧盘仍可能计费。
  - 提交中断后，同一浏览器标签页会尝试查询原任务。后端任务记录在内存中保留一小时，服务重启或记录过期后请先核查云端状态。创建失败时可检查部署记录中的关联资源，无法确认的项目需到 Azure 门户核对。
  - 面板管理员点击实例行的「连接」，核对虚拟机身份后即可查看和复制用户名、密码，或下载手动托管的 SSH 私钥。密码默认遮挡。升级前未托管的密码无法自动补录，可手动保存或通过「更多 → 重置密码」更新。
  - 部署期间面板在本地加密暂存密码。面板重启或关闭页面后，后台仍会核对原部署。确认成功后按账户、订阅及虚拟机唯一 ID 绑定凭证。部署失败、取消或一小时内未确认时清除暂存记录。若创建成功但未确认密码保存，请及时复制密码并在「连接」中核对或手动保存。
  - 在「连接」中替换或移除托管凭证不会修改云端登录设置。通过面板删除虚拟机、删除本地账户、切换租户或应用时会移除关联托管凭证，请自行备份。
  - 面板新建虚拟机时默认启用标准静态公网 IPv6，使用独立的双栈虚拟网络、子网和网卡，保留私网 IPv4。[公网 IPv6 地址免费](https://learn.microsoft.com/zh-cn/azure/virtual-network/ip-services/ipv6-overview#pricing)，流量和关联资源可能计费。通过 IPv6 登录需本地网络支持 IPv6。公网 IPv4 可单独开启。启用任一公网地址时，新安全组默认向所有 IP 放行 SSH（TCP 22），创建后可在「防火墙」中限制来源。两项都关闭时仅分配私网 IPv4，不添加公网 SSH 规则。升级不会修改已有实例。
  - 中文界面在区域代码和机型旁标注中文地区与系列用途。创建、查看详情和开机确认时，面板按区域展示计算、系统盘和公网 IP 的预估月费。切换 Spot 时使用对应的计算报价，修改磁盘容量时按[磁盘计费档位](https://learn.microsoft.com/en-us/azure/virtual-machines/disks-types)重新计算。
  - 月费按 [Azure 公开零售价](https://learn.microsoft.com/en-us/rest/api/cost-management/retail-prices/azure-retail-prices)和每月 730 小时估算，单位为美元。未扣除免费额度和赠金，不含数据盘、流量、额外许可和磁盘操作费。Spot 价格会波动。报价缺失时显示「报价不完整」。服务端缓存价目表一小时，查询价格不会刷新实例或公网 IP 列表。
  - 服务主体需要相应订阅和资源的读取权限。验证凭证不代表拥有启动或部署权限。启动已有虚拟机还需启动权限，创建则需目标资源组的部署、计算、网络及相关资源权限。创建后可按部署名在 Azure 中追踪进度。部署失败不会自动清理已创建的资源组和其他资源，请检查是否有剩余计费项目。

- **Azure 费用管理**
  - 在「Azure → 费用管理」选择账户和订阅，查看本月税前消费和月末预估。账单分析支持本月及前 12 个月，点击每日柱条可筛选当日费用。服务与计费项共用一次查询，区域与资源明细在首次切换时单独加载。月末预估按账单截止日的日均消费推算。
  - 服务主体需能读取订阅的 [Cost Management 费用](https://learn.microsoft.com/zh-cn/rest/api/cost-management/query/usage?view=rest-cost-management-2025-03-01)。按账户、订阅、UTC 月份和明细维度在浏览器标签页缓存 24 小时。再次访问过期数据时更新，支持手动刷新。刷新失败保留上次成功结果。
  - 能确认有效学生额度时，以初始赠金减去生效日以来累计的同币种税前消费估算余额。退款、费用入账延迟和不可抵扣项目可能造成差异，请在[微软额度页面](https://www.microsoftazuresponsorships.com/balance)核对。学生额度限制期和免费服务期限分别展示。预计余额不超过 10% 或限制期剩余不超过 14 天时，页面显示提醒。

- **轻量总览仪表盘**
  - 「多云总览」「AWS 总览」「Azure 总览」共用总览入口。切换页面、筛选账户或订阅只读取已有资源缓存，不会自动查询云端。
  - 多云总览并排显示 AWS 默认区域和 Azure 全部区域的运行中实例、区域分布、闲置资源与本月已查费用。部分数据可用时标明覆盖数量，费用按币种分别合计。点击「查看明细」或费用异常、赠金即将到期、闲置资源提醒，即可筛选下方的账户表。重复接入的 Azure 订阅只计一次，账户表保留各自的管理入口。
  - Azure 总览支持按账户和订阅一键刷新全部区域的虚拟机、近 30 天流量、闲置资源和参考月费。复用虚拟机、公网 IP 和费用优化缓存。同一订阅由多个账户接入时，合计使用最近查询实例的账户。闲置资源仅提供管理入口，不自动清理。
  - 「含本月账单」默认关闭，开启后再刷新才会查询所选订阅的本月费用和学生订阅赠金估算。不同币种分别汇总，免费服务到期日单独展示。数据不完整时未确认的合计显示为 `—`。下方最近操作审计显示全部 Azure 账户最近 8 条面板操作。
  - 按需手动刷新（默认不自动发起 AWS 请求，结果缓存于浏览器会话），一屏汇总全部账户的运行中 EC2 / Lightsail 实例、闲置收费资源（未绑定 EIP / 静态 IP / 未挂载 EBS 卷）以及 **Free Plan & 标准账户新用户赠金余额与到期日**。
  - 支持按需勾选「含本月消费（Cost Explorer）」，并支持一键直达对应账户的资源管理页面。
- **多账户独立管理与按账号代理隔离（防关联）**
  - EC2、Lightsail、CloudFront、VPC、Cost Explorer 五大服务页面顶部均支持**独立切换 AWS 账户**，互不干扰。
  - **多代理池按账号独立隔离出口**：在「设置 → 代理池与网络」可添加多个 SOCKS5 / HTTP / HTTPS 代理（AES-256-GCM 加密存储，SOCKS5 自动启用 `socks5h` 远程 DNS 解析防泄露，支持按代理隔离的 HTTP/2 连接池复用与真实 **AWS API `sts.amazonaws.com` 延迟探测**），在「账户管理 → 编辑」为不同账户分配独立出口代理，未分配的账户走本机直连；已绑定代理禁止误删，防止出口 IP 意外泄露。
  - 添加账户时自动以极低调用次数探测账户类型（标准账户 / AWS NEW Free Plan / SCP 受限），自动识别可用地区、Free Tier 允许机型与 Spot 限制；支持侧边抽屉查看脱敏 Access Key、STS 身份与完整能力画像，账户编辑内置密钥轮换防浏览器自动填充保护与配置自动滚动备份。
- **EC2 实例全生命周期管理**
  - **极简抽屉式开机**：内置 4 种场景预设，支持密码登录 / 密钥对登录、Spot 抢占式实例、IPv6 双栈自动配置、附加数据盘（`st1` / `sc1` / `gp3`），并自动匹配支持所选机型的可用区子网。
  - **免 IAM 实时官方价格**：直接从 AWS 官方公开价格 CDN 按地区与 Linux/Windows 实时拉取全量 EC2 按需单价与 EBS 硬盘单价（`gp3` / `st1` / `sc1`），Spot 模式实时查询 `DescribeSpotPriceHistory`，支持按价格从低到高排序。
  - 创建抽屉底部显示配置摘要和预估月费。按每台 730 小时、系统盘、可选数据盘和一个[公网 IPv4](https://aws.amazon.com/vpc/pricing/) 计算，再乘以台数。未扣除赠金和免费额度，不含流量等费用。参考价以 `~` 标记。
  - EC2 和 Azure 共用「批量操作」「查询实例」「创建实例」工具栏。EC2 列表按账户和区域在当前标签页缓存，首次加载、手动查询和相关操作后刷新。云平台或其他页面操作后请手动查询。
  - 勾选实例后可批量启停、重启、删除、重命名和导出。确认框列出操作对象，跳过不适用的状态。删除时可取消默认勾选的关联弹性 IP 释放选项。
  - 行内「详情」「连接」「防火墙」「更多」只操作本行实例。支持查看托管密码与私钥、重置密码、换 IPv4、重装系统和防误删保护等。
  - **配额、地区启停与全区扫描**：一键检测 8 项核心 Service Quotas、支持 AWS 选装地区开启/关闭（权限不足自动免 IAM 降级）、并发全区扫描遗忘实例与闲置收费 EIP。
- **Lightsail 轻量应用服务器**
  - 与 EC2 统一的「实例管理 + IP 管理」双标签页布局，支持批量启停/重启/删除（删机默认同步释放关联静态 IP）、带密码开机与本地加密留存、静态 IP 一键清理全部闲置 IP、防火墙端口可视化管理。
- **VPC 与弹性 IP 管理**
  - 双标签页结构：「VPC 管理」（子网 / IGW / 安全组查看、创建默认/双栈 VPC、开启 IPv6、一键放行全端口）与「弹性 IP 管理」（查看全区已绑定与闲置 EIP、申请/绑定/解绑/释放、一键释放全部闲置 IP）。
- **CloudFront CDN 与免费 SSL 证书（ACM · `us-east-1`）**
  - 支持分页列出分发、创建与编辑自定义源站分发（支持自定义回源端口、回源协议、`Host` 请求头转发、自定义域名 CNAME 绑定与 DNS 解析引导）、启用/禁用、缓存路径刷新（Invalidation）与删除。
  - 内置 **`us-east-1` ACM 免费 SSL 证书管理**：支持一键申请单域名 / 泛域名证书、自动展示 DNS 验证 CNAME 记录（一键复制）、刷新签发状态、直接绑定到 CloudFront 分发（`sni-only` + `TLSv1.2_2021`）。
- **Cost Explorer 费用与新用户赠金**
  - 按天 / 按月、按服务维度查询消费明细；支持手动刷新查询 **AWS 新用户免费赠金（Free Tier Credits）与 Free Plan 剩余额度及到期时间**。
- **个人自用安全与移动端体验**
  - 单管理员登录认证（HMAC 签名 HttpOnly Cookie + 会话版本轮换 + 一键注销其他设备会话）+ **可选 TOTP 两步验证（2FA）**（含 8 个一次性恢复码）。
  - 登录失败按来源 IP 和全局分别计数，触发限制时提示剩余等待秒数，到期自动恢复。可在「设置 → 审计日志」查看登录时间、来源 IP、结果和触发的限制。
  - 代理池支持多线路出口 IP 归属地与真实 AWS API 延迟检测。
  - 全站收藏置顶（地区 / EC2 机型 / Lightsail 套餐与镜像）、亮暗跟随系统三态主题、中英文切换、移动端响应式适配、AES-256-GCM 密文备份导出与完整操作审计日志。

---

## 目录结构

```text
awspanel/
├── backend/                     # Rust + Axum 0.8 后端
│   └── src/
│       ├── main.rs              # 路由注册、安全响应头与静态托管
│       ├── auth.rs              # 管理员登录认证与 2FA 会话控制
│       ├── totp.rs              # 纯 Rust RFC 6238 TOTP / 恢复码实现
│       ├── aws_sigv4.rs         # 纯 Rust AWS SigV4 (Query/JSON/REST-XML/REST-JSON)
│       ├── pricing.rs           # 免 IAM AWS 官方公开 EC2 & EBS 实时价格模块
│       ├── crypto.rs            # AES-256-GCM 加密封装
│       ├── store.rs             # 本地加密配置、凭证库与审计日志存储
│       ├── catalog.rs           # 地区、镜像与默认机型目录
│       └── routes/
│           ├── overview.rs      # 轻量总览仪表盘（多账号实例/闲置资源/赠金汇总）
│           ├── ec2/             # EC2 模块化路由 (catalog_quota / launch / instances / network)
│           ├── lightsail.rs     # Lightsail 实例、静态 IP 与防火墙
│           ├── vpc.rs           # VPC 与安全组管理
│           ├── cloudfront.rs    # CloudFront 分发与 us-east-1 ACM SSL 证书管理
│           ├── cost_explorer.rs # 账单与免费赠金查询
│           ├── accounts.rs      # 多账户管理、按账号出口测试与 Free Plan 能力探测
│           └── settings.rs      # 多代理池、AWS API 延迟探测、收藏、审计日志与加密备份
├── frontend/                    # React 18 + TypeScript + Ant Design Pro
│   └── src/
│       ├── App.tsx              # 全局布局、路由、主题与登录/2FA 门禁
│       ├── api.ts               # 强类型 API 客户端（带 X-AWS-Account-Id 隔离头）
│       ├── ElasticIpPanel.tsx   # VPC 弹性 IP 共享管理面板
│       └── pages/
│           ├── OverviewPage.tsx # 总览仪表盘
│           ├── instances/       # EC2 与 Azure 共用的列表、创建页组件及会话缓存
│           ├── Ec2Page.tsx      # EC2 主页面
│           ├── ec2/             # EC2 子模块 (pricing / QuotaRegionsTab / ScanTab / FirewallModal / MultiIpModal / DetailDrawer)
│           ├── LightsailPage.tsx
│           ├── VpcPage.tsx
│           ├── CloudFrontPage.tsx
│           ├── CostExplorerPage.tsx
│           ├── AccountsPage.tsx
│           └── SettingsPage.tsx
├── docs/
│   └── iam-minimal-policy.json  # 最小权限 IAM 策略模板
├── Dockerfile                   # 多阶段构建镜像（非 root 运行）
├── docker-compose.yml           # 仅监听 127.0.0.1 的一键编排文件
└── .github/workflows/ci.yml     # Rust 单测与前端构建 CI
```

---

## 快速开始

### 方式一：Linux 一键安装或升级（推荐）

在服务器上执行以下命令。相同命令可重复使用，首次安装会创建 systemd 服务，之后自动识别并升级已有的标准 systemd 或 Docker Compose 部署。请使用可信来源的脚本和源码。root 用户可以省略 `sudo`。

```bash
f=$(mktemp) && curl -fsSL https://raw.githubusercontent.com/IKUNHEIHIE/AWS-Panel/main/install.sh -o "$f" && sudo bash "$f"
```

全新安装适用于使用 systemd 的 Linux x86_64 / ARM64 主机，支持 apt 和 dnf 自动补齐编译依赖。需要能访问 GitHub、npm 和 crates.io 等站点。脚本会优先使用已安装的 Node.js 和 Rust，版本不足时在 `/var/cache/awspanel` 安装独立工具链。默认使用一个 Rust 编译任务，首次构建需要几分钟，低内存机器请预留 swap 和磁盘空间。

- 安装目录为 `/opt/awspanel`，服务名为 `awspanel`，开机自动启动。默认仅监听 `127.0.0.1:3001`，可在首次安装命令末尾加 `--port 端口号`。不会改动防火墙或已有反向代理。
- 首次登录用户名为 `admin`。在服务器运行 `sudo grep '^ADMIN_PASSWORD=' /opt/awspanel/.env` 查看随机初始密码，登录后请在设置中修改。已有管理员密码和两步验证设置随数据保留。
- 在个人电脑执行 `ssh -N -L 3001:127.0.0.1:3001 root@服务器地址`，再打开 `http://127.0.0.1:3001/`。若服务器端口不同，请替换命令中的第二个 3001。公网访问建议配置 HTTPS 反向代理。

**已下载仓库时**，可以直接选择操作。

```bash
sudo bash install.sh --check                   # 只检查，不执行部署
sudo bash install.sh                           # 自动安装或升级至 GitHub main
sudo bash upgrade.sh                           # 仅升级，未安装则退出
sudo bash install.sh --source .                # 使用当前源码，包括尚未发布的改动
sudo bash install.sh --ref main                # 可将 main 替换为标签或提交号
sudo bash install.sh --bundle /path/to/build   # systemd 离线部署，需同架构兼容的程序和 frontend/dist
```

升级保留 `.env`、`data/`（含 `master.key` 和加密账户库）、原有端口与服务配置。构建成功后短暂停服，备份到 `/var/backups/awspanel/`，再切换版本。启动或健康检查失败时尝试自动恢复。备份包含解密所需密钥，请限制访问权限并定期清理。若原服务已停用，成功升级会启动服务。

脚本识别 `/opt/awspanel/awspanel-backend` 和 `frontend/dist` 的 systemd 布局，以及使用仓库 `docker-compose.yml`、容器名 `awspanel`、挂载 `./data:/app/data` 的现有 Compose 部署。Compose 升级会重建镜像并替换容器，不会更新原本地源码目录。自定义服务、卷、其他路径或未注册的手工部署请先核对，避免重复部署。

### 方式二：Docker Compose 部署

```bash
git clone https://github.com/IKUNHEIHIE/AWS-Panel.git
cd AWS-Panel
cp .env.example .env
# 编辑 .env 设置 ADMIN_PASSWORD（AWS 密钥也可留空，启动后在页面添加）
docker compose up -d --build
```

默认仅绑定宿主机回环地址 `127.0.0.1:3001`（可通过 `.env` 中 `AWSPANEL_PORT` 调整），加密数据持久化在 `./data`。

### 方式三：源码编译运行

**环境要求**：建议使用 Rust stable、Node.js 22

```bash
cp .env.example .env

# 1. 构建前端
cd frontend
npm ci
npm run build

# 2. 编译并启动后端（同时托管前端静态资源）
cd ../backend
cargo run --release
```

Windows 用户也可直接使用根目录脚本：

```powershell
.\start.ps1 -RebuildFrontend -Release
```

---

## 生产部署（systemd + Nginx 反向代理）

推荐仅监听回环地址 `127.0.0.1:<port>`，并通过 Nginx / Caddy 配置 HTTPS 反向代理对外暴露。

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

## IAM 最小权限建议

如果不想为 Access Key 绑定 `AdministratorAccess`，可参考项目内置的最小权限策略模板：[`docs/iam-minimal-policy.json`](./docs/iam-minimal-policy.json)。

- **免 IAM 权限能力**：EC2 按需与 EBS 硬盘实时价格、区域机型目录均优先通过 AWS 官方公开价格接口获取，不依赖 IAM 权限。
- **可选权限静默降级**：若未授予 `cloudwatch:GetMetricStatistics`、`billing:GetCredits`、`account:ListRegions` 等辅助权限，对应模块会自动降级，不影响核心开机与管理功能。

---

## 登录保护

- 同一 IP 在滚动 60 秒内失败 5 次，首次暂停登录 1 分钟。解封后 1 小时内再次触发，等待时间依次升至 5、15、30 分钟，最长 30 分钟。完整登录成功会重置该 IP 的记录。
- 全部来源在滚动 60 秒内累计失败 10 次时，暂时限制所有新登录，直到窗口内的失败次数低于 10。已登录的会话不受影响。
- 账号或密码错误、动态验证码和恢复码错误都计入失败次数。等待输入验证码不算失败。受限请求返回 HTTP 429 和 `Retry-After`，重复点击不会增加等待时间。限制随加密数据保存，服务重启或清空审计日志不会解除未到期的限制。
- 直接连接使用对端 IP。只有来自本机回环地址的连接才读取 `X-Forwarded-For` 最后一项。请确保本机代理如上例追加实际对端地址或用实际对端地址覆盖该头。缺失、重复或末项无效时按连接地址计数。使用容器、CDN 或多级代理时，先在审计日志中核对面板识别的 IP，经过同一出口的用户可能共用限制。

## 安全提示

- 请务必开启 `REQUIRE_AUTH=true`、设置高强度 `ADMIN_PASSWORD`，并在「设置」中开启 **TOTP 两步验证（2FA）**。
- 切勿将 `.env`、`data/master.key`、`data/store.enc.json` 提交到任何代码仓库（已在 `.gitignore` 与 `.dockerignore` 中排除）。
- 导出配置备份时，密文由服务端 `data/master.key` 加密，迁移服务器时请同时妥善保管原 `master.key`。

## 免责声明

本项目为独立开源工具，与 Amazon Web Services (AWS) 无任何官方隶属关系。请在合规前提下使用并自行保管好您的 AWS 访问凭证。

## License

[MIT](./LICENSE)
