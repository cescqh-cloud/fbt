# 2026-11-24 服务器部署记录

## 访问入口

| 系统 | 地址 |
| --- | --- |
| 报销助手公网入口 | http://203.0.113.10:5001/ |
| 报销助手内网入口 | http://192.0.2.10:8001/ |
| 原知行数字能力中心 | http://192.0.2.10:8002/ |

公网入口继续使用既有 5001 → 内网 8001 映射。原系统的 APP_URL 已同步改为内网 8002；未为原系统新增公网映射。

新入口有部署访问认证，用户名 admin。密码保存在本机被忽略的 `.deployment/access.txt`，不写入此文档或源码。服务器仅保留密码摘要。

## 服务与数据

- 版本目录：`/opt/ai-reimbursement/releases/20261124-27b2a9`，`current` 指向该目录。
- Nginx 监听 8001；API 仅监听 `127.0.0.1:18001`；本地 OCR 仅监听 `127.0.0.1:18002`；模型代理仅监听 `127.0.0.1:7863`。
- systemd 服务：`ai-reimbursement-api`、`ai-reimbursement-ocr`、`ai-reimbursement-model-proxy`，已启用自启动。
- 数据库及附件：`/opt/ai-reimbursement/shared/data`。
- 环境配置：`/opt/ai-reimbursement/shared/.env`，root 所有、服务组只读。
- 访问密码摘要：`/opt/ai-reimbursement/shared/.htpasswd`，Nginx 服务组只读。
- 原服务：`digital-capability-center.service`，通过 `90-port-8002.conf` drop-in 更换端口，原程序及业务数据库保留。

## AI 与 OCR

沿用原项目 `.env` 中的 `cn:hy4flash-free` 模型和现有 wb2api 授权账号。由于原配置指向 Windows 本机回环地址，部署了同版本 Linux 代理 v2026.11.21.939，仍仅本机监听。账号授权迁移到 `/opt/ai-reimbursement/shared/model-proxy/auths`；原电脑上的安装未修改。

服务器侧代理关闭自动更新、签到、成长、旅行、活跃任务、外部告警和请求归档，保留必要的授权刷新。Windows OCR 更换为独立虚拟环境中的本地 RapidOCR，不将图片识别切换为外部视觉服务。

原生产配置的 `ENABLE_PRODUCTION_WRITES=true` 已保留，因此人工确认后可产生真实业务数据；部署验证未提交真实财务单据。

## 已验证

- 本地完整构建通过，31 项测试通过。
- 内网 8001、公网 5001 页面与 API 返回正常；未认证访问被拦截。
- 原系统内网 8002 页面可访问。
- 模型实际连接成功，首次成功检查耗时 2940ms。
- 本地 OCR 正确识别合成中文发票及 106.00 金额。
- SQLite quick_check 为 ok；5 个原有任务、9 份附件均已迁移，附件 SHA-256 与数据库记录逐项一致。
- 真实浏览器工作台加载完成，启动接口均为 200，控制台无错误。
- 部署检查修正了顶部写保护提示的旧固定文案，改为显示真实配置；同时修正顶部控件在桌面窗口内重叠的问题。前端修订包 SHA-256：`b33d912082b2a62953a4bb1398971a0d0ed801d87081e90883a7638a241e345e`。

## 维护和回退

状态：`sudo systemctl status ai-reimbursement-api ai-reimbursement-ocr ai-reimbursement-model-proxy`

日志：`sudo journalctl -u ai-reimbursement-api -n 100 --no-pager`

配置和原服务备份：`/opt/ai-reimbursement/backups/20261124-27b2a9`，仅 root 可访问。

需要恢复原系统到 8001 时，先确认没有正在执行的财务任务，然后由管理员执行：

```bash
sudo /opt/ai-reimbursement/rollback.sh 20261124-27b2a9
```

脚本将停用新系统服务、撤销新入口、恢复旧服务的原配置；新系统数据保留。回退脚本已做语法检查，未在上线完成后执行破坏性回退演练。

## 同日更新：OpenAI 兼容模型设置

系统设置新增「模型接口」卡片，可配置启用状态、Base URL、API Key、模型名称，并读取模型列表、测试连接、保存后立即生效。测试不保存配置，仅发送一条固定短提示；保存后分类、综合分析和报账智能体使用新配置。

模型配置持久化于 `/opt/ai-reimbursement/shared/data/model-settings.json`，服务账号所有，权限 600，读取接口只返回密钥是否已配置。该文件优先于 `.env` 的 LLM 默认配置，重启后保留。留空密钥保留旧值；更换接口地址须提供新 Key 或明确清空。

生产模型设置接口默认要求管理员。Nginx `/api/` 代理覆盖 `X-Settings-Admin` 为已认证的 `$remote_user`，后端仍仅监听回环。`MODEL_SETTINGS_ADMIN_REQUIRED=true` 已配置。

当前模型仍为 `cn:hy4flash-free`。通过保存原配置验证持久化，原 API Key 保留。全量 41 项测试通过；公网浏览器已验证模型列表、连接测试、保存、密钥不回显；API 重启后已验证保存值恢复。5 个任务、9 份附件保留。

本次代码与 Nginx/环境配置备份：`/opt/ai-reimbursement/backups/model-settings-20261124`。
