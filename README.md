# 集团 AI 智能报销助手（M0 + M1 本地 MVP）

面向企业财务报销场景的本地可运行 MVP：支持 **发票本地解析/OCR → 结合用户对话分析 → 动态分类与表单校验 → 人工确认预览 → 分贝通适配器执行（Mock / Sandbox / Production 隔离）→ 状态核对与崩溃恢复**，并为后续 M2（Pi Agent 与记忆）、M3（钉钉企业机器人与 SQL Server/BullMQ）、M4（集团 100 并发推广）预留清晰边界。

## 快速启动（无外部凭证即可完整体验 Mock 闭环）

### 前置环境
- Node.js `>= 22.13.0`（本项目在 Node `v24.14.1` 下使用内置 `node:sqlite`，无需 C++ 编译环境）
- pnpm `>= 9.0.0`

### 安装、初始化与启动命令

```bash
# 1. 安装依赖
pnpm install

# 2. 复制环境变量模板（默认即为 APP_ENV=mock，仅监听 127.0.0.1）
copy .env.example .env

# 3. 执行 SQLite 数据库迁移与 Mock 测试数据初始化
pnpm db:migrate

# 4. （可选）生成脱敏 Mock 发票 PDF 样例到 samples/ 目录
pnpm seed:samples

# 5. 同时启动后端 API (127.0.0.1:3000) 与前端工作台 (127.0.0.1:5173)
pnpm dev
```

启动后在浏览器访问：`http://127.0.0.1:5173`

### 构建与测试命令

```bash
# 全量 TypeScript 编译与前端打包
pnpm build

# 运行单元测试与 T01-T16 集成测试套件
pnpm test
```

---

## 本地中文测试指引（Mock 闭环演示）

1. **发票工作台**：
   - 点击右上角「新建报销任务」。
   - 可拖拽上传本地 JPG/PNG/PDF 发票原件，或直接在 Mock 模式下选择内置合规测试样例（如“差旅餐饮电子发票”或“餐饮发票（事由不明确测试样本）”）点击「导入」。
   - 点击「执行本地发票识别与智能分类」查看识别结果、数据来源标签、本地查重提示及分类推荐。
   - 在右侧「报账对话分析助手」输入自然语言补充信息（例如：`去上海出差，关联出差申请单 TRV-2026-0018` 或 `商务招待星海科技公司共4人`），系统将自动抽取动态必填字段并重新匹配合法类别。
2. **报销草稿与人工确认**：
   - 切换至「报销草稿」查看定点十进制汇总金额、动态表单字段与实时规则校验结果。
   - 点击「生成确认预览」，核对绑定 `revision` 的确认摘要与脱敏票号，勾选本人确认后点击「本人确认并提交报销」。
3. **接口实验室与故障演练**：
   - 在「接口实验室」可按步骤单独调试鉴权、查询员工/类别/表单、写入操作（需单独勾选确认）以及查询状态。
   - Mock 模式下可使用「Mock 故障注入器」模拟“外部写成功但网络超时”，验证系统停止盲重试并自动核对（或无法核对时转人工 `RECONCILIATION_REQUIRED`）。

---

## 安全模式切换与真实分贝通联调说明

### 在设置页切换 OpenAI 兼容模型

进入「系统设置 → 模型接口」，填写 Base URL、API Key 和模型名称，点击「保存并立即生效」。支持手动输入模型、读取 `/models` 列表、测试当前填写的配置，以及停用 AI 后使用规则引擎。

API Key 保存后不回显；留空保留当前密钥，更换接口地址时必须填写新 Key 或明确清空。读取模型列表和测试连接不会保存配置；测试只发送一条固定短提示。已保存的配置位于服务器数据库同目录的私有 `model-settings.json`，重启后保留，并优先于 `.env` 中的 LLM 默认值。公网配置密钥应使用 HTTPS 或可信内网。

非 Mock 环境的配置接口默认仅允许管理员。部署时由认证后的 Nginx `/api/` 代理覆盖 `X-Settings-Admin` 请求头为 `$remote_user`，管理员账号为 `admin`；后端应仅监听回环地址，不允许客户端直接指定此管理员头绕过网关。

> **严禁在源码、前端包或日志中硬编码密钥！** 所有凭证仅配置在根目录 `.env`（已被 `.gitignore` 忽略）。

### 运行模式
- `APP_ENV=mock`（默认）：所有数据、对象 ID 与审批状态均带 `MOCK` 标记，与真实环境完全隔离，不访问外部网络。
- `APP_ENV=sandbox`：配置分贝通沙箱测试环境 `FENBEITONG_BASE_URL`、`FENBEITONG_APP_ID`、`FENBEITONG_APP_KEY` 后，可先在「接口实验室」执行只读接口联调（`auth`、`listCategories`、`getFormSchema`、`getEmployee`）。
  - **高危风控提示**：分贝通官方文档（`id=113`）明确说明 `/openapi/reimbursement/v1/create` 默认创建为**已同意状态**；走分贝通审批流须联系分贝通技术支持开通授权后，方可设置 `FENBEITONG_APPROVAL_FLOW_AUTHORIZED=true` 与 `FENBEITONG_REIMBURSEMENT_FORM_ID`。
- `APP_ENV=production`：M1 默认 `ENABLE_PRODUCTION_WRITES=false`，服务端硬性拒绝一切生产写操作。

### 本地 OCR 配置
- 默认 `OCR_PROVIDER=manual`：支持结构化电子 PDF 直接提取文本层；真实图片/扫描件不套用固定样例冒充 OCR，交由人工核验录入。
- 若本机部署了 PaddleOCR / RapidOCR HTTP 服务，可配置 `OCR_PROVIDER=local_http` 与 `LOCAL_OCR_URL=http://127.0.0.1:8000/ocr`，实现纯本地 OCR 后结合用户对话分析再通过接口上传。

---

## 项目目录结构

```text
apps/
  api-server/            # Fastify + Pino 本地后端服务（默认仅监听 127.0.0.1）
  web-console/           # React + Vite + Ant Design 中文报销工作台
packages/
  shared/                # 内部数据契约、Zod schema、定点十进制金额工具、脱敏与错误模型
  database/              # Repository 抽象 + SQLite 实现、迁移与 Mock 种子数据（预留 M2/M3 表）
  storage/               # 文件魔数/恶意脚本/页数校验、SHA-256 与隔离本地存储
  task-queue/            # 按任务串行隔离的本地任务队列（预留 M3 BullMQ 接口）
  invoice-engine/        # 结构化 PDF 解析、本地 OCR 适配、Mock 样本、防注入与价税校验
  expense-classifier/    # 权限过滤、确定性规则引擎、餐饮歧义追问、对话字段提取与可选 LLM
  fenbeitong-sdk/        # FenbeitongAdapter 契约：Mock 故障注入适配器 + 官方规范真实适配器
  reimbursement-core/    # 状态机、乐观锁草稿、确认令牌、幂等提交、未知写入核对与崩溃恢复
docs/
  fenbeitong-api-verification.md  # 分贝通官方接口核验清单与待确认项
  test-report.md                  # 实测构建与 T01-T18 验收报告
tests/                            # Vitest 单元测试与全链路集成测试
```
