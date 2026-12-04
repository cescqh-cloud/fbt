import {
  AppError,
  DEFAULT_SCHEMA_VERSION,
  type ActorContext,
  type ApprovalStatus,
  type CapabilityItem,
  type CapabilityReport,
  type EmployeeProfile,
  type Environment,
  type ExpenseCategory,
  type FormSchema,
} from '@ai-reimbursement/shared';
import type {
  AttachmentInput,
  AttachmentRef,
  ExpenseInput,
  ExternalRef,
  FenbeitongAdapter,
  FenbeitongArchiveFieldSpec,
  FenbeitongEmployeeLookupResult,
  FenbeitongExpenseTemplateInfo,
  FenbeitongLoginLinkResult,
  FenbeitongTemplateControl,
  FenbeitongWalletInvoice,
  OperationResult,
  QueryInput,
  ReimbursementInput,
  SubmitInput,
} from './types.js';

export interface RealFenbeitongConfig {
  environment: 'sandbox' | 'production';
  baseUrl?: string;
  appId?: string;
  appSecretOrKey?: string;
  enableProductionWrites: boolean;
  /**
   * 安全最小闭环模式（推荐默认 true）：
   * 仅执行「发票导入票夹 (ocr_sync) + 创建待报销费用单 (custom_cost/v1/create)」，
   * 绝不调用 /openapi/reimbursement/v1/create，避免绕过自选审批人生成“已同意”单据。
   */
  expenseOnlyMode?: boolean;
  /**
   * 官方文档(id=113)明确标注：调用 /openapi/reimbursement/v1/create 创建的单据默认为“已同意状态”，
   * 如需进入分贝通审批流须先联系分贝通开通授权（且不支持自选审批人）。
   */
  approvalFlowAuthorized?: boolean;
  defaultReimbursementFormId?: string;
}

interface FenbeitongEnvelope<T = unknown> {
  request_id?: string;
  trace_id?: string;
  code?: string | number;
  msg?: string;
  data?: T;
}

/**
 * 依据 2026-11-24 已登录核实的官方接口手册（openpf.fenbeitong.com）实现的分贝通真实适配器。
 * - 鉴权 (id=7): POST /openapi/auth/getToken -> { app_id, app_key }，Header 传 access-token，有效期 7200s
 * - 员工 (id=265/266): POST /openapi/org/employee/v1/list | /detail
 * - 费用类别 (id=313): POST /openapi/budget/cost_category/v1/detail
 * - 模板 (id=159/160/145): POST /openapi/common/custom_form/v1/form_list | /form_detail
 * - 发票同步OCR+查验 (id=525): POST /openapi/reimbursement/invoice/v1/ocr_sync (支持 Base64)
 * - 费用单 (id=141/142/143): POST /openapi/reimbursement/custom_cost/v1/create | /v1/list | /v2/detail
 * - 报销单 (id=113/114/115): POST /openapi/reimbursement/v1/create | /v1/list | /v2/detail
 * - 审批流 (id=168): POST /openapi/apply/common/v1/apply_flow (支持按 third_id 查询)
 *
 * 注：未配置凭证一律返回 NOT_CONFIGURED；生产模式 M1 默认禁止全部写操作。
 */
export class RealFenbeitongAdapter implements FenbeitongAdapter {
  public readonly environment: Environment;
  private static readonly METADATA_CACHE_TTL_MS = 60 * 60_000;
  private static readonly WALLET_CACHE_TTL_MS = 20_000;
  private cachedToken: { value: string; expiresAtMs: number } | null = null;
  private inFlightToken: Promise<{
    tokenMasked: string;
    expiresInSeconds: number;
    fromCache: boolean;
  }> | null = null;
  private cachedArchives: {
    expiresAtMs: number;
    items: Array<{ id: string; thirdId?: string; name: string; type?: number }>;
  } | null = null;
  private inFlightArchives: Promise<
    Array<{ id: string; thirdId?: string; name: string; type?: number }>
  > | null = null;
  private readonly cachedArchiveProjects = new Map<
    string,
    {
      expiresAtMs: number;
      items: Array<{ id: string; thirdId?: string; code?: string; name: string }>;
    }
  >();
  private readonly inFlightArchiveProjects = new Map<
    string,
    Promise<Array<{ id: string; thirdId?: string; code?: string; name: string }>>
  >();
  private cachedDepartments: {
    expiresAtMs: number;
    byId: Map<string, { id: string; name: string; parentId?: string }>;
  } | null = null;
  private inFlightDepartments: Promise<
    Map<string, { id: string; name: string; parentId?: string }>
  > | null = null;
  private readonly cachedFormDetails = new Map<
    string,
    { expiresAtMs: number; data: Record<string, unknown> }
  >();
  private readonly inFlightFormDetails = new Map<string, Promise<Record<string, unknown>>>();
  private readonly cachedWalletInvoices = new Map<
    string,
    { expiresAtMs: number; items: FenbeitongWalletInvoice[] }
  >();
  private readonly inFlightWalletInvoices = new Map<string, Promise<FenbeitongWalletInvoice[]>>();
  private readonly cachedSettingIdByKey = new Map<
    string,
    { expiresAtMs: number; settingId: string | null }
  >();
  private readonly learnedSettingIdByArchiveKey = new Map<string, string>();

  constructor(private readonly config: RealFenbeitongConfig) {
    this.environment = config.environment;
  }

  private isConfigured(): boolean {
    return Boolean(
      this.config.baseUrl?.trim() &&
        this.config.appId?.trim() &&
        this.config.appSecretOrKey?.trim()
    );
  }

  private assertCanCall(operation: string, isWrite: boolean): void {
    if (this.environment === 'production' && isWrite && !this.config.enableProductionWrites) {
      throw new AppError(
        'FORBIDDEN_ERROR',
        `生产环境写保护已启用（ENABLE_PRODUCTION_WRITES=false），M1 默认禁止执行真实生产写操作 [${operation}]。`,
        { details: { environment: this.environment, operation } }
      );
    }

    if (!this.isConfigured()) {
      throw new AppError(
        'NOT_CONFIGURED',
        `分贝通 ${this.environment} 环境未完成配置（缺少 FENBEITONG_BASE_URL / FENBEITONG_APP_ID / FENBEITONG_APP_KEY），拒绝执行 [${operation}]，不会回落到 Mock 假成功。`,
        { details: { environment: this.environment, operation } }
      );
    }
  }

  public async fetchAccessToken(forceRefresh = false): Promise<{
    tokenMasked: string;
    expiresInSeconds: number;
    fromCache: boolean;
  }> {
    this.assertCanCall('auth', false);
    const now = Date.now();
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAtMs > now + 60_000) {
      return {
        tokenMasked: `${this.cachedToken.value.slice(0, 4)}****${this.cachedToken.value.slice(-4)}`,
        expiresInSeconds: Math.floor((this.cachedToken.expiresAtMs - now) / 1000),
        fromCache: true,
      };
    }

    if (!forceRefresh && this.inFlightToken) {
      return this.inFlightToken;
    }

    const job = (async () => {
      const base = this.config.baseUrl!.replace(/\/$/, '');
      const res = await fetch(`${base}/openapi/auth/getToken`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          app_id: this.config.appId,
          app_key: this.config.appSecretOrKey,
        }),
      });

      if (!res.ok) {
        throw new AppError('AUTH_ERROR', `获取分贝通 access-token 失败: HTTP ${res.status}`);
      }

      const body = (await res.json()) as FenbeitongEnvelope<{
        access_token?: string;
        token?: string;
        expires_in?: number;
      }>;

      const codeStr = String(body.code ?? '');
      if (codeStr !== '0') {
        throw new AppError(
          'AUTH_ERROR',
          `获取分贝通 access-token 业务失败: code=${codeStr}, msg=${body.msg ?? '未知错误'}`
        );
      }

      const rawToken =
        typeof body.data === 'string'
          ? body.data
          : body.data?.access_token ?? body.data?.token ?? '';
      if (!rawToken) {
        throw new AppError('AUTH_ERROR', '分贝通 getToken 返回成功但未包含有效 token 字段');
      }

      const ttlSec =
        typeof body.data === 'object' && body.data?.expires_in ? body.data.expires_in : 7200;
      this.cachedToken = {
        value: rawToken,
        expiresAtMs: Date.now() + ttlSec * 1000,
      };

      return {
        tokenMasked: `${rawToken.slice(0, 4)}****${rawToken.slice(-4)}`,
        expiresInSeconds: ttlSec,
        fromCache: false,
      };
    })().finally(() => {
      if (this.inFlightToken === job) this.inFlightToken = null;
    });

    this.inFlightToken = job;
    return job;
  }

  /**
   * 仅只读预热低频变更的集团主数据（部门树与自定义档案列表），消除首次打开模板 3~4 秒冷启动延迟。
   * 绝不触发任何写入操作，异常静默忽略不阻断服务启动。
   */
  public async warmupReadOnlyCaches(): Promise<void> {
    if (!this.isConfigured()) return;
    await Promise.allSettled([
      this.listCustomArchives(),
      this.resolveDepartmentPath('__warmup__'),
    ]);
  }

  private async postOpenApi<T>(
    operation: string,
    path: string,
    payload: Record<string, unknown>,
    isWrite: boolean
  ): Promise<FenbeitongEnvelope<T>> {
    this.assertCanCall(operation, isWrite);
    await this.fetchAccessToken(false);
    const token = this.cachedToken!.value;
    const base = this.config.baseUrl!.replace(/\/$/, '');

    let res: Response;
    try {
      res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'access-token': token,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      if (isWrite) {
        throw new AppError(
          'UNKNOWN_WRITE_RESULT',
          `调用分贝通写接口 ${path} 发生网络异常/超时，写入结果未知，已停止自动重试，请核对外部状态`,
          { cause: err }
        );
      }
      throw new AppError('RETRYABLE_READ_ERROR', `调用分贝通读接口 ${path} 网络异常`, {
        cause: err,
      });
    }

    if (res.status === 429) {
      throw new AppError('RATE_LIMITED', `分贝通接口 ${path} 触发限流 (HTTP 429)`);
    }
    if (res.status === 401 || res.status === 403) {
      this.cachedToken = null;
      throw new AppError('AUTH_ERROR', `分贝通接口 ${path} 鉴权失败 (HTTP ${res.status})`);
    }
    if (res.status >= 500) {
      throw new AppError(
        isWrite ? 'UNKNOWN_WRITE_RESULT' : 'RETRYABLE_READ_ERROR',
        `分贝通接口 ${path} 服务端异常 (HTTP ${res.status})`
      );
    }

    const body = (await res.json()) as FenbeitongEnvelope<T>;
    if (String(body.code ?? '') !== '0') {
      const dataText =
        body.data !== undefined && body.data !== null
          ? ` | data=${JSON.stringify(body.data).slice(0, 600)}`
          : '';
      throw new AppError(
        isWrite ? 'DEFINITE_WRITE_FAILURE' : 'VALIDATION_ERROR',
        `分贝通接口 ${path} 返回业务错误: code=${String(body.code)}, msg=${body.msg ?? '未知错误'}${dataText}`,
        {
          details: {
            code: body.code,
            msg: body.msg,
            data: body.data,
            requestId: body.request_id,
          },
        }
      );
    }

    return body;
  }

  async getCapabilities(_ctx: ActorContext): Promise<CapabilityReport> {
    const configured = this.isConfigured();
    const doc = (id: number) => `https://openpf.fenbeitong.com/open/open-doc/document?id=${id}`;
    const item = (
      operation: string,
      supported: boolean,
      hasWriteSideEffect: boolean,
      description: string,
      docId: number
    ): CapabilityItem => ({
      operation,
      supported: configured && supported,
      verified: false, // 仅在沙箱实际跑通后方可标记为 VERIFIED
      status: supported ? 'UNVERIFIED' : 'UNSUPPORTED',
      hasWriteSideEffect,
      description,
      docReference: doc(docId),
    });

    const warnings: string[] = [];
    if (this.environment === 'production' && !this.config.enableProductionWrites) {
      warnings.push(
        '当前为 PRODUCTION 模式且 ENABLE_PRODUCTION_WRITES=false，全部外部写操作已被硬拦截。'
      );
    }
    if (!configured) {
      warnings.push(
        `分贝通 ${this.environment} 凭证未完整配置（需服务端 .env 提供 FENBEITONG_BASE_URL、FENBEITONG_APP_ID、FENBEITONG_APP_KEY）。`
      );
    }
    warnings.push(
      '官方文档已核实但尚未完成沙箱实测联调，所有能力当前标为 UNVERIFIED。另请注意：官方文档(id=113)标注 /openapi/reimbursement/v1/create 默认创建“已同意”单据，走分贝通审批流需提前联系分贝通开通授权！'
    );

    const expenseOnly = this.config.expenseOnlyMode !== false;

    return {
      environment: this.environment,
      isMock: false,
      productionWritesEnabled:
        this.environment === 'production' ? this.config.enableProductionWrites : false,
      configured,
      createExpenseTriggersApproval: false,
      requiresSeparateReimbursement: !expenseOnly,
      supportsIdempotencyKey: 'UNKNOWN',
      capabilities: {
        auth: item('auth', true, false, 'POST /openapi/auth/getToken（7200秒有效，Header: access-token）', 7),
        loginDispense: item(
          'loginDispense',
          true,
          false,
          'POST /openapi/auth/web/v1/dispense（生成 PC/H5 免登直达分贝通链接，有效期 90 天）',
          8
        ),
        getEmployee: item('getEmployee', true, false, 'POST /openapi/org/employee/v1/detail（支持三方ID/分贝通ID/手机号/工号）', 266),
        listCategories: item('listCategories', true, false, 'POST /openapi/budget/cost_category/v1/detail', 313),
        getFormSchema: item('getFormSchema', true, false, 'POST /openapi/common/custom_form/v1/form_detail', 160),
        uploadAttachment: item(
          'uploadAttachment',
          true,
          true,
          'POST /openapi/reimbursement/invoice/v1/ocr_sync（优先 source_type=1 公网一次性签名 URL 拉取识别、国税验真并导入票夹）',
          525
        ),
        createExpense: item(
          'createExpense',
          true,
          true,
          'POST /openapi/reimbursement/custom_cost/v1/create（创建“待报销”费用单，不触发审批、可随时删除）',
          141
        ),
        createReimbursement: item(
          'createReimbursement',
          !expenseOnly && Boolean(this.config.approvalFlowAuthorized),
          true,
          'POST /openapi/reimbursement/v1/create（高风险：默认直接“已同意”且不支持自选审批人；当前安全模式已禁用）',
          113
        ),
        submitReimbursement: item(
          'submitReimbursement',
          false,
          true,
          '分贝通审批流需自选审批人：推送待报销费用单后，员工通过免登链接在分贝通内自选审批人提交',
          8
        ),
        queryOperation: item(
          'queryOperation',
          true,
          false,
          'POST /openapi/apply/common/v1/apply_flow（支持按 third_id 查询审批流核对状态）',
          168
        ),
      },
      warnings,
    };
  }

  async listLegalEntities(): Promise<
    Array<{
      legalEntityId: string;
      legalEntityName: string;
      taxNumber: string | null;
      code: string | null;
      state: number | null;
    }>
  > {
    const out: Array<{
      legalEntityId: string;
      legalEntityName: string;
      taxNumber: string | null;
      code: string | null;
      state: number | null;
    }> = [];

    for (let pageIndex = 1; pageIndex <= 5; pageIndex += 1) {
      const res = await this.postOpenApi<{
        entities?: Array<{
          id?: string;
          third_id?: string;
          code?: string;
          name?: string;
          identification_number?: string;
          taxpayer_number?: string;
          state?: number;
        }>;
      }>(
        'listLegalEntities',
        '/openapi/org/entity/v1/list',
        { page_index: pageIndex, page_size: 100 },
        false
      );

      const list = res.data?.entities ?? [];
      for (const e of list) {
        if (!e.name) continue;
        // 仅同步启用状态的法人实体（若 state 为 0 停用则跳过）
        if (e.state === 0) continue;
        out.push({
          legalEntityId: String(e.id || e.third_id || e.code || e.name),
          legalEntityName: String(e.name),
          taxNumber: e.identification_number || e.taxpayer_number || null,
          code: e.code || null,
          state: e.state ?? null,
        });
      }
      if (list.length < 100) break;
    }

    return out;
  }

  async listEmployees(tenantId: string): Promise<EmployeeProfile[]> {
    const res = await this.postOpenApi<{
      employees?: Array<{
        id?: string;
        third_id?: string;
        name?: string;
        dept_id?: string;
        third_dept_id?: string;
        entity_id?: string;
        entity_name?: string;
        state?: number;
      }>;
    }>(
      'listEmployees',
      '/openapi/org/employee/v1/list',
      { page_index: 1, page_size: 100 },
      false
    );

    const list = res.data?.employees ?? [];
    // 同时拉取部门列表以便还原真实部门名称，避免显示陌生占位法人
    const deptNameMap = new Map<string, string>();
    try {
      const deptRes = await this.postOpenApi<{
        departments?: Array<{ id?: string; third_id?: string; name?: string }>;
      }>(
        'listDepartments',
        '/openapi/org/department/v1/list',
        { state: 1, page_index: 1, page_size: 100 },
        false
      );
      for (const d of deptRes.data?.departments ?? []) {
        if (d.id && d.name) deptNameMap.set(String(d.id), String(d.name));
        if (d.third_id && d.name) deptNameMap.set(String(d.third_id), String(d.name));
      }
    } catch {
      // 部门查询可选失败，不阻塞员工同步
    }

    return list
      .filter((e) => e.name && e.state !== 0)
      .map((e) => {
        const deptKey = String(e.dept_id || e.third_dept_id || '');
        const resolvedDeptName =
          deptNameMap.get(deptKey) || (deptKey ? `部门 ${deptKey.slice(-6)}` : '未分配部门');
        return {
          employeeId: String(e.third_id || e.id || e.name),
          tenantId,
          name: String(e.name),
          departmentId: String(e.third_dept_id || e.dept_id || 'DEFAULT_DEPT'),
          departmentName: resolvedDeptName,
          organizationId: String(e.third_dept_id || e.dept_id || 'ORG-FBT'),
          // 列表接口未返回所属法人时必须留空，严禁拿其他子公司张冠李戴
          legalEntityId: e.entity_id ? String(e.entity_id) : '',
          legalEntityName: e.entity_name ? String(e.entity_name) : '',
          allowedCategoryIds: ['*'],
          isMock: false,
        };
      });
  }

  /**
   * 只读检索分贝通真实员工详情（支持手机号、工号、分贝通 ID、三方 ID），核查是否已绑定 third_id。
   */
  async lookupEmployeeDetail(query: {
    phone?: string;
    code?: string;
    employeeId?: string;
    thirdEmployeeId?: string;
  }): Promise<{
    lookup: FenbeitongEmployeeLookupResult;
    rawPhone?: string;
    rawCode?: string;
  }> {
    const payload: Record<string, unknown> = {};
    if (query.thirdEmployeeId?.trim()) {
      payload.third_employee_ids = [query.thirdEmployeeId.trim()];
    } else if (query.employeeId?.trim()) {
      payload.employee_ids = [query.employeeId.trim()];
    } else if (query.phone?.trim()) {
      payload.phones = [query.phone.trim()];
    } else if (query.code?.trim()) {
      payload.codes = [query.code.trim()];
    } else {
      throw new AppError('VALIDATION_ERROR', '请至少提供手机号、工号或员工 ID 之一');
    }

    const res = await this.postOpenApi<{
      employees?: Array<{
        id?: string;
        third_id?: string;
        name?: string;
        phone?: string;
        code?: string;
        dept_id?: string;
        third_dept_id?: string;
        entity_id?: string;
        entity_name?: string;
      }>;
    }>('lookupEmployeeDetail', '/openapi/org/employee/v1/detail', payload, false);

    const emp = res.data?.employees?.[0];
    if (!emp) {
      return {
        lookup: {
          found: false,
          fenbeitongEmployeeId: null,
          thirdEmployeeId: null,
          name: null,
          phoneMasked: null,
          departmentId: null,
          thirdDepartmentId: null,
          legalEntityId: null,
          legalEntityName: null,
          canPushExpense: false,
          blockReason: '分贝通未查询到匹配的在职员工，请核对手机号或工号',
        },
      };
    }

    const thirdId = emp.third_id ? String(emp.third_id) : null;
    const phoneStr = emp.phone ? String(emp.phone) : undefined;
    const phoneMasked =
      phoneStr && phoneStr.length >= 7
        ? `${phoneStr.slice(0, 3)}****${phoneStr.slice(-4)}`
        : null;

    return {
      lookup: {
        found: true,
        fenbeitongEmployeeId: emp.id ? String(emp.id) : null,
        thirdEmployeeId: thirdId,
        name: emp.name ? String(emp.name) : null,
        phoneMasked,
        departmentId: emp.dept_id ? String(emp.dept_id) : null,
        thirdDepartmentId: emp.third_dept_id ? String(emp.third_dept_id) : null,
        legalEntityId: emp.entity_id ? String(emp.entity_id) : null,
        legalEntityName: emp.entity_name ? String(emp.entity_name) : null,
        canPushExpense: Boolean(thirdId),
        blockReason: thirdId
          ? null
          : '该员工在分贝通尚未绑定三方 ID (third_id)。依据官方文档 id=141/525，导入票夹与创建费用单须先为员工绑定 third_id。',
      },
      rawPhone: phoneStr,
      rawCode: emp.code ? String(emp.code) : undefined,
    };
  }

  /**
   * 依据官方文档 id=8（免登与嵌入）调用 POST /openapi/auth/web/v1/dispense 生成员工免登跳转链接。
   * 只读签发登录态，不写入任何业务单据。
   */
  async createLoginJumpUrl(params: {
    phone?: string;
    thirdUserId?: string;
    userCode?: string;
  }): Promise<FenbeitongLoginLinkResult> {
    const payload: Record<string, string> = {};
    if (params.phone?.trim()) payload.phone = params.phone.trim();
    if (params.thirdUserId?.trim()) payload.third_user_id = params.thirdUserId.trim();
    if (params.userCode?.trim()) payload.user_code = params.userCode.trim();

    if (Object.keys(payload).length === 0) {
      throw new AppError(
        'VALIDATION_ERROR',
        '生成分贝通免登链接需要至少提供员工手机号、三方 ID 或工号之一'
      );
    }

    const res = await this.postOpenApi<string | { token?: string }>(
      'loginDispense',
      '/openapi/auth/web/v1/dispense',
      payload,
      false
    );

    const jwtToken =
      typeof res.data === 'string'
        ? res.data
        : res.data?.token ?? '';
    if (!jwtToken) {
      throw new AppError('AUTH_ERROR', '分贝通免登接口未返回有效 token');
    }

    const webappBase =
      this.environment === 'production'
        ? 'https://webapp.fenbeitong.com'
        : 'https://webapp-fat2.fenbeijinfu.com';
    const encoded = encodeURIComponent(jwtToken);

    return {
      pcUrl: `${webappBase}/ceLogin?token=${encoded}&client_type=pc&platFormType=2`,
      h5Url: `${webappBase}/ceLogin?token=${encoded}&path=home`,
      expiresInDays: 90,
      isMock: false,
      note: '依据分贝通官方免登文档 (id=8) 生成，打开后进入员工端首页 -> 费用/报销即可看到已推送的待报销费用单并自选审批人提交。',
    };
  }

  /**
   * 依据官方文档 id=144 调用 POST /openapi/reimbursement/custom_cost/v1/delete 删除待报销费用单（用于试单清理）。
   */
  async deleteExpense(
    thirdProposerId: string,
    thirdIds: string[]
  ): Promise<{ deletedCount: number; rawSummary?: Record<string, unknown> }> {
    this.assertCanCall('deleteExpense', true);
    if (!thirdProposerId || thirdIds.length === 0) {
      throw new AppError('VALIDATION_ERROR', '删除费用单需要 third_proposer_id 与 third_ids');
    }
    const res = await this.postOpenApi<Record<string, unknown>>(
      'deleteExpense',
      '/openapi/reimbursement/custom_cost/v1/delete',
      {
        third_proposer_id: thirdProposerId,
        third_ids: thirdIds,
      },
      true
    );
    return {
      deletedCount: thirdIds.length,
      rawSummary: { requestId: res.request_id, msg: res.msg },
    };
  }

  async getEmployee(ctx: ActorContext): Promise<EmployeeProfile> {
    const res = await this.postOpenApi<{
      employees?: Array<{
        id?: string;
        third_id?: string;
        name?: string;
        dept_id?: string;
        entity_id?: string;
        entity_name?: string;
      }>;
    }>(
      'getEmployee',
      '/openapi/org/employee/v1/detail',
      {
        third_employee_ids: [ctx.employeeId],
        employee_ids: [ctx.employeeId],
      },
      false
    );
    const emp = res.data?.employees?.[0];
    if (!emp) {
      throw new AppError('NOT_FOUND', `分贝通未找到员工记录: ${ctx.employeeId}`);
    }
    return {
      employeeId: emp.third_id || emp.id || ctx.employeeId,
      tenantId: ctx.tenantId,
      name: emp.name || ctx.employeeId,
      departmentId: emp.dept_id || 'UNKNOWN_DEPT',
      departmentName: emp.dept_id || '待同步部门名称',
      organizationId: ctx.organizationId,
      legalEntityId: emp.entity_id || ctx.legalEntityId,
      legalEntityName: emp.entity_name || '待同步法人实体',
      allowedCategoryIds: [],
      isMock: false,
    };
  }

  async listCategories(_ctx: ActorContext): Promise<ExpenseCategory[]> {
    const res = await this.postOpenApi<{
      cost_groups?: Array<{
        name?: string;
        cost_categories?: Array<{
          id?: string;
          code?: string;
          custom_code?: string;
          name?: string;
          state?: number;
        }>;
      }>;
    }>('listCategories', '/openapi/budget/cost_category/v1/detail', {}, false);

    const now = new Date().toISOString();
    const out: ExpenseCategory[] = [];
    for (const group of res.data?.cost_groups ?? []) {
      for (const cat of group.cost_categories ?? []) {
        if (!cat.id && !cat.name) continue;
        if (cat.state === 0) continue;
        out.push({
          id: String(cat.id ?? cat.name),
          environment: this.environment,
          code: String(cat.code || cat.custom_code || cat.id || cat.name),
          name: String(cat.name ?? cat.id),
          description: `分组：${group.name ?? '默认'}`,
          legalEntityIds: [],
          version: 'OPENAPI-V1',
          isMock: false,
          syncedAt: now,
        });
      }
    }
    return out;
  }

  /**
   * 依据官方文档 id=473（已实测 code=0）查询员工分贝通票夹中指定费用类别下可用的真实发票列表（短时 20 秒缓存 + 并发去重）。
   * 注意：cost_category_id_info.id 须传 5 位费用类别编码（如 "10010"），而非 24 位模板 form_id。
   */
  async listAvailableWalletInvoices(params: {
    thirdEmployeeId: string;
    costCategoryCode: string;
    businessType?: 1 | 2;
    bypassCache?: boolean;
  }): Promise<FenbeitongWalletInvoice[]> {
    this.assertCanCall('listAvailableWalletInvoices', false);
    const bType = params.businessType ?? 1;
    const cacheKey = `${params.thirdEmployeeId}|${params.costCategoryCode}|${bType}`;
    const now = Date.now();
    if (!params.bypassCache) {
      const cached = this.cachedWalletInvoices.get(cacheKey);
      if (cached && cached.expiresAtMs > now) {
        return cached.items;
      }
      const inFlight = this.inFlightWalletInvoices.get(cacheKey);
      if (inFlight) return inFlight;
    }

    const job = (async () => {
      const res = await this.postOpenApi<{
        valid_invoice_list?: Array<{
          fb_inv_id?: string;
          inv_no?: string;
          inv_code?: string;
          inv_type?: number;
          inv_type_name?: string;
          total_price_plus_tax?: number;
          total_amount?: number;
          tax_amount?: number;
          issued_date?: string;
          inv_title?: string;
          no_reimburse_amt?: number;
        }>;
      }>(
        'listAvailableWalletInvoices',
        '/openapi/reimbursement/invoice/v1/available_list',
        {
          cost_category_id_info: {
            id: params.costCategoryCode,
            id_type: 2,
          },
          employee_id_info: {
            id: params.thirdEmployeeId,
            id_type: 1,
          },
          business_type: bType,
        },
        false
      );

      const items = (res.data?.valid_invoice_list ?? [])
        .filter((item) => Boolean(item.fb_inv_id))
        .map((item) => ({
          fbInvId: String(item.fb_inv_id),
          invoiceNumber: item.inv_no ? String(item.inv_no) : null,
          invoiceCode: item.inv_code ? String(item.inv_code) : null,
          invoiceType: typeof item.inv_type === 'number' ? item.inv_type : null,
          invoiceTypeName: item.inv_type_name ? String(item.inv_type_name) : null,
          totalAmount:
            typeof item.total_price_plus_tax === 'number'
              ? item.total_price_plus_tax
              : null,
          amountWithoutTax:
            typeof item.total_amount === 'number' ? item.total_amount : null,
          taxAmount: typeof item.tax_amount === 'number' ? item.tax_amount : null,
          issuedDate: item.issued_date ? String(item.issued_date) : null,
          title: item.inv_title ? String(item.inv_title) : null,
          unreimbursedAmount:
            typeof item.no_reimburse_amt === 'number' ? item.no_reimburse_amt : null,
        }));
      this.cachedWalletInvoices.set(cacheKey, {
        expiresAtMs: Date.now() + RealFenbeitongAdapter.WALLET_CACHE_TTL_MS,
        items,
      });
      return items;
    })().finally(() => {
      if (this.inFlightWalletInvoices.get(cacheKey) === job) {
        this.inFlightWalletInvoices.delete(cacheKey);
      }
    });

    this.inFlightWalletInvoices.set(cacheKey, job);
    return job;
  }

  /**
   * 依据官方文档 id=322（POST /openapi/org/archive/v1/list）只读拉取启用状态的自定义档案列表（缓存 60 分钟 + 并发去重）。
   */
  async listCustomArchives(): Promise<
    Array<{ id: string; thirdId?: string; name: string; type?: number }>
  > {
    const now = Date.now();
    if (this.cachedArchives && this.cachedArchives.expiresAtMs > now) {
      return this.cachedArchives.items;
    }
    if (this.inFlightArchives) {
      return this.inFlightArchives;
    }
    const job = (async () => {
      const items: Array<{ id: string; thirdId?: string; name: string; type?: number }> = [];
      for (let page = 1; page <= 5; page += 1) {
        const res = await this.postOpenApi<{
          archives?: Array<{
            id?: string;
            third_id?: string;
            name?: string;
            type?: number;
            state?: number;
          }>;
        }>(
          'listCustomArchives',
          '/openapi/org/archive/v1/list',
          { state: 1, page_index: page, page_size: 100 },
          false
        );
        const list = res.data?.archives ?? [];
        for (const a of list) {
          if (!a.id || !a.name) continue;
          items.push({
            id: String(a.id),
            thirdId: a.third_id ? String(a.third_id) : undefined,
            name: String(a.name),
            type: typeof a.type === 'number' ? a.type : undefined,
          });
        }
        if (list.length < 100) break;
      }
      this.cachedArchives = {
        expiresAtMs: Date.now() + RealFenbeitongAdapter.METADATA_CACHE_TTL_MS,
        items,
      };
      return items;
    })().finally(() => {
      if (this.inFlightArchives === job) this.inFlightArchives = null;
    });
    this.inFlightArchives = job;
    return job;
  }

  /**
   * 依据官方文档 id=327（POST /openapi/org/archive_project/v1/list）只读拉取指定自定义档案的项目明细（缓存 60 分钟 + 并发去重）。
   */
  async listCustomArchiveProjects(
    archiveId: string
  ): Promise<Array<{ id: string; thirdId?: string; code?: string; name: string }>> {
    const now = Date.now();
    const cached = this.cachedArchiveProjects.get(archiveId);
    if (cached && cached.expiresAtMs > now) {
      return cached.items;
    }
    const inFlight = this.inFlightArchiveProjects.get(archiveId);
    if (inFlight) return inFlight;

    const job = (async () => {
      const items: Array<{ id: string; thirdId?: string; code?: string; name: string }> = [];
      for (let page = 1; page <= 8; page += 1) {
        const res = await this.postOpenApi<{
          projects?: Array<{
            id?: string;
            third_id?: string;
            code?: string;
            name?: string;
            state?: number;
          }>;
        }>(
          'listCustomArchiveProjects',
          '/openapi/org/archive_project/v1/list',
          { archive_id: archiveId, state: 1, page_index: page, page_size: 100 },
          false
        );
        const list = res.data?.projects ?? [];
        for (const p of list) {
          if (!p.id || !p.name) continue;
          items.push({
            id: String(p.id),
            thirdId: p.third_id ? String(p.third_id) : undefined,
            code: p.code ? String(p.code) : undefined,
            name: String(p.name),
          });
        }
        if (list.length < 100) break;
      }
      this.cachedArchiveProjects.set(archiveId, {
        expiresAtMs: Date.now() + RealFenbeitongAdapter.METADATA_CACHE_TTL_MS,
        items,
      });
      return items;
    })().finally(() => {
      if (this.inFlightArchiveProjects.get(archiveId) === job) {
        this.inFlightArchiveProjects.delete(archiveId);
      }
    });
    this.inFlightArchiveProjects.set(archiveId, job);
    return job;
  }

  /**
   * 只读解析指定分贝通部门 ID 的完整中文部门路径（缓存 60 分钟 + 并发去重）。
   */
  private async resolveDepartmentPath(deptId?: string | null): Promise<string> {
    if (!deptId) return '';
    const now = Date.now();
    let byId: Map<string, { id: string; name: string; parentId?: string }>;
    if (this.cachedDepartments && this.cachedDepartments.expiresAtMs > now) {
      byId = this.cachedDepartments.byId;
    } else if (this.inFlightDepartments) {
      byId = await this.inFlightDepartments;
    } else {
      const job = (async () => {
        const map = new Map<string, { id: string; name: string; parentId?: string }>();
        try {
          for (let page = 1; page <= 10; page += 1) {
            const res = await this.postOpenApi<{
              departments?: Array<{ id?: string; name?: string; parent_id?: string }>;
            }>(
              'listDepartments',
              '/openapi/org/department/v1/list',
              { page_index: page, page_size: 100, state: 1 },
              false
            );
            const list = res.data?.departments ?? [];
            for (const d of list) {
              if (d.id && d.name) {
                map.set(String(d.id), {
                  id: String(d.id),
                  name: String(d.name),
                  parentId: d.parent_id ? String(d.parent_id) : undefined,
                });
              }
            }
            if (list.length < 100) break;
          }
        } catch {
          // 部门列表只读失败不阻塞
        }
        this.cachedDepartments = {
          expiresAtMs: Date.now() + RealFenbeitongAdapter.METADATA_CACHE_TTL_MS,
          byId: map,
        };
        return map;
      })().finally(() => {
        if (this.inFlightDepartments === job) this.inFlightDepartments = null;
      });
      this.inFlightDepartments = job;
      byId = await job;
    }
    const chain: string[] = [];
    let cur = byId.get(deptId);
    let guard = 0;
    while (cur && guard < 8) {
      chain.unshift(cur.name);
      cur = cur.parentId ? byId.get(cur.parentId) : undefined;
      guard += 1;
    }
    return chain.join(' > ');
  }

  /**
   * 根据分贝通返回的必填费用归属提示（如“费用归属「饲料费用项目,费用产生部门,子板块费用项目」必填”）
   * 动态从集团自定义档案中匹配每个档案 ID 与最合适的科目/部门项目 ID。
   */
  private async resolveRequiredCustomAttributions(
    requiredLabels: string[],
    input: ExpenseInput
  ): Promise<
    Array<{
      archiveId: string;
      archiveName: string;
      projectId: string;
      projectName: string;
    }>
  > {
    const archives = await this.listCustomArchives();
    if (archives.length === 0) return [];

    const deptPath =
      (await this.resolveDepartmentPath(input.departmentId)) ||
      input.departmentName ||
      '';
    const sectorHint = inferSectorHintFromLabels(requiredLabels, input.categoryName);
    const preferredSubject =
      typeof input.fields?.costAttributionSubject === 'string'
        ? input.fields.costAttributionSubject.trim()
        : typeof input.fields?.subject === 'string'
          ? input.fields.subject.trim()
          : '';
    const preferredDept =
      typeof input.fields?.costDepartment === 'string'
        ? input.fields.costDepartment.trim()
        : '';

    const resolved: Array<{
      archiveId: string;
      archiveName: string;
      projectId: string;
      projectName: string;
    }> = [];
    const usedArchiveIds = new Set<string>();

    for (const rawLabel of requiredLabels) {
      const label = rawLabel.trim();
      if (!label) continue;
      const matchedArchive = matchArchiveForRequiredLabel(label, archives, sectorHint);
      if (!matchedArchive || usedArchiveIds.has(matchedArchive.id)) continue;
      usedArchiveIds.add(matchedArchive.id);

      const projects = await this.listCustomArchiveProjects(matchedArchive.id);
      if (projects.length === 0) continue;

      const picked = pickBestArchiveProject({
        archiveName: matchedArchive.name,
        requiredLabel: label,
        projects,
        categoryName: input.categoryName || '',
        purpose: input.purpose || '',
        deptPath,
        preferredSubject,
        preferredDept,
      });
      if (picked) {
        resolved.push({
          archiveId: matchedArchive.id,
          archiveName: matchedArchive.name,
          projectId: picked.id,
          projectName: picked.name,
        });
      }
    }

    return resolved;
  }

  /**
   * 解析分贝通「费用归属 V3」对应的 cost_attribution_setting_id（官方文档 id=141 标明 V3 前端回显必传）：
   * 1. 优先匹配已实测验证的集团归属方案映射与已学习缓存（零额外延迟）；
   * 2. 未命中时按当前员工 third_proposer_id 只读查询其近 30 天手工费用单 v2/detail 自动学习并缓存。
   */
  private async resolveCostAttributionSettingId(params: {
    thirdProposerId?: string | null;
    formId: string;
    archiveIds: string[];
  }): Promise<string | null> {
    const sortedArchiveIds = [...new Set(params.archiveIds.filter(Boolean))].sort();
    if (sortedArchiveIds.length === 0) return null;

    const archiveKey = sortedArchiveIds.join(',');
    const learned = this.learnedSettingIdByArchiveKey.get(archiveKey);
    if (learned) return learned;

    // 懒读取环境变量，避免 dotenv.config() 晚于模块顶层 import 导致映射为空
    const configuredMap = loadConfiguredCostAttributionSettingIds();
    const known = configuredMap[archiveKey];
    if (known) {
      this.learnedSettingIdByArchiveKey.set(archiveKey, known);
      return known;
    }

    const cacheKey = `${params.thirdProposerId || ''}|${params.formId}|${archiveKey}`;
    const now = Date.now();
    const cached = this.cachedSettingIdByKey.get(cacheKey);
    if (cached && cached.expiresAtMs > now) {
      return cached.settingId;
    }

    let resolved: string | null = null;
    if (params.thirdProposerId?.trim()) {
      try {
        const endDate = new Date();
        const startDate = new Date(endDate.getTime() - 30 * 24 * 60 * 60 * 1000);
        const fmt = (d: Date) => d.toISOString().slice(0, 10);
        const listRes = await this.postOpenApi<{
          costs?: Array<{ id?: string | number; form_id?: string; third_id?: string | null }>;
        }>(
          'listRecentCostsForAttributionSetting',
          '/openapi/reimbursement/custom_cost/v1/list',
          {
            third_proposer_id: params.thirdProposerId.trim(),
            create_start_time: fmt(startDate),
            create_end_time: fmt(endDate),
            page_index: 1,
            page_size: 15,
          },
          false
        );
        const candidates = (listRes.data?.costs ?? [])
          .filter((c) => Boolean(c.id) && !String(c.third_id ?? '').startsWith('op:TSK-'))
          .sort((a, b) => Number(b.form_id === params.formId) - Number(a.form_id === params.formId))
          .slice(0, 5);

        let fallbackFormSetting: string | null = null;
        for (const item of candidates) {
          const v2 = await this.postOpenApi<{
            business_components?: Array<{
              field_code?: string;
              component_detail?: {
                cost_attribution_setting_id?: string;
                cost_attribution_group_list?: Array<{
                  category?: number;
                  record_id?: string;
                }>;
              };
            }>;
          }>(
            'getCostDetailForAttributionSetting',
            '/openapi/reimbursement/custom_cost/v2/detail',
            { cost_id_info: { id: String(item.id), id_type: 2 } },
            false
          );
          const comp = (v2.data?.business_components ?? []).find(
            (b) => b.field_code === 'cost_attribution_group_info'
          );
          const sid = comp?.component_detail?.cost_attribution_setting_id?.trim();
          if (!sid) continue;

          const itemArchiveIds = (comp?.component_detail?.cost_attribution_group_list ?? [])
            .filter((g) => g.category === 3 && g.record_id)
            .map((g) => String(g.record_id))
            .sort();
          if (itemArchiveIds.length > 0) {
            this.learnedSettingIdByArchiveKey.set(itemArchiveIds.join(','), sid);
          }
          if (itemArchiveIds.join(',') === archiveKey) {
            resolved = sid;
            break;
          }
          if (!fallbackFormSetting && item.form_id === params.formId) {
            fallbackFormSetting = sid;
          }
        }
        if (!resolved && fallbackFormSetting) {
          resolved = fallbackFormSetting;
        }
      } catch {
        // 自动学习失败不阻断正常创建待报销费用单
      }
    }

    this.cachedSettingIdByKey.set(cacheKey, {
      expiresAtMs: now + 30 * 60_000,
      settingId: resolved,
    });
    return resolved;
  }

  private async getFormDetailCached(categoryId: string): Promise<Record<string, unknown>> {
    const now = Date.now();
    const cached = this.cachedFormDetails.get(categoryId);
    if (cached && cached.expiresAtMs > now) {
      return cached.data;
    }
    const inFlight = this.inFlightFormDetails.get(categoryId);
    if (inFlight) return inFlight;

    const job = (async () => {
      try {
        const res = await this.postOpenApi<Record<string, unknown>>(
          'getFormSchema',
          '/openapi/common/custom_form/v1/form_detail',
          { form_type: 4, form_id: categoryId },
          false
        );
        const data = res.data ?? {};
        this.cachedFormDetails.set(categoryId, {
          expiresAtMs: Date.now() + RealFenbeitongAdapter.METADATA_CACHE_TTL_MS,
          data,
        });
        return data;
      } catch {
        return {};
      }
    })().finally(() => {
      if (this.inFlightFormDetails.get(categoryId) === job) {
        this.inFlightFormDetails.delete(categoryId);
      }
    });
    this.inFlightFormDetails.set(categoryId, job);
    return job;
  }

  /**
   * 面向前端引导式核对：并行聚合拉取指定费用类别在分贝通的真实表单控件（form_detail form_type=4）、
   * 附件控件 ID（如 FYFJ__c）及所属板块对应的自定义费用归属档案与智能推荐默认项。
   */
  async getExpenseTemplateDetail(params: {
    categoryId: string;
    categoryCode: string;
    categoryName: string;
    categoryGroup: string;
    departmentId?: string | null;
    departmentName?: string | null;
    purpose?: string;
  }): Promise<FenbeitongExpenseTemplateInfo> {
    this.assertCanCall('getFormSchema', false);

    // 1. 表单控件、部门路径、自定义档案列表三路并发拉取
    const [formData, resolvedDeptPath, archives] = await Promise.all([
      this.getFormDetailCached(params.categoryId),
      this.resolveDepartmentPath(params.departmentId),
      this.listCustomArchives(),
    ]);

    const rawBusiness = Array.isArray(formData.business_controls)
      ? (formData.business_controls as Array<Record<string, unknown>>)
      : [];
    const rawBase = Array.isArray(formData.base_controls)
      ? (formData.base_controls as Array<Record<string, unknown>>)
      : [];
    const rawGlobal = Array.isArray(formData.global_controls)
      ? (formData.global_controls as Array<Record<string, unknown>>)
      : [];

    const businessControls: FenbeitongTemplateControl[] = rawBusiness.map((c) => ({
      id: String(c.id ?? ''),
      name: String(c.name ?? c.title ?? c.id ?? ''),
      title: String(c.title ?? c.name ?? c.id ?? ''),
      required: Number(c.required ?? 0) === 1,
      type: c.type ? String(c.type) : undefined,
      options: Array.isArray(c.options)
        ? (c.options as Array<{ id?: string; name?: string }>).map((o) => ({
            id: String(o.id ?? ''),
            name: String(o.name ?? ''),
          }))
        : undefined,
    }));

    const extraControls: FenbeitongTemplateControl[] = rawBase
      .filter((c) => String(c.type ?? '') !== 'control_divide_line')
      .map((c) => ({
        id: String(c.id ?? ''),
        name: String(c.name ?? c.title ?? c.id ?? ''),
        title: String(c.title ?? c.name ?? c.id ?? ''),
        required: Number(c.required ?? 0) === 1,
        type: c.type ? String(c.type) : undefined,
      }));

    const attachmentCtrl = rawGlobal.find(
      (c) => String(c.type ?? '') === 'control_attachment' || String(c.id ?? '') === 'FYFJ__c'
    );
    const attachmentControlId = String(attachmentCtrl?.id || 'FYFJ__c');
    const attachmentControlName = String(
      attachmentCtrl?.title || attachmentCtrl?.name || '费用附件'
    );

    const invoiceCtrl = businessControls.find((c) => c.id === 'invoice_info');
    const costAttrCtrl = businessControls.find(
      (c) => c.id === 'cost_attribution_group_info'
    );

    const deptPath = resolvedDeptPath || params.departmentName || '';
    const sector = inferSectorHintFromLabels(
      [params.categoryGroup],
      params.categoryName
    );
    const targetArchives = selectArchivesForSector(archives, sector);

    // 2. 该板块所有自定义归属档案项目明细并发拉取
    const projectsList = await Promise.all(
      targetArchives.map((arc) => this.listCustomArchiveProjects(arc.id))
    );

    const customAttributions: FenbeitongArchiveFieldSpec[] = targetArchives.map((arc, idx) => {
      const projects = projectsList[idx] ?? [];
      const picked = pickBestArchiveProject({
        archiveName: arc.name,
        requiredLabel: arc.name,
        projects,
        categoryName: params.categoryName,
        purpose: params.purpose ?? '',
        deptPath,
        preferredSubject: '',
        preferredDept: '',
      });
      return {
        archiveId: arc.id,
        archiveName: arc.name,
        required: costAttrCtrl ? costAttrCtrl.required : true,
        recommendedProjectId: picked?.id ?? null,
        recommendedProjectName: picked?.name ?? null,
        options: projects.map((p) => ({
          id: p.id,
          code: p.code,
          name: p.name,
        })),
      };
    });

    return {
      categoryId: params.categoryId,
      categoryCode: params.categoryCode,
      categoryName: params.categoryName,
      categoryGroup: params.categoryGroup,
      attachmentControlId,
      attachmentControlName,
      invoiceRequired: invoiceCtrl ? invoiceCtrl.required : true,
      costAttributionRequired: costAttrCtrl ? costAttrCtrl.required : true,
      businessControls,
      extraControls,
      customAttributions,
      departmentPath: deptPath,
      isMock: false,
    };
  }

  async getFormSchema(_ctx: ActorContext, categoryId?: string): Promise<FormSchema[]> {
    if (!categoryId) {
      // 查询报销单模板列表 (form_type=9)
      const res = await this.postOpenApi<{
        forms?: Array<{ id?: string; name?: string }>;
      }>(
        'getFormSchema',
        '/openapi/common/custom_form/v1/form_list',
        { form_type: 9 },
        false
      );
      const now = new Date().toISOString();
      return (res.data?.forms ?? []).map((f) => ({
        id: String(f.id ?? ''),
        environment: this.environment,
        categoryId: String(f.id ?? ''),
        legalEntityIds: [],
        version: 'OPENAPI-V1',
        fields: [],
        isMock: false,
        syncedAt: now,
      }));
    }

    const res = await this.postOpenApi<Record<string, unknown>>(
      'getFormSchema',
      '/openapi/common/custom_form/v1/form_detail',
      { form_type: 4, form_id: categoryId },
      false
    );
    return [
      {
        id: `FBT-FORM-${categoryId}`,
        environment: this.environment,
        categoryId,
        legalEntityIds: [],
        version: 'OPENAPI-V1',
        fields: [],
        isMock: false,
        syncedAt: new Date().toISOString(),
        ...(res.data ? {} : {}),
      },
    ];
  }

  async uploadAttachment(
    ctx: ActorContext,
    input: AttachmentInput,
    operationKey: string
  ): Promise<AttachmentRef> {
    // 依据官方文档 id=525：
    // - 当公网链接为 HTTPS 时，优先 source_type=1 (持久化公网 URL)；
    // - 当公网链接为明文 HTTP 且原件体积 ≤ 阈值（默认 350KB，可配 FENBEITONG_BASE64_PREFERRED_MAX_BYTES）时，
    //   优先尝试 source_type=2 (Base64 直传)，让分贝通直接落盘其自有 HTTPS 云盘，避免 HTTPS 页面 Mixed Content 拦截；
    //   若遇 413 体积限制或直传失败，自动无缝回退 source_type=1 (持久化公网 URL) 重试；
    // - 未配置公网 URL 时尝试 source_type=2 (Base64)，遇 413 且处于安全待报销模式时优雅降级。
    this.assertCanCall('uploadAttachment', true);

    const buildUrlPayload = (): Record<string, unknown> => ({
      source_type: 1,
      image_url: input.publicUrl,
      data: '',
      file_name: input.fileName,
      operator_id_info: { id: ctx.employeeId, id_type: 1 },
      attachment_id: operationKey,
      import_to_wallet: 0,
      business_type: 1,
      check_mode: 1,
    });
    const buildBase64Payload = (): Record<string, unknown> => ({
      source_type: 2,
      data: input.content.toString('base64'),
      file_name: input.fileName,
      operator_id_info: { id: ctx.employeeId, id_type: 1 },
      attachment_id: operationKey,
      import_to_wallet: 0,
      business_type: 1,
      check_mode: 1,
    });

    const base64MaxRaw = Number(
      process.env.FENBEITONG_BASE64_PREFERRED_MAX_BYTES ?? String(350 * 1024)
    );
    const base64PreferredMaxBytes =
      Number.isFinite(base64MaxRaw) && base64MaxRaw >= 0 ? base64MaxRaw : 350 * 1024;
    const isPlainHttpPublicUrl = Boolean(input.publicUrl && /^http:\/\//i.test(input.publicUrl));
    const preferBase64WithUrlFallback =
      isPlainHttpPublicUrl &&
      base64PreferredMaxBytes > 0 &&
      input.content.length <= base64PreferredMaxBytes;

    type OcrSyncData = {
      success_list?: Array<{
        attachment_id?: string;
        fb_inv_id?: string;
        inv_id?: string;
        invoice_detail?: {
          fb_inv_id?: string;
          inv_id?: string;
          ocr_check_id?: string;
          inv_ocr_id?: string;
          inv_no?: string;
        };
      }>;
      failure_list?: Array<{
        attachment_id?: string;
        error_msg?: string;
        reason?: string;
        msg?: string;
      }>;
    };

    const callOcrSync = (attachmentPayload: Record<string, unknown>) =>
      this.postOpenApi<OcrSyncData>(
        'uploadAttachment',
        '/openapi/reimbursement/invoice/v1/ocr_sync',
        { attachments: [attachmentPayload] },
        true
      );

    let res: FenbeitongEnvelope<OcrSyncData> | null = null;

    if (preferBase64WithUrlFallback) {
      try {
        const b64Res = await callOcrSync(buildBase64Payload());
        if (b64Res.data?.success_list?.[0]) {
          res = b64Res;
        }
      } catch {
        // Base64 直传遇网关 413 或格式限制时，自动静默回退 source_type=1 持久化公网 URL
      }
    }

    if (!res) {
      const fallbackPayload = input.publicUrl ? buildUrlPayload() : buildBase64Payload();
      try {
        res = await callOcrSync(fallbackPayload);
      } catch (err) {
        const expenseOnly = this.config.expenseOnlyMode !== false;
        const errMsg = err instanceof Error ? err.message : String(err);
        const isPayloadTooLarge =
          err instanceof AppError &&
          (String(err.details?.code ?? '') === '413' ||
            /413|Request Entity Too Large/i.test(errMsg));

        if (!input.publicUrl && isPayloadTooLarge && expenseOnly) {
          return {
            externalAttachmentId: `LOCAL_ONLY_413:${input.fileId}`,
            fileId: input.fileId,
            isMock: false,
            importedToWallet: false,
            skippedReason:
              '分贝通网关对 Base64 发票原件返回 413 Request Entity Too Large（当前本地未配置 PUBLIC_FILE_BASE_URL 公网临时文件域名）。为保护数电发票原始税务签章，已跳过自动入票夹并继续创建「待报销」费用单；请在分贝通补附原 PDF，或在部署时配置 PUBLIC_FILE_BASE_URL 启用 source_type=1 自动入票夹。',
          };
        }
        if (err instanceof AppError && String(err.details?.code ?? '') === '500') {
          throw new AppError(
            'DEFINITE_WRITE_FAILURE',
            `${err.message}（提示：若分贝通 ocr_sync 自动导入接口暂时异常，可先在手机分贝通 App「我的票夹」中导入该发票，再点击「安全重试」，系统将通过已开通的 available_list 接口自动关联你的票夹发票并建好待报销费用单！）`,
            { details: err.details, cause: err }
          );
        }
        throw err;
      }
    }

    const finalRes = res;
    const first = finalRes.data?.success_list?.[0];
    if (!first) {
      const fail = finalRes.data?.failure_list?.[0];
      throw new AppError(
        'DEFINITE_WRITE_FAILURE',
        `分贝通发票同步 OCR/导入票夹失败：${fail?.reason || fail?.error_msg || fail?.msg || '未返回成功发票记录（请确认操作人已绑定 third_id 且发票原件合规）'}`
      );
    }

    const explicitFbInvId =
      first.fb_inv_id ||
      first.invoice_detail?.fb_inv_id ||
      first.inv_id ||
      first.invoice_detail?.inv_id ||
      null;

    const fbInvId =
      explicitFbInvId ||
      first.invoice_detail?.inv_no ||
      first.invoice_detail?.ocr_check_id ||
      operationKey;

    return {
      externalAttachmentId: fbInvId,
      fileId: input.fileId,
      isMock: false,
      importedToWallet: true,
      needsWalletLookup: !explicitFbInvId,
    };
  }

  async createExpense(
    ctx: ActorContext,
    input: ExpenseInput,
    operationKey: string
  ): Promise<ExternalRef> {
    // 依据官方文档 id=141：cost_attributions.details 同时支持 third_id 与分贝通系统部门 id（三方id > 分贝通id）
    const deptDetail: Record<string, unknown> = { weight: 100 };
    if (input.thirdDepartmentId) {
      deptDetail.third_id = input.thirdDepartmentId;
    } else if (input.departmentId || ctx.organizationId) {
      deptDetail.id = input.departmentId || ctx.organizationId;
    }

    const proposerThirdId = input.thirdProposerId || ctx.employeeId;
    const paymentTime = input.paymentDate
      ? `${input.paymentDate} 00:00:00`
      : `${new Date().toISOString().slice(0, 10)} 00:00:00`;

    // 过滤因 413 降级跳过的本地占位 ID，仅把真实票夹 fb_inv_id 传入 invoice_info_list
    const walletInvoiceIds = input.attachmentIds.filter(
      (id) => Boolean(id) && !id.startsWith('LOCAL_ONLY_413:')
    );
    const hasSkippedLocalOnly = input.attachmentIds.some((id) =>
      id.startsWith('LOCAL_ONLY_413:')
    );

    // 若未通过 ocr_sync 拿到票夹 fb_inv_id，则依据官方文档 id=141 使用 third_invoice_info_list 传入识别出的真发票字段
    const thirdInvoicePayloadList =
      walletInvoiceIds.length === 0 && input.thirdInvoices && input.thirdInvoices.length > 0
        ? input.thirdInvoices
            .filter((inv) => Boolean(inv.invoiceNumber?.trim()))
            .map((inv) => {
              const amountNum = Number(inv.amount ?? 0);
              const taxNum = Number(inv.taxAmount ?? 0);
              const computedRate = inferStandardTaxRatePercent(amountNum, taxNum);
              const invTypeCode = mapInvoiceTypeToFenbeitongCode(
                inv.invoiceType,
                inv.invoiceNumber,
                inv.invoiceCode
              );
              const item: Record<string, unknown> = {
                inv_no: inv.invoiceNumber.trim(),
                deductible_tax: Number.isFinite(taxNum) ? Number(taxNum.toFixed(2)) : 0,
                tax_rate: computedRate,
                inv_type: invTypeCode,
              };
              if (inv.invoiceCode?.trim()) {
                item.inv_code = inv.invoiceCode.trim();
              }
              return item;
            })
        : [];

    const hasAnyInvoice =
      walletInvoiceIds.length > 0 || thirdInvoicePayloadList.length > 0;
    const maskedInvHint = input.invoiceNumbersMasked.filter(Boolean).join(',');
    const detailText =
      hasSkippedLocalOnly && maskedInvHint
        ? `${input.purpose}（票号 ${maskedInvHint}，原PDF待补附或配置公网URL自动入票夹）`
        : hasSkippedLocalOnly
          ? `${input.purpose}（原PDF待补附）`
          : input.purpose;

    const baseAttributions: Array<Record<string, unknown>> = [
      {
        type: 1,
        details: [deptDetail],
      },
    ];
    const appliedAttributions: Array<{ archiveName: string; projectName: string }> = [];
    for (const ca of input.customAttributions ?? []) {
      baseAttributions.push({
        type: 3,
        archive_id: ca.archiveId,
        details: [{ id: ca.projectId, weight: ca.weight ?? 100 }],
      });
      appliedAttributions.push({
        archiveName: ca.archiveName || ca.archiveId,
        projectName: ca.projectName || ca.projectId,
      });
    }

    const initialArchiveIds = (input.customAttributions ?? [])
      .map((ca) => ca.archiveId)
      .filter(Boolean);
    const initialSettingId =
      initialArchiveIds.length > 0
        ? await this.resolveCostAttributionSettingId({
            thirdProposerId: proposerThirdId,
            formId: input.categoryId,
            archiveIds: initialArchiveIds,
          })
        : null;

    const costBody: Record<string, unknown> = {
      third_id: operationKey,
      form_id: input.categoryId,
      third_proposer_id: proposerThirdId,
      amount: Number(input.amount),
      payment_type: 3,
      detail: detailText.slice(0, 200),
      payment_time: paymentTime,
      apportion_type: 1,
      cost_info_type: '0',
      invoice_setting: hasAnyInvoice ? 1 : 0,
      cost_attributions: baseAttributions,
    };
    if (initialSettingId) {
      costBody.cost_attribution_setting_id = initialSettingId;
    }
    if (walletInvoiceIds.length > 0) {
      costBody.invoice_info_list = walletInvoiceIds;
    } else if (thirdInvoicePayloadList.length > 0) {
      costBody.third_invoice_info_list = thirdInvoicePayloadList;
    }
    const supportingUrls = (input.supportingAttachmentUrls ?? [])
      .filter((a) => Boolean(a.controlId && a.url))
      .slice(0, 10);
    if (supportingUrls.length > 0) {
      costBody.attachments = supportingUrls.map((a) => ({
        id: a.controlId,
        url: a.url,
      }));
    }

    let res: FenbeitongEnvelope<Record<string, unknown>>;
    try {
      res = await this.postOpenApi<Record<string, unknown>>(
        'createExpense',
        '/openapi/reimbursement/custom_cost/v1/create',
        { cost: costBody },
        true
      );
    } catch (err) {
      // 若分贝通提示特定自定义费用归属必填（如 费用归属「饲料费用项目,费用产生部门,子板块费用项目」必填），
      // 自动只读拉取集团自定义档案动态解析对应科目与承担部门并重新提交待报销费用单。
      const requiredLabels = extractRequiredAttributionLabels(err);
      if (requiredLabels.length > 0) {
        const autoResolved = await this.resolveRequiredCustomAttributions(
          requiredLabels,
          input
        );
        if (autoResolved.length > 0) {
          const existingArchiveIds = new Set(
            (input.customAttributions ?? []).map((x) => x.archiveId)
          );
          const mergedAttributions = [...baseAttributions];
          const allArchiveIds = [...initialArchiveIds];
          for (const item of autoResolved) {
            if (existingArchiveIds.has(item.archiveId)) continue;
            mergedAttributions.push({
              type: 3,
              archive_id: item.archiveId,
              details: [{ id: item.projectId, weight: 100 }],
            });
            allArchiveIds.push(item.archiveId);
            appliedAttributions.push({
              archiveName: item.archiveName,
              projectName: item.projectName,
            });
          }
          costBody.cost_attributions = mergedAttributions;
          const mergedSettingId = await this.resolveCostAttributionSettingId({
            thirdProposerId: proposerThirdId,
            formId: input.categoryId,
            archiveIds: allArchiveIds,
          });
          if (mergedSettingId) {
            costBody.cost_attribution_setting_id = mergedSettingId;
          }
          res = await this.postOpenApi<Record<string, unknown>>(
            'createExpense',
            '/openapi/reimbursement/custom_cost/v1/create',
            { cost: costBody },
            true
          );
        } else {
          throw err;
        }
      } else if (
        costBody.cost_attribution_setting_id &&
        /归属|setting|配置/i.test(err instanceof Error ? err.message : String(err))
      ) {
        // 极端旧模板如不接受指定 setting_id，降级去除 setting_id（保留 cost_info_type='0'）重试一次
        delete costBody.cost_attribution_setting_id;
        res = await this.postOpenApi<Record<string, unknown>>(
          'createExpense',
          '/openapi/reimbursement/custom_cost/v1/create',
          { cost: costBody },
          true
        );
      } else {
        throw err;
      }
    }

    const attrSummaryText =
      appliedAttributions.length > 0
        ? `（已自动填入费用归属：${appliedAttributions
            .map((a) => `${a.archiveName}=${a.projectName}`)
            .join('；')}，进入分贝通后可核对或调整）`
        : '';

    return {
      externalId: operationKey,
      status: hasSkippedLocalOnly
        ? 'PENDING_REIMBURSEMENT_NEED_ATTACH'
        : 'PENDING_REIMBURSEMENT_EXTERNAL',
      isMock: false,
      rawSummary: {
        requestId: res.request_id,
        traceId: res.trace_id,
        walletInvoiceLinked: walletInvoiceIds.length > 0,
        appliedAttributions,
        note: hasSkippedLocalOnly
          ? `已在分贝通创建「待报销」费用单（未自动审批）${attrSummaryText}。因本机未配置公网文件 URL，请在分贝通补附原 PDF 后自选审批人提交。`
          : `已在分贝通创建「待报销」费用单并关联票夹发票（未自动审批）${attrSummaryText}，请跳转分贝通自选审批人提交。`,
      },
    };
  }

  async createReimbursement(
    ctx: ActorContext,
    input: ReimbursementInput,
    operationKey: string
  ): Promise<ExternalRef> {
    this.assertCanCall('createReimbursement', true);

    if (!this.config.approvalFlowAuthorized) {
      throw new AppError(
        'FORBIDDEN_ERROR',
        '风控拦截：分贝通官方文档(id=113)说明调用 /openapi/reimbursement/v1/create 创建的报销单默认为“已同意状态”，需先联系分贝通开通“API 报销单走审批流”授权并在服务端配置 FENBEITONG_APPROVAL_FLOW_AUTHORIZED=true 后方可调用。'
      );
    }
    if (!this.config.defaultReimbursementFormId) {
      throw new AppError(
        'NOT_CONFIGURED',
        '缺少报销单模板 ID（需配置 FENBEITONG_REIMBURSEMENT_FORM_ID，通过 form_list form_type=9 获取）'
      );
    }

    const res = await this.postOpenApi<{ id?: string }>(
      'createReimbursement',
      '/openapi/reimbursement/v1/create',
      {
        form_id: this.config.defaultReimbursementFormId,
        third_id: operationKey,
        third_employee_id: ctx.employeeId,
        third_cost_ids: input.expenseIds,
        remark: input.purpose,
      },
      true
    );

    return {
      externalId: res.data?.id ?? operationKey,
      status: 'SUBMITTED_EXTERNAL',
      approvalInstanceId: res.data?.id,
      approvalStatus: 'PENDING_APPROVAL',
      isMock: false,
      rawSummary: { requestId: res.request_id },
    };
  }

  async queryOperation(_ctx: ActorContext, input: QueryInput): Promise<OperationResult> {
    const payload: Record<string, unknown> = {};
    if (input.operationKey) {
      payload.third_id = input.operationKey;
    } else if (input.externalObjectId) {
      payload.id = input.externalObjectId;
    }

    const res = await this.postOpenApi<{
      details?: Array<{ id?: string; state?: string; name?: string }>;
    }>('queryOperation', '/openapi/apply/common/v1/apply_flow', payload, false);

    const details = res.data?.details ?? [];
    if (details.length === 0) {
      return {
        found: false,
        externalObjectId: null,
        status: null,
        approvalStatus: 'UNKNOWN',
        isMock: false,
      };
    }

    const lastNode = details[details.length - 1];
    let approvalStatus: ApprovalStatus = 'PENDING_APPROVAL';
    if (lastNode?.state === 'APPROVED' || lastNode?.state === '4') {
      approvalStatus = 'APPROVED';
    } else if (lastNode?.state === 'REJECTED' || lastNode?.state === '16') {
      approvalStatus = 'REJECTED';
    }

    return {
      found: true,
      externalObjectId: input.externalObjectId ?? input.operationKey ?? null,
      status: lastNode?.state ?? 'IN_PROGRESS',
      approvalInstanceId: input.externalObjectId ?? null,
      approvalStatus,
      isMock: false,
      details: { nodes: details.length },
    };
  }
}

/**
 * 依据不含税金额与税额反推中国增值税常见标准税率百分数（1/3/5/6/9/13 等）。
 */
function inferStandardTaxRatePercent(amountWithoutTax: number, taxAmount: number): number {
  if (!Number.isFinite(amountWithoutTax) || amountWithoutTax <= 0 || !Number.isFinite(taxAmount) || taxAmount <= 0) {
    return 0;
  }
  const pct = (taxAmount / amountWithoutTax) * 100;
  const standardRates = [1, 3, 5, 6, 9, 13];
  for (const rate of standardRates) {
    if (Math.abs(pct - rate) <= 0.35) {
      return rate;
    }
  }
  return Number(pct.toFixed(2));
}

/**
 * 依据分贝通官方文档 id=141 的 inv_type 31 项枚举将发票类型映射为官方整数编码。
 */
function mapInvoiceTypeToFenbeitongCode(
  invoiceType?: string | null,
  invoiceNumber?: string | null,
  invoiceCode?: string | null
): number {
  const t = (invoiceType ?? '').trim();
  const isAllDigital = Boolean(invoiceNumber && /^\d{20}$/.test(invoiceNumber.trim()) && !invoiceCode?.trim());

  if (/铁路/.test(t)) return isAllDigital ? 10140 : 503;
  if (/航空|机票|行程单/.test(t)) return isAllDigital ? 10150 : 506;
  if (/通行费/.test(t)) return 106;
  if (/出租车/.test(t)) return 500;
  if (/定额/.test(t)) return 200;
  if (/过路费/.test(t)) return 507;
  if (/客运汽车/.test(t)) return 505;
  if (/财政/.test(t)) return /电子/.test(t) ? 11601 : 11600;
  if (/专用/.test(t)) {
    if (isAllDigital) return 10120;
    return /电子/.test(t) ? 10110 : 101;
  }
  if (/普通|电子发票/.test(t)) {
    if (isAllDigital) return 10130;
    return /电子/.test(t) ? 102 : 101;
  }
  return isAllDigital ? 10130 : 102;
}

/**
 * 从分贝通业务错误中提取必填费用归属名称列表，例如：
 * `费用归属「饲料费用项目,费用产生部门,子板块费用项目」必填,请核对后重新提交` -> ['饲料费用项目', '费用产生部门', '子板块费用项目']
 */
function extractRequiredAttributionLabels(err: unknown): string[] {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const m = /费用归属[「\[【]([^」\]】]+)[」\]】]\s*必填/.exec(msg);
  if (!m?.[1]) return [];
  return m[1]
    .split(/[,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function inferSectorHintFromLabels(labels: string[], categoryName?: string): string {
  const joined = `${labels.join(' ')} ${categoryName ?? ''}`;
  for (const sector of ['猪屠宰', '屠宰', '养殖', '食配', '超市', '粮油', '集团', '饲料']) {
    if (joined.includes(sector)) return sector;
  }
  return '饲料';
}

function matchArchiveForRequiredLabel(
  label: string,
  archives: Array<{ id: string; thirdId?: string; name: string; type?: number }>,
  sectorHint: string
): { id: string; thirdId?: string; name: string; type?: number } | null {
  // 1. 精确名称命中
  const exact = archives.find((a) => a.name === label);
  if (exact) return exact;

  // 2. “项目” <-> “科目” 同义替换命中（如 饲料费用项目 -> 饲料费用科目，子板块费用项目 -> 子板块费用科目）
  const asSubject = label.replace(/项目$/, '科目');
  const exactSubject = archives.find((a) => a.name === asSubject);
  if (exactSubject) return exactSubject;

  // 3. 部门类归属（如 费用产生部门 -> 优先匹配当前板块的 费用承担部门）
  if (/部门/.test(label)) {
    const sectorDept = archives.find(
      (a) => a.name.includes(sectorHint) && /承担部门|产生部门|部门/.test(a.name)
    );
    if (sectorDept) return sectorDept;
    const anyDept = archives.find((a) => /承担部门|产生部门|部门/.test(a.name));
    if (anyDept) return anyDept;
  }

  // 4. 按前缀/板块关键词模糊匹配
  const prefix = label.replace(/[-_]/g, '').replace(/(费用)?(项目|科目|部门|归属)$/g, '');
  if (prefix) {
    const byPrefix = archives.find(
      (a) => a.name.includes(prefix) && (/科目|项目/.test(a.name) || /部门/.test(label))
    );
    if (byPrefix) return byPrefix;
  }

  // 5. 兜底匹配当前板块的费用科目档案
  return (
    archives.find((a) => a.name.includes(sectorHint) && /科目|项目/.test(a.name)) ?? null
  );
}

export function pickBestArchiveProject(params: {
  archiveName: string;
  requiredLabel: string;
  projects: Array<{ id: string; thirdId?: string; code?: string; name: string }>;
  categoryName: string;
  purpose: string;
  deptPath: string;
  preferredSubject: string;
  preferredDept: string;
}): { id: string; thirdId?: string; code?: string; name: string } | null {
  const { archiveName, requiredLabel, projects, categoryName, purpose, deptPath } = params;
  const isDeptArchive = /部门/.test(archiveName) || /部门/.test(requiredLabel);

  if (isDeptArchive) {
    if (params.preferredDept) {
      const pExact = projects.find((p) => p.name === params.preferredDept)
        ?? projects.find((p) => p.name.includes(params.preferredDept));
      if (pExact) return pExact;
      if (/集团职能/.test(params.preferredDept)) {
        const mapped = projects.find((p) => /^综合管理$/.test(p.name))
          ?? projects.find((p) => /综合管理/.test(p.name));
        if (mapped) return mapped;
      }
      if (/集团线条|事业线|线条/.test(params.preferredDept)) {
        const mapped = projects.find((p) => /^运营$/.test(p.name))
          ?? projects.find((p) => /运营/.test(p.name));
        if (mapped) return mapped;
      }
    }

    const deptText = deptPath.trim();
    const segments = deptText
      .split('>')
      .map((s) => s.trim())
      .filter(Boolean);
    const leafDept = segments[segments.length - 1] ?? deptText;

    // 1. 集团总部职能人员（含集团总经办/财务/人力/研发/信息/法务/发展/质量/环保/审计及直属集团根节点人员）：
    //    各饲料公司报销「费用产生部门」统一选【综合管理】（兼顾仅保留【集团职能】的集团级档案）
    const isGroupHqStaff =
      /集团总部职能|集团总经办|集团财务|集团人力|集团研发|集团信息|集团法务|集团发展|集团质量|集团环保|集团审计|集团职能/.test(
        deptText
      );
    const isGroupRootOnly =
      segments.length <= 1 && /集团(?:股份)?有限公司$/.test(deptText);

    if (isGroupHqStaff || isGroupRootOnly) {
      for (const targetRe of [/^综合管理$/, /综合管理/, /^集团职能$/, /集团职能/, /综合部/, /企管部/]) {
        const hit = projects.find((p) => targetRe.test(p.name));
        if (hit) return hit;
      }
    }

    // 2. 子公司具体科室/车间（按末级部门精准匹配，避免覆盖集团总部职能或线条人员规则）
    const localDeptRules: Array<[RegExp, RegExp[]]> = [
      [/预混料车间/, [/预混料车间/, /生产部/]],
      [/教槽料车间/, [/教槽料车间/, /生产部/]],
      [/水产车间/, [/水产车间/, /生产部/]],
      [/猪实验场/, [/猪实验场/]],
      [/禽实验场/, [/禽实验场/]],
      [/装卸/, [/装卸/]],
      [/化验|检测|品控/, [/化验中心/]],
      [/水产销售/, [/水产销售部/]],
      [/畜禽销售/, [/畜禽销售部/]],
      [/^财务部$|财务科|厂财务/, [/财务部/]],
      [/^研发部$/, [/研发部/]],
      [/^采购部$|采购科/, [/采购部/]],
      [/^企管部$|企管科/, [/企管部/]],
      [/^综合部$/, [/综合部/]],
      [/^生产部$|生产车间|制造|车间/, [/生产部/]],
      [/^养殖部门$|养殖场/, [/养殖部门/]],
    ];
    for (const [srcRe, targetRes] of localDeptRules) {
      if (srcRe.test(leafDept)) {
        for (const targetRe of targetRes) {
          const hit = projects.find((p) => targetRe.test(p.name));
          if (hit) return hit;
        }
      }
    }

    // 3. 集团各线条 / 事业线人员（饲料事业线/养殖事业线/食品事业线/生物事业线、各事业部/大区/线条职能/运营）：
    //    各饲料公司报销「费用产生部门」统一选【运营】
    const isBusinessLineStaff =
      /事业线|线条|饲料营销|饲料内务|养殖总部职能|食品总部职能|事业部|大区|职能中心|运营/.test(
        deptText
      );
    if (isBusinessLineStaff) {
      for (const targetRe of [/^运营$/, /运营/, /^综合管理$/, /综合管理/, /^集团职能$/, /集团职能/]) {
        const hit = projects.find((p) => targetRe.test(p.name));
        if (hit) return hit;
      }
    }

    // 4. 其余通用兜底（保留精确子串匹配，未命中时优先【综合管理】/【集团职能】）
    const fallbackRules: Array<[RegExp, RegExp[]]> = [
      [/总经办|人力|行政|法务|审计/, [/^综合管理$/, /综合管理/, /集团职能/, /综合部/, /企管部/]],
      [/财务/, [/财务部/]],
      [/研发|技术/, [/研发部/]],
      [/采购/, [/采购部/]],
      [/销售|市场|业务/, [/畜禽销售部/, /销售/]],
      [/企管/, [/企管部/]],
      [/综合/, [/综合管理/, /综合部/]],
      [/生产/, [/生产部/]],
      [/养殖/, [/养殖部门/]],
    ];
    for (const [srcRe, targetRes] of fallbackRules) {
      if (srcRe.test(deptText)) {
        for (const targetRe of targetRes) {
          const hit = projects.find((p) => targetRe.test(p.name));
          if (hit) return hit;
        }
      }
    }

    return (
      projects.find((p) => p.name && deptText.includes(p.name)) ??
      projects.find((p) => /^综合管理$/.test(p.name)) ??
      projects.find((p) => /综合管理|集团职能|运营|综合部|企管部/.test(p.name)) ??
      projects[0] ??
      null
    );
  }

  // 费用科目档案匹配：1. 优先响应用户/草稿显式指定的科目名（如 管理费用_差旅费）
  if (params.preferredSubject) {
    const exact = projects.find((p) => p.name === params.preferredSubject);
    if (exact) return exact;
    const starts = projects.find((p) => p.name.startsWith(params.preferredSubject));
    if (starts) return starts;
    const includes = projects.find((p) => p.name.includes(params.preferredSubject));
    if (includes) return includes;
  }

  // 2. 结合费用类别、报销事由与部门性质（销售 vs 管理 vs 研发）智能选科目
  const isSalesDept = /销售|市场|营销/.test(deptPath);
  const mgmtPrefix = isSalesDept ? '销售费用' : '管理费用';
  const context = `${categoryName} ${purpose}`;

  const subjectPreferenceList: Array<{ match: RegExp; candidates: RegExp[] }> = [
    {
      match: /交通|打车|网约车|出租车|高铁|火车|机票|差旅|住宿|酒店/,
      candidates: [
        new RegExp(`^${mgmtPrefix}_差旅费$`),
        new RegExp(`^${mgmtPrefix}_差旅费_(科室差旅|科室)$`),
        /^管理费用_差旅费$/,
        /^管理费用_差旅费_(科室差旅|科室)/,
        /管理费用_差旅费/,
        /差旅费/,
        /交通费/,
      ],
    },
    {
      match: /加油|过路|停车|高速|ETC|油费|汽车/,
      candidates: [
        new RegExp(`^${mgmtPrefix}_汽车费$`),
        new RegExp(`^${mgmtPrefix}_汽车费_(科室|后勤)`),
        /^管理费用_汽车费$/,
        /汽车费/,
      ],
    },
    {
      match: /招待|请客|宴请|礼品/,
      candidates: [
        new RegExp(`^${mgmtPrefix}_业务招待费$`),
        /^管理费用_业务招待费/,
        /招待费/,
      ],
    },
    {
      match: /办公|文具|打印|耗材/,
      candidates: [
        new RegExp(`^${mgmtPrefix}_办公费$`),
        /^管理费用_办公费/,
        /办公费/,
      ],
    },
    {
      match: /通讯|话费|宽带|网络/,
      candidates: [
        new RegExp(`^${mgmtPrefix}_通讯费`),
        /通讯费|邮电/,
      ],
    },
    {
      match: /会务|会议|培训/,
      candidates: [/会议费|会务费/, /培训费/],
    },
  ];

  for (const rule of subjectPreferenceList) {
    if (rule.match.test(context)) {
      for (const re of rule.candidates) {
        const hit = projects.find((p) => re.test(p.name));
        if (hit) return hit;
      }
    }
  }

  return (
    projects.find((p) => new RegExp(`^${mgmtPrefix}_其他`).test(p.name)) ??
    projects.find((p) => /^管理费用_差旅费/.test(p.name)) ??
    projects[0] ??
    null
  );
}

/**
 * 可选的分贝通费用归属 V3 配置映射（键为升序排列的自定义档案 archive_id 列表）。
 * 生产环境可通过环境变量 FENBEITONG_COST_ATTRIBUTION_SETTING_MAP（JSON 对象）注入已知映射以零延迟命中；
 * 未配置时系统会自动按员工近期手工费用单 v2/detail 动态学习并缓存。
 */
function loadConfiguredCostAttributionSettingIds(): Record<string, string> {
  const raw = process.env.FENBEITONG_COST_ATTRIBUTION_SETTING_MAP?.trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string' && k.trim() && v.trim()) {
        out[k.trim()] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 按费用类别所属板块筛选对应的分贝通自定义档案（用于前端在推单前直接呈现必填归属下拉项）。
 */
function selectArchivesForSector(
  archives: Array<{ id: string; thirdId?: string; name: string; type?: number }>,
  sector: string
): Array<{ id: string; thirdId?: string; name: string; type?: number }> {
  if (sector === '饲料') {
    const hits = archives.filter(
      (a) =>
        (a.name.startsWith('饲料') || a.name.includes('费用科目')) &&
        !a.name.includes('借款') &&
        !a.name.startsWith('集团-') &&
        !a.name.startsWith('养殖-') &&
        !a.name.startsWith('超市-') &&
        !a.name.startsWith('食配-') &&
        !a.name.startsWith('屠宰-') &&
        !a.name.startsWith('猪屠宰-')
    );
    if (hits.length > 0) return hits;
  }
  if (sector === '集团') {
    const names = ['集团-费用科目', '集团-费用承担部门', '集团-费用所属组织', '集团-费用所属地级市'];
    const ordered: Array<{ id: string; thirdId?: string; name: string; type?: number }> = [];
    for (const n of names) {
      const hit = archives.find((a) => a.name === n);
      if (hit) ordered.push(hit);
    }
    return ordered;
  }
  if (sector === '食配') {
    const hits = archives.filter((a) => a.name.startsWith('粮油-') || a.name.startsWith('食配-'));
    if (hits.length > 0) return hits;
  }
  const bySector = archives.filter(
    (a) => a.name.startsWith(sector) && !a.name.includes('借款')
  );
  return bySector;
}
