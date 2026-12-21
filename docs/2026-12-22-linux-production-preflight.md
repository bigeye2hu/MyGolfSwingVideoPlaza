# YouTube Linux 生产切换预检（2026-12-22）

当前正式管理页已升级为双平台 UI；本记录只涉及采集链路。预检未改云函数代码、计划设置、频道权限、Windows 队列或作品状态。

## 已核对

- 正式 Linux（47.117.120.63）安装了独立 Node 24 运行时；TikHub cURL 目录接入通过真实分页、作品详情及离线测试。
- 正式云函数 `videoPlaza` 仍为 Nodejs18.15，状态 Active。使用现有负责人入口读取计划：已启用，抖音 0 条、YouTube 2 条、09:00 启动。在预检时 Windows 有近期心跳（北京时间 01:02:23），不能由此确认客户端版本。
- Louis 已登记固定频道，普通视频扫描开启、Shorts 关闭、新增普通视频的内部导入开启，但未配置 App 公开发布；不能用私有入库回执充当 App 发布验收。
- 当前 CloudBase CLI 身份可查询函数配置，但 `scf:GetFunctionAddress` 被 CAM 拒绝，生产源码下载备份未成功。直接 NoSQL 查询也被 `tcb:RunCommands` 拒绝；后续可使用已验证的负责人工作台接口读状态，不依赖该数据库权限。

## 切换步骤

1. 使用对正式 `videoPlaza` 有代码读取、更新代码与更新配置权限的部署身份。以 `tcb fn code download` 下载实际运行代码，保存原配置与代码包到私密目录，核对中央仓库差异。仅更新必要文件，不覆盖其他线上修改。
2. 将版本化 Linux 服务部署到独立目录，先保持定时器未启用。发布云函数代码时保持 Windows 目录模式，核对原 API、计划和队列未受影响。
3. 检查云端 `GetDailyPlan` 的近期心跳：`windowsOnline:true` 且 `windowsSupportsLinuxDiscovery:true`。旧版采集机仅报告在线不能切换。升级 Windows 时保留原绑定及队列，无需重新配对。
4. 利用服务配置渠道安全注入独立目录凭据，使用 TikHub 提供方，启用 Linux 目录模式及定时器。先查看空闲/扫描回执，原抖音计划保持不变。
5. 选择已配置公开发布范围的测试频道和作品，用一个受控批次确认目录选入、Windows 领取、唯一 VOD FileID、自动分类、素材校验以及普通用户查询与实际播放。重放同一来源任务不得产生另一条作品。
6. 检查当日常规计划是否仍正常，并保留批次号、来源 ID、FileID、状态和时间等非敏感回执。失败时停止 Linux 定时器，恢复 Windows 模式或之前的云函数版本；不清空状态库及在途上传。

部署身份缺少源码备份权限或未完成第 3 步时，不执行第 4 步；没有符合 App 公开发布配置的测试作品时，最多验证目录及私有交付，不自动更改配置或复活下架作品。

## 兼容版本上线回执（北京时间 01:40–01:44）

- 获得 SCF 权限后已下载完整正式代码和配置，备份保存在本机权限受限目录 `.codex/private/plaza-production-backups/videoPlaza-20261222-013029`。部署包基于该备份，仅覆盖中央仓库 `f71443e` 的 `index.js`、`contentWorkbench.js`、`youtubeChannels.js`、`dailyPlan.js` 四个运行模块；保留原依赖和其他线上文件。
- 通过 SCF SDK 添加原生产配置对应的五个环境变量（生产环境、通知邮箱、存储域名、已有频道别名、目录负责人）。原 18 个变量名称及值、函数运行时、内存、超时、handler 均未改变。目录负责人保持 `windows`。
- 回下载验收四个运行模块及检查过的保留文件的 SHA-256 均一致。公开教练、轨迹配置、工作进程配置、Louis 频道及每日计划查询均成功；计划仍为 revision 9、抖音 0、YouTube 2、09:00。
- 已安装 `plaza-discovery.service`、`plaza-discovery.timer`、专用 0600 服务配置与版本化发布目录；用服务账户只读验证 Louis 普通视频前两页 60 个不同 ID、Shorts 前两页 96 个不同 ID，抽查详情及发布日期成功。
- 01:42:24 的 Windows 新心跳（晚于云函数部署）为在线但 `windowsSupportsLinuxDiscovery:false`。因此 Linux timer 仍 disabled/inactive，未切换目录负责人、未发起真实下载批次或修改公开发布范围。等待 Windows 更新同一中央仓库版本并出现兼容心跳。
