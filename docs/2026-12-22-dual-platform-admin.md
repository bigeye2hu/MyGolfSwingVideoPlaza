# 双平台视频管理后台

本次页面改版以正式服务器 `/opt/admin-server` 的五个页面与共享脚本为基线（改版前与 `main` 一致）。它兼容现有云函数，未变更发布、审批、采集名额、App 接口、凭据或 Windows 队列。Linux TikHub 目录适配器由 `codex/linux-channel-discovery` 分支维护；页面接受切换后的状态字段，但不自行启用目录服务。

- 视频管理：全部/抖音/YouTube/待核对库存、公开和今日添加计数；作者、文本、状态、日期组合筛选；默认隐藏低频技术字段，保留编辑、详情、批量选择和维护操作。
- 自动化：两平台独立目标/处理数/素材验证数/交付发布回执，查看目录与 Windows 回执，运行期间自动刷新；历史发布回执缺失显示横线。立即执行仍调用原有幂等批次接口，未保存的计划不能触发。
- 频道管理：展示本页作者中的平台渠道；仅对可见的 YouTube 频道读取已保存配置和任务总数，不访问 TikHub，不下载素材。任务总数不代表发布数量。

验证：`python3 -B -m unittest discover -s tests`；`node --test tests/admin-dual-platform.test.cjs`（本机 jsdom 夹具，测试不访问生产）。使用合成数据在 1440px 和 390px 浏览器视口验证两页，无整页水平溢出；表格内部可横向滚动。

静态上线文件仅为 `index.html`、`daily-automation.js`、`daily-automation.css`、`content-workbench.js`、`content-workbench.html`。先比对服务器文件哈希与基线，备份到非公开目录，再替换脚本、样式和页面。回退时恢复这五个备份文件。生产切换的实际时间、备份位置与验收哈希以部署记录为准。

## 部署回执（北京时间 2026-12-22）

- 页面代码：`90a1ef2`（`codex/dual-platform-admin`）。
- 备份路径：`/opt/admin-server-backups/20261222-dual-platform-90a1ef2/previous`。
- 两个正式入口（`/plaza/`、9527）读取上述五个文件，HTTP 成功且 SHA-256 均与提交一致。未执行在线采集、云函数部署、发布或撤销操作。
- DOM 夹具 4 项及仓库检查 8 项通过；浏览器桌面和窄屏验收使用合成数据，不代表生产登录后真实任务状态已逐条验收。

## 兼容回执页面更新

`cd1d85d` 增加 Windows 对 Linux 目录接管的版本状态，显示实际云端心跳声明，不将普通在线视为兼容。仅替换 `index.html`、`content-workbench.html`、`daily-automation.js`，两个正式入口的文件哈希核对一致，4 项 DOM 测试通过。回退目录为 `/opt/admin-server-backups/20261222-collector-compat-cd1d85d/previous`。

## 当前批次逐条回执（北京时间 2026-12-22 03:30–03:40）

- 云函数 `adca6e7`（`codex/linux-channel-discovery`）为已有每日计划接口增加可选的 `includeItems` 只读回执，区分当日与独立批次、选入、领取、上传许可、素材检查及交付发布。不修改配额、频道范围、领取条件及发布规则。正式代码回下载核对三个变动模块；原环境变量与运行配置保留，依赖版本不变（平台重新生成的依赖锁仅增加 license 元数据）。原包和配置保存在 Mac 私密生产备份目录的 `batch-receipts-20261222-0330` 下。
- 页面 `40adafe` 展示实际启动时间、逐条作品来源 ID、当前阶段、阻塞原因及最后更新时间；非运行中的独立批次单列为带日期的历史独立批次。手机窄屏直接展示完整阻塞原因。两端四个页面/资源的 HTTP 内容哈希均与发布提交一致。回退目录为 `/opt/admin-server-backups/batch-receipts-20261222-0332/before`。
- 105 项工作台回归、5 项 DOM 测试通过；使用正式云端只读回执在本地隔离浏览器 1440px 与 390px 实际渲染，逐条内容与启动时间正确，无页面或作品表格水平溢出。当前 12 月 22 日批次保留 03:01:26 的原启动时间，两条 Louis 作品均为已选入、未进入下载队列，昨日独立批次为 12 月 21 日 01:24:20。未启动额外批次，Linux 定时器仍运行。
