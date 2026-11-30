# 测试与验收报告（M0 + M1 本地 MVP）

> 测试执行时间：2026-11-24  
> 运行环境：Windows + Node.js `v24.14.1` + pnpm `v11.22.0` + SQLite（Node 内置 `node:sqlite`）  
> 测试命令：`pnpm build`、`pnpm db:migrate`、`pnpm seed:samples`、`pnpm test`

---

## 一、构建与自动化测试汇总

| 检查项 | 执行命令 | 实际结果 | 耗时 / 统计 |
|---|---|---|---|
| 工作区全量编译与前端打包 | `pnpm build` | **通过 (exit 0)** | 10 个子包 TS 编译 + `web-console` Vite 打包完成（6.97s） |
| SQLite 数据库迁移与种子 | `pnpm db:migrate` | **通过 (exit 0)** | 初始化全部 M1 表及 M2/M3 预留表 + Mock 测试数据 |
| 脱敏 Mock 发票样例生成 | `pnpm seed:samples` | **通过 (exit 0)** | 生成 5 份标准合规测试 PDF 样例至 `samples/` |
| 单元测试 (`tests/unit.test.ts`) | `pnpm test` | **7 / 7 通过** | 18 ms（含中国数电发票与 Windows OCR 清洗解析） |
| M1 全链路集成测试 (`tests/integration.test.ts`) | `pnpm test` | **16 / 16 通过** | 2.10 s（覆盖 T01–T16 与 AI 综合分析引擎） |
| M2 智能体与四层记忆测试 (`tests/m2-agent.test.ts`) | `pnpm test` | **4 / 4 通过** | 508 ms（总计 **27 / 27 通过**，覆盖 L2/L3/L4 权限隔离、11 工具白名单拦截、多步 Tool-Calling 闭环与规则兜底） |

---

## 二、T01 – T18 验收用例逐项结果

> 严格按任务书要求标明测试类型：**Mock 自动化通过** / **未测试（待沙箱联调）** / **未测试（M4 阶段）**，绝不将 Mock 结果冒充真实沙箱联调。

| ID | 用例 | 测试类型 | 实际结果 | 对应测试与验证说明 |
|---|---|---|---|---|
| T01 | 无凭证启动 | **Mock 自动化** | **通过** | `GET /api/health` 返回 `environment: "mock"`, `isMock: true`，不发真实请求 |
| T02 | 上传标准发票样例、识别、分类 | **Mock 自动化** | **通过** | 识别来源可追踪 (`mock` / `structured` / `manual`)，结合对话补齐字段与合法分类 |
| T03 | 模糊/损坏/不支持的文件 | **Mock 自动化** | **通过** | OFD 标为 `UNSUPPORTED`，损坏图片标为 `INVALID`，无 OCR 真图返回 `manual` 空白字段不编造，失败附件阻塞提交 |
| T04 | 餐饮票事由不明确 | **Mock 自动化** | **通过** | 不直接定类，返回 `recommendedCategoryId: null` 与澄清追问；对话补充后准确归类 |
| T05 | 多发票及金额汇总 | **Mock 自动化** | **通过** | 定点 BigInt 分计算无浮点误差（`188.00 + 65.50 = 253.50`），遗漏票据校验拦截 |
| T06 | 错误或越权类别 ID | **Mock 自动化** | **通过** | 不存在的类别返 `VALIDATION_ERROR`，越权类别（如高管专项）返 `FORBIDDEN_ERROR` |
| T07 | 缺少动态必填项 / 法人不匹配 | **Mock 自动化** | **通过** | 缺失 `travelApplicationId`/`nights` 及购方税号与所选法人不一致时均阻止预览与确认 |
| T08 | 正常确认 | **Mock 自动化** | **通过** | 生成绑定 `revision` 的确认预览，确认后模拟链路完成并返回 `MOCK-RMB-*` 与 `MOCK-APV-*` |
| T09 | 双击确认、重复消息 | **Mock 自动化** | **通过** | 并发两次相同确认请求幂等返回，模拟外部写入严格仅执行 1 次完整链路（4 步） |
| T10 | 确认后草稿版本改变 / 令牌过期 | **Mock 自动化** | **通过** | 修改草稿使旧令牌立即失效；超过 TTL 后令牌拒绝执行 |
| T11 | 外部写成功但网络超时 | **Mock 自动化** | **通过** | Mock 故障注入验证：可核对时自动 `RECONCILED` 不重创；不可核对时置 `RECONCILIATION_REQUIRED` 且拒绝盲重试 |
| T12 | 文件重复 / 同发票不同截图 | **Mock 自动化** | **通过** | 同哈希触发文件+业务查重；不同哈希同票号触发业务查重，范围准确标为 `local_only` |
| T13 | 重启时步骤未完成 | **Mock 自动化** | **通过** | 模拟进程崩溃重启，自动恢复执行并复用已完成步骤外部 ID（`attempts` 不递增），无重复创建 |
| T14 | 切换真实模式但未配置接口 | **Mock/本地配置测试** | **通过** | `sandbox` 未填凭证调用接口明确返回 `NOT_CONFIGURED`，绝不回落 Mock 假成功 |
| T15 | 生产写操作 | **Mock/本地配置测试** | **通过** | `production` 且 `ENABLE_PRODUCTION_WRITES=false` 硬拦截写操作返回 `FORBIDDEN_ERROR` |
| T16 | 恶意发票文字 / 越权身份 / 危险文件 | **Mock 自动化** | **通过** | 检出提示词注入告警但不执行越权指令；拦截恶意 `/JavaScript` PDF 与路径穿越；拒绝跨员工访问 |
| T17 | 沙箱实际联调 | **真实沙箱** | **未测试** | 官方文档规范已核实并编码就绪，待确认凭证归属沙箱环境及“审批流授权”后在接口实验室逐步实测 |
| T18 | 100 人并发压测 | **M4 阶段** | **未测试** | 属 M3/M4 服务端（SQL Server + Redis/BullMQ）阶段交付范围 |
