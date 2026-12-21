# 挥呗视频广场

本仓库是视频广场的维护入口：管理后台、采集调度、各平台采集工作进程、腾讯云入库及发布。手机 App 仓库负责消费广场接口，不再作为后台的发布源。提交到 Git 与部署到生产是两件事。

## 代码地图

| 目录 | 职责 | 2026-12-21 核对结果 |
| --- | --- | --- |
| `admin-server/` | 管理首页、员工工作台、每日计划、静态服务 | 已从正式 Linux 的 `/opt/admin-server` 同步广场相关页面、脚本和依赖。 |
| `video-auto-fill/` | Linux 采集与处理；抖音选片、VOD 上传、素材复核、分类及任务回写 | 已从 `/opt/video-auto-fill` 同步；运行中的工作进程入口是 `workbench_worker.py`。该目录还保留原有 `run.py` 流程，两者不应为同一计划重复启动。 |
| `cloud-functions/videoPlaza/` | 云端计划、任务、去重、作品状态和 App 公共接口的归属目录 | **仓内目前仍是历史版本，不可据此全量部署。** 正式工作台的云端源码尚待合并、核验。 |
| `collectors/windows/` | Windows 采集站及各平台适配器的交付位置 | 目前仅有交付说明，没有把 Windows 本机程序算作已入库。 |
| `legacy/admin-panel/` | 历史页面 | 仅供查阅，不是部署入口。 |

正式入口：[视频广场后台](https://www.mygolfai.com.cn/plaza/index.html) · [内容工作台](https://www.mygolfai.com.cn/plaza/content-workbench.html#library)。

## 如何协作

- 修改后台或采集流程，先从本仓库最新 `main` 建分支。云端规则只维护一次，各平台复用；不要在 App 仓库或某台电脑另建一套发布判断。
- 已核对的 Linux 文件及 SHA-256 见 [生产基线](docs/2026-12-21-linux.sha256)。这是该日快照，不是“以后生产永远和 main 相同”的承诺。
- [Windows 交付说明](collectors/windows/README.md) 列出了还缺的文件、目标发布规则、回执和验收顺序。其他平台也按同样的边界接入。
- 本地无凭证检查：`python3 -m unittest discover -s tests -v`（需安装 Node.js；Windows 可用 `py -3`）。只检查本地文件，不调用生产、不上传视频。
- 生产密钥、工作台登录状态、采集队列、视频、用户数据和真实回执均不得提交。Linux 服务使用外部环境文件；Windows 通过本机凭据存储或环境配置取得身份。
