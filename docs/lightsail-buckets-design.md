# Lightsail 对象存储 (S3 Buckets) 开发设计文档

## 1. 产品定位与设计原则
- **聚焦「开桶即用、即拿凭证」**：AWS Panel 定位为基础设施开通与管理面板，不内置网盘/文件管理器（文件上传、目录浏览、同步挂载交由用户服务器上的 Rclone、Alist、PicGo、S3 SDK 等客户端完成）。
- **极简权限与零复杂加密心智**：Lightsail 存储桶底层默认启用 AWS 服务端加密（SSE-S3），面板不暴露 KMS、Bucket Policy JSON 或跨账号复杂授权，仅提供直观的 **「私有（仅密钥访问）」** 与 **「公开只读（图床 / 静态资源）」** 二选一。
- **开完即复制即用**：创建存储桶时默认同步签发 1 组专属 S3 密钥（仅作用于该单桶，不暴露主账号 IAM AK/SK），后台静默加密留存至 `store.enc.json`，创建完成后直接弹出「连接信息与密钥」卡片，一键复制所有 S3 客户端参数及 `.env` 环境变量片段。

## 2. 后端接口设计（纯 Rust SigV4 · Lightsail JSON-RPC 1.1）

所有接口均受认证与 `X-AWS-Account-Id` 账号隔离中间件保护，走各账号独立出口代理。

| 方法与路径 | 底层 Lightsail Action | 功能说明 |
| --- | --- | --- |
| `POST /api/lightsail/buckets/bundles` | `GetBucketBundles` | 按区域实时拉取官方存储桶套餐（月费、存储容量 GB、出站流量 GB） |
| `POST /api/lightsail/buckets` | `GetBuckets` + `GetBucketMetricData` | 列出区域内存储桶，并聚合实时已用空间、对象数量与本地托管密钥数量 |
| `POST /api/lightsail/buckets/create` | `CreateBucket` (+ `UpdateBucket` + `CreateBucketAccessKey`) | 创建存储桶（严格校验全球唯一命名规范），按需设为公开只读并自动签发且加密保存首组专属 S3 密钥 |
| `POST /api/lightsail/buckets/update` | `UpdateBucket` / `UpdateBucketBundle` | 一键切换公开只读/私有、版本控制，或在线升降级存储套餐 |
| `POST /api/lightsail/buckets/delete` | `DeleteBucket` | 删除存储桶（支持 `force_delete: true` 强制清空非空桶），并自动清理本地关联密钥 |
| `POST /api/lightsail/buckets/keys` | `GetBucketAccessKeys` / `CreateBucketAccessKey` / `DeleteBucketAccessKey` | 查询/新建（最多 2 组）/吊销单桶专属 S3 密钥，自动合并面板加密留存的 `SecretAccessKey` |

## 3. 本地加密存储模型（`backend/src/models.rs` & `store.rs`）
- 在 `PersistedData` 中新增 `#[serde(default)] pub bucket_keys: Vec<StoredBucketKey>`（向后兼容旧版 `store.enc.json`）：
  ```rust
  pub struct StoredBucketKey {
      pub account_id: String,
      pub region: String,
      pub bucket_name: String,
      pub access_key_id: String,
      pub secret_access_key: String,
      pub created_at: String,
  }
  ```
- 吊销密钥或删除存储桶时同步清理本地对应记录。

## 4. 前端交互设计（Ant Design Pro）
- 入口：集成在 **Amazon Lightsail** 页面第 3 个标签页：`实例管理 | IP 管理 | 对象存储 (S3)`（独立模块化组件 `frontend/src/pages/LightsailBucketsTab.tsx`）。
- **创建存储桶弹窗**：
  - 实时拉取当前区域套餐（展示月费 / 存储 GB / 流量 GB）；
  - 桶名实时校验（3–54 位小写字母、数字、短横线 `-`，首尾非 `-`）并提供一键生成随机后缀；
  - 开关：「公开只读（适合图床/静态资源）」（默认关闭 = 私有）、「创建后自动签发 S3 密钥」（默认开启）；
  - 创建成功后自动弹出「S3 连接信息与密钥」弹窗。
- **S3 连接信息与密钥弹窗**：
  - 2 列工整展示并支持一键复制：`S3 Endpoint`（`https://s3.<region>.amazonaws.com`）、`Bucket 名称`、`Region`、`桶访问域名`（`https://<bucket>.s3.<region>.amazonaws.com`）；
  - 列出当前桶的专属 S3 密钥（最多 2 组），本地已托管的密钥可直接展开/复制 `Secret Access Key`；
  - 提供 **「一键复制 `.env` 环境变量」** 按钮，直接粘贴至服务器即可使用；
  - 支持在弹窗内一键新增密钥（轮换）或吊销旧密钥。
- **列表操作**：
  - 一键切换公开只读 / 私有、在线改套餐（`UpdateBucketBundle`）、打开连接信息、安全删除（弹窗明确勾选是否强制删除非空桶 `forceDelete`）。

## 5. 最小 IAM 权限补充（`docs/iam-minimal-policy.json`）
- `lightsail:GetBuckets`
- `lightsail:GetBucketBundles`
- `lightsail:GetBucketMetricData`
- `lightsail:CreateBucket`
- `lightsail:UpdateBucket`
- `lightsail:UpdateBucketBundle`
- `lightsail:DeleteBucket`
- `lightsail:GetBucketAccessKeys`
- `lightsail:CreateBucketAccessKey`
- `lightsail:DeleteBucketAccessKey`
