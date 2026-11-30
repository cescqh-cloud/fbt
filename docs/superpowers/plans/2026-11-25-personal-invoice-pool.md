# 个人邮箱与发票池 Implementation Plan

> 本次使用 executing-plans 在当前会话逐项实施，用户已明确授权按讨论方案改造。不创建子代理，不重复请求方案批准。工作区没有 Git 仓库，使用发布备份保护现有文件。

**Goal:** 打通钉钉身份下的 QQ 邮箱收票、独立发票池和选票报销。

**Architecture:** 数据库增加独立发票资产和邮箱绑定表，复用现有数据库事务、私有文件存储和识别引擎。API 独立模块处理本人权限、加密凭据、后台同步和选票创建草稿；React 新增发票池页面。个人绑定由网页自助完成；SSH 工具仅保留为维护工具。

**Tech Stack:** TypeScript、Fastify、React/Ant Design、SQLite、Node crypto、ImapFlow。

- [x] 先写 `tests/invoice-pool.test.ts`，执行 `pnpm exec vitest run tests/invoice-pool.test.ts`，确认缺少发票池行为导致失败。
- [x] `packages/shared/src/invoice-pool.ts` 定义共享视图；`packages/database/src/invoice-pool-repository.ts` 保存资产、归属、占用与邮箱密文；在现有迁移追加新表并与原仓储共享连接以保证选票事务。
- [x] `apps/api-server/src/invoice-pool/credentials.ts` 实现独立密钥、AES-GCM 与归属绑定；`mailbox.ts` 固定 QQ IMAP TLS 993、只读收件箱、候选附件和有界下载；`service.ts` 处理上传、识别、同步、查重、任务关联和解绑；`routes.ts` 验证钉钉身份与安全连接。
- [x] 为接口注入模拟邮箱连接器，验证真实服务逻辑：新任务、占用、重复导入、跨员工访问、伪造员工头和 HTTP 凭据保护。对加密实现做密文、篡改、持久化测试。运行针对测试至通过。
- [x] `apps/api-server/src/mailbox-cli.ts` 提供 SSH 隐藏输入工具，验证绑定标识对应员工；更新 `config.ts`、`app.ts` 生命周期与日志脱敏。
- [x] `apps/web-console/src/pages/InvoicePoolPage.tsx` 实现我的发票、邮箱状态、同步进度、上传、原件、编辑、选票生成草稿；更新 `api.ts` 和 `App.tsx`，遵守现有界面风格及移动布局。
- [x] 执行 `pnpm test`、`pnpm build`，实际浏览器验证空态、上传、识别、选票进入草稿及 HTTP 不显示授权码输入。
- [x] 检查线上当前代码与数据，备份后发布，保留现有钉钉/模型/OCR 配置；验证服务、数据完整性和公开入口。记录更新与 SSH 绑定用法，明确实际邮箱未绑定时的验证范围。

## 完成记录

用户最终明确要求开放 HTTP 自助绑定，生产已设置 MAILBOX_ALLOW_HTTP_BINDING=true。完整 64 项测试、构建和真实浏览器上传到选票草稿流程均通过。正式发布版本 20261125-pool-6f2e74；公网文件校验、身份保护、数据完整性及原系统可用性均通过。真实个人邮箱收票尚待用户在页面首次授权。
