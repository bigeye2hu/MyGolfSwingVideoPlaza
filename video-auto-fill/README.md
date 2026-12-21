# 视频广场自动填充脚本

正式 Linux 工作台通过 `huibei-content-worker.service` 运行 `workbench_worker.py`；以下 `run.py` 说明对应保留的原版流程，不是 Windows 每日计划的启动方式。不要在另一台机器用生产凭据启动第二个调度器。

## 运行

- 单次：`python run.py` / `python run.py --count 3`
- 常驻：`python run.py --daemon`（默认 HTTP 控制 `0.0.0.0:9090`）

## 配置来源

- **发布间隔（小时）**、**每轮条数** 由云数据库 `plaza_auto_fill` 文档 `config` 控制，管理后台「自动化」页可改；Daemon 每轮开始会从云端拉取。
- 云端不可用时使用 `config.py` 中的兜底值。
- **教练级**：在后台教练编辑里勾选「参与自动抓取」；关闭后不会删教练，仅从轮询中排除。

## 热加载

保存策略后点击「保存并应用到 Daemon」，会向 `http://<你的Daemon地址>:9090/api/daemon/reload-config` 发 POST，跳过当前等待并刷新内存中的间隔与条数。

## 部署到云服务器

仓库改动**不会自动**上到云机：需把本目录同步到服务器，**不要同步 `venv/`**（在服务器单独建虚拟环境）。

本仓库的[代码地图](../README.md)区分服务归属与同步状态。[生产基线](../docs/2026-12-21-linux.sha256)列出已核对的 Linux 文件；工作进程服务定义见 [huibei-content-worker.service](huibei-content-worker.service)。正式密钥在外部环境文件内，不从 Git 部署。
