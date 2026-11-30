# 分贝通开放平台接口调研与验证记录

> 记录日期：2026-11-24  
> 官方文档入口：`https://openpf.fenbeitong.com/open/open-doc/document?id=7`  
> 说明：本文档基于 2026-11-24 已登录查阅的分贝通开放平台官方文档逐项整理。**文档规范已核实**不等于**沙箱已联调通过**；在沙箱实测完成前，所有真实接口验证结果统一标记为 `UNVERIFIED`。

---

## 一、环境域名与通用鉴权规范（`id=7`）

- **测试/沙箱环境域名**：文档文本标注 `https://openapi-fat2.fenbeijinfu.com`（文档超链接指向 `https://openapi-fat3.fenbeijinfu.com/`，联调前须向分贝通技术支持确认所属测试环境地址）
- **生产环境域名**：`https://openapi.fenbeitong.com`
- **鉴权方式**：
  - 获取令牌：`POST /openapi/auth/getToken`（`Content-Type: application/json`，Body 传 `app_id`、`app_key`），有效期 `7200` 秒
  - 业务接口公共头：Header 传 `access-token`
  - 签名规范：在 `id=3` / `id=7` / `id=8` 及目录检索中未发现独立 `sign` / `timestamp` 签名规范
- **通用响应结构**：`{ "request_id": "...", "trace_id": "...", "code": 0, "msg": "...", "data": ... }`（`code = 0` 成功，常见全失败码 `-9999`）

---

## 二、向实施方与分贝通技术支持必须确认的关键结论

| 核实重点 | 官方文档核实结论 | 待与实施方确认事项 |
|---|---|---|
| 是否需要单独创建报销单 | **是**。创建费用单（`id=141`）与创建报销单（`id=113`）是两个独立接口，报销单通过 `cost_ids` / `third_cost_ids` 关联费用 | 确认集团启用的自定义报销单模板 `form_id`（`form_type=9`）与各费用类别模板 `form_id` |
| 创建费用是否立即触发审批 | **否**。创建费用单后为待报销状态 | 确认集团费用归属 `cost_attributions` 口径（部门/项目/自定义档案） |
| **高风险：创建报销单是否自动进入审批流** | **文档原文警告（`id=113`）**：调用 `/openapi/reimbursement/v1/create` 创建的单据在分贝通内**默认为“已同意状态”**；如需使用分贝通审批流，须联系分贝通技术支持开通授权（且审批节点不支持多层级主管及自选审批人） | **硬门槛**：实测写入前必须确认集团租户已开通“API 报销单走分贝通审批流”授权，否则严禁放开自动创建报销单！ |
| 是否支持上传原始附件 / PDF / OFD / XML | 平台**未提供独立通用附件上传接口**。费用单与报销单 `attachments` 字段传可访问 URL；发票 OCR/查验接口（`id=525`）支持直接传 **Base64**（`source_type=2`）并导入分贝通票夹（`import_to_wallet=0`） | 确认内部对象存储/签发临时 URL 方案，以及发票导入票夹后在 `custom_cost/v1/create` 中关联 `invoice_info_list` 的精确规则 |
| 员工身份代理授权 | 费用单传 `third_proposer_id`，报销单传 `employee_id` / `third_employee_id`，发票 OCR 传 `operator_id_info: { id, id_type }` | 确认集团人员是否已全部绑定 `third_id`（与钉钉/主数据映射） |
| 外部业务流水号与查询核对 | 创建费用单和报销单均必填 `third_id`；查询审批流 `POST /openapi/apply/common/v1/apply_flow`（`id=168`）支持按 `third_id` 查询 | 实测确认重复提交同一 `third_id` 时接口是否幂等拒绝及具体错误码 |
| 当前凭证归属环境 | 尚未通过实测验证 | **请确认手头 `app_id` / `app_key` 属于测试沙箱（`fat2`/`fat3`）还是生产环境** |

---

## 三、能力逐项核验清单

| 能力 | 优先级 | 官方文档链接 | 真实方法与路径 | 鉴权 | 验证环境 | 验证结果 | 备注 / 限流与异常 |
|---|---|---|---|---|---|---|---|
| 鉴权 / 令牌 | P0 | [id=7](https://openpf.fenbeitong.com/open/open-doc/document?id=7) | `POST /openapi/auth/getToken` | `app_id` + `app_key` | 生产（只读） | `VERIFIED` | 2026-11-24 实测通过；有效期 7200 秒，Header 传 `access-token` |
| 免登与嵌入跳转 | P0 | [id=8](https://openpf.fenbeitong.com/open/open-doc/document?id=8) | `POST /openapi/auth/web/v1/dispense` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 生产只读实测通过；请求传 `phone`（优先）/`third_user_id`/`user_code`，返回 90 天 JWT token；生产免登域名 `https://webapp.fenbeitong.com`，PC 员工端 `/ceLogin?token={token}&client_type=pc&platFormType=2`，H5 `/ceLogin?token={token}&path=home`；文档未提供待报销列表专用 `path=` |
| 员工查询 | P0 | [id=265](https://openpf.fenbeitong.com/open/open-doc/document?id=265) / [id=266](https://openpf.fenbeitong.com/open/open-doc/document?id=266) | `POST /openapi/org/employee/v1/list` / `/v1/detail` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 只读拉取首批 100 名员工成功 |
| 部门查询 | P0 | [id=274](https://openpf.fenbeitong.com/open/open-doc/document?id=274) / [id=275](https://openpf.fenbeitong.com/open/open-doc/document?id=275) | `POST /openapi/org/department/v1/list` / `/v1/detail` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 只读拉取启用部门列表成功，仅约 5% 部门绑定 `third_id` |
| 法人实体查询 | P0 | [id=307](https://openpf.fenbeitong.com/open/open-doc/document?id=307) | `POST /openapi/org/entity/v1/list` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 只读同步 247 个启用法人实体（含税号）成功 |
| 费用类别查询 | P0 | [id=313](https://openpf.fenbeitong.com/open/open-doc/document?id=313) | `POST /openapi/budget/cost_category/v1/detail` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 只读同步 370 个费用类别成功 |
| 动态表单 / 费用模板 | P0 | [id=159](https://openpf.fenbeitong.com/open/open-doc/document?id=159) / [id=160](https://openpf.fenbeitong.com/open/open-doc/document?id=160) / [id=145](https://openpf.fenbeitong.com/open/open-doc/document?id=145) | `POST /openapi/common/custom_form/v1/form_list` / `/form_detail` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 只读查询到 22 个自定义报销单模板 (`form_type=9`) |
| 通用附件上传 | P0 | 官方目录检索无独立接口 | **无独立上传接口** | — | — | `UNSUPPORTED` | 费用单/报销单须传可访问 URL（交通费控件 ID `FYFJ__c`）；发票原件可用 `ocr_sync` 传 Base64 |
| 发票 OCR / 验真与票夹导入 | P0 | [id=525](https://openpf.fenbeitong.com/open/open-doc/document?id=525) / [id=526](https://openpf.fenbeitong.com/open/open-doc/document?id=526) / [id=527](https://openpf.fenbeitong.com/open/open-doc/document?id=527) | `POST /openapi/reimbursement/invoice/v1/ocr_sync` / `/ocr_submit` / `/ocr_result` | `access-token` | 生产（实测通过） | `VERIFIED` | 2026-11-27 生产实测通过（`request_id=laGCNG7xnZ4we73D`，`code=0, inv_checked=1, check_status_code=001`）：原 `invoiceCacheManager` 缺失缺陷已修复；实锤支持公网 IP + 非 80 端口一次性 URL（`source_type=1` + `check_mode=1` 一步完成拉取 PDF、OCR 识别与国税验真；注意单次 `ocr_sync` 分贝通服务端会连续拉取 3 次 URL，故一次性链接须保留足够下载余量，`remainingUses=15` / `TTL=5min`）；`source_type=2` Base64 大文件仍受网关 413 体积限制 |
| 发票税局查验（只读） | P1 | [id=528](https://openpf.fenbeitong.com/open/open-doc/document?id=528) | `POST /openapi/reimbursement/invoice/v1/check` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 生产实测通过（`code=0, inv_checked=1`）；文档明文声明不执行 OCR、不导入票夹、不返回 `fb_inv_id` |
| 查询票夹可用发票（只读） | P1 | [id=473](https://openpf.fenbeitong.com/open/open-doc/document?id=473) | `POST /openapi/reimbursement/invoice/v1/available_list` | `access-token` | 生产（只读） | `VERIFIED` | 2026-11-24 已开通授权并生产实测通过（`code=0`, `request_id=MdABEXN40SIY6fPC`）；**关键规格**：无分页参数，`cost_category_id_info.id` 须传 5 位费用类别编码（如 `"10010"`，非 24 位模板 `form_id`），返回 `valid_invoice_list[].fb_inv_id` |
| 创建待报销费用单 | P0 | [id=141](https://openpf.fenbeitong.com/open/open-doc/document?id=141) | `POST /openapi/reimbursement/custom_cost/v1/create` | `access-token` | 生产实测受限 | `VERIFIED_WITH_LIMIT` | 2026-11-24 生产实测：提交人 `third_proposer_id`、模板 `form_id`、金额/日期及系统部门 `id` 归属均校验通过；因集团模板配置了「发票必填」，仅传 `invoice_setting=0` 或 `third_invoice_info_list` 均返回 `code=1, error_msg="请添加发票"`，**必须先通过 `ocr_sync (source_type=1)` 把发票原件导入票夹取得 `fb_inv_id` 后传入 `invoice_info_list`** |
| 删除待报销费用单 | P1 | [id=144](https://openpf.fenbeitong.com/open/open-doc/document?id=144) | `POST /openapi/reimbursement/custom_cost/v1/delete` | `access-token` | 待实测 | `UNVERIFIED` | 传 `third_ids` 与 `third_proposer_id`，便于试单验证后一键清理 |
| 创建报销单 / 发起审批 | P0 | [id=113](https://openpf.fenbeitong.com/open/open-doc/document?id=113) | `POST /openapi/reimbursement/v1/create` | `access-token` | 已策略禁用 | `UNVERIFIED` | **默认已同意状态且不支持自选审批人**；集团需求须员工自选审批人，故默认 `FENBEITONG_EXPENSE_ONLY_MODE=true` + `FENBEITONG_APPROVAL_FLOW_AUTHORIZED=false` 双重锁定不调用 |
| 状态查询与核对 | P0 | [id=114](https://openpf.fenbeitong.com/open/open-doc/document?id=114) / [id=115](https://openpf.fenbeitong.com/open/open-doc/document?id=115) / [id=142](https://openpf.fenbeitong.com/open/open-doc/document?id=142) / [id=168](https://openpf.fenbeitong.com/open/open-doc/document?id=168) | `POST /openapi/apply/common/v1/apply_flow`、`POST /openapi/reimbursement/v2/detail` | `access-token` | 待沙箱实测 | `UNVERIFIED` | `apply_flow` 支持直接按 `third_id` 核对 |
| 审批 / 付款回调 | P1 | [id=349](https://openpf.fenbeitong.com/open/open-doc/document?id=349) / [id=363](https://openpf.fenbeitong.com/open/open-doc/document?id=363) / [id=438](https://openpf.fenbeitong.com/open/open-doc/document?id=438) | 事件订阅 Webhook（`apply_type=26` 报销单） | 订阅配置 | M3 阶段 | `UNVERIFIED` | 需核实回调验签方式与重试去重机制 |
| 撤销 / 修改审批状态 | P2 | [id=161](https://openpf.fenbeitong.com/open/open-doc/document?id=161) | `POST /openapi/apply/common/v2/update_state` | `access-token` | 待沙箱实测 | `UNVERIFIED` | 支持 `apply_category="26"`，受三方审批 vs 分贝通审批模式限制 |

---

## 五、2026-11-24 集团生产环境只读深度排查结论（零写入）

1. **报销单模板结构（`form_type=9`，共 22 个模板）**：
   - 按板块成对划分「差旅费报销单 / 费用报销单」（集团、饲料、食配、养殖、超市、猪屠宰、禽屠宰及各区域肉猪服务部）。
   - `集团-费用报销单`（`600000000000000000000001`）查询成功（`code=0`），核心必填业务控件：`submitter`（提交人）、`reimbursement`（报销人）、`company_legal_entity`（报销公司）、`receive_info`（收款信息）、`supplement_desc`（摘要）、`cost_info`（费用）、`apply_dept_or_project`（审批部门/项目）。
   - **发现异常**：调用 `form_detail` 查询多张「差旅费报销单」（`集团-差旅费报销单`、`饲料-差旅费报销单`、`养殖-差旅费报销单`）均返回 `code=500（系统繁忙，请稍后）`，须向分贝通技术支持确认原因及 `form_type` 参数。
2. **费用类别模板结构（`form_type=4`，以「交通费」`600000000000000000000002` 为例）**：
   - 查询成功（`code=0`），必填业务控件：`expense_category_desc`（费用描述）、`pay_type`（支付方式，`3`=纯报销）、`order_info`（交易记录）、`invoice_info`（发票）、`foreign_total_amount`（交易总额）、`cost_attribution_group_info`（费用归属）。
   - **已核实附件控件 ID**：`global_controls` 包含全局附件控件 `id = "FYFJ__c"`（名称：`费用附件`，`type = control_attachment`）。将来传佐证材料（行程记录、请购单、logo 照片、签到表等）须挂接此控件 ID 并传入公网可下载的临时签名 URL。
3. **高危前置阻碍与方案 A 落地突破**：
   - 抽查 5 名员工：仅 **1 / 5（20%）** 绑定了 `third_id`（员工实体 `entity_id` / `entity_name` 为 100% 完整）。
   - 抽查 20 个启用部门：仅 **1 / 20（5%）** 绑定了 `third_id`。
   - **最新官方文档核实突破（2026-11-24）**：
     - **部门阻塞已解除**：`id=141`（`custom_cost/v1/create`）的 `cost_attributions[].details[]` 同时支持 `third_id` 和分贝通系统部门 `id`（三方 ID 优先），因此未绑定 `third_id` 的部门可直接传系统 `id`。
     - **人员前置检查**：`ocr_sync` 与 `custom_cost/v1/create` 仍要求操作员工已绑定 `third_id`；系统已在前端提供只读 **「查本人账号」** 工具（调 `id=266` `/openapi/org/employee/v1/detail`），试单前可零风险核查本人 `third_id` 绑定状态。
     - **自选审批人闭环（方案 A）**：因 `id=113` 明确不支持自选审批人且默认生成已同意单据，系统默认开启 `FENBEITONG_EXPENSE_ONLY_MODE=true`，仅推送发票进票夹（`id=525`）并创建「待报销」费用单（`id=141`），完成后提供官方免登链接（`id=8` `/openapi/auth/web/v1/dispense`）供员工一键直达分贝通自选审批人提交，亦支持一键调用 `id=144`（`custom_cost/v1/delete`）删除待报销试单。


## 四、脱敏请求与响应样例模板（待沙箱实测填充真实脱敏报文）

### 获取 Token (`POST /openapi/auth/getToken`)
```json
// Request (脱敏)
{
  "app_id": "<APP_ID_REDACTED>",
  "app_key": "<APP_KEY_REDACTED>"
}

// Response (预期结构，待沙箱实测回填)
{
  "request_id": "req-xxxx",
  "trace_id": "trc-xxxx",
  "code": 0,
  "msg": "success",
  "data": {
    "access_token": "<TOKEN_REDACTED>",
    "expires_in": 7200
  }
}
```
