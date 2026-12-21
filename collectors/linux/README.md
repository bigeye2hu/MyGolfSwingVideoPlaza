# YouTube 目录服务：上线、验收和回退

**谁发起任务：** 负责人在「每日计划」点「立即执行」，或者让云端计划到点启动。两者都由云函数分配批次、条数和作品，不在 Linux 或 Windows 另建一份业务计划。Linux 的 systemd timer 每分钟询问云端是否有目录需求；不是每分钟创建一个采集批次。无需求时不会遍历视频。抖音仍使用原来的 Linux 工作进程。

**切换后的分工：** Linux 把已登记的频道账号解析为固定频道 ID，在对应栏目按既有频道设置及批次剩余名额检查历史和新增作品，将来源 ID 登记到云端，不下载视频。Windows 使用现有沙盒下载、完整校验、上传腾讯云并回写 FileId；现有 Linux 工作进程继续分类和复核，由云端决定发布。Windows 停机不妨碍目录发现，但不会产生新的上传或播放回执。一个频道有大量旧作品时按批次逐步收录，不保证单次收齐。

**发布口径：** 「目录选入」「素材检查通过」「交付时确认发布」是三个不同结果。只改标题、说明或标签不打断正常自动发布。明确私有、手动下架、归属冲突、素材或质量检查失败不改成公开；本次不批量处理历史库存。老回执没记录公开状态时，后台显示横线，不把它算作零。最终可见性以普通用户的广场查询和实际播放为准。

## 切换顺序

正式 Linux 已验证 TikHub 服务端的 cURL 调用：使用原抖音账号的现有 Token 查询账号权限、Louis 普通视频及 Shorts 均成功。直接访问 YouTube 与使用 Python urllib 的旧测试不能代表这个接入方式。TikHub 目录模式不请求视频流、不改变发布条件。

1. 保留旧云函数版本、管理页、Windows 程序和两个站点的状态目录。在测试组织部署新版云函数及管理页，先不设 `PLAZA_DISCOVERY_OWNER`，Windows 行为不变。不要拷贝或清空生产队列。
2. Windows 更新本仓库对应版本，保留原工作台绑定和媒体目录。从 `collectors/windows` 执行 `node workbench-sync.mjs check` 确认仍能读自己的组织，再执行 `node station.mjs status`。先更新 Windows，旧版客户端不能在 Linux 模式下继续领清单。先部署新版云函数、保持 Windows 模式，等待 `GetDailyPlan` 同时返回 `windowsOnline:true` 与 `windowsSupportsLinuxDiscovery:true` 再切换；`false` 代表近期心跳未声明兼容，`null` 代表还没有近期回执。不要把普通在线状态当成版本验收。
3. 在目录服务实际运行用户的环境核对 Node 24+、`node -e "require('node:sqlite')"`、curl、systemd 可用；确认能读取测试频道，而不是仅获得 HTTP 200。使用 TikHub 时，在服务专用环境文件设置 `PLAZA_DISCOVERY_PROVIDER=tikhub`、`PLAZA_TIKHUB_TOKEN`（支持 YouTube Web V2 的服务密钥）。先运行下面的只读验证，再跑单频道验收。未设置 provider 时沿用直接公开目录方式。
4. Linux 部署此版本到 `/opt/video-plaza`，保留 `collectors/linux` 和它导入的 `collectors/windows` 目录结构。将随附的 `plaza-discovery.service` 和 `plaza-discovery.timer` 安装到 systemd 系统单元目录。该服务只需要公开目录和工作台，不需要 VOD、管理员或分类模型密钥。
5. 把专用随机密钥通过部署系统分别注入云函数和服务。服务读取 root 专有、权限 0600 的 `/etc/huibei/plaza-discovery.env`：`PLAZA_DISCOVERY_ENDPOINT`（工作台使用的完整云函数 HTTPS 地址，不是后台 HTML）、`PLAZA_DISCOVERY_ORG`、`PLAZA_LINUX_DISCOVERY_KEY`。云函数使用相同的 `PLAZA_LINUX_DISCOVERY_KEY`、已绑定的 YouTube 组织，以及 `PLAZA_DISCOVERY_OWNER=linux`。不要在聊天、命令参数、Git 或工单里传密钥。
6. 先在隔离测试组织切换。执行 `systemctl daemon-reload`，用 `systemctl start plaza-discovery.service` 单跑一轮；检查 `journalctl -u plaza-discovery.service` 与后台「Linux 目录」。确认身份和组织匹配后再 `systemctl enable --now plaza-discovery.timer`。持久状态由 `StateDirectory=plaza-discovery` 管理，重启不删除。

## 两条作品验收

正式机可单独安装 Node 到 `/opt/plaza-discovery/runtime/bin/node`，不修改系统 Node 或抖音服务。用 `/opt/plaza-discovery/runtime/bin/node --test collectors/linux/discovery.test.mjs` 检查本机 SQLite、目录进程和回执；这项测试使用合成频道，不接外网、不需要云端密钥或 Windows。它不能证明 YouTube 可达或上传已经成功。

已经以安全方式注入上述 TikHub 环境变量后，可以使用 `/opt/plaza-discovery/runtime/bin/node collectors/linux/discovery.mjs --probe UCJZ2-QLv4tZ5DgcFY4nETgA` 只读核对 Louis 普通视频和 Shorts 的前两页、抽查作品身份和发布日期。只输出目录计数、公开作品 ID 和核对状态；此命令不需要云端工作台凭据，不创建任务，不上传或发布，成功的 API 请求可能计费。生产模式会按原云端批次逐步选片。视频详情优先采用结构化发布日期，其次仅接受详情中的明确英文日历日期，不用相对时间猜测，历史截止范围仍由云端核验；对必须使用专用公开筛选的频道，TikHub 不能确认筛选时保留原检查点，不算扫描完毕。

- 同一测试频道、目标 1 条，先让 Windows 离线，再点「立即执行」。记录批次 A；后台应出现目录选入 1、已验 0、已确认发布 0。然后启动 Windows，核对同一个来源 ID 的 FileId、分类结果以及普通 App 用户可搜到并播放的唯一作品。
- 频道出现另一条新测试作品后再执行一批，记录批次 B；用相同方法核对第二条。重试原任务、重启采集机后，第一条的 FileId 不变，不新增重复作品。若频道仍有其他候选，应按配置的栏目和顺序核对实际选中的 ID；要单独验证新增，就用只含这两条的测试频道。
- 制造一次测试目录断线或本地文件缺失。目录断线应显示失败，不能报告已查完；单条本地文件错误不会阻塞其他候选。手动下架测试作品后重放旧回执，不应将作品重新上架。
- 切换生产前记录经过真实 VOD 和普通 App 播放的两组证据。离线夹具和模拟 VOD 不能替代此步骤。

**回退：** 停止并禁用 `plaza-discovery.timer`，等在途 service 停止或显式停止；清除云函数的 `PLAZA_DISCOVERY_OWNER` 或改成 `windows` 并使配置生效。由更新后的 Windows 继续扫描和交付。保留已有批次、FileId、工作台绑定、双方状态库；不重置频道、不另起同名计划、不重新上传已有文件。
