# Windows 采集机运行手册

从本仓库根目录进入 `collectors/windows`，以下命令均在该目录用运行采集任务的 Windows 用户执行。保留完整仓库布局，点播上传器会加载 `../../admin-server/vendor/vod-js-sdk-v6.js`。新机器上的工作副本和队列应放在持久的本地磁盘。

目录职责由云端决定，不通过在 Windows 上另开计划切换。只有在 Linux 预检、测试批次和新版 Windows 都就绪后才切换；切换后 Windows 继续处理原队列、下载、校验、上传与回执，不再为云端批次查频道。无需重新配对，不要删除 `.collector`。见[两端联调手册](../linux/README.md)。

## 1. 准备主机

| 组件 | 本版本的要求与检查方法 |
| --- | --- |
| Windows Sandbox | Windows 已启用“Windows 沙盒”，安装的版本提供 `wsb.exe list --raw` 与 `wsb.exe exec` 的 `ExistingLogin` 来宾会话。 |
| Node.js | 本次使用 x64 Node.js 24.14.0。需要内置 `node:sqlite`。 |
| Edge 与上传 SDK | 系统安装可用的 Microsoft Edge。上传器以 headless 模式和专用数据目录启动 Edge。锁文件固定 `playwright-core` 版本。 |
| 媒体检查 | 探测和完整解码分别使用 `ffprobe.exe` 和 `ffmpeg.exe`，两个工具均需可执行。 |
| 来宾控制 | 使用 .NET Framework 4.x 自带的 x64 C# 编译器、Windows 系统 `curl.exe`、Microsoft WinApp 独立版 x64（本机文件版本 0.8.0.5）及哆来咪 4K Video Downloader x64 6.8.86 安装程序。 |

```powershell
node --version
node -e "require('node:sqlite')"
Get-Command node.exe,wsb.exe,wscript.exe,curl.exe,ffprobe.exe,ffmpeg.exe
Test-Path (Join-Path $env:SystemRoot 'Microsoft.NET\Framework64\v4.0.30319\csc.exe')
npm ci --prefix vod-client --ignore-scripts --no-audit --no-fund
```

从软件供应方或团队核对过的分发位置取得哆来咪安装程序和解压后的完整 Microsoft WinApp 工具包。下面的脚本会校验安装程序、`winapp.exe`、两个 DevTools DLL、两个渲染 DLL 和 schema 的 SHA-256。拿到其他版本时，需要先在隔离环境验证新版本与脚本的兼容性。

```powershell
$installer = Read-Host '哆来咪 6.8.86 安装程序完整路径'
$winApp = Read-Host '包含 winapp.exe 的工具包目录'
.\prepare-sandbox-tools.ps1 -Installer $installer -WinAppDirectory $winApp -CheckOnly
.\prepare-sandbox-tools.ps1 -Installer $installer -WinAppDirectory $winApp
```

默认状态目录为本目录的 `.collector`。如需自定义，先把 `HUIBEI_QUEUE_HOME` 设为绝对路径，再准备工具与绑定。该目录保存 SQLite 队列、游标、沙盒绑定、上传回执和上传专用 Edge 配置。素材目录另在工作副本的 `downloads/youtube-sandbox`。保留这两个目录可供原机恢复。FFmpeg 未加入环境变量时可用 `node collector.mjs set-tools <ffprobe绝对路径> <ffmpeg绝对路径>` 指定。

## 2. 配置并绑定工作台

生产入口使用工作台负责人提供的 HTTPS origin（无路径和结尾斜杠）、组织 ID 与采集账号。以下命令将这些配置同时保存在当前终端和当前 Windows 用户的持久环境变量中。计划任务需要同一用户身份；更改持久环境变量后重新登录，以便后续启动的进程继承配置。

```powershell
foreach ($name in 'HUIBEI_PRODUCTION_ORIGIN','HUIBEI_PRODUCTION_ORG','HUIBEI_COLLECTOR_USERNAME') {
    $value = Read-Host $name
    [Environment]::SetEnvironmentVariable($name,$value,'User')
    Set-Item -Path "Env:$name" -Value $value
}
node station.mjs pause
node collector-pairing.mjs request
```

在绑定页面使用有权配对采集机的工作台账号处理本机生成的申请，下载对应回执。再运行 `node collector-pairing.mjs finish <本次回执文件>`，或在下载前运行 `node collector-pairing.mjs watch <申请编号>`。配对材料限原机原用户使用，登录凭据通过 Windows DPAPI 按当前用户加密。新机器重新配对。

如果管理员提供的是组织采集账号和密码，可以运行下列命令，在现场的安全输入框输入密码。两种绑定方式选其一。

```powershell
.\setup-workbench.ps1 -Production -OrgId $env:HUIBEI_PRODUCTION_ORG -Username $env:HUIBEI_COLLECTOR_USERNAME
node station.mjs backend check
```

`backend check` 使用正式 API 验证本机身份和组织。隔离联调可单独设置 `HUIBEI_STAGING_ORIGIN`，并用 `setup-workbench.ps1 -WorkbenchUrl <测试工作台地址> -OrgId <测试组织> -Username <测试账号>` 绑定独立状态目录。已有旧版手选来源的机器可通过 `HUIBEI_LEGACY_SOURCES_FILE` 指向自身兼容配置，格式见 [合成配置样例](fixtures/legacy-sources.json)。从工作台下发频道的新机器无需此项。

## 3. 启动并验证沙盒

```powershell
node station.mjs sandbox
node station.mjs status
```

`sandbox` 是操作者主动执行的可见启动动作。站点在生成的 Windows Sandbox 配置中关闭主机与来宾的剪贴板重定向，按实例 ID 和一次性标记确认沙盒归属。来宾只读挂载安装工具，成片目录可写。新沙盒内的哆来咪需要完成该客户端要求的登录或默认选项设置，遇到“等待选中沙盒里的哆来咪”时只在来宾内选中其窗口。运行中可将沙盒最小化，保留实例。

来宾里使用自己的剪贴板和窗口。主机定时任务通过 `wsb.exe exec` 调用已有来宾，首次处理时从本仓库的 `DoremiGuestWorker.cs` 编译来宾程序，按版本暂存到 `.collector/sandbox-setup`。新实例的成片写入来宾 Videos 下的 `4KVD Subscribe` 并映射到主机素材目录。主机停止或关闭沙盒后，来宾登录和窗口会随临时实例消失；下次登录需主动重新运行 `node station.mjs sandbox` 并核对来宾就绪。后台补扫本身不会打开可见沙盒。

## 4. 登录补扫与每五分钟检查

```powershell
.\install-task.ps1
Get-ScheduledTask -TaskName HuibeiVideoCollector | Select-Object TaskName,State
node station.mjs resume
node station.mjs status
```

安装脚本注册当前用户登录触发器及五分钟重复触发器，注册成功会立即启动一次；按上一步先暂停，完成配置后再恢复。任务以普通权限通过隐藏的 Windows Script Host 运行，已有任务运行时跳过重叠触发，不设置唤醒，也不调整系统电源策略。同名任务若指向其他工作副本，脚本会停下并提示，迁移时应由管理员核对现有任务和队列。

工作台的“立即执行”和每日计划在云端创建或推进批次。在线站点在轮询时拉取本组织频道与名额、尝试领取并执行。主机离线期间不会运行。重新登录后，已校验的本地成品和已持久化的点播回执可以继续处理；需要重新下载的条目还需已绑定且就绪的来宾。实际停机跨日、现网登录续跑及 App 播放，应使用隔离联调记录和上线验收逐项确认。

| 日常操作 | 命令与含义 |
| --- | --- |
| 查看进度 | `node station.mjs status` 查看最近一次扫描、下载及交付状态。`node station.mjs backend status` 查看本机保存的工作台回执。 |
| 暂停与恢复 | `node station.mjs pause` 暂停后续处理。`node station.mjs resume` 恢复后续周期；已在途的平台请求可能先返回。 |
| 手工检查一轮 | `node station.mjs tick` 会实际领取、下载或上传。仅在相应绑定环境和批次准备好时运行。 |
| 回执待核对 | 出现 `committing` 或“待核对点播回执”时用已有提交记录核对同一素材的腾讯云 FileId。确认后执行 `node station.mjs backend reconcile <YouTube作品ID> <已核对的FileId>`。下一轮会校验云端来源和素材。 |

## 5. 离线验证与现网能力边界

```powershell
$tests = Get-ChildItem -File -Filter '*.test.mjs' | Sort-Object Name | ForEach-Object FullName
node --disable-warning=ExperimentalWarning --test @tests
```

配对用例使用 Windows 当前用户的 DPAPI。跨层用例直接调用本仓库的云端业务代码和内存数据库，模拟点播传输及已分类的草稿。测试只使用合成频道、素材和临时目录。

正式云回读基线与本版 Windows 可对接频道清单、目录发现、名额领取、已授权任务上传和私有草稿回执。未获交付资格的目录项在该基线会停在 `awaiting_rights`。Windows 源码也包含未知 `@handle` 解析及按许可栏目补找候选的协商代码；这两项需要云端支持对应协议。当前交付没有用正式 Windows、真实点播或用户端播放验证这些增强，也没有把新的 `eligible` 状态当成授权。工作台回执里的云端分类来源和实际公开状态是各自独立的验收项。
