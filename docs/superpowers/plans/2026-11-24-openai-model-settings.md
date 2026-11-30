# OpenAI 兼容模型设置执行计划

用户要求：在已部署系统的设置页填写 API Key，方便切换通用 OpenAI 协议模型。沿用现有 React/Ant Design、Fastify 和 Chat Completions 接口，不迁移其他账号授权。

## 范围与约定

- 一份当前生效配置：启用状态、Base URL、API Key、模型名称。
- 可手动输入模型，也可主动读取 /models；测试只发送简短固定提示，不发送报销数据。
- 保存后分类、综合分析和智能体使用新配置，无需重启；已发起的模型调用保留其配置快照。
- 密钥为只写字段，读取仅返回“是否已配置”；空白保留当前值，明确勾选才清空。更换接口地址必须提供新密钥或明确清空，不向新地址自动发送原密钥。
- 设置保存到服务器数据目录的独立私有文件，原 .env 作为首次默认值；写入失败不改变当前运行配置，重启后恢复保存值。
- 生产部署的配置接口限登录管理员，延用 Nginx 现有访问认证并覆盖可信管理员请求头；仍支持可信本地免密模型。
- 当前网页为 HTTP，设置界面说明应在内网或 HTTPS 下输入密钥。

## 文件与步骤

- [x] tests/model-settings.test.ts：先验证密钥不回显、即时切换、重启恢复、地址切换保护、测试不保存、非法地址、持久化失败和管理员限制。
- [x] apps/api-server/src/model-settings.ts：参数校验、私有原子持久化、脱敏摘要、模型列表与连接测试。
- [x] apps/api-server/src/config.ts、app.ts：加载保存值、配置 API、同步替换模型客户端。
- [x] packages/reimbursement-core/src/service.ts、packages/invoice-engine/src/pipeline.ts：更换模型客户端而不修改正在执行请求的凭据。
- [x] apps/web-console/src/pages/ModelSettingsCard.tsx、SettingsPage.tsx、api.ts、App.tsx：配置表单、连接测试、模型列表、立即保存与状态刷新。
- [x] 执行新测试、完整测试及构建，检查关键错误分支。完整 41 项测试通过，包含 10 项模型设置测试。
- [x] 备份部署当前版本，更新服务器代码及管理员代理头；不更改当前模型或复制新的账号凭据。
- [x] 在服务器和真实浏览器验证配置卡片、原模型测试、保存恢复和访问保护；保存部署记录。

## 最终验证结果

- 全量 41 项测试通过，其中模型设置 10 项；前后端 TypeScript 编译和 Vite 构建通过。
- 公网浏览器读取模型列表、连接测试和保存配置均成功；原模型测试耗时 1830ms。
- 保存后 API Key 输入框为空，响应不包含密钥；当前模型和 Key 与原配置一致。
- model-settings.json 权限为 600；重启 API 后 source=settings、ready=true，仍使用原模型与密钥。
- 直接访问配置接口或提供非管理员身份返回 403；认证网关管理员可操作。
- 业务数据仍为 5 个任务、9 份附件，数据库检查正常；浏览器控制台 0 错误、0 警告。
- 更新前备份位于 /opt/ai-reimbursement/backups/model-settings-20261124。
