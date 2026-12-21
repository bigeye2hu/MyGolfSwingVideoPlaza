# CloudBase videoPlaza

> 生产版本提示（2026-12-21）：本目录是云函数的维护位置，但当前代码尚未与包含每日计划、YouTube 频道和员工工作台的线上版本对齐。禁止把本目录作为完整生产包直接覆盖部署。来源及验收见 [Windows 交付约定](../../collectors/windows/README.md)。

This directory owns the CloudBase `videoPlaza` function for the video plaza.

## Environment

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
