# 报销系统服务器部署执行计划

> 执行方式：在当前会话直接执行并逐项验证；不使用子代理。用户已授权修改旧系统端口并部署新系统。

**目标：** 将 192.0.2.10 上的知行数字能力中心迁至 8002；报销系统使用 8001，经现有公网 203.0.113.10:5001 访问。

**架构：** 复用服务器现有 Nginx；前端静态文件与 API 统一从 8001 提供。API 和 Linux 本地 OCR 仅监听回环地址，使用独立 systemd 服务和运行目录；现有应用不更换运行环境。

**技术：** Ubuntu 22.04、独立 Node.js 24、pnpm、Nginx、SQLite 在线备份、RapidOCR。

## 约束与验证重点

- 不打印或提交 SSH 密码、模型密钥、分贝通密钥；环境文件经 SFTP 传输并限制权限。
- 保留当前分贝通、模型和数据库内容；Windows OCR 改为 Linux 本地 OCR，不切换为外部图片识别。
- 先验证回环 API 与 OCR，再切换旧系统端口；失败时恢复旧服务的 8001 入口。
- 公网入口要求访问认证，临时原件下载仅放行现有一次性签名路由；数据目录、环境文件不进入静态站点。
- 迁移数据库前检查任务状态，避免复制正在执行的外部财务操作；部署验证不提交真实财务单据。

## 执行清单

- [x] 核实内网 8001、公网 5001 当前页面，以及 SSH 主机指纹。
- [x] 确认旧服务为 digital-capability-center.service，8002、18001、18002 空闲。
- [x] 本地运行 pnpm build 和 pnpm test：构建成功，31 项测试通过。
- [x] 安装独立运行环境，准备 Linux 本地 OCR；不覆盖系统 Node/Python 环境。
- [x] 对本地 SQLite 执行一致性在线备份，打包附件与构建产物，核对归档和 SHA-256。
- [x] 安装新 API/OCR 服务和 Nginx 配置；通过回环健康检查与 OCR 图片测试。
- [x] 备份旧 service、runtime.env；通过 systemd drop-in 将旧服务改为 8002。
- [x] 启用新系统 8001；验证未认证请求被拦截、认证后页面及 API 正常。
- [x] 分别从本机验证内网 8001、公网 5001、旧系统 8002；验证服务自启动与配置。
- [x] 保存部署结果、访问凭据文件与回退命令；不在报告中记录业务密钥。

## 文件职责

- scripts/deployment/ssh-session.py：不回显密码的 SSH/SFTP 会话。
- scripts/deployment/package.py：构建归档和 SQLite 在线备份。
- scripts/deployment/ocr-server.py：仅监听回环的本地 OCR HTTP 适配器。
- scripts/deployment/install.sh：安装新系统运行目录和 systemd/Nginx 配置。
- scripts/deployment/cutover.sh：端口切换、验证、失败回退。
- scripts/deployment/prepare-model-proxy.py：迁移项目实际使用的同版本模型代理，仅在服务器回环端口运行。
- .deployment/：忽略的构建归档、诊断日志、一次性访问凭据。

## 部署差异记录

- 服务器实际 OCR 图片测试通过。模型连通性检查发现原配置依赖 Windows 本机的 127.0.0.1:7863（wb2api）。决定将同版本 Linux 代理与本项目使用的单个授权账号一起部署到回环地址，保留原模型；禁用签到、旅行、活跃、成长任务、外部告警和自动更新，仅保留必要的授权刷新。
- 回环验证：RapidOCR 正确识别合成中文发票与 106.00 金额；模型连接成功，耗时 2940ms；数据库 quick_check 为 ok，5 个历史任务；API、OCR、模型代理均 active/enabled。
- 最终验证：内网 8001、公网 5001、旧系统 8002 均正常；101 个员工映射保留；9 份附件 SHA-256 逐项通过。真实浏览器全部启动接口为 200，控制台无错误；生产提示显示正确，顶部控件均在 Header 范围内，无横向溢出。
- 收尾：原生产写入开关保留；Nginx、原服务和三个新服务均 active/enabled。备份存入 root 私有目录；已删除远端 staging 中的明文环境文件、访问密码和模型授权迁移包。维护说明位于 docs/deployment-2026-11-24.md，服务器副本为 /opt/ai-reimbursement/DEPLOYMENT.md。
