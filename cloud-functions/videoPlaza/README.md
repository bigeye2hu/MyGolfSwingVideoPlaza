# CloudBase videoPlaza

本目录基于 2026-12-21 留存的正式云函数回读快照 `baseline-8c1a8c89`，包含员工工作台、每日配额、YouTube 频道与来源、点播素材检查和分类结果写回。交付时已将部署专属的信息移至环境变量，并将线上修复记录替换为外部清单。对应的 Windows 验收方法见 [Windows 交付约定](../../collectors/windows/README.md)。

This directory owns the CloudBase `videoPlaza` function for the video plaza.

## 云入口和本地测试

正式运行入口为 Node 事件函数 `index.main`。历史文件 `scf_bootstrap` 留存于本目录。配置定时触发器、HTTP 网关和生产环境变量属于部署侧工作。

在本目录执行 `npm ci` 和 `npm test`。测试使用相邻的 `../testSupport` 内存数据库、定时事件和素材夹具，无需连接腾讯云、模型或工作台。生产包需要本目录入口及其引用的所有业务模块，并按 `package-lock.json` 安装依赖。

## 正式回读版本使用的配置

- `TCB_ENV` 指定数据库环境，`PLAZA_PRODUCTION_ENV` 指定允许启用正式 YouTube 导入的环境。两者应指向同一正式环境。测试环境单独设置 `PLAZA_YOUTUBE_STAGING_ENV` 和 `PLAZA_YOUTUBE_ORG_ID`。
- `PLAZA_ADMIN_KEY`、`CONTENT_WORKBENCH_WORKER_KEY`、`AUTH_TOKEN_SECRET` 分别用于管理入口、工作进程和应用会话。点播查询和上传签名读取 `VOD_SECRET_ID` 和 `VOD_SECRET_KEY`。
- 邮件通知需要 `MAIL_USER`、`MAIL_PASS`、`PLAZA_ADMIN_EMAIL`，可另设 `MAIL_HOST`。配置缺失时，缺额通知会记录为未发送，供重试。
- 即时通讯联系人校验使用 `IM_SDK_APP_ID` 和 `IM_SECRET_KEY`，缺失时不能确认联系人状态。云存储未返回可访问的图片地址时，上传入口使用 `PLAZA_STORAGE_PUBLIC_BASE_URL` 配置的 HTTPS 地址。
- `PLAZA_YOUTUBE_CHANNEL_ALIASES_JSON` 可提供已核实的固定频道 ID 到展示账号的 JSON 映射。固定频道链接可直接使用。独立托管的 `admin.html` 默认走同源 `/videoPlaza`，可用 `meta[name="plaza-api-url"]` 指定网关。
- 只有定向修复旧素材时才需要 `PLAZA_MEDIA_REPAIR_ALLOWLIST_FILE`，值是部署环境内只读 JSON 清单的路径。缺省或清单无效时，该修复功能没有可接受的记录。脱敏的字段示例在 [合成修复夹具](../testSupport/repair-cohort.fixture.json)，它仅供测试。

## 历史入口

本次回读未包含中央仓库较早实现中的七个路由。`getBillingDashboard`、`resolveCoachSource`、`reviewVideoQuality`、`reviewVideoQualityBatch`、`applyVideoQualitySuggestion`、`batchUpdateVideoQuality` 和 `adminListQualityCandidates` 的旧实现可以在本次基线提交的 Git 父版本查阅。当前工作台使用自己的任务、质量和审核入口。以下为旧版本的配置资料。

### Historical environment

Required for admin APIs:

- `PLAZA_ADMIN_KEY`

Required for VOD upload/query:

- `VOD_SECRET_ID`
- `VOD_SECRET_KEY`
- `VOD_REGION` (defaults to `ap-guangzhou`)

Required for billing dashboard:

- `TENCENT_SECRET_ID`
- `TENCENT_SECRET_KEY`

If `TENCENT_SECRET_ID` / `TENCENT_SECRET_KEY` are omitted, the function falls back to `VOD_SECRET_ID` / `VOD_SECRET_KEY`.

Required for coach source resolver:

- `TIKHUB_TOKEN`
- `TIKHUB_BASE` (defaults to `https://api.tikhub.io`)

Optional mail notification variables:

- `MAIL_USER`
- `MAIL_PASS`

Optional quality review variables:

- `LLM_API_URL`
- `LLM_API_KEY`
- `LLM_MODEL`

## Admin Actions Added In Phase 1

- `getBillingDashboard`: returns account balance, month cost, VOD cost, storage usage, CDN usage, update time, and warnings.
- `resolveCoachSource`: resolves a Douyin source link/share text into a coach draft. It fills the admin form only; it does not create the coach automatically.
- `reviewVideoQuality` / `reviewVideoQualityBatch`: generates quality suggestions without automatically hiding videos.
- `applyVideoQualitySuggestion` / `batchUpdateVideoQuality`: applies reviewed quality changes.
