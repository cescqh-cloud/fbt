import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  AgentMemoryService,
  matchVoucherCitations,
} from '@ai-reimbursement/agent-memory';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import {
  AiReimbursementAnalyzer,
  computeMissingFormFields,
  ExpenseClassifier,
  filterAllowedCategories,
} from '@ai-reimbursement/expense-classifier';
import {
  MockFenbeitongAdapter,
  RealFenbeitongAdapter,
  type ExpenseCustomAttributionInput,
  type ExpenseSupportingAttachmentInput,
  type FenbeitongAdapter,
  type FenbeitongEmployeeLookupResult,
  type FenbeitongExpenseTemplateInfo,
  type FenbeitongLoginLinkResult,
  type FenbeitongWalletInvoice,
} from '@ai-reimbursement/fenbeitong-sdk';
import {
  buildMockSamplePdfBuffer,
  InvoiceRecognitionPipeline,
  MOCK_INVOICE_SAMPLES,
  validateInvoiceRecord,
} from '@ai-reimbursement/invoice-engine';
import {
  AppError,
  DEFAULT_POLICY_VERSION,
  DEFAULT_SCHEMA_VERSION,
  extractCategorySector,
  filterCategoriesByLegalEntityProfile,
  isAppError,
  isValidMoney,
  maskString,
  normalizeMoney,
  redactSensitiveData,
  resolveLegalEntitySectorProfile,
  sumMoney,
  type ActorContext,
  type AdminQualityReport,
  type AiAnalysisReport,
  type AnalysisRunRecord,
  type AnalysisSuggestedPatch,
  type ApiCallLogRecord,
  type ClassificationFeedback,
  type ClassificationRecommendation,
  type ConfirmationPreview,
  type DuplicateCheckResult,
  type EmployeeProfile,
  type Environment,
  type EvidenceScoringResult,
  type ExpenseItem,
  type Invoice,
  type InvoiceFileRecord,
  type PolicyCitation,
  type ReimbursementDraft,
  type ReimbursementEventGroup,
  type ReimbursementTaskRecord,
  type TaskStepRecord,
  type UnifiedReviewResponse,
  type ValidationIssue,
  type ValidationResult,
} from '@ai-reimbursement/shared';
import {
  inspectUploadedFile,
  type FileInspectionLimits,
  type FileStorage,
} from '@ai-reimbursement/storage';
import type { TaskQueue } from '@ai-reimbursement/task-queue';
import {
  buildConfirmationSummary,
  generateConfirmationCredentials,
} from './confirmation.js';
import {
  buildEventGroupCandidates,
  buildUnifiedReview,
  scoreExpenseItemCandidates,
  validateAndNormalizeUserEvents,
} from './orchestration/index.js';

export interface ReimbursementServiceOptions {
  environment: Environment;
  enableProductionWrites: boolean;
  fileLimits: FileInspectionLimits;
  maxFilesPerTask: number;
  confirmationTtlMs?: number;
  /** 可选：对外公网 HTTPS 基础域名，配置后为分贝通 ocr_sync 签发一次性短时原件 URL (source_type=1) */
  publicFileBaseUrl?: string;
  /** M1.5.3 功能开关：是否启用反馈候选学习（关闭后仅记录反馈，不生成 L2 候选） */
  memoryLearning?: boolean;
  /** M1.5.3：生成 L2 个人偏好候选的重复确认次数阈值（默认 3） */
  memoryCandidateThreshold?: number;
}

export interface TaskDetailResponse {
  task: ReimbursementTaskRecord;
  draft: ReimbursementDraft;
  files: InvoiceFileRecord[];
  invoices: Invoice[];
  steps: TaskStepRecord[];
  validation: ValidationResult;
  recommendations: ClassificationRecommendation[];
  dialogueHistory: DialogueMessage[];
  aiAnalysis: AiAnalysisReport | null;
}

export interface DialogueMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  extractedFields?: Record<string, unknown>;
  engine?: 'llm' | 'rule_fallback';
  model?: string | null;
  createdAt: string;
}

export interface PatchDraftInput {
  expectedRevision: number;
  purpose?: string;
  legalEntityId?: string;
  items?: Array<{
    id: string;
    invoiceIds: string[];
    categoryId?: string | null;
    purpose?: string;
    amount?: string | null;
    currency?: string;
    fields?: Record<string, unknown>;
    categoryChangeReason?: string;
  }>;
  invoices?: Array<{
    invoiceId: string;
    invoiceType?: string | null;
    invoiceNumber?: string | null;
    invoiceCode?: string | null;
    invoiceDate?: string | null;
    buyerName?: string | null;
    buyerTaxNumber?: string | null;
    sellerName?: string | null;
    sellerTaxNumber?: string | null;
    goodsName?: string | null;
    amount?: string | null;
    taxAmount?: string | null;
    totalAmount?: string | null;
    currency?: string;
  }>;
}

export const LAB_OPERATIONS: Record<
  string,
  { label: string; isWrite: boolean; description: string }
> = {
  capabilities: {
    label: '查询能力报告',
    isWrite: false,
    description: '获取当前环境适配器能力矩阵与验证状态',
  },
  auth: {
    label: '鉴权 / 获取 Token',
    isWrite: false,
    description: 'Mock 返回模拟 Token；真实模式调用 POST /openapi/auth/getToken',
  },
  getEmployee: {
    label: '查询员工信息',
    isWrite: false,
    description: '查询当前测试员工与法人信息',
  },
  listCategories: {
    label: '查询费用类别',
    isWrite: false,
    description: '查询当前环境可用费用类别列表',
  },
  getFormSchema: {
    label: '查询动态表单模板',
    isWrite: false,
    description: '查询费用类别或报销单的动态表单字段',
  },
  uploadAttachment: {
    label: '上传附件/发票（写）',
    isWrite: true,
    description: 'Mock 模拟上传；真实模式调用发票同步 OCR 导入票夹（需人工确认）',
  },
  createExpense: {
    label: '创建费用单（写）',
    isWrite: true,
    description: 'Mock 模拟创建费用；真实模式调用 custom_cost/v1/create（需人工确认）',
  },
  createReimbursement: {
    label: '创建报销单（写）',
    isWrite: true,
    description: 'Mock 模拟创建报销单；真实模式调用 reimbursement/v1/create（需审批流授权）',
  },
  submitReimbursement: {
    label: '提交审批（写）',
    isWrite: true,
    description: 'Mock 模拟提交审批；真实模式已合并至创建报销单步骤',
  },
  queryOperation: {
    label: '查询外部状态/核对',
    isWrite: false,
    description: '按 operationKey 或外部对象 ID 核对执行与审批状态',
  },
};

export class ReimbursementService {
  private readonly recommendationsCache = new Map<string, ClassificationRecommendation[]>();
  private readonly dialogueCache = new Map<string, DialogueMessage[]>();
  private readonly aiAnalysisCache = new Map<string, AiAnalysisReport>();
  private readonly ephemeralFileTokens = new Map<
    string,
    {
      storageKey: string;
      fileName: string;
      mimeType: string;
      expiresAtMs: number;
      remainingUses: number;
    }
  >();
  private aiAnalyzer: AiReimbursementAnalyzer;
  private memoryService?: AgentMemoryService;

  constructor(
    private readonly repo: ReimbursementRepository,
    private readonly storage: FileStorage,
    private readonly invoicePipeline: InvoiceRecognitionPipeline,
    private classifier: ExpenseClassifier,
    private readonly adapter: FenbeitongAdapter,
    private readonly queue: TaskQueue,
    private readonly options: ReimbursementServiceOptions,
    aiAnalyzer?: AiReimbursementAnalyzer,
    memoryService?: AgentMemoryService
  ) {
    this.aiAnalyzer =
      aiAnalyzer ?? new AiReimbursementAnalyzer({ provider: 'disabled' }, classifier);
    this.memoryService = memoryService;
  }

  setMemoryService(memoryService: AgentMemoryService): void {
    this.memoryService = memoryService;
  }

  updateModelClients(classifier: ExpenseClassifier, analyzer: AiReimbursementAnalyzer): void {
    this.classifier = classifier;
    this.aiAnalyzer = analyzer;
  }

  getEnvironment(): Environment {
    return this.options.environment;
  }

  getAdapter(): FenbeitongAdapter {
    return this.adapter;
  }

  getProviderHealth() {
    return {
      environment: this.options.environment,
      isMock: this.options.environment === 'mock',
      productionWritesEnabled: this.options.enableProductionWrites,
      publicFileUrlConfigured: Boolean(this.options.publicFileBaseUrl?.trim()),
      ocr: this.invoicePipeline.getProviderStatus(),
      llm: this.classifier.getProviderStatus(),
      aiAnalyzer: this.aiAnalyzer.getStatus(),
      queue: this.queue.getStats(),
    };
  }

  /**
   * 为分贝通 ocr_sync (source_type=1) 签发一次性短时公开下载链接（默认 5 分钟过期、最多下载 15 次即销毁，
   * 兼容分贝通 OCR 识别 + 国税验真 + 票夹归档连续多次 GET 拉取）。
   * 仅当服务端显式配置了 PUBLIC_FILE_BASE_URL 时返回，绝不暴露其他任何本地路径或非授权文件。
   */
  issueEphemeralFileUrl(file: InvoiceFileRecord, ttlMs = 300_000): string | null {
    return this.issueEphemeralStorageUrl(
      {
        storageKey: file.storageKey,
        originalName: file.originalName,
        mimeType: file.detectedMimeType || 'application/octet-stream',
      },
      ttlMs,
      'invoice'
    );
  }

  /**
   * 为本地隔离存储中的任意已校验附件（发票原件或佐证材料）签发一次性短时公网下载链接。
   */
  issueEphemeralStorageUrl(
    file: { storageKey: string; originalName: string; mimeType: string },
    ttlMs = 300_000,
    prefix: 'invoice' | 'attachment' = 'attachment'
  ): string | null {
    const base = this.options.publicFileBaseUrl?.trim().replace(/\/+$/, '');
    if (!base) return null;

    // 顺手清理过期 token
    const now = Date.now();
    for (const [k, v] of this.ephemeralFileTokens.entries()) {
      if (v.expiresAtMs <= now || v.remainingUses <= 0) {
        this.ephemeralFileTokens.delete(k);
      }
    }

    const token = randomBytes(32).toString('hex');
    const extMatch = /\.([a-z0-9]{2,5})$/i.exec(file.originalName);
    const safeSuffixName = extMatch ? `${prefix}.${extMatch[1]!.toLowerCase()}` : `${prefix}.pdf`;
    this.ephemeralFileTokens.set(token, {
      storageKey: file.storageKey,
      fileName: file.originalName,
      mimeType: file.mimeType || 'application/octet-stream',
      expiresAtMs: now + ttlMs,
      remainingUses: 15,
    });
    return `${base}/api/public/temp-files/${token}/${safeSuffixName}`;
  }

  /**
   * 面向前端四步引导工作流：拉取分贝通指定费用类别的真实必填字段、自定义归属档案下拉选项，
   * 并在提供 taskId 时同步检测员工分贝通票夹的真实匹配状态。
   */
  async getFenbeitongExpenseTemplate(
    actor: ActorContext,
    params: { categoryId: string; taskId?: string; itemId?: string }
  ): Promise<{
    template: FenbeitongExpenseTemplateInfo;
    walletMatches: Array<{
      invoiceId: string;
      invoiceNumberMasked: string;
      matched: boolean;
      fbInvId: string | null;
      amount: string | null;
    }>;
  }> {
    const employee = this.resolveEmployeeOrThrow(actor);
    const categories = this.repo.listCategories(this.options.environment);
    const cat = categories.find((c) => c.id === params.categoryId);
    if (!cat) {
      throw new AppError('NOT_FOUND', `费用类别不存在: ${params.categoryId}`);
    }

    let taskInvoices: Invoice[] = [];
    let taskPurpose = '';
    if (params.taskId) {
      this.assertTaskAccess(actor, params.taskId);
      const allInvoices = this.repo.listInvoicesByTask(params.taskId);
      const draft = this.repo.getDraftByTaskId(params.taskId);
      const targetItem = params.itemId
        ? draft?.items.find((it) => it.id === params.itemId)
        : undefined;
      if (targetItem) {
        const idSet = new Set(targetItem.invoiceIds);
        taskInvoices = allInvoices.filter((inv) => idSet.has(inv.id));
        taskPurpose = targetItem.purpose || draft?.purpose || '';
      } else {
        taskInvoices = allInvoices;
        taskPurpose = draft?.purpose ?? '';
      }
    }

    if (!(this.adapter instanceof RealFenbeitongAdapter)) {
      return {
        template: {
          categoryId: cat.id,
          categoryCode: cat.code,
          categoryName: cat.name,
          categoryGroup: cat.description || 'MOCK 费用类',
          attachmentControlId: 'FYFJ__c',
          attachmentControlName: '费用附件',
          invoiceRequired: true,
          costAttributionRequired: true,
          businessControls: [
            { id: 'expense_category_desc', name: '费用描述', title: '费用描述', required: true },
            { id: 'pay_type', name: '支付方式', title: '支付方式', required: true },
            { id: 'invoice_info', name: '发票', title: '发票', required: true },
            { id: 'foreign_total_amount', name: '交易总额', title: '交易总额', required: true },
            { id: 'cost_attribution_group_info', name: '费用归属', title: '费用归属', required: true },
          ],
          extraControls: [],
          customAttributions: [
            {
              archiveId: 'MOCK-ARC-SUBJ',
              archiveName: '模拟费用科目',
              required: true,
              recommendedProjectId: 'MOCK-PRJ-TRAVEL',
              recommendedProjectName: '管理费用_差旅费',
              options: [
                { id: 'MOCK-PRJ-TRAVEL', code: '6602.014', name: '管理费用_差旅费' },
                { id: 'MOCK-PRJ-OFFICE', code: '6602.010', name: '管理费用_办公费' },
              ],
            },
            {
              archiveId: 'MOCK-ARC-DEPT',
              archiveName: '模拟费用承担部门',
              required: true,
              recommendedProjectId: 'MOCK-DEPT-HQ',
              recommendedProjectName: '集团职能',
              options: [
                { id: 'MOCK-DEPT-HQ', name: '集团职能' },
                { id: 'MOCK-DEPT-FIN', name: '财务部' },
              ],
            },
          ],
          departmentPath: employee.departmentName,
          isMock: true,
        },
        walletMatches: taskInvoices.map((inv) => ({
          invoiceId: inv.id,
          invoiceNumberMasked: inv.invoiceNumber ? maskString(inv.invoiceNumber) : '未识别',
          matched: true,
          fbInvId: `MOCK-FID-${inv.id.slice(-6)}`,
          amount: inv.totalAmount,
        })),
      };
    }

    const realAdapter = this.adapter;
    const shouldFetchWallet =
      taskInvoices.length > 0 && Boolean(cat.code && !/^[0-9a-f]{24}$/i.test(cat.code));

    // 并行拉取分贝通费用模板与员工票夹可用发票，避免两次外网调用串行叠加耗时
    const [template, walletList] = await Promise.all([
      realAdapter.getExpenseTemplateDetail({
        categoryId: cat.id,
        categoryCode: cat.code,
        categoryName: cat.name,
        categoryGroup: cat.description || '',
        departmentId: employee.departmentId,
        departmentName: employee.departmentName,
        purpose: taskPurpose,
      }),
      shouldFetchWallet
        ? realAdapter
            .listAvailableWalletInvoices({
              thirdEmployeeId: employee.employeeId,
              costCategoryCode: cat.code,
              businessType: 1,
            })
            .catch(() => [] as FenbeitongWalletInvoice[])
        : Promise.resolve([] as FenbeitongWalletInvoice[]),
    ]);

    const walletMatches: Array<{
      invoiceId: string;
      invoiceNumberMasked: string;
      matched: boolean;
      fbInvId: string | null;
      amount: string | null;
    }> = [];

    if (taskInvoices.length > 0) {
      for (const inv of taskInvoices) {
        const invNo = inv.invoiceNumber?.trim();
        const invAmt = inv.totalAmount ? Number(inv.totalAmount) : NaN;
        const invDate = inv.invoiceDate?.trim();
        const hit =
          (invNo && walletList.find((w) => w.invoiceNumber?.trim() === invNo)) ||
          (Number.isFinite(invAmt) &&
            invAmt > 0 &&
            invDate &&
            walletList.find(
              (w) =>
                w.issuedDate?.slice(0, 10) === invDate &&
                w.totalAmount !== null &&
                Math.abs(w.totalAmount - invAmt) < 0.005
            )) ||
          null;
        walletMatches.push({
          invoiceId: inv.id,
          invoiceNumberMasked: invNo ? maskString(invNo) : '未识别',
          matched: Boolean(hit),
          fbInvId: hit?.fbInvId ?? null,
          amount: inv.totalAmount,
        });
      }
    }

    return { template, walletMatches };
  }

  /**
   * 上传报销佐证附件（如打车行程单、加油里程照片、三方协议、请购单等）。
   * 不会将其当成“无金额发票”阻断识别；提交分贝通时自动挂入费用单附件控件（如 FYFJ__c）。
   */
  uploadSupportingFile(
    actor: ActorContext,
    taskId: string,
    input: {
      originalName: string;
      mimeType: string;
      buffer: Buffer;
      itemId?: string;
      label?: string;
    }
  ): {
    supportingFile: {
      id: string;
      originalName: string;
      detectedMimeType: string;
      sizeBytes: number;
      storageKey: string;
      label: string;
      uploadedAt: string;
    };
    detail: TaskDetailResponse;
  } {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);
    const draft = this.repo.getDraftByTaskId(taskId)!;
    if (draft.items.length === 0) {
      throw new AppError('VALIDATION_ERROR', '请先上传并识别发票后再补充佐证附件');
    }

    const inspection = inspectUploadedFile(
      input.buffer,
      input.originalName,
      input.mimeType,
      this.options.fileLimits
    );
    if (inspection.status !== 'VALID') {
      throw new AppError(
        'VALIDATION_ERROR',
        inspection.errorMessage ?? '佐证附件格式不受支持或未通过安全检查'
      );
    }

    const storageKey = this.storage.saveOriginal(input.buffer, inspection.extension);

    const targetItem =
      (input.itemId ? draft.items.find((it) => it.id === input.itemId) : null) ??
      draft.items[0]!;
    const existingList = Array.isArray(targetItem.fields.supportingFiles)
      ? (targetItem.fields.supportingFiles as Array<Record<string, unknown>>)
      : [];
    if (existingList.length >= 10) {
      throw new AppError('VALIDATION_ERROR', '单笔费用最多上传 10 份佐证附件（分贝通限制）');
    }

    const now = new Date().toISOString();
    const supportingFile = {
      id: `SUP-${randomUUID().slice(0, 10).toUpperCase()}`,
      originalName: inspection.safeOriginalName,
      detectedMimeType: inspection.detectedMimeType,
      sizeBytes: inspection.sizeBytes,
      storageKey,
      label: input.label?.trim() || '佐证材料',
      uploadedAt: now,
    };

    const nextItems = draft.items.map((it) =>
      it.id === targetItem.id
        ? {
            ...it,
            fields: {
              ...it.fields,
              supportingFiles: [...existingList, supportingFile],
            },
          }
        : it
    );

    const detail = this.patchDraft(actor, taskId, {
      expectedRevision: draft.revision,
      items: nextItems.map((it) => ({
        id: it.id,
        invoiceIds: it.invoiceIds,
        categoryId: it.categoryId,
        purpose: it.purpose,
        amount: it.amount,
        currency: it.currency,
        fields: it.fields,
      })),
    });

    return { supportingFile, detail };
  }

  removeSupportingFile(
    actor: ActorContext,
    taskId: string,
    supportingFileId: string
  ): TaskDetailResponse {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);
    const draft = this.repo.getDraftByTaskId(taskId)!;

    let removed = false;
    const nextItems = draft.items.map((it) => {
      const list = Array.isArray(it.fields.supportingFiles)
        ? (it.fields.supportingFiles as Array<Record<string, unknown>>)
        : [];
      const filtered = list.filter((f) => String(f.id ?? '') !== supportingFileId);
      if (filtered.length !== list.length) {
        removed = true;
        return {
          ...it,
          fields: {
            ...it.fields,
            supportingFiles: filtered,
          },
        };
      }
      return it;
    });

    if (!removed) {
      throw new AppError('NOT_FOUND', `未找到佐证附件: ${supportingFileId}`);
    }

    return this.patchDraft(actor, taskId, {
      expectedRevision: draft.revision,
      items: nextItems.map((it) => ({
        id: it.id,
        invoiceIds: it.invoiceIds,
        categoryId: it.categoryId,
        purpose: it.purpose,
        amount: it.amount,
        currency: it.currency,
        fields: it.fields,
      })),
    });
  }

  readSupportingFileBuffer(
    actor: ActorContext,
    taskId: string,
    supportingFileId: string
  ): { fileName: string; mimeType: string; buffer: Buffer } {
    this.assertTaskAccess(actor, taskId);
    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) throw new AppError('NOT_FOUND', '任务草稿不存在');

    for (const it of draft.items) {
      const list = Array.isArray(it.fields.supportingFiles)
        ? (it.fields.supportingFiles as Array<Record<string, unknown>>)
        : [];
      const hit = list.find((f) => String(f.id ?? '') === supportingFileId);
      if (hit && typeof hit.storageKey === 'string') {
        return {
          fileName: String(hit.originalName ?? 'attachment'),
          mimeType: String(hit.detectedMimeType ?? 'application/octet-stream'),
          buffer: this.storage.readFile(hit.storageKey),
        };
      }
    }
    throw new AppError('NOT_FOUND', `佐证附件不存在: ${supportingFileId}`);
  }

  /**
   * 消费一次性短时下载令牌并返回原件字节流（供分贝通服务端拉取发票原件）。
   */
  consumeEphemeralFile(token: string): {
    fileName: string;
    mimeType: string;
    buffer: Buffer;
  } {
    if (!/^[0-9a-f]{64}$/i.test(token)) {
      throw new AppError('NOT_FOUND', '临时文件链接无效或已过期');
    }
    const entry = this.ephemeralFileTokens.get(token);
    if (!entry || entry.expiresAtMs <= Date.now() || entry.remainingUses <= 0) {
      this.ephemeralFileTokens.delete(token);
      throw new AppError('NOT_FOUND', '临时文件链接已过期或已被消费销毁');
    }
    entry.remainingUses -= 1;
    if (entry.remainingUses <= 0) {
      this.ephemeralFileTokens.delete(token);
    }
    const buffer = this.storage.readFile(entry.storageKey);
    return {
      fileName: entry.fileName,
      mimeType: entry.mimeType,
      buffer,
    };
  }

  async getCapabilities(actor: ActorContext) {
    return this.adapter.getCapabilities(actor);
  }

  resolveEmployeeOrThrow(actor: ActorContext): EmployeeProfile {
    const existing = this.repo.getEmployee(
      actor.environment,
      actor.tenantId,
      actor.employeeId
    );
    if (existing) return existing;

    if (actor.environment === 'mock') {
      throw new AppError('FORBIDDEN_ERROR', `未授权或不存在的测试员工身份: ${actor.employeeId}`);
    }

    throw new AppError(
      'FORBIDDEN_ERROR',
      '当前员工尚未在系统建立有效映射或已停用，禁止回退默认身份，请联系管理员完成员工同步或重新绑定钉钉'
    );
  }

  /**
   * 按手机号、工号或员工 ID 只读检索分贝通真实员工（核查 third_id 绑定状态并同步为可选本地身份）。
   */
  async lookupAndSyncEmployee(
    actor: ActorContext,
    query: { phone?: string; code?: string; employeeId?: string }
  ): Promise<{
    lookup: FenbeitongEmployeeLookupResult;
    syncedEmployeeId: string | null;
  }> {
    if (!(this.adapter instanceof RealFenbeitongAdapter)) {
      const mockEmp = this.resolveEmployeeOrThrow(actor);
      return {
        lookup: {
          found: true,
          fenbeitongEmployeeId: mockEmp.employeeId,
          thirdEmployeeId: mockEmp.employeeId,
          name: mockEmp.name,
          phoneMasked: '138****0000',
          departmentId: mockEmp.departmentId,
          thirdDepartmentId: mockEmp.departmentId,
          legalEntityId: mockEmp.legalEntityId,
          legalEntityName: mockEmp.legalEntityName,
          canPushExpense: true,
          blockReason: null,
        },
        syncedEmployeeId: mockEmp.employeeId,
      };
    }

    const realAdapter = this.adapter;
    const lookup = await this.invokeAdapterLogged(
      null,
      'lookupEmployeeDetail',
      'POST',
      `fenbeitong:${this.options.environment}:/openapi/org/employee/v1/detail`,
      {
        hasPhone: Boolean(query.phone),
        hasCode: Boolean(query.code),
        hasEmployeeId: Boolean(query.employeeId),
      },
      async () => (await realAdapter.lookupEmployeeDetail(query)).lookup
    );

    if (!lookup.found || !lookup.name) {
      return { lookup, syncedEmployeeId: null };
    }

    const syncedEmployeeId =
      lookup.thirdEmployeeId || lookup.fenbeitongEmployeeId || lookup.name;
    // 若找到真实法人，优先匹配本地已同步法人名；部门名优先复用已同步员工中的真实中文部门名
    const syncedOrgs = this.repo.listOrganizations(
      this.options.environment,
      actor.tenantId
    );
    const matchedOrg = syncedOrgs.find(
      (o) =>
        (lookup.legalEntityName && o.legalEntityName === lookup.legalEntityName) ||
        (lookup.legalEntityId && o.legalEntityId === lookup.legalEntityId)
    );
    const existingEmps = this.repo.listEmployees(this.options.environment, actor.tenantId);
    const matchedDeptName = existingEmps.find(
      (e) => lookup.departmentId && e.departmentId === lookup.departmentId && e.departmentName
    )?.departmentName;

    this.repo.upsertEmployees(this.options.environment, [
      {
        employeeId: syncedEmployeeId,
        tenantId: actor.tenantId,
        name: lookup.name,
        departmentId: lookup.departmentId || 'DEFAULT_DEPT',
        departmentName: matchedDeptName || lookup.legalEntityName || '已校验真实员工',
        organizationId: lookup.thirdDepartmentId || lookup.departmentId || 'ORG-FBT',
        legalEntityId: matchedOrg?.legalEntityId || lookup.legalEntityId || '',
        legalEntityName: matchedOrg?.legalEntityName || lookup.legalEntityName || '',
        allowedCategoryIds: ['*'],
        isMock: false,
      },
    ]);

    return { lookup, syncedEmployeeId };
  }

  /**
   * 生成分贝通官方免登跳转链接（依据官方文档 id=8），方便员工推送待报销费用单后直达分贝通自选审批人提交。
   * 审计日志严格不记录明文 JWT token。
   */
  async generateFenbeitongLoginLink(
    actor: ActorContext,
    override?: { phone?: string; thirdUserId?: string; userCode?: string }
  ): Promise<FenbeitongLoginLinkResult> {
    if (!(this.adapter instanceof RealFenbeitongAdapter)) {
      return {
        pcUrl: 'https://webapp.fenbeitong.com/#mock-preview-only',
        h5Url: 'https://webapp.fenbeitong.com/#mock-preview-only',
        expiresInDays: 0,
        isMock: true,
        note: '当前为 MOCK 模式，不生成真实免登 Token；切换真实环境后可一键免登直达分贝通选审批人提交。',
      };
    }

    const realAdapter = this.adapter;
    let phone = override?.phone?.trim();
    let thirdUserId = override?.thirdUserId?.trim();
    let userCode = override?.userCode?.trim();

    if (!phone && !thirdUserId && !userCode) {
      // 尝试用当前员工 ID 自动只读查询其真实手机号或三方 ID
      try {
        const detail = await realAdapter.lookupEmployeeDetail({
          thirdEmployeeId: actor.employeeId,
        });
        if (detail.lookup.found) {
          phone = detail.rawPhone;
          thirdUserId = detail.lookup.thirdEmployeeId ?? undefined;
          userCode = detail.rawCode;
        } else {
          const byId = await realAdapter.lookupEmployeeDetail({
            employeeId: actor.employeeId,
          });
          phone = byId.rawPhone;
          thirdUserId = byId.lookup.thirdEmployeeId ?? undefined;
          userCode = byId.rawCode;
        }
      } catch {
        // 兜底把 actor.employeeId 作为 third_user_id 尝试
        thirdUserId = actor.employeeId;
      }
    }

    const started = Date.now();
    const traceId = `SSO-${randomUUID().slice(0, 10)}`;
    try {
      const link = await realAdapter.createLoginJumpUrl({
        phone,
        thirdUserId,
        userCode,
      });
      // 安全：绝不在 api_call_log 中记录带明文 token 的 URL
      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId: null,
        environment: this.options.environment,
        operation: 'fenbeitong:loginDispense',
        method: 'POST',
        target: `fenbeitong:${this.options.environment}:/openapi/auth/web/v1/dispense`,
        durationMs: Date.now() - started,
        success: true,
        errorCode: null,
        errorMessage: null,
        requestSummary: {
          employeeId: actor.employeeId,
          usedPhone: Boolean(phone),
          usedThirdUserId: Boolean(thirdUserId),
          usedUserCode: Boolean(userCode),
        },
        responseSummary: {
          issued: true,
          expiresInDays: link.expiresInDays,
          token: '[REDACTED]',
        },
        isMock: false,
        createdAt: new Date().toISOString(),
      });
      return link;
    } catch (err) {
      const appErr = isAppError(err)
        ? err
        : new AppError('AUTH_ERROR', err instanceof Error ? err.message : '生成免登链接失败');
      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId: null,
        environment: this.options.environment,
        operation: 'fenbeitong:loginDispense',
        method: 'POST',
        target: `fenbeitong:${this.options.environment}:/openapi/auth/web/v1/dispense`,
        durationMs: Date.now() - started,
        success: false,
        errorCode: appErr.code,
        errorMessage: appErr.message,
        requestSummary: { employeeId: actor.employeeId },
        responseSummary: appErr.toJSON(),
        isMock: false,
        createdAt: new Date().toISOString(),
      });
      throw err;
    }
  }

  /**
   * 撤销/删除已推送到分贝通的「待报销费用单」（依据官方文档 id=144，便于试单后清理）。
   */
  async deleteExternalExpensesForTask(
    actor: ActorContext,
    taskId: string
  ): Promise<{ deletedCount: number; task: ReimbursementTaskRecord }> {
    const task = this.assertTaskAccess(actor, taskId);
    if (!(this.adapter instanceof RealFenbeitongAdapter)) {
      this.repo.updateTaskStatus(taskId, 'CANCELLED', {
        approvalStatus: 'NOT_SUBMITTED',
      });
      return { deletedCount: 0, task: this.repo.getTask(taskId)! };
    }

    const steps = this.repo.listTaskSteps(taskId);
    const expenseThirdIds = steps
      .filter(
        (s) =>
          s.stepType === 'CREATE_EXPENSE' &&
          (s.status === 'SUCCEEDED' || s.status === 'RECONCILED') &&
          s.externalObjectId
      )
      .map((s) => s.externalObjectId!);

    if (expenseThirdIds.length === 0) {
      throw new AppError('VALIDATION_ERROR', '该任务暂无已创建成功的分贝通待报销费用单可删除');
    }

    const realAdapter = this.adapter;
    const res = await this.invokeAdapterLogged(
      taskId,
      'DELETE_EXPENSE',
      'POST',
      `fenbeitong:${this.options.environment}:/openapi/reimbursement/custom_cost/v1/delete`,
      { thirdProposerId: task.employeeId, count: expenseThirdIds.length },
      () => realAdapter.deleteExpense(task.employeeId, expenseThirdIds)
    );

    const updatedTask = this.repo.updateTaskStatus(taskId, 'CANCELLED', {
      approvalStatus: 'NOT_SUBMITTED',
    });
    return { deletedCount: res.deletedCount, task: updatedTask };
  }

  /**
   * 严格只读：从分贝通开放平台同步真实的法人实体、费用类别与员工列表到本地 SQLite。
   * 绝不发起任何写入类接口调用，生产模式下（ENABLE_PRODUCTION_WRITES=false）也可安全执行。
   */
  async syncMetadataFromFenbeitong(actor: ActorContext): Promise<{
    environment: Environment;
    legalEntitiesCount: number;
    categoriesCount: number;
    employeesCount: number;
    formsCount: number;
    warnings: string[];
  }> {
    if (!(this.adapter instanceof RealFenbeitongAdapter)) {
      throw new AppError(
        'VALIDATION_ERROR',
        '当前为 MOCK 模拟模式，无需从真实分贝通同步；请先在 .env 配置真实环境与凭证。'
      );
    }

    const realAdapter = this.adapter;
    const warnings: string[] = [];
    let legalEntitiesCount = 0;
    let categoriesCount = 0;
    let employeesCount = 0;
    let formsCount = 0;

    // 1. 只读同步法人实体列表 (POST /openapi/org/entity/v1/list)
    try {
      const entities = await this.invokeAdapterLogged(
        null,
        'sync:listLegalEntities',
        'POST',
        `fenbeitong:${this.options.environment}:/openapi/org/entity/v1/list`,
        { page_index: 1, page_size: 100 },
        () => realAdapter.listLegalEntities()
      );
      if (entities.length > 0) {
        this.repo.upsertOrganizations(
          entities.map((e) => ({
            id: `ORG-${this.options.environment}-${e.legalEntityId}`,
            tenantId: actor.tenantId,
            environment: this.options.environment,
            organizationId: e.legalEntityId,
            organizationName: e.legalEntityName,
            legalEntityId: e.legalEntityId,
            legalEntityName: e.legalEntityName,
            taxNumber: e.taxNumber,
            isMock: false,
          }))
        );
        legalEntitiesCount = entities.length;
      }
    } catch (err) {
      warnings.push(
        `法人实体同步失败：${err instanceof Error ? err.message : '未知错误'}`
      );
    }

    // 2. 只读同步费用类别列表 (POST /openapi/budget/cost_category/v1/detail)
    try {
      const categories = await this.invokeAdapterLogged(
        null,
        'sync:listCategories',
        'POST',
        `fenbeitong:${this.options.environment}:/openapi/budget/cost_category/v1/detail`,
        {},
        () => realAdapter.listCategories(actor)
      );
      if (categories.length > 0) {
        this.repo.upsertCategories(categories);
        categoriesCount = categories.length;

        // 若当前环境尚未配置分类规则，根据同步回来的真实中文类别名生成基础规则
        const existingRules = this.repo.listClassificationRules(this.options.environment);
        if (existingRules.length === 0) {
          const now = new Date().toISOString();
          const templates: Array<{
            nameMatch: RegExp;
            keywords: string[];
            goodsPatterns: string[];
            disambiguate: boolean;
            question: string | null;
          }> = [
            {
              nameMatch: /市内交通|交通|打车|出行/,
              keywords: ['打车', '网约车', '滴滴', '出租车', '交通', '用车', '地铁'],
              goodsPatterns: ['交通运输', '客运', '运输服务', '旅客运输', '出租车', '网约车'],
              disambiguate: false,
              question: null,
            },
            {
              nameMatch: /住宿|酒店|差旅住宿/,
              keywords: ['住宿', '酒店', '宾馆', '出差住宿'],
              goodsPatterns: ['住宿', '房费', '酒店'],
              disambiguate: false,
              question: null,
            },
            {
              nameMatch: /招待|业务招待|客户/,
              keywords: ['招待', '客户', '宴请', '合作方'],
              goodsPatterns: ['餐饮', '餐费', '酒水'],
              disambiguate: true,
              question: '检测到餐饮发票，请说明具体业务场景（出差餐费、业务招待还是团建）？',
            },
            {
              nameMatch: /差旅餐|出差餐|餐费|餐饮/,
              keywords: ['出差', '差旅', '工作餐', '异地'],
              goodsPatterns: ['餐饮', '餐费', '饮食'],
              disambiguate: true,
              question: '检测到餐饮发票，请说明具体业务场景（出差餐费、业务招待还是团建）？',
            },
            {
              nameMatch: /办公|文具|耗材/,
              keywords: ['办公', '文具', '耗材', '打印'],
              goodsPatterns: ['办公用品', '纸制品', '文具'],
              disambiguate: false,
              question: null,
            },
          ];

          categories.forEach((cat, idx) => {
            const matched = templates.find((t) => t.nameMatch.test(cat.name));
            if (matched) {
              this.repo.upsertClassificationRule({
                id: `RULE-${this.options.environment.toUpperCase()}-${idx + 1}`,
                environment: this.options.environment,
                categoryId: cat.id,
                keywords: matched.keywords,
                goodsPatterns: matched.goodsPatterns,
                priority: 10 + idx,
                requiresPurposeDisambiguation: matched.disambiguate,
                disambiguationQuestion: matched.question,
                enabled: true,
                version: 'SYNCED-OPENAPI',
                updatedAt: now,
              });
            }
          });
        }
      }
    } catch (err) {
      warnings.push(
        `费用类别同步失败：${err instanceof Error ? err.message : '未知错误'}`
      );
    }

    // 3. 只读同步员工列表 (POST /openapi/org/employee/v1/list)
    try {
      const employees = await this.invokeAdapterLogged(
        null,
        'sync:listEmployees',
        'POST',
        `fenbeitong:${this.options.environment}:/openapi/org/employee/v1/list`,
        { page_index: 1, page_size: 100 },
        () => realAdapter.listEmployees(actor.tenantId)
      );
      if (employees.length > 0) {
        this.repo.upsertEmployees(this.options.environment, employees);
        employeesCount = employees.length;
      }
    } catch (err) {
      warnings.push(
        `员工列表同步失败：${err instanceof Error ? err.message : '未知错误'}`
      );
    }

    // 4. 只读查询报销单模板列表 (POST /openapi/common/custom_form/v1/form_list form_type=9)
    try {
      const forms = await this.invokeAdapterLogged(
        null,
        'sync:listReimbursementForms',
        'POST',
        `fenbeitong:${this.options.environment}:/openapi/common/custom_form/v1/form_list`,
        { form_type: 9 },
        () => realAdapter.getFormSchema(actor)
      );
      formsCount = forms.length;
    } catch (err) {
      warnings.push(
        `报销单模板查询失败：${err instanceof Error ? err.message : '未知错误'}`
      );
    }

    return {
      environment: this.options.environment,
      legalEntitiesCount,
      categoriesCount,
      employeesCount,
      formsCount,
      warnings,
    };
  }

  createTask(actor: ActorContext, purpose = ''): TaskDetailResponse {
    const employee = this.resolveEmployeeOrThrow(actor);
    const now = new Date().toISOString();
    const taskId = `TSK-${randomUUID().slice(0, 12).toUpperCase()}`;
    const draftId = `DRF-${randomUUID().slice(0, 12).toUpperCase()}`;

    const task: ReimbursementTaskRecord = {
      id: taskId,
      tenantId: actor.tenantId,
      employeeId: employee.employeeId,
      organizationId: employee.organizationId,
      legalEntityId: employee.legalEntityId,
      environment: this.options.environment,
      status: 'RECEIVED',
      approvalStatus: 'NOT_SUBMITTED',
      revision: 1,
      externalReimbursementId: null,
      externalApprovalInstanceId: null,
      lastErrorCode: null,
      lastErrorMessage: null,
      createdAt: now,
      updatedAt: now,
    };

    const draft: ReimbursementDraft = {
      id: draftId,
      taskId,
      revision: 1,
      actor: {
        ...actor,
        organizationId: employee.organizationId,
        legalEntityId: employee.legalEntityId,
        environment: this.options.environment,
      },
      purpose: purpose.trim(),
      items: [],
      totalAmount: '0.00',
      currency: 'CNY',
      schemaVersion: DEFAULT_SCHEMA_VERSION,
      policyVersion: DEFAULT_POLICY_VERSION,
      updatedAt: now,
    };

    this.repo.createTaskWithDraft(task, draft);
    return this.getTaskDetail(actor, taskId);
  }

  listTasks(actor: ActorContext): ReimbursementTaskRecord[] {
    return this.repo.listTasks({ ...actor, environment: this.options.environment });
  }

  /**
   * 删除当前员工的单个本地报销任务：
   * - 若已产生外部财务写入凭证（已提交、待核对或存在成功/已核对/未知外部步骤），则执行软归档隐藏（archived_at），
   *   完整保留 task、draft、task_step 核对凭证与个人票池使用记录，严禁物理销毁；
   * - 纯本地草稿任务执行本地文件清理与物理删除，并释放票池占用。
   */
  deleteTask(
    actor: ActorContext,
    taskId: string
  ): { deleted: boolean; archived: boolean; taskId: string } {
    const task = this.assertTaskAccess(actor, taskId);
    if (task.status === 'QUEUED' || task.status === 'EXECUTING') {
      throw new AppError('CONFLICT_ERROR', '该任务正在推送执行中，请稍后再删除');
    }

    const steps = this.repo.listTaskSteps(taskId);
    const hasExternalWriteEvidence =
      task.status === 'SUBMITTED' ||
      task.status === 'RECONCILIATION_REQUIRED' ||
      Boolean(task.externalReimbursementId) ||
      Boolean(task.externalApprovalInstanceId) ||
      steps.some(
        (s) =>
          s.status === 'SUCCEEDED' ||
          s.status === 'RECONCILED' ||
          s.status === 'UNKNOWN_RESULT'
      );

    if (hasExternalWriteEvidence) {
      const archived = this.repo.archiveTask(taskId);
      this.recommendationsCache.delete(taskId);
      this.dialogueCache.delete(taskId);
      this.aiAnalysisCache.delete(taskId);
      return { deleted: archived, archived: true, taskId };
    }

    // 纯本地草稿：清理本地磁盘原件与佐证附件并物理删除
    const files = this.repo.listInvoiceFilesByTask(taskId);
    for (const f of files) {
      this.storage.deleteFile?.(f.storageKey);
      if (f.derivedStorageKey) this.storage.deleteFile?.(f.derivedStorageKey);
    }
    const draft = this.repo.getDraftByTaskId(taskId);
    if (draft) {
      for (const item of draft.items) {
        const sfs = Array.isArray(item.fields.supportingFiles)
          ? (item.fields.supportingFiles as Array<{ storageKey?: string }>)
          : [];
        for (const sf of sfs) {
          if (sf.storageKey) this.storage.deleteFile?.(sf.storageKey);
        }
      }
    }

    const deleted = this.repo.deleteTask(taskId);
    this.recommendationsCache.delete(taskId);
    this.dialogueCache.delete(taskId);
    this.aiAnalysisCache.delete(taskId);
    return { deleted, archived: false, taskId };
  }

  /**
   * 清空当前员工在当前环境下的全部本地任务（跳过正在推送中的任务，不删除分贝通线上单据）。
   */
  clearAllTasks(actor: ActorContext): { deletedCount: number; skippedCount: number } {
    const tasks = this.listTasks(actor);
    let deletedCount = 0;
    let skippedCount = 0;
    for (const task of tasks) {
      if (task.status === 'QUEUED' || task.status === 'EXECUTING') {
        skippedCount += 1;
        continue;
      }
      const res = this.deleteTask(actor, task.id);
      if (res.deleted) deletedCount += 1;
    }
    return { deletedCount, skippedCount };
  }

  getTaskDetail(actor: ActorContext, taskId: string): TaskDetailResponse {
    const task = this.assertTaskAccess(actor, taskId);
    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) {
      throw new AppError('NOT_FOUND', `任务草稿不存在: ${taskId}`);
    }
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const rawInvoices = this.repo.listInvoicesByTask(taskId);
    const steps = this.repo.listTaskSteps(taskId);
    const validation = this.evaluateValidation(actor, task, draft, files, rawInvoices);

    const fileMap = new Map(files.map((f) => [f.id, f]));
    const categories = this.repo.listCategories(this.options.environment);
    const catNameMap = new Map(categories.map((c) => [c.id, c.name]));

    // 为每张发票实时挂接《凭证规范明细》条款依据与必附材料清单
    const invoices = rawInvoices.map((inv) => {
      const primaryFile = fileMap.get(inv.fileIds[0] ?? '');
      const linkedItem = draft.items.find((it) => it.invoiceIds.includes(inv.id));
      const hasMismatch = inv.issues.some(
        (i) => i.code === 'BUYER_TAX_MISMATCH' || i.code === 'BUYER_NAME_MISMATCH'
      );
      const matched = matchVoucherCitations({
        invoice: inv,
        fileMimeType: primaryFile?.detectedMimeType ?? null,
        categoryName: linkedItem?.categoryId
          ? catNameMap.get(linkedItem.categoryId) ?? null
          : null,
        purpose: linkedItem?.purpose || draft.purpose,
        hasLegalEntityMismatch: hasMismatch,
      });
      return {
        ...inv,
        policyCitations: matched.citations,
        requiredAttachments: matched.requiredAttachments,
      };
    });

    // 为每条分类推荐同步挂接规范依据与必附佐证清单
    const invMap = new Map(invoices.map((i) => [i.id, i]));
    const recommendations = (this.recommendationsCache.get(taskId) ?? []).map((rec) => {
      const item = draft.items.find((it) => it.id === rec.itemId);
      const firstInv = item ? invMap.get(item.invoiceIds[0] ?? '') : undefined;
      const catId = item?.categoryId ?? rec.recommendedCategoryId;
      const matched = matchVoucherCitations({
        invoice: firstInv,
        fileMimeType: firstInv ? fileMap.get(firstInv.fileIds[0] ?? '')?.detectedMimeType : null,
        categoryName: catId ? catNameMap.get(catId) ?? null : null,
        purpose: item?.purpose || draft.purpose,
      });
      return {
        ...rec,
        citations: matched.citations,
        requiredAttachments: matched.requiredAttachments,
      };
    });

    return {
      task,
      draft,
      files,
      invoices,
      steps,
      validation,
      recommendations,
      dialogueHistory: this.dialogueCache.get(taskId) ?? [],
      aiAnalysis: this.aiAnalysisCache.get(taskId) ?? null,
    };
  }

  uploadFile(
    actor: ActorContext,
    taskId: string,
    input: {
      originalName: string;
      mimeType: string;
      buffer: Buffer;
      isMockSample?: boolean;
    }
  ): { file: InvoiceFileRecord; duplicateWarning: string | null } {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const existingFiles = this.repo.listInvoiceFilesByTask(taskId);
    if (existingFiles.length >= this.options.maxFilesPerTask) {
      throw new AppError(
        'VALIDATION_ERROR',
        `单个报销任务最多上传 ${this.options.maxFilesPerTask} 份附件`
      );
    }

    const inspection = inspectUploadedFile(
      input.buffer,
      input.originalName,
      input.mimeType,
      this.options.fileLimits
    );

    // 即使文件不被支持或损坏，也必须显式记录为 UNSUPPORTED / FAILED（禁止静默丢弃）
    const storageKey =
      inspection.status === 'VALID'
        ? this.storage.saveOriginal(input.buffer, inspection.extension)
        : this.storage.saveOriginal(input.buffer, '.bin');

    const now = new Date().toISOString();
    const fileRecord: InvoiceFileRecord = {
      id: `FIL-${randomUUID().slice(0, 12).toUpperCase()}`,
      taskId,
      environment: this.options.environment,
      originalName: inspection.safeOriginalName,
      mimeType: input.mimeType || inspection.detectedMimeType,
      detectedMimeType: inspection.detectedMimeType,
      sizeBytes: inspection.sizeBytes,
      sha256: inspection.sha256,
      storageKey,
      derivedStorageKey: null,
      pageCount: inspection.pageCount,
      status:
        inspection.status === 'VALID'
          ? 'STORED'
          : inspection.status === 'UNSUPPORTED'
            ? 'UNSUPPORTED'
            : 'FAILED',
      errorMessage: inspection.errorMessage ?? null,
      isMockSample: Boolean(input.isMockSample && this.options.environment === 'mock'),
      createdAt: now,
    };

    this.repo.insertInvoiceFile(fileRecord);

    const dupFiles = this.repo.findFilesBySha256(
      this.options.environment,
      inspection.sha256,
      taskId
    );
    const sameTaskDup = existingFiles.filter((f) => f.sha256 === inspection.sha256);
    const duplicateWarning =
      dupFiles.length > 0 || sameTaskDup.length > 0
        ? `本地文件哈希查重提示（仅限本机当前环境，非分贝通全集团查重）：发现相同文件，关联任务 ${[
            ...new Set([...dupFiles.map((d) => d.taskId), ...(sameTaskDup.length ? [taskId] : [])]),
          ].join(', ')}`
        : null;

    return { file: fileRecord, duplicateWarning };
  }

  loadMockSampleIntoTask(
    actor: ActorContext,
    taskId: string,
    sampleId: string
  ): { file: InvoiceFileRecord; duplicateWarning: string | null } {
    if (this.options.environment !== 'mock') {
      throw new AppError('FORBIDDEN_ERROR', '仅在 MOCK 模式下允许加载内置模拟测试发票样例');
    }
    const sample = MOCK_INVOICE_SAMPLES.find((s) => s.sampleId === sampleId);
    if (!sample) {
      throw new AppError('NOT_FOUND', `未找到 Mock 样例: ${sampleId}`);
    }
    const pdfBuffer = buildMockSamplePdfBuffer(sample);
    const uploaded = this.uploadFile(actor, taskId, {
      originalName: sample.fileName,
      mimeType: 'application/pdf',
      buffer: pdfBuffer,
      isMockSample: true,
    });

    // 若草稿事由为空且样例有默认测试事由，补充到草稿中方便演示（模糊样例默认事由为空）
    const draft = this.repo.getDraftByTaskId(taskId);
    if (draft && !draft.purpose && sample.defaultPurpose) {
      this.repo.saveDraftWithOptimisticLock(
        { ...draft, purpose: sample.defaultPurpose },
        draft.revision
      );
    }

    return uploaded;
  }

  readTaskFileBuffer(
    actor: ActorContext,
    taskId: string,
    fileId: string
  ): { file: InvoiceFileRecord; buffer: Buffer } {
    this.assertTaskAccess(actor, taskId);
    const file = this.repo.getInvoiceFile(fileId);
    if (!file || file.taskId !== taskId) {
      throw new AppError('NOT_FOUND', `附件不存在或不属于该任务: ${fileId}`);
    }
    const buffer = this.storage.readFile(file.storageKey);
    return { file, buffer };
  }

  private async mapWithConcurrency<T, R>(
    items: readonly T[],
    concurrency: number,
    worker: (item: T, index: number) => Promise<R>
  ): Promise<R[]> {
    if (items.length === 0) return [];
    const results = new Array<R>(items.length);
    const limit = Math.max(1, Math.min(concurrency, items.length));
    let cursor = 0;
    await Promise.all(
      Array.from({ length: limit }, async () => {
        while (true) {
          const idx = cursor;
          cursor += 1;
          if (idx >= items.length) break;
          results[idx] = await worker(items[idx]!, idx);
        }
      })
    );
    return results;
  }

  async recognizeTask(
    actor: ActorContext,
    taskId: string,
    options?: { reuseRecognized?: boolean; forceReRecognize?: boolean }
  ): Promise<TaskDetailResponse> {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const files = this.repo.listInvoiceFilesByTask(taskId);
    if (files.length === 0) {
      throw new AppError('VALIDATION_ERROR', '请先上传至少一份发票原件再发起识别');
    }

    this.repo.updateTaskStatus(taskId, 'RECOGNIZING');

    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const currentOrg = orgs.find((o) => o.legalEntityId === task.legalEntityId);
    const existingInvoices = this.repo.listInvoicesByTask(taskId);
    const invoiceByFileId = new Map<string, Invoice>();
    for (const inv of existingInvoices) {
      for (const fid of inv.fileIds) {
        invoiceByFileId.set(fid, inv);
      }
    }

    // 默认自动复用同任务内已成功识别的旧文件（避免“继续添加发票”时重跑旧票 OCR）；显式 forceReRecognize=true 时才全量重识
    const shouldReuseExisting = options?.reuseRecognized ?? !options?.forceReRecognize;
    const rawRecognized = await this.mapWithConcurrency(files, 4, async (file) => {
      const existingInv = invoiceByFileId.get(file.id);
      if (
        shouldReuseExisting &&
        existingInv &&
        file.status === 'PROCESSED' &&
        existingInv.status === 'RECOGNIZED'
      ) {
        return existingInv;
      }
      if (options?.reuseRecognized && existingInv) {
        return existingInv;
      }
      const buffer = this.storage.readFile(file.storageKey);
      return this.invoicePipeline.recognizeFile({
        taskId,
        file,
        buffer,
        allowMockSampleLookup: this.options.environment === 'mock',
        validationContext: {
          expectedBuyerName: currentOrg?.legalEntityName ?? null,
          expectedBuyerTaxNumber: currentOrg?.taxNumber ?? null,
        },
      });
    });

    const recognizedInvoices: Invoice[] = [];
    for (let idx = 0; idx < files.length; idx += 1) {
      const file = files[idx]!;
      const existingInv = invoiceByFileId.get(file.id);
      const recognized = rawRecognized[idx]!;

      const finalInvoice: Invoice = {
        ...recognized,
        id: existingInv?.id ?? recognized.id,
        createdAt: existingInv?.createdAt ?? recognized.createdAt,
      };

      // 执行本地文件哈希查重 + 业务发票号/代码查重（明确标注 local_only）
      finalInvoice.duplicateCheck = this.computeLocalDuplicateCheck(
        taskId,
        file,
        finalInvoice,
        recognizedInvoices
      );
      const rechecked = validateInvoiceRecord(finalInvoice, {
        expectedBuyerName: currentOrg?.legalEntityName ?? null,
        expectedBuyerTaxNumber: currentOrg?.taxNumber ?? null,
        fileMimeType: file.detectedMimeType,
      });
      finalInvoice.status =
        file.status === 'UNSUPPORTED' || file.status === 'FAILED'
          ? 'FAILED'
          : rechecked.status;
      finalInvoice.issues =
        file.status === 'UNSUPPORTED' || file.status === 'FAILED'
          ? finalInvoice.issues
          : rechecked.issues;

      this.repo.upsertInvoiceRecord(finalInvoice);
      if (file.status === 'STORED') {
        this.repo.updateInvoiceFileStatus(file.id, 'PROCESSED', null);
      }
      recognizedInvoices.push(finalInvoice);
    }

    // 同步生成/刷新草稿中的费用明细（M1 默认一张发票对应一条费用明细）
    const draft = this.repo.getDraftByTaskId(taskId)!;
    const itemsByInvId = new Map<string, ExpenseItem>();
    for (const item of draft.items) {
      for (const invId of item.invoiceIds) {
        itemsByInvId.set(invId, item);
      }
    }

    const nextItems: ExpenseItem[] = recognizedInvoices.map((inv) => {
      const prev = itemsByInvId.get(inv.id);
      return {
        id: prev?.id ?? `ITM-${randomUUID().slice(0, 10).toUpperCase()}`,
        invoiceIds: [inv.id],
        categoryId: prev?.categoryId ?? null,
        purpose: prev?.purpose || draft.purpose || '',
        amount: inv.totalAmount ?? prev?.amount ?? null,
        currency: inv.currency || 'CNY',
        fields: prev?.fields ?? {},
        externalExpenseId: prev?.externalExpenseId ?? null,
      };
    });

    // 若发票识别出购方税号/抬头，自动在当前环境已同步的法人主体中精准匹配（适用于多法人集团）
    let matchedLegalEntityId = draft.actor.legalEntityId;
    const firstWithBuyer = recognizedInvoices.find(
      (inv) => inv.buyerTaxNumber || inv.buyerName
    );
    if (firstWithBuyer && orgs.length > 0) {
      const byTax = firstWithBuyer.buyerTaxNumber
        ? orgs.find(
            (o) =>
              o.taxNumber &&
              o.taxNumber.toUpperCase() === firstWithBuyer.buyerTaxNumber!.toUpperCase()
          )
        : undefined;
      const byName =
        !byTax && firstWithBuyer.buyerName
          ? orgs.find(
              (o) =>
                o.legalEntityName === firstWithBuyer.buyerName ||
                o.legalEntityName.includes(firstWithBuyer.buyerName!)
            )
          : undefined;
      const autoOrg = byTax ?? byName;
      if (autoOrg && autoOrg.legalEntityId !== matchedLegalEntityId) {
        matchedLegalEntityId = autoOrg.legalEntityId;
        // 用匹配到的真实法人重新校验发票，消除误报的法人不匹配告警
        for (const inv of recognizedInvoices) {
          const linkedFile = files.find((f) => inv.fileIds.includes(f.id));
          const recheckedWithAutoOrg = validateInvoiceRecord(inv, {
            expectedBuyerName: autoOrg.legalEntityName,
            expectedBuyerTaxNumber: autoOrg.taxNumber,
            fileMimeType: linkedFile?.detectedMimeType ?? null,
          });
          if (inv.status !== 'FAILED') {
            inv.status = recheckedWithAutoOrg.status;
            inv.issues = recheckedWithAutoOrg.issues;
            this.repo.upsertInvoiceRecord(inv);
          }
        }
      }
    }

    const totalAmount = sumMoney(nextItems.map((i) => i.amount));
    this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        actor: {
          ...draft.actor,
          legalEntityId: matchedLegalEntityId,
        },
        items: nextItems,
        totalAmount,
      },
      draft.revision
    );
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    // 识别完成后自动执行一次分类推荐
    return this.classifyTask(actor, taskId);
  }

  async classifyTask(
    actor: ActorContext,
    taskId: string,
    dialogueContext?: string
  ): Promise<TaskDetailResponse> {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    this.repo.updateTaskStatus(taskId, 'CLASSIFYING');

    const employee = this.resolveEmployeeOrThrow(actor);
    const draft = this.repo.getDraftByTaskId(taskId)!;
    const invoices = this.repo.listInvoicesByTask(taskId);
    const invMap = new Map(invoices.map((i) => [i.id, i]));
    const categories = this.repo.listCategories(this.options.environment);
    const formSchemas = this.repo.listFormSchemas(this.options.environment);
    const rules = this.repo.listClassificationRules(this.options.environment);
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const selectedOrg = orgs.find((o) => o.legalEntityId === draft.actor.legalEntityId);

    const historyText =
      dialogueContext ??
      (this.dialogueCache.get(taskId) ?? [])
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('；');

    const updatedItems = [...draft.items];
    const catNameMap = new Map(categories.map((c) => [c.id, c.name]));

    // 可控并发分类所有费用明细（并发度 4），多张发票不再串行累加 LLM 等待时间
    const recommendations = await this.mapWithConcurrency(updatedItems, 4, async (item) => {
      const itemInvoices = item.invoiceIds
        .map((id) => invMap.get(id))
        .filter((x): x is Invoice => Boolean(x));

      return this.classifier.classifyItem({
        item,
        invoices: itemInvoices,
        taskPurpose: draft.purpose,
        dialogueContext: historyText,
        employee,
        legalEntityId: draft.actor.legalEntityId,
        legalEntityName: selectedOrg?.legalEntityName ?? employee.legalEntityName,
        legalEntityTaxNumber: selectedOrg?.taxNumber ?? null,
        categories,
        formSchemas,
        rules,
      });
    });

    let draftChanged = false;
    for (let i = 0; i < updatedItems.length; i += 1) {
      const item = updatedItems[i]!;
      const rec = recommendations[i]!;
      const itemInvoices = item.invoiceIds
        .map((id) => invMap.get(id))
        .filter((x): x is Invoice => Boolean(x));

      // 仅当条目尚未选择类别且推荐给出了合法类别 ID 时预填到草稿
      let nextItem = item;
      if (!item.categoryId && rec.recommendedCategoryId) {
        nextItem = {
          ...nextItem,
          categoryId: rec.recommendedCategoryId,
        };
        draftChanged = true;
      }

      // 零话术体验：若类别已明确识别且该条明细未写用途，自动依据票面生成简洁规范用途
      if (nextItem.categoryId && !nextItem.purpose.trim()) {
        const inv = itemInvoices[0];
        const cleanGoods = inv?.goodsName
          ? inv.goodsName.replace(/^\*[^*]+\*/, '').trim()
          : catNameMap.get(nextItem.categoryId) ?? '日常费用';
        const autoItemPurpose = inv?.invoiceDate
          ? `${inv.invoiceDate} ${cleanGoods}`
          : cleanGoods;
        nextItem = { ...nextItem, purpose: autoItemPurpose };
        draftChanged = true;
      }

      updatedItems[i] = nextItem;
    }

    // 自动按「相同费用类别 + 供应商」合并汇总单据（同类别且同供应商的多张发票合并为 1 笔待报销单，金额精确累加）
    const {
      items: groupedItems,
      changed: groupedChanged,
      idRemap,
    } = this.mergeItemsByCategoryAndSupplier(updatedItems, invoices, catNameMap);
    const finalItems = groupedItems;
    if (groupedChanged) {
      draftChanged = true;
    }

    // 同步把分类推荐结果映射到合并后的 itemId（同组去重保留首条并合并候选）
    const remappedRecs: ClassificationRecommendation[] = [];
    const seenRecItemIds = new Set<string>();
    for (const rec of recommendations) {
      const targetItemId = idRemap.get(rec.itemId) ?? rec.itemId;
      if (seenRecItemIds.has(targetItemId)) continue;
      seenRecItemIds.add(targetItemId);
      remappedRecs.push({ ...rec, itemId: targetItemId });
    }

    // 零话术体验：如果用户直接丢发票没说任何话，且全部条目已明确归类（排除餐饮歧义等未定类场景），自动填好整体草稿事由
    let nextDraftPurpose = draft.purpose;
    const allCategorized =
      finalItems.length > 0 && finalItems.every((it) => Boolean(it.categoryId));
    if (!nextDraftPurpose.trim() && allCategorized) {
      const uniqueNames = [
        ...new Set(
          finalItems
            .map((it) => catNameMap.get(it.categoryId!) ?? '')
            .filter(Boolean)
        ),
      ];
      nextDraftPurpose =
        uniqueNames.length > 0
          ? `因公${uniqueNames.slice(0, 3).join('、')}报销`
          : '日常因公费用报销';
      draftChanged = true;
    }

    this.recommendationsCache.set(taskId, remappedRecs);

    if (draftChanged) {
      this.repo.saveDraftWithOptimisticLock(
        {
          ...draft,
          purpose: nextDraftPurpose,
          items: finalItems,
          totalAmount: sumMoney(finalItems.map((it) => it.amount)),
        },
        draft.revision
      );
      this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());
    }

    const refreshedDraft = this.repo.getDraftByTaskId(taskId)!;
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const validation = this.evaluateValidation(
      actor,
      this.repo.getTask(taskId)!,
      refreshedDraft,
      files,
      invoices
    );

    const hasAmbiguous = remappedRecs.some((r) => !r.recommendedCategoryId || r.needsReview);
    const nextStatus =
      validation.canConfirm && !hasAmbiguous ? 'DRAFT_READY' : 'NEEDS_INPUT';
    this.repo.updateTaskStatus(taskId, nextStatus);

    return this.getTaskDetail(actor, taskId);
  }

  /**
   * 归一化发票供应商（销售方）分组键：优先按销售方税号精确归并，其次按去空格/全半角括号后的名称归并。
   */
  private resolveInvoiceSupplier(inv: Invoice | undefined): {
    key: string;
    name: string;
    taxNumber: string | null;
    identified: boolean;
  } {
    const rawName = inv?.sellerName?.trim() || '';
    const rawTax = inv?.sellerTaxNumber?.replace(/\s+/g, '').toUpperCase() || '';
    if (rawTax.length >= 10) {
      return {
        key: `tax:${rawTax}`,
        name: rawName || rawTax,
        taxNumber: rawTax,
        identified: true,
      };
    }
    if (rawName) {
      const normalized = rawName
        .replace(/（/g, '(')
        .replace(/）/g, ')')
        .replace(/\s+/g, '')
        .toLowerCase();
      return {
        key: `name:${normalized}`,
        name: rawName,
        taxNumber: rawTax || null,
        identified: true,
      };
    }
    return {
      key: `unknown:${inv?.id ?? randomUUID()}`,
      name: '未识别供应商',
      taxNumber: null,
      identified: false,
    };
  }

  /**
   * 按「相同费用类别 + 相同供应商」汇总合并明细：
   * - 同类别且同供应商的多张发票合并为 1 条汇总 ExpenseItem，金额使用十进制定点精确累加，保留全部佐证附件与自定义归属；
   * - 未定类或未识别供应商的发票保持独立，不误合并。
   */
  private mergeItemsByCategoryAndSupplier(
    items: ExpenseItem[],
    invoices: Invoice[],
    catNameMap: Map<string, string>
  ): {
    items: ExpenseItem[];
    changed: boolean;
    idRemap: Map<string, string>;
  } {
    const invMap = new Map(invoices.map((inv) => [inv.id, inv]));
    const idRemap = new Map<string, string>();

    interface GroupBucket {
      key: string;
      canMerge: boolean;
      categoryId: string | null;
      supplierName: string;
      supplierTaxNumber: string | null;
      sourceItems: ExpenseItem[];
      invoiceIds: string[];
      currency: string;
    }

    const buckets: GroupBucket[] = [];
    const bucketByKey = new Map<string, GroupBucket>();

    for (const item of items) {
      const primaryInv = item.invoiceIds
        .map((id) => invMap.get(id))
        .find((x): x is Invoice => Boolean(x));
      const supplier = this.resolveInvoiceSupplier(primaryInv);
      const canMerge = Boolean(item.categoryId && supplier.identified);
      const groupKey = canMerge
        ? `${item.categoryId}::${supplier.key}`
        : `single::${item.id}`;

      const existing = canMerge ? bucketByKey.get(groupKey) : undefined;
      if (existing) {
        existing.sourceItems.push(item);
        for (const invId of item.invoiceIds) {
          if (!existing.invoiceIds.includes(invId)) {
            existing.invoiceIds.push(invId);
          }
        }
        idRemap.set(item.id, existing.sourceItems[0]!.id);
      } else {
        const bucket: GroupBucket = {
          key: groupKey,
          canMerge,
          categoryId: item.categoryId,
          supplierName: supplier.name,
          supplierTaxNumber: supplier.taxNumber,
          sourceItems: [item],
          invoiceIds: [...item.invoiceIds],
          currency: item.currency || 'CNY',
        };
        buckets.push(bucket);
        if (canMerge) bucketByKey.set(groupKey, bucket);
        idRemap.set(item.id, item.id);
      }
    }

    let changed = buckets.length !== items.length;
    const mergedItems: ExpenseItem[] = buckets.map((b) => {
      const lead = b.sourceItems[0]!;
      const linkedInvs = b.invoiceIds
        .map((id) => invMap.get(id))
        .filter((x): x is Invoice => Boolean(x));

      // 合并全部佐证附件（按 id 去重）
      const supportingMap = new Map<string, Record<string, unknown>>();
      let customAttributions: unknown = undefined;
      let attachmentControlId: string | undefined = undefined;
      let manualPaymentDate: string | undefined = undefined;

      for (const src of b.sourceItems) {
        if (Array.isArray(src.fields.supportingFiles)) {
          for (const sf of src.fields.supportingFiles as Array<Record<string, unknown>>) {
            if (typeof sf?.id === 'string' && !supportingMap.has(sf.id)) {
              supportingMap.set(sf.id, sf);
            }
          }
        }
        if (
          !customAttributions &&
          Array.isArray(src.fields.customAttributions) &&
          src.fields.customAttributions.length > 0
        ) {
          customAttributions = src.fields.customAttributions;
        }
        if (
          !attachmentControlId &&
          typeof src.fields.attachmentControlId === 'string' &&
          src.fields.attachmentControlId
        ) {
          attachmentControlId = src.fields.attachmentControlId;
        }
        if (
          !manualPaymentDate &&
          typeof src.fields.paymentDate === 'string' &&
          /^\d{4}-\d{2}-\d{2}$/.test(src.fields.paymentDate)
        ) {
          manualPaymentDate = src.fields.paymentDate;
        }
      }

      const invoiceDates = linkedInvs
        .map((inv) => inv.invoiceDate)
        .filter((d): d is string => Boolean(d && /^\d{4}-\d{2}-\d{2}$/.test(d)))
        .sort();
      const latestDate =
        manualPaymentDate ??
        (invoiceDates.length > 0 ? invoiceDates[invoiceDates.length - 1] : undefined);

      // 计算该组精确金额：优先按关联发票累加（多张合并时），单张无票面金额则保留原金额
      const invAmounts = linkedInvs
        .map((inv) => inv.totalAmount)
        .filter((a): a is string => Boolean(a));
      const groupAmount =
        linkedInvs.length > 1 && invAmounts.length === linkedInvs.length
          ? sumMoney(invAmounts)
          : b.sourceItems.length > 1
            ? sumMoney(b.sourceItems.map((s) => s.amount))
            : lead.amount;

      const catLabel = b.categoryId ? catNameMap.get(b.categoryId) ?? '费用' : '待分类费用';
      let purpose = lead.purpose;
      if (b.invoiceIds.length > 1) {
        const dateRange =
          invoiceDates.length >= 2 && invoiceDates[0] !== invoiceDates[invoiceDates.length - 1]
            ? `${invoiceDates[0]}~${invoiceDates[invoiceDates.length - 1]}`
            : latestDate || '';
        const datePart = dateRange ? `，${dateRange}` : '';
        purpose = `${b.supplierName} · ${catLabel}汇总（${b.invoiceIds.length}张${datePart}）`;
      }

      const nextFields: Record<string, unknown> = {
        ...lead.fields,
        supplierName: b.supplierName,
        supplierTaxNumber: b.supplierTaxNumber,
        groupedInvoiceCount: b.invoiceIds.length,
        groupingMode: b.invoiceIds.length > 1 ? 'category_supplier' : lead.fields.groupingMode ?? 'single',
      };
      if (latestDate) nextFields.paymentDate = latestDate;
      if (supportingMap.size > 0) {
        nextFields.supportingFiles = Array.from(supportingMap.values());
      }
      if (customAttributions) {
        nextFields.customAttributions = customAttributions;
      }
      if (attachmentControlId) {
        nextFields.attachmentControlId = attachmentControlId;
      }

      if (
        lead.fields.supplierName !== nextFields.supplierName ||
        lead.fields.groupedInvoiceCount !== nextFields.groupedInvoiceCount ||
        lead.amount !== groupAmount ||
        lead.purpose !== purpose
      ) {
        changed = true;
      }

      return {
        ...lead,
        invoiceIds: b.invoiceIds,
        categoryId: b.categoryId,
        purpose,
        amount: groupAmount,
        currency: b.currency,
        fields: nextFields,
      };
    });

    return { items: mergedItems, changed, idRemap };
  }

  /**
   * 手动切换明细汇总模式：
   * - category_supplier：按「相同费用类别 + 供应商」合并汇总为多张单据；
   * - per_invoice：拆分为每张发票一笔独立费用单。
   */
  regroupTaskItems(
    actor: ActorContext,
    taskId: string,
    mode: 'category_supplier' | 'per_invoice'
  ): TaskDetailResponse {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) {
      throw new AppError('NOT_FOUND', `任务草稿不存在: ${taskId}`);
    }
    const invoices = this.repo.listInvoicesByTask(taskId);
    if (invoices.length === 0) {
      throw new AppError('VALIDATION_ERROR', '当前任务暂无已识别发票');
    }

    const categories = this.repo.listCategories(this.options.environment);
    const catNameMap = new Map(categories.map((c) => [c.id, c.name]));
    const invMap = new Map(invoices.map((inv) => [inv.id, inv]));

    // 先按每张发票展开，保留原有类别与属性
    const itemByInvId = new Map<string, ExpenseItem>();
    for (const it of draft.items) {
      for (const invId of it.invoiceIds) {
        itemByInvId.set(invId, it);
      }
    }

    const supportingClaimed = new Set<string>();
    const perInvoiceItems: ExpenseItem[] = invoices.map((inv) => {
      const prev = itemByInvId.get(inv.id);
      const supplier = this.resolveInvoiceSupplier(inv);
      const prevSupports = Array.isArray(prev?.fields.supportingFiles)
        ? (prev!.fields.supportingFiles as Array<Record<string, unknown>>)
        : [];
      const uniqueSupports = prevSupports.filter((sf) => {
        const id = typeof sf?.id === 'string' ? sf.id : '';
        if (!id || supportingClaimed.has(id)) return false;
        supportingClaimed.add(id);
        return true;
      });
      const cleanGoods = inv.goodsName
        ? inv.goodsName.replace(/^\*[^*]+\*/, '').trim()
        : prev?.categoryId
          ? catNameMap.get(prev.categoryId) ?? '日常费用'
          : '日常费用';
      const singlePurpose = inv.invoiceDate ? `${inv.invoiceDate} ${cleanGoods}` : cleanGoods;

      const nextFields: Record<string, unknown> = {
        ...(prev?.fields ?? {}),
        supplierName: supplier.name,
        supplierTaxNumber: supplier.taxNumber,
        groupedInvoiceCount: 1,
        groupingMode: 'per_invoice',
      };
      if (inv.invoiceDate) nextFields.paymentDate = inv.invoiceDate;
      if (uniqueSupports.length > 0) {
        nextFields.supportingFiles = uniqueSupports;
      } else {
        delete nextFields.supportingFiles;
      }

      return {
        id:
          prev && prev.invoiceIds.length === 1
            ? prev.id
            : `ITM-${randomUUID().slice(0, 10).toUpperCase()}`,
        invoiceIds: [inv.id],
        categoryId: prev?.categoryId ?? null,
        purpose:
          prev && prev.invoiceIds.length === 1 && prev.purpose.trim()
            ? prev.purpose
            : singlePurpose,
        amount: inv.totalAmount ?? prev?.amount ?? null,
        currency: inv.currency || 'CNY',
        fields: nextFields,
        externalExpenseId: null,
      };
    });

    const finalItems =
      mode === 'category_supplier'
        ? this.mergeItemsByCategoryAndSupplier(perInvoiceItems, invoices, catNameMap).items
        : perInvoiceItems;

    // 兜底把未绑定的原佐证挂回第一条，确保零丢失
    for (const prev of draft.items) {
      const prevSupports = Array.isArray(prev.fields.supportingFiles)
        ? (prev.fields.supportingFiles as Array<Record<string, unknown>>)
        : [];
      for (const sf of prevSupports) {
        const id = typeof sf?.id === 'string' ? sf.id : '';
        if (id && !supportingClaimed.has(id) && finalItems[0]) {
          supportingClaimed.add(id);
          const cur = Array.isArray(finalItems[0].fields.supportingFiles)
            ? (finalItems[0].fields.supportingFiles as Array<Record<string, unknown>>)
            : [];
          finalItems[0].fields.supportingFiles = [...cur, sf];
        }
      }
    }

    const totalAmount = sumMoney(finalItems.map((it) => it.amount));
    this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        items: finalItems,
        totalAmount,
      },
      draft.revision
    );
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    const invIdsCheck = invMap.size;
    if (invIdsCheck > 0) {
      const refreshed = this.repo.getDraftByTaskId(taskId)!;
      const files = this.repo.listInvoiceFilesByTask(taskId);
      const validation = this.evaluateValidation(
        actor,
        this.repo.getTask(taskId)!,
        refreshed,
        files,
        invoices
      );
      this.repo.updateTaskStatus(
        taskId,
        validation.canConfirm ? 'DRAFT_READY' : 'NEEDS_INPUT'
      );
    }

    return this.getTaskDetail(actor, taskId);
  }

  /**
   * 对当前任务的已识别发票与历史对话执行 AI 综合分析（无 LLM 配置时自动平滑降级为规则引擎）。
   * 仅更新本地草稿并给出财务初审提醒与追问，绝不自动发起报销提交。
   */
  async runAiAnalysis(
    actor: ActorContext,
    taskId: string,
    latestUserMessage?: string
  ): Promise<{
    reply: string;
    report: AiAnalysisReport;
    extractedFields: Record<string, unknown>;
    detail: TaskDetailResponse;
  }> {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const draft = this.repo.getDraftByTaskId(taskId)!;
    const invoices = this.repo.listInvoicesByTask(taskId);
    if (draft.items.length === 0 && invoices.length === 0) {
      throw new AppError('VALIDATION_ERROR', '请先上传并识别发票，再执行 AI 综合分析');
    }

    const history = [...(this.dialogueCache.get(taskId) ?? [])];
    const trimmedMessage = latestUserMessage?.trim();
    if (trimmedMessage) {
      history.push({
        id: `MSG-${randomUUID().slice(0, 8)}`,
        role: 'user',
        content: trimmedMessage,
        createdAt: new Date().toISOString(),
      });
    }

    const employee = this.resolveEmployeeOrThrow(actor);
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const selectedOrgForAi = orgs.find((o) => o.legalEntityId === draft.actor.legalEntityId);
    const legalEntityName =
      selectedOrgForAi?.legalEntityName ?? employee.legalEntityName;
    const categories = this.repo.listCategories(this.options.environment);
    const formSchemas = this.repo.listFormSchemas(this.options.environment);
    const rules = this.repo.listClassificationRules(this.options.environment);

    const started = Date.now();
    const traceId = `AI-${randomUUID().slice(0, 10)}`;

    const filesForAi = this.repo.listInvoiceFilesByTask(taskId);
    const validationForAi = this.evaluateValidation(
      actor,
      task,
      draft,
      filesForAi,
      invoices
    );

    const analysis = await this.aiAnalyzer.analyze({
      taskPurpose: draft.purpose,
      items: draft.items,
      invoices,
      dialogueHistory: history.map((m) => ({ role: m.role, content: m.content })),
      latestUserMessage: trimmedMessage,
      employee,
      legalEntityId: draft.actor.legalEntityId,
      legalEntityName,
      legalEntityTaxNumber: selectedOrgForAi?.taxNumber ?? null,
      categories,
      formSchemas,
      rules,
      applicablePolicies: validationForAi.policyCitations ?? [],
      actor,
      taskId,
      promptVersion: 'ai-analyzer-v1.5.3',
    });

    this.repo.insertApiCallLog({
      id: `LOG-${randomUUID().slice(0, 12)}`,
      traceId,
      taskId,
      environment: this.options.environment,
      operation: 'ai:analyze',
      method: 'POST',
      target:
        analysis.report.engine === 'llm'
          ? `llm:${analysis.report.model ?? 'openai_compatible'}`
          : 'local:rule_fallback',
      durationMs: Date.now() - started,
      success: true,
      errorCode: null,
      errorMessage: analysis.report.fallbackReason ?? null,
      requestSummary: {
        invoiceCount: invoices.length,
        itemCount: draft.items.length,
        hasUserMessage: Boolean(trimmedMessage),
      },
      responseSummary: {
        engine: analysis.report.engine,
        model: analysis.report.model,
        riskAlertCount: analysis.report.riskAlerts.length,
        extractedFieldKeys: Object.keys(analysis.extractedFieldsSummary),
      },
      isMock: this.options.environment === 'mock',
      createdAt: new Date().toISOString(),
    });

    const patchByItemId = new Map(analysis.itemPatches.map((p) => [p.itemId, p]));
    let nextPurpose = draft.purpose;
    if (analysis.draftPurpose && analysis.draftPurpose.trim()) {
      if (analysis.report.engine === 'llm') {
        nextPurpose = analysis.draftPurpose.trim();
      } else if (!nextPurpose) {
        nextPurpose = analysis.draftPurpose.trim();
      } else if (!nextPurpose.includes(analysis.draftPurpose.trim())) {
        nextPurpose = `${nextPurpose}；${analysis.draftPurpose.trim()}`;
      }
    }

    const updatedItems = draft.items.map((item) => {
      const patch = patchByItemId.get(item.id);
      if (!patch) return item;
      const nextCat =
        patch.recommendedCategoryId !== null
          ? analysis.report.engine === 'llm' || !item.categoryId
            ? patch.recommendedCategoryId
            : item.categoryId
          : item.categoryId;

      const nextItemPurpose =
        patch.purpose && (analysis.report.engine === 'llm' || !item.purpose)
          ? patch.purpose
          : item.purpose;

      return {
        ...item,
        categoryId: nextCat,
        purpose: nextItemPurpose,
        fields: {
          ...item.fields,
          ...patch.extractedFields,
        },
      };
    });

    this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        purpose: nextPurpose,
        items: updatedItems,
        totalAmount: sumMoney(updatedItems.map((it) => it.amount)),
      },
      draft.revision
    );
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    this.recommendationsCache.set(taskId, analysis.recommendations);
    this.aiAnalysisCache.set(taskId, analysis.report);

    const refreshedDraft = this.repo.getDraftByTaskId(taskId)!;
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const validation = this.evaluateValidation(
      actor,
      this.repo.getTask(taskId)!,
      refreshedDraft,
      files,
      invoices
    );
    const hasUnclassified = analysis.recommendations.some((r) => !r.recommendedCategoryId);
    this.repo.updateTaskStatus(
      taskId,
      validation.canConfirm && !hasUnclassified ? 'DRAFT_READY' : 'NEEDS_INPUT'
    );

    const readySuffix = validation.canConfirm
      ? '\n✅ 当前草稿信息与动态必填项已校验通过。请前往「报销草稿」核对并点击「生成确认预览」由您本人确认后提交（AI 不会自动发起报销提交）。'
      : '';
    const reply = `${analysis.assistantReply}${readySuffix}`;

    history.push({
      id: `MSG-${randomUUID().slice(0, 8)}`,
      role: 'assistant',
      content: reply,
      extractedFields: analysis.extractedFieldsSummary,
      engine: analysis.report.engine,
      model: analysis.report.model,
      createdAt: new Date().toISOString(),
    });
    this.dialogueCache.set(taskId, history);

    const detail = this.getTaskDetail(actor, taskId);
    return {
      reply,
      report: analysis.report,
      extractedFields: analysis.extractedFieldsSummary,
      detail,
    };
  }

  /**
   * 结合用户对话分析发票与报销场景（自动调度 AI 综合分析引擎，无模型配置时平滑降级规则引擎）。
   */
  async analyzeDialogue(
    actor: ActorContext,
    taskId: string,
    message: string
  ): Promise<{
    reply: string;
    report: AiAnalysisReport;
    extractedFields: Record<string, unknown>;
    detail: TaskDetailResponse;
  }> {
    const trimmed = message.trim();
    if (!trimmed) {
      throw new AppError('VALIDATION_ERROR', '对话内容不能为空');
    }
    return this.runAiAnalysis(actor, taskId, trimmed);
  }

  patchDraft(
    actor: ActorContext,
    taskId: string,
    input: PatchDraftInput
  ): TaskDetailResponse {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const draft = this.repo.getDraftByTaskId(taskId)!;
    if (draft.revision !== input.expectedRevision) {
      throw new AppError(
        'CONFLICT_ERROR',
        `草稿版本冲突：前端版本 revision=${input.expectedRevision}，服务端最新版本 revision=${draft.revision}，请刷新后重试`
      );
    }

    const employee = this.resolveEmployeeOrThrow(actor);
    const targetLegalEntityId = input.legalEntityId ?? draft.actor.legalEntityId;
    const allCategories = this.repo.listCategories(this.options.environment);
    const allowedCategories = filterAllowedCategories(
      allCategories,
      employee,
      targetLegalEntityId
    );
    const allowedCategoryIds = new Set(allowedCategories.map((c) => c.id));

    // 校验手工编辑的发票并重跑校验与查重
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const currentOrg = orgs.find((o) => o.legalEntityId === targetLegalEntityId);
    if (input.invoices && input.invoices.length > 0) {
      for (const invPatch of input.invoices) {
        const existing = this.repo.getInvoiceRecord(invPatch.invoiceId);
        if (!existing || existing.taskId !== taskId) {
          throw new AppError('NOT_FOUND', `发票不存在: ${invPatch.invoiceId}`);
        }
        const merged: Invoice = {
          ...existing,
          invoiceType:
            invPatch.invoiceType !== undefined ? invPatch.invoiceType : existing.invoiceType,
          invoiceNumber:
            invPatch.invoiceNumber !== undefined
              ? invPatch.invoiceNumber
              : existing.invoiceNumber,
          invoiceCode:
            invPatch.invoiceCode !== undefined ? invPatch.invoiceCode : existing.invoiceCode,
          invoiceDate:
            invPatch.invoiceDate !== undefined ? invPatch.invoiceDate : existing.invoiceDate,
          buyerName:
            invPatch.buyerName !== undefined ? invPatch.buyerName : existing.buyerName,
          buyerTaxNumber:
            invPatch.buyerTaxNumber !== undefined
              ? invPatch.buyerTaxNumber
              : existing.buyerTaxNumber,
          sellerName:
            invPatch.sellerName !== undefined ? invPatch.sellerName : existing.sellerName,
          sellerTaxNumber:
            invPatch.sellerTaxNumber !== undefined
              ? invPatch.sellerTaxNumber
              : existing.sellerTaxNumber,
          goodsName:
            invPatch.goodsName !== undefined ? invPatch.goodsName : existing.goodsName,
          amount:
            invPatch.amount !== undefined
              ? invPatch.amount
                ? normalizeMoney(invPatch.amount)
                : null
              : existing.amount,
          taxAmount:
            invPatch.taxAmount !== undefined
              ? invPatch.taxAmount
                ? normalizeMoney(invPatch.taxAmount)
                : null
              : existing.taxAmount,
          totalAmount:
            invPatch.totalAmount !== undefined
              ? invPatch.totalAmount
                ? normalizeMoney(invPatch.totalAmount)
                : null
              : existing.totalAmount,
          currency: invPatch.currency ?? existing.currency,
          source: existing.source === 'mock' ? 'manual' : 'manual',
          updatedAt: new Date().toISOString(),
        };

        // 标注手工修正证据
        for (const [k, v] of Object.entries(invPatch)) {
          if (k !== 'invoiceId' && v !== undefined) {
            merged.fieldEvidence[k] = {
              source: 'manual_edit',
              rawValue: v === null ? '' : String(v),
            };
          }
        }

        const primaryFile = this.repo.getInvoiceFile(merged.fileIds[0] ?? '');
        if (primaryFile) {
          merged.duplicateCheck = this.computeLocalDuplicateCheck(
            taskId,
            primaryFile,
            merged,
            this.repo.listInvoicesByTask(taskId).filter((x) => x.id !== merged.id)
          );
        }
        const checked = validateInvoiceRecord(merged, {
          expectedBuyerName: currentOrg?.legalEntityName ?? null,
          expectedBuyerTaxNumber: currentOrg?.taxNumber ?? null,
        });
        merged.status = checked.status;
        merged.issues = checked.issues;
        this.repo.upsertInvoiceRecord(merged);
      }
    }

    // 严格校验费用类别权限与公司抬头所属板块强约束（T06 核心拦截：禁止错误、越权或跨板块错选类别）
    const targetSectorProfile = resolveLegalEntitySectorProfile({
      legalEntityName: currentOrg?.legalEntityName,
      taxNumber: currentOrg?.taxNumber,
    });
    const allCategoriesMap = new Map(allCategories.map((c) => [c.id, c]));
    let nextItems = draft.items;
    const prevRecs = this.recommendationsCache.get(taskId) ?? [];
    if (input.items) {
      nextItems = input.items.map((item) => {
        if (item.categoryId) {
          const matchedCat = allCategoriesMap.get(item.categoryId);
          if (!matchedCat) {
            throw new AppError(
              'VALIDATION_ERROR',
              `非法费用类别 ID：${item.categoryId}（不在系统合法类别目录中）`
            );
          }
          if (!allowedCategoryIds.has(item.categoryId)) {
            throw new AppError(
              'FORBIDDEN_ERROR',
              `越权或法人不适用费用类别 ID：${item.categoryId}（当前员工或所选法人 ${targetLegalEntityId} 无权使用该类别）`
            );
          }
          if (targetSectorProfile) {
            const catSector = extractCategorySector(matchedCat);
            if (catSector && !targetSectorProfile.allowedSectors.includes(catSector)) {
              throw new AppError(
                'VALIDATION_ERROR',
                `报销主体「${currentOrg?.legalEntityName ?? targetLegalEntityId}」归属 ${targetSectorProfile.region}（仅限 ${targetSectorProfile.allowedSectors.join(' / ')} 板块），不能选择「${catSector}」板块的费用类别「${matchedCat.name}」`
              );
            }
          }
        }

        // 记录分类修正/采纳反馈（M1.5.3 扩展字段 + dedupeKey 去重 + L2 候选评估）
        const rec = prevRecs.find((r) => r.itemId === item.id);
        const prevItem = draft.items.find((d) => d.id === item.id);
        const recommendedCat = rec?.recommendedCategoryId ?? prevItem?.categoryId ?? null;
        const categoryChanged = Boolean(
          item.categoryId && item.categoryId !== recommendedCat
        );
        const employeeAdoptedRec = Boolean(
          item.categoryId && rec?.recommendedCategoryId && item.categoryId === rec.recommendedCategoryId
        );

        if (item.categoryId && (categoryChanged || employeeAdoptedRec)) {
          const matchedEvent = (draft.events ?? []).find((ev) =>
            ev.itemIds.includes(item.id)
          );
          const eventId = matchedEvent?.id ?? null;
          const scenarioText =
            item.purpose?.trim() ||
            input.purpose?.trim() ||
            draft.purpose?.trim() ||
            matchedEvent?.scenario ||
            null;
          const candidateList = [
            ...new Set(
              [rec?.recommendedCategoryId, ...(rec?.alternatives ?? [])].filter(
                (v): v is string => Boolean(v)
              )
            ),
          ];
          const fbRecord: ClassificationFeedback = {
            id: `FB-${randomUUID().slice(0, 10).toUpperCase()}`,
            taskId,
            itemId: item.id,
            environment: this.options.environment,
            employeeId: employee.employeeId,
            recommendedCategoryId: recommendedCat,
            selectedCategoryId: item.categoryId,
            reason:
              item.categoryChangeReason ||
              (categoryChanged ? '员工人工修正费用类别' : '员工确认采纳推荐费用类别'),
            policyVersion: draft.policyVersion,
            createdAt: new Date().toISOString(),
            candidates: candidateList,
            evidence: rec?.reason ? [rec.reason] : [],
            modelVersion: this.aiAnalyzer.getStatus().model,
            promptVersion: 'ai-analyzer-v1.5.3',
            outcomeStatus: 'EMPLOYEE_ADOPTED',
            reasonCode: categoryChanged ? 'EMPLOYEE_MODIFIED' : 'ADOPTED_RECOMMENDATION',
            scenario: scenarioText,
            eventId,
            revision: draft.revision,
            dedupeKey: `FB:${taskId}:${item.id}:r${draft.revision}:${eventId ?? 'none'}`,
          };
          this.repo.insertClassificationFeedback(fbRecord);

          // 学习闭环：仅在 MEMORY_LEARNING 开启时评估是否生成待本人确认的 L2 偏好候选
          if (this.memoryService && this.options.memoryLearning !== false) {
            const categoryNameMap = new Map(allCategories.map((c) => [c.id, c.name]));
            this.memoryService.recordFeedbackAndEvaluateCandidate(actor, fbRecord, {
              memoryLearningEnabled: true,
              threshold: this.options.memoryCandidateThreshold ?? 3,
              allowedCategoryIds,
              categoryNameMap,
            });
          }
        }

        return {
          id: item.id,
          invoiceIds: item.invoiceIds,
          categoryId: item.categoryId ?? null,
          purpose: item.purpose ?? '',
          amount:
            item.amount !== undefined && item.amount !== null
              ? normalizeMoney(item.amount)
              : null,
          currency: item.currency ?? 'CNY',
          fields: item.fields ?? {},
          externalExpenseId: prevItem?.externalExpenseId ?? null,
        };
      });
    } else if (input.invoices && input.invoices.length > 0) {
      // 如果仅编辑了发票金额，自动同步到关联明细
      const latestInvoices = new Map(
        this.repo.listInvoicesByTask(taskId).map((inv) => [inv.id, inv])
      );
      nextItems = draft.items.map((item) => {
        if (item.invoiceIds.length === 1) {
          const linked = latestInvoices.get(item.invoiceIds[0]!);
          if (linked?.totalAmount) {
            return { ...item, amount: linked.totalAmount };
          }
        }
        return item;
      });
    }

    const confirmedSet = new Set<string>(draft.confirmedFields ?? []);
    if (input.purpose !== undefined && input.purpose.trim() && input.purpose !== draft.purpose) {
      confirmedSet.add('draft:purpose');
    }
    if (input.legalEntityId !== undefined && input.legalEntityId !== draft.actor.legalEntityId) {
      confirmedSet.add('draft:legalEntityId');
    }
    if (input.items) {
      for (const item of input.items) {
        const prevItem = draft.items.find((d) => d.id === item.id);
        if (item.categoryId && item.categoryId !== prevItem?.categoryId) {
          confirmedSet.add(`item:${item.id}:categoryId`);
        }
        if (item.purpose !== undefined && item.purpose.trim() && item.purpose !== prevItem?.purpose) {
          confirmedSet.add(`item:${item.id}:purpose`);
        }
        if (item.amount !== undefined && item.amount !== null && item.amount !== prevItem?.amount) {
          confirmedSet.add(`item:${item.id}:amount`);
        }
        if (item.fields) {
          for (const [fk, fv] of Object.entries(item.fields)) {
            if (fv !== undefined && fv !== null && fv !== '' && prevItem?.fields[fk] !== fv) {
              confirmedSet.add(`item:${item.id}:field:${fk}`);
            }
          }
        }
      }
    }

    const totalAmount = sumMoney(nextItems.map((i) => i.amount));
    const saved = this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        actor: {
          ...draft.actor,
          legalEntityId: targetLegalEntityId,
        },
        purpose: input.purpose !== undefined ? input.purpose : draft.purpose,
        items: nextItems,
        totalAmount,
        confirmedFields: [...confirmedSet],
      },
      input.expectedRevision
    );

    // 强制：草稿一旦修改，立即作废所有未使用的旧确认令牌（T10）
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    const validation = this.evaluateValidation(
      actor,
      this.repo.getTask(taskId)!,
      saved,
      files,
      invoices
    );
    this.repo.updateTaskStatus(
      taskId,
      validation.canConfirm ? 'DRAFT_READY' : 'NEEDS_INPUT'
    );

    return this.getTaskDetail(actor, taskId);
  }

  validateTask(actor: ActorContext, taskId: string): ValidationResult {
    const task = this.assertTaskAccess(actor, taskId);
    const draft = this.repo.getDraftByTaskId(taskId)!;
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    return this.evaluateValidation(actor, task, draft, files, invoices);
  }

  /**
   * M1.5.2：获取统一预审结果（确定性 Issue 契约 + 集中去重追问 + 报销事件建议层 + 派生阶段）。
   */
  getUnifiedReview(actor: ActorContext, taskId: string): UnifiedReviewResponse {
    const detail = this.getTaskDetail(actor, taskId);
    const categories = this.repo.listCategories(this.options.environment);
    const formSchemas = this.repo.listFormSchemas(this.options.environment);
    const events = buildEventGroupCandidates({
      draft: detail.draft,
      invoices: detail.invoices,
      categories,
    });
    const latestRun = this.repo.getLatestAnalysisRunByTask(taskId);
    return buildUnifiedReview({
      task: detail.task,
      draft: detail.draft,
      files: detail.files,
      invoices: detail.invoices,
      steps: detail.steps,
      validation: detail.validation,
      recommendations: detail.recommendations,
      formSchemas,
      categories,
      events,
      latestAnalysisRunId: latestRun?.id ?? null,
    });
  }

  /**
   * M1.5.2：员工手动合并、拆分或重命名报销业务事件（强校验每票只出现一次 + 金额守恒 + 乐观锁）。
   */
  patchTaskEvents(
    actor: ActorContext,
    taskId: string,
    input: {
      expectedRevision: number;
      events: Array<{
        id?: string;
        title: string;
        scenario?: string | null;
        invoiceIds: string[];
        travelApplicationId?: string | null;
      }>;
    }
  ): { detail: TaskDetailResponse; review: UnifiedReviewResponse } {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);
    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) {
      throw new AppError('NOT_FOUND', `任务草稿不存在: ${taskId}`);
    }
    if (draft.revision !== input.expectedRevision) {
      throw new AppError(
        'CONFLICT_ERROR',
        `草稿版本冲突：期望 revision=${input.expectedRevision}，当前 revision=${draft.revision}，请刷新后重试`
      );
    }

    const invoices = this.repo.listInvoicesByTask(taskId);
    const normalizedEvents = validateAndNormalizeUserEvents({
      draft,
      invoices,
      requestedEvents: input.events,
    });

    const confirmedSet = new Set<string>(draft.confirmedFields ?? []);
    confirmedSet.add('events:manual');

    // 若事件指定了 travelApplicationId，同步到对应明细的字段中（不覆盖已单独确认的字段）
    const nextItems = draft.items.map((item) => {
      const matchedEvent = normalizedEvents.find((ev) =>
        ev.invoiceIds.some((iid) => item.invoiceIds.includes(iid))
      );
      if (
        matchedEvent?.travelApplicationId &&
        !confirmedSet.has(`item:${item.id}:field:travelApplicationId`)
      ) {
        return {
          ...item,
          fields: {
            ...item.fields,
            travelApplicationId: matchedEvent.travelApplicationId,
          },
        };
      }
      return item;
    });

    this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        items: nextItems,
        events: normalizedEvents,
        confirmedFields: [...confirmedSet],
      },
      input.expectedRevision
    );
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    const detail = this.getTaskDetail(actor, taskId);
    this.repo.updateTaskStatus(
      taskId,
      detail.validation.canConfirm ? 'DRAFT_READY' : 'NEEDS_INPUT'
    );
    return {
      detail: this.getTaskDetail(actor, taskId),
      review: this.getUnifiedReview(actor, taskId),
    };
  }

  /**
   * M1.5.2：提交集中追问的结构化回答（支持按任务/事件/明细范围一次性应用 + 保护已确认字段 + 失效旧确认令牌）。
   */
  submitReviewAnswers(
    actor: ActorContext,
    taskId: string,
    input: {
      expectedRevision: number;
      scenario?: string;
      answers: Array<{
        field: string;
        value: string | number | boolean;
        scope?: 'task' | 'event' | 'item';
        targetIds?: string[];
        eventId?: string | null;
      }>;
    }
  ): { detail: TaskDetailResponse; review: UnifiedReviewResponse } {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);
    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) {
      throw new AppError('NOT_FOUND', `任务草稿不存在: ${taskId}`);
    }
    if (draft.revision !== input.expectedRevision) {
      throw new AppError(
        'CONFLICT_ERROR',
        `草稿版本冲突：期望 revision=${input.expectedRevision}，当前 revision=${draft.revision}，请刷新后重试`
      );
    }

    const employee = this.resolveEmployeeOrThrow(actor);
    const categories = this.repo.listCategories(this.options.environment);
    const allowedCategories = filterAllowedCategories(
      categories,
      employee,
      draft.actor.legalEntityId
    );
    const allowedById = new Map(allowedCategories.map((c) => [c.id, c]));
    const confirmedSet = new Set<string>(draft.confirmedFields ?? []);

    let nextPurpose = draft.purpose;
    let nextItems = draft.items.map((it) => ({ ...it, fields: { ...it.fields } }));
    const currentEvents =
      draft.events && draft.events.length > 0
        ? draft.events
        : buildEventGroupCandidates({
            draft,
            invoices: this.repo.listInvoicesByTask(taskId),
            categories,
          });

    const resolveTargetItemIds = (ans: {
      scope?: 'task' | 'event' | 'item';
      targetIds?: string[];
      eventId?: string | null;
    }): Set<string> => {
      if (ans.targetIds && ans.targetIds.length > 0) {
        const validItemIds = new Set(nextItems.map((it) => it.id));
        const filtered = ans.targetIds.filter((id) => validItemIds.has(id));
        if (filtered.length > 0) return new Set(filtered);
      }
      if (ans.eventId) {
        const ev = currentEvents.find((e) => e.id === ans.eventId);
        if (ev && ev.itemIds.length > 0) return new Set(ev.itemIds);
      }
      return new Set(nextItems.map((it) => it.id));
    };

    const resolveScenarioCategoryId = (scenarioValue: string): string | null => {
      const patterns: Record<string, RegExp> = {
        business_travel: /差旅餐|出差补贴|差旅餐饮|餐补/,
        client_entertainment: /招待|接待/,
        team_building: /团建|福利/,
        overtime_meal: /加班|工作餐|误餐/,
        city_commute: /市内交通|交通费/,
      };
      const re = patterns[scenarioValue];
      if (!re) return null;
      const found = allowedCategories.find((c) => re.test(`${c.name} ${c.description}`));
      return found?.id ?? null;
    };

    const scenarioDefaultPurpose: Record<string, string> = {
      business_travel: '出差期间公务报销',
      client_entertainment: '商务接待客户餐饮',
      team_building: '部门团建活动',
      overtime_meal: '加班工作餐',
      city_commute: '市内公务出行交通',
    };

    for (const ans of input.answers) {
      const field = ans.field.trim();
      const rawVal = typeof ans.value === 'string' ? ans.value.trim() : ans.value;
      if (rawVal === '' || rawVal === null || rawVal === undefined) continue;

      if (field === 'purpose') {
        nextPurpose = String(rawVal);
        confirmedSet.add('draft:purpose');
        continue;
      }

      if (field === 'businessScenario') {
        const scenarioKey = String(rawVal);
        const mappedCatId = resolveScenarioCategoryId(scenarioKey);
        const targetIds = resolveTargetItemIds(ans);
        if (!nextPurpose.trim() && scenarioDefaultPurpose[scenarioKey]) {
          nextPurpose = scenarioDefaultPurpose[scenarioKey]!;
        }
        nextItems = nextItems.map((it) => {
          if (!targetIds.has(it.id)) return it;
          const nextCat = mappedCatId ?? it.categoryId;
          if (mappedCatId) confirmedSet.add(`item:${it.id}:categoryId`);
          return {
            ...it,
            categoryId: nextCat,
            fields: {
              ...it.fields,
              businessScenario: scenarioKey,
            },
          };
        });
        continue;
      }

      if (field === 'categoryId') {
        const catId = String(rawVal);
        if (!allowedById.has(catId)) {
          throw new AppError(
            'FORBIDDEN_ERROR',
            `所选费用类别 ${catId} 不在当前员工或法人授权范围内`
          );
        }
        const targetIds = resolveTargetItemIds(ans);
        nextItems = nextItems.map((it) => {
          if (!targetIds.has(it.id)) return it;
          confirmedSet.add(`item:${it.id}:categoryId`);
          return { ...it, categoryId: catId };
        });
        continue;
      }

      // 动态必填字段（例如 travelApplicationId、city、route、nights、guestCompany、guestCount）
      const targetIds = resolveTargetItemIds(ans);
      const coerced =
        (field === 'nights' || field === 'guestCount') && typeof rawVal === 'string'
          ? Number(rawVal)
          : rawVal;
      nextItems = nextItems.map((it) => {
        if (!targetIds.has(it.id)) return it;
        confirmedSet.add(`item:${it.id}:field:${field}`);
        return {
          ...it,
          fields: {
            ...it.fields,
            [field]: Number.isNaN(coerced as number) ? rawVal : coerced,
          },
        };
      });
    }

    const updatedEvents = currentEvents.map((ev) => {
      const travelAns = input.answers.find((a) => a.field === 'travelApplicationId');
      if (travelAns && (!travelAns.eventId || travelAns.eventId === ev.id)) {
        return { ...ev, travelApplicationId: String(travelAns.value).trim() || ev.travelApplicationId };
      }
      return ev;
    });

    this.repo.saveDraftWithOptimisticLock(
      {
        ...draft,
        purpose: nextPurpose,
        items: nextItems,
        totalAmount: sumMoney(nextItems.map((i) => i.amount)),
        events: updatedEvents,
        confirmedFields: [...confirmedSet],
      },
      input.expectedRevision
    );
    this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());

    const refreshed = this.getTaskDetail(actor, taskId);
    this.repo.updateTaskStatus(
      taskId,
      refreshed.validation.canConfirm ? 'DRAFT_READY' : 'NEEDS_INPUT'
    );
    return {
      detail: this.getTaskDetail(actor, taskId),
      review: this.getUnifiedReview(actor, taskId),
    };
  }

  /**
   * M1.5.2：统一确定性报销分析编排入口（INGEST → RECOGNIZE → NORMALIZE → GROUP_CANDIDATES → CLASSIFY → VALIDATE → READY/NEEDS_INPUT）。
   * - 按 inputHash 去重，避免前端或重复点击重复触发多套识别/LLM 链路；
   * - 严守员工已确认字段保护，不得因重新分析静默覆盖人工确认内容；
   * - 采用乐观锁防并发过期写：分析期间若草稿 revision 已递增，自动丢弃过期结果并标为 STALE_DISCARDED；
   * - 绝不暴露或执行外部财务写入。
   */
  async analyzeTask(
    actor: ActorContext,
    taskId: string,
    options?: {
      userNote?: string;
      scenario?: string;
      forceRecompute?: boolean;
      beforeApplyHook?: () => Promise<void>;
    }
  ): Promise<{
    run: AnalysisRunRecord;
    detail: TaskDetailResponse;
    review: UnifiedReviewResponse;
  }> {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    // 1. 增量识别：仅当存在尚未识别的 STORED 文件时触发识别，避免重复 OCR
    const filesBefore = this.repo.listInvoiceFilesByTask(taskId);
    const hasPendingFiles = filesBefore.some((f) => f.status === 'STORED');
    if (hasPendingFiles) {
      await this.recognizeTask(actor, taskId);
    }

    const baseDraft = this.repo.getDraftByTaskId(taskId);
    if (!baseDraft) {
      throw new AppError('NOT_FOUND', `任务草稿不存在: ${taskId}`);
    }
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    const startRevision = baseDraft.revision;
    const confirmedSet = new Set<string>(baseDraft.confirmedFields ?? []);
    const userNote = options?.userNote?.trim() ?? '';
    const scenario = options?.scenario?.trim() ?? '';

    // 2. 计算只读 inputHash 用于分析去重（基于文件、发票、员工已确认字段、业务说明与场景，避免相同输入重复调 LLM）
    const computeInputHash = (d: ReimbursementDraft) =>
      createHash('sha256')
        .update(
          JSON.stringify({
            legalEntityId: d.actor.legalEntityId,
            confirmedFields: [...(d.confirmedFields ?? [])].sort(),
            confirmedSnapshot: (d.confirmedFields ?? []).sort().map((k) => {
              if (k === 'draft:purpose') return `${k}=${d.purpose}`;
              if (k === 'draft:legalEntityId') return `${k}=${d.actor.legalEntityId}`;
              return k;
            }),
            fileDigests: files.map((f) => `${f.id}:${f.sha256}:${f.status}`).sort(),
            invoiceDigests: invoices
              .map(
                (i) =>
                  `${i.id}:${i.status}:${i.invoiceNumber ?? ''}:${i.totalAmount ?? ''}:${i.goodsName ?? ''}:${i.buyerTaxNumber ?? ''}`
              )
              .sort(),
            userNote,
            scenario,
          })
        )
        .digest('hex');
    const inputHash = computeInputHash(baseDraft);

    if (!options?.forceRecompute) {
      const cached = this.repo.findCompletedAnalysisRunByHash(taskId, inputHash);
      if (cached) {
        const dedupedRun: AnalysisRunRecord = { ...cached, deduplicated: true };
        return {
          run: dedupedRun,
          detail: this.getTaskDetail(actor, taskId),
          review: this.getUnifiedReview(actor, taskId),
        };
      }
    }

    const now = new Date().toISOString();
    const runId = `RUN-${randomUUID().slice(0, 12).toUpperCase()}`;
    const initialRun: AnalysisRunRecord = {
      id: runId,
      taskId,
      tenantId: actor.tenantId,
      environment: this.options.environment,
      employeeId: actor.employeeId,
      revision: startRevision,
      appliedRevision: null,
      inputHash,
      stage: 'CLASSIFY',
      status: 'RUNNING',
      deduplicated: false,
      invoiceIds: invoices.map((i) => i.id),
      events: [],
      suggestedPatches: [],
      issues: [],
      questions: [],
      summary: '正在整理票据并执行确定性规则预审…',
      sources: [],
      policyVersion: baseDraft.policyVersion || DEFAULT_POLICY_VERSION,
      modelTraceId: null,
      errorCode: null,
      errorMessage: null,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.createAnalysisRun(initialRun);

    try {
      const employee = this.resolveEmployeeOrThrow(actor);
      const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
      const selectedOrg = orgs.find(
        (o) => o.legalEntityId === baseDraft.actor.legalEntityId
      );
      const categories = this.repo.listCategories(this.options.environment);
      const allowedCategories = filterAllowedCategories(
        categories,
        employee,
        baseDraft.actor.legalEntityId
      );
      const allowedCategoryIds = new Set(allowedCategories.map((c) => c.id));
      const formSchemas = this.repo.listFormSchemas(this.options.environment);
      const rules = this.repo.listClassificationRules(this.options.environment);
      const preValidation = this.evaluateValidation(
        actor,
        this.repo.getTask(taskId)!,
        baseDraft,
        files,
        invoices
      );

      const history = [...(this.dialogueCache.get(taskId) ?? [])];
      const effectiveNote =
        userNote ||
        (scenario === 'business_travel'
          ? '因公出差报销'
          : scenario === 'client_entertainment'
            ? '商务招待客户'
            : scenario === 'city_commute'
              ? '市内公务打车'
              : '');

      let modelTraceId: string | null = null;
      const sources = new Set<string>(['rule_engine', 'voucher_policy']);
      let analysisResult: Awaited<ReturnType<AiReimbursementAnalyzer['analyze']>> | null =
        null;

      if (baseDraft.items.length > 0 && invoices.length > 0) {
        // M1.5.3 确定性证据评分 + 规则优先路由：
        // 先硬过滤授权类别与板块，再结合发票关键词、事由、规则/制度、已确认记忆与财务负样本评分
        const sectorProfile = resolveLegalEntitySectorProfile({
          legalEntityName: selectedOrg?.legalEntityName ?? employee.legalEntityName,
          taxNumber: selectedOrg?.taxNumber ?? invoices[0]?.buyerTaxNumber,
        });
        const sectorAllowedCategories = filterCategoriesByLegalEntityProfile(
          allowedCategories,
          sectorProfile
        );
        const feedbackHistory = this.repo.listClassificationFeedback(
          this.options.environment,
          200
        );
        const querySeed = [
          baseDraft.purpose,
          effectiveNote,
          ...invoices.map((inv) => `${inv.goodsName ?? ''} ${inv.sellerName ?? ''}`),
        ]
          .filter(Boolean)
          .join(' ');
        const similarMemories = this.memoryService
          ? this.memoryService.searchSimilarCases(
              actor,
              employee.departmentId,
              querySeed,
              5,
              { legalEntityId: baseDraft.actor.legalEntityId }
            )
          : { personalPreferences: [], approvedDeptCases: [], precedenceNotice: '' };

        const scoringResults: EvidenceScoringResult[] = baseDraft.items.map((item) =>
          scoreExpenseItemCandidates({
            item,
            invoices,
            taskPurpose: baseDraft.purpose,
            scenario: scenario || null,
            dialogueText: effectiveNote || null,
            allowedCategories: sectorAllowedCategories,
            rules,
            policyCitations: preValidation.policyCitations ?? [],
            approvedDeptCases: similarMemories.approvedDeptCases,
            activePersonalPrefs: similarMemories.personalPreferences,
            feedbackHistory,
            departmentId: employee.departmentId,
          })
        );
        sources.add('evidence_scoring');
        if (similarMemories.approvedDeptCases.length > 0) sources.add('memory_l3');
        if (similarMemories.personalPreferences.length > 0) sources.add('memory_l2');

        // 规则优先路由：全部明细均为高确定性 AUTO_DRAFT（>=90 且分差足够且无关键冲突）且无新自然语言说明 -> 直接跳过 LLM（0 Token）
        const allAutoRuleResolved =
          !userNote &&
          scoringResults.length > 0 &&
          scoringResults.every(
            (sr) =>
              sr.decision === 'AUTO_DRAFT' &&
              !sr.requiresLlmDisambiguation &&
              Boolean(sr.topCategoryId)
          );

        if (allAutoRuleResolved) {
          sources.add('rule_first_zero_llm');
          const catMap = new Map(sectorAllowedCategories.map((c) => [c.id, c]));
          const itemPatches = scoringResults.map((sr) => {
            const item = baseDraft.items.find((it) => it.id === sr.itemId)!;
            const top = sr.candidates[0];
            const alts = sr.candidates
              .slice(1, 3)
              .filter((c) => c.score > 0)
              .map((c) => c.categoryId);
            const missingFields = computeMissingFormFields(
              sr.topCategoryId,
              item.fields,
              formSchemas
            );
            const evidenceText = top?.evidence.join('；') || '命中确定性规则与证据评分';
            return {
              itemId: sr.itemId,
              recommendedCategoryId: sr.topCategoryId,
              alternatives: alts,
              purpose: null,
              extractedFields: {},
              reason: `[规则优先·证据分 ${sr.topScore}/100] ${evidenceText}`,
              missingFields,
              needsReview: true,
              question: null,
            };
          });
          const recommendations: ClassificationRecommendation[] = itemPatches.map((p) => ({
            itemId: p.itemId,
            recommendedCategoryId: p.recommendedCategoryId,
            alternatives: p.alternatives,
            reason: p.reason,
            missingFields: p.missingFields,
            question: p.question,
            needsReview: true,
            source: 'rule',
            ruleVersion: baseDraft.policyVersion || DEFAULT_POLICY_VERSION,
          }));
          const summaryCats = itemPatches
            .map((p) => catMap.get(p.recommendedCategoryId ?? '')?.name ?? p.recommendedCategoryId)
            .filter(Boolean)
            .join('、');
          const requiredAttachments = [
            ...new Set(
              (preValidation.policyCitations ?? []).flatMap(
                (c) => c.requiredAttachments ?? []
              )
            ),
          ];
          analysisResult = {
            report: {
              engine: 'rule_fallback',
              model: null,
              summary: `确定性规则与多维证据评分高置信直出（已跳过大模型调用，0 Token）：推荐类别【${summaryCats}】`,
              suggestedDraftPurpose: effectiveNote || null,
              riskAlerts: [],
              followUpQuestions: [],
              citations: preValidation.policyCitations ?? [],
              requiredAttachments,
              fallbackReason: null,
              analyzedAt: new Date().toISOString(),
            },
            assistantReply: `已通过确定性规则与多维证据评分完成分类建议（${summaryCats}），无需额外大模型调用。请核对后由您本人确认提交。`,
            draftPurpose: effectiveNote || null,
            itemPatches,
            recommendations,
            extractedFieldsSummary: {},
            modelTraceId: null,
          };
        } else {
          modelTraceId = `ANA-${randomUUID().slice(0, 10)}`;
          analysisResult = await this.aiAnalyzer.analyze({
            taskPurpose: baseDraft.purpose,
            items: baseDraft.items,
            invoices,
            dialogueHistory: history.map((m) => ({ role: m.role, content: m.content })),
            latestUserMessage: effectiveNote || undefined,
            employee,
            legalEntityId: baseDraft.actor.legalEntityId,
            legalEntityName: selectedOrg?.legalEntityName ?? employee.legalEntityName,
            legalEntityTaxNumber: selectedOrg?.taxNumber ?? null,
            categories,
            formSchemas,
            rules,
            applicablePolicies: preValidation.policyCitations ?? [],
            actor,
            taskId,
            promptVersion: 'ai-analyzer-v1.5.3',
          });
          if (analysisResult.modelTraceId) {
            modelTraceId = analysisResult.modelTraceId;
          }
          sources.add(
            analysisResult.report.engine === 'llm' ? 'llm_assistant' : 'rule_fallback'
          );
        }
      }

      // 测试钩子：允许验证分析执行期间用户并发编辑草稿时，过期结果必须被丢弃
      if (options?.beforeApplyHook) {
        await options.beforeApplyHook();
      }

      // 3. 乐观锁检查：如果分析期间草稿已经被员工修改，立即丢弃过期结果，绝不覆盖新版本！
      const latestDraft = this.repo.getDraftByTaskId(taskId)!;
      if (latestDraft.revision !== startRevision) {
        const discarded: AnalysisRunRecord = {
          ...initialRun,
          stage: 'VALIDATE',
          status: 'STALE_DISCARDED',
          summary: `分析期间草稿已更新至 revision=${latestDraft.revision}（分析起点 revision=${startRevision}），已安全丢弃过期分析结果以保护您的最新修改`,
          sources: [...sources],
          modelTraceId,
          updatedAt: new Date().toISOString(),
        };
        this.repo.updateAnalysisRun(discarded);
        return {
          run: discarded,
          detail: this.getTaskDetail(actor, taskId),
          review: this.getUnifiedReview(actor, taskId),
        };
      }

      // 4. 在保护员工已确认字段的前提下计算可应用补丁
      const suggestedPatches: AnalysisSuggestedPatch[] = [];
      let nextPurpose = baseDraft.purpose;
      let draftChanged = false;

      if (analysisResult?.draftPurpose?.trim()) {
        const suggestedPurpose = analysisResult.draftPurpose.trim();
        if (confirmedSet.has('draft:purpose')) {
          if (suggestedPurpose !== baseDraft.purpose) {
            suggestedPatches.push({
              targetType: 'draft',
              targetId: baseDraft.id,
              field: 'purpose',
              suggestedValue: suggestedPurpose,
              reason: '分析建议更新报销事由',
              applied: false,
              skippedReason: '员工已手动确认报销事由，禁止自动覆盖',
            });
          }
        } else if (suggestedPurpose !== baseDraft.purpose) {
          nextPurpose = suggestedPurpose;
          draftChanged = true;
          suggestedPatches.push({
            targetType: 'draft',
            targetId: baseDraft.id,
            field: 'purpose',
            suggestedValue: suggestedPurpose,
            reason: '依据发票与业务说明生成报销事由',
            applied: true,
          });
        }
      } else if (effectiveNote && !baseDraft.purpose.trim() && !confirmedSet.has('draft:purpose')) {
        nextPurpose = effectiveNote;
        draftChanged = true;
      }

      const patchByItemId = new Map(
        (analysisResult?.itemPatches ?? []).map((p) => [p.itemId, p])
      );
      const validItemIds = new Set(baseDraft.items.map((it) => it.id));

      const nextItems = baseDraft.items.map((item) => {
        if (!validItemIds.has(item.id)) return item;
        const patch = patchByItemId.get(item.id);
        if (!patch) return item;

        let nextCat = item.categoryId;
        if (patch.recommendedCategoryId && allowedCategoryIds.has(patch.recommendedCategoryId)) {
          if (confirmedSet.has(`item:${item.id}:categoryId`)) {
            if (patch.recommendedCategoryId !== item.categoryId) {
              suggestedPatches.push({
                targetType: 'item',
                targetId: item.id,
                field: 'categoryId',
                suggestedValue: patch.recommendedCategoryId,
                reason: patch.reason,
                applied: false,
                skippedReason: '员工已手动确认该明细费用类别，保留人工选择',
              });
            }
          } else if (
            patch.recommendedCategoryId !== item.categoryId &&
            (analysisResult?.report.engine === 'llm' || !item.categoryId)
          ) {
            nextCat = patch.recommendedCategoryId;
            draftChanged = true;
            suggestedPatches.push({
              targetType: 'item',
              targetId: item.id,
              field: 'categoryId',
              suggestedValue: patch.recommendedCategoryId,
              reason: patch.reason,
              applied: true,
            });
          }
        }

        let nextItemPurpose = item.purpose;
        if (patch.purpose?.trim()) {
          if (confirmedSet.has(`item:${item.id}:purpose`)) {
            if (patch.purpose.trim() !== item.purpose) {
              suggestedPatches.push({
                targetType: 'item',
                targetId: item.id,
                field: 'purpose',
                suggestedValue: patch.purpose.trim(),
                reason: '分析建议明细用途',
                applied: false,
                skippedReason: '员工已手动确认该明细用途，保留人工选择',
              });
            }
          } else if (!item.purpose.trim() || analysisResult?.report.engine === 'llm') {
            if (patch.purpose.trim() !== item.purpose) {
              nextItemPurpose = patch.purpose.trim();
              draftChanged = true;
            }
          }
        }

        const nextFields: Record<string, unknown> = { ...item.fields };
        for (const [fk, fv] of Object.entries(patch.extractedFields ?? {})) {
          if (fv === undefined || fv === null || fv === '') continue;
          if (confirmedSet.has(`item:${item.id}:field:${fk}`)) {
            if (item.fields[fk] !== fv) {
              suggestedPatches.push({
                targetType: 'item',
                targetId: item.id,
                field: fk,
                suggestedValue: fv,
                reason: '分析提取动态字段',
                applied: false,
                skippedReason: '员工已手动确认该字段，保留人工选择',
              });
            }
            continue;
          }
          if (nextFields[fk] !== fv) {
            nextFields[fk] = fv;
            draftChanged = true;
            suggestedPatches.push({
              targetType: 'item',
              targetId: item.id,
              field: fk,
              suggestedValue: fv,
              reason: '从说明中提取必填字段',
              applied: true,
            });
          }
        }

        return {
          ...item,
          categoryId: nextCat,
          purpose: nextItemPurpose,
          fields: nextFields,
        };
      });

      const candidateDraft: ReimbursementDraft = {
        ...baseDraft,
        purpose: nextPurpose,
        items: nextItems,
        totalAmount: sumMoney(nextItems.map((i) => i.amount)),
      };

      // 5. 生成/保留报销业务事件归组
      const events = buildEventGroupCandidates({
        draft: candidateDraft,
        invoices,
        categories,
        userNote: effectiveNote,
        scenario: scenario || null,
      });

      const eventsChanged =
        JSON.stringify(baseDraft.events ?? []) !== JSON.stringify(events);
      let appliedRevision = startRevision;

      if (draftChanged || eventsChanged) {
        const savedDraft = this.repo.saveDraftWithOptimisticLock(
          {
            ...candidateDraft,
            events,
            confirmedFields: [...confirmedSet],
          },
          startRevision
        );
        appliedRevision = savedDraft.revision;
        this.repo.invalidateConfirmationTokensForTask(taskId, new Date().toISOString());
      }

      if (analysisResult) {
        this.recommendationsCache.set(taskId, analysisResult.recommendations);
        this.aiAnalysisCache.set(taskId, analysisResult.report);
      }

      const finalDetail = this.getTaskDetail(actor, taskId);
      const hasUnclassified = finalDetail.draft.items.some((it) => !it.categoryId);
      this.repo.updateTaskStatus(
        taskId,
        finalDetail.validation.canConfirm && !hasUnclassified ? 'DRAFT_READY' : 'NEEDS_INPUT'
      );

      const finalReview = this.getUnifiedReview(actor, taskId);
      const completedRun: AnalysisRunRecord = {
        ...initialRun,
        appliedRevision,
        stage: finalReview.stage,
        status: 'COMPLETED',
        events: finalReview.events,
        suggestedPatches,
        issues: finalReview.issues,
        questions: finalReview.questions,
        summary: finalReview.summary,
        sources: [...sources],
        modelTraceId,
        updatedAt: new Date().toISOString(),
      };
      this.repo.updateAnalysisRun(completedRun);

      return {
        run: completedRun,
        detail: this.getTaskDetail(actor, taskId),
        review: finalReview,
      };
    } catch (err) {
      const appErr = isAppError(err)
        ? err
        : new AppError('INTERNAL_ERROR', err instanceof Error ? err.message : '分析失败');
      this.repo.updateAnalysisRun({
        ...initialRun,
        stage: 'VALIDATE',
        status: 'FAILED',
        summary: `分析执行异常：${appErr.message}`,
        errorCode: appErr.code,
        errorMessage: appErr.message,
        updatedAt: new Date().toISOString(),
      });
      throw err;
    }
  }

  getAnalysisRun(actor: ActorContext, taskId: string, runId: string): AnalysisRunRecord {
    this.assertTaskAccess(actor, taskId);
    const run = this.repo.getAnalysisRun(runId);
    if (!run || run.taskId !== taskId) {
      throw new AppError('NOT_FOUND', `分析记录不存在: ${runId}`);
    }
    return run;
  }

  createConfirmationPreview(actor: ActorContext, taskId: string): ConfirmationPreview {
    const task = this.assertTaskAccess(actor, taskId);
    this.assertTaskEditable(task);

    const draft = this.repo.getDraftByTaskId(taskId)!;
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    const validation = this.evaluateValidation(actor, task, draft, files, invoices);

    if (!validation.canConfirm) {
      const errorMessages = validation.issues
        .filter((i) => i.severity === 'error')
        .map((i) => i.message)
        .join('；');
      throw new AppError(
        'VALIDATION_ERROR',
        `草稿校验未通过，无法生成确认预览：${errorMessages}`,
        { details: { issues: validation.issues } }
      );
    }

    const employee = this.resolveEmployeeOrThrow(actor);
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const legalEntityName =
      orgs.find((o) => o.legalEntityId === draft.actor.legalEntityId)?.legalEntityName ??
      employee.legalEntityName;
    const categories = this.repo.listCategories(this.options.environment);

    const summary = buildConfirmationSummary({
      draft,
      employee,
      legalEntityName,
      categories,
      invoices,
    });

    const creds = generateConfirmationCredentials(this.options.confirmationTtlMs);
    const now = new Date().toISOString();

    this.repo.withTransaction(() => {
      this.repo.invalidateConfirmationTokensForTask(taskId, now);
      this.repo.createConfirmationToken({
        token: creds.token,
        taskId,
        tenantId: actor.tenantId,
        employeeId: actor.employeeId,
        environment: this.options.environment,
        revision: draft.revision,
        nonce: creds.nonce,
        summaryHash: summary.summaryHash,
        summary,
        expiresAt: creds.expiresAt,
        usedAt: null,
        invalidatedAt: null,
        createdAt: now,
      });
      this.repo.updateTaskStatus(taskId, 'AWAITING_CONFIRMATION');
    });

    return {
      token: creds.token,
      nonce: creds.nonce,
      expiresAt: creds.expiresAt,
      summary,
    };
  }

  async confirmTask(
    actor: ActorContext,
    taskId: string,
    input: {
      token: string;
      nonce: string;
      expectedRevision: number;
      confirmedByUser: true;
    },
    options?: { waitForExecution?: boolean }
  ): Promise<{
    accepted: boolean;
    idempotentReplay: boolean;
    task: ReimbursementTaskRecord;
    steps: TaskStepRecord[];
  }> {
    const task = this.assertTaskAccess(actor, taskId);

    // 生产写操作硬拦截（T15）
    if (this.options.environment === 'production' && !this.options.enableProductionWrites) {
      throw new AppError(
        'FORBIDDEN_ERROR',
        'M1 默认禁止在 production 环境执行报销确认与外部写入（ENABLE_PRODUCTION_WRITES=false）'
      );
    }

    const tokenRec = this.repo.getConfirmationToken(input.token);
    if (!tokenRec || tokenRec.taskId !== taskId) {
      throw new AppError('VALIDATION_ERROR', '确认令牌无效或不属于当前任务');
    }

    if (
      tokenRec.tenantId !== actor.tenantId ||
      tokenRec.employeeId !== actor.employeeId ||
      tokenRec.environment !== this.options.environment
    ) {
      throw new AppError('FORBIDDEN_ERROR', '确认令牌与当前用户身份或运行环境不匹配');
    }

    if (tokenRec.nonce !== input.nonce) {
      throw new AppError('VALIDATION_ERROR', '确认一次性 nonce 校验失败');
    }

    // 幂等双击保护（T09）：同一确认令牌重复到达直接返回原任务结果，绝不二次入队或重复写入
    if (tokenRec.usedAt) {
      if (options?.waitForExecution) {
        await this.queue.drain();
      }
      return {
        accepted: true,
        idempotentReplay: true,
        task: this.repo.getTask(taskId)!,
        steps: this.repo.listTaskSteps(taskId),
      };
    }

    if (tokenRec.invalidatedAt) {
      throw new AppError(
        'CONFLICT_ERROR',
        '该确认预览已因草稿修改而失效，请重新生成确认预览后再确认'
      );
    }

    if (Date.parse(tokenRec.expiresAt) <= Date.now()) {
      throw new AppError('CONFLICT_ERROR', '确认令牌已过期，请重新生成确认预览');
    }

    const draft = this.repo.getDraftByTaskId(taskId)!;
    if (
      draft.revision !== input.expectedRevision ||
      tokenRec.revision !== draft.revision
    ) {
      throw new AppError(
        'CONFLICT_ERROR',
        `草稿版本已变更（当前 revision=${draft.revision}，确认令牌绑定 revision=${tokenRec.revision}），旧确认已失效`
      );
    }

    // 重新计算摘要哈希确保预览后未被任何路径篡改
    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    const validation = this.evaluateValidation(actor, task, draft, files, invoices);
    if (!validation.canConfirm) {
      throw new AppError('VALIDATION_ERROR', '提交前二次校验未通过，已阻止执行');
    }

    const employee = this.resolveEmployeeOrThrow(actor);
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const legalEntityName =
      orgs.find((o) => o.legalEntityId === draft.actor.legalEntityId)?.legalEntityName ??
      employee.legalEntityName;
    const recomputedSummary = buildConfirmationSummary({
      draft,
      employee,
      legalEntityName,
      categories: this.repo.listCategories(this.options.environment),
      invoices,
    });

    if (recomputedSummary.summaryHash !== tokenRec.summaryHash) {
      throw new AppError('CONFLICT_ERROR', '确认摘要哈希不一致，草稿内容已发生变化');
    }

    const now = new Date().toISOString();
    let shouldEnqueue = false;

    // 事务原子标记令牌已消费 + 锁定任务进入 QUEUED
    this.repo.withTransaction(() => {
      const marked = this.repo.markConfirmationTokenUsed(input.token, now);
      if (!marked) {
        shouldEnqueue = false;
        return;
      }
      this.repo.updateTaskStatus(taskId, 'QUEUED', {
        expectedRevision: draft.revision,
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      shouldEnqueue = true;
    });

    if (!shouldEnqueue) {
      return {
        accepted: true,
        idempotentReplay: true,
        task: this.repo.getTask(taskId)!,
        steps: this.repo.listTaskSteps(taskId),
      };
    }

    const executionPromise = this.queue.enqueue(taskId, () => this.executeTaskWorkflow(taskId));
    if (options?.waitForExecution) {
      await executionPromise;
    }

    return {
      accepted: true,
      idempotentReplay: false,
      task: this.repo.getTask(taskId)!,
      steps: this.repo.listTaskSteps(taskId),
    };
  }

  /**
   * 进程启动崩溃恢复（T13）：
   * 扫描未完成的 QUEUED / EXECUTING 任务；对于未知状态的步骤先核对再继续，绝不重复创建。
   */
  async recoverUnfinishedTasksOnStartup(): Promise<{ recoveredTaskIds: string[] }> {
    const unfinished = this.repo.listUnfinishedTasks(this.options.environment);
    const recoveredTaskIds: string[] = [];
    for (const task of unfinished) {
      recoveredTaskIds.push(task.id);
      await this.queue.enqueue(task.id, () => this.executeTaskWorkflow(task.id, true));
    }
    return { recoveredTaskIds };
  }

  async reconcileTask(actor: ActorContext, taskId: string): Promise<TaskDetailResponse> {
    const task = this.assertTaskAccess(actor, taskId);
    const steps = this.repo.listTaskSteps(taskId);
    const actorCtx: ActorContext = {
      tenantId: task.tenantId,
      employeeId: task.employeeId,
      organizationId: task.organizationId,
      legalEntityId: task.legalEntityId,
      environment: task.environment,
    };

    let reconciledAnyUnknown = false;
    let hasRemainingUnknown = false;

    for (const step of steps) {
      if (step.status === 'UNKNOWN_RESULT' || step.status === 'RUNNING') {
        const queryResult = await this.invokeAdapterLogged(
          taskId,
          'queryOperation',
          'POST',
          'adapter.queryOperation',
          { operationKey: step.operationKey },
          () => this.adapter.queryOperation(actorCtx, { operationKey: step.operationKey })
        );
        if (queryResult.found && queryResult.externalObjectId) {
          this.repo.updateTaskStep(step.id, {
            status: 'RECONCILED',
            externalObjectId: queryResult.externalObjectId,
            externalStatus: queryResult.status,
            errorCode: null,
            errorMessage: null,
            reconciliationInfo: {
              reconciledAt: new Date().toISOString(),
              details: queryResult.details ?? null,
            },
          });
          reconciledAnyUnknown = true;
        } else {
          hasRemainingUnknown = true;
        }
      }
    }

    // 如果所有未知步骤都已成功核对，可以安全继续未执行的剩余步骤
    if (
      reconciledAnyUnknown &&
      !hasRemainingUnknown &&
      task.status === 'RECONCILIATION_REQUIRED'
    ) {
      this.repo.updateTaskStatus(taskId, 'QUEUED', {
        lastErrorCode: null,
        lastErrorMessage: null,
      });
      await this.queue.enqueue(taskId, () => this.executeTaskWorkflow(taskId, true));
    } else if (task.status === 'SUBMITTED' && task.externalApprovalInstanceId) {
      // 查询并刷新真实审批状态（独立于提交状态）
      const queryResult = await this.invokeAdapterLogged(
        taskId,
        'queryOperation',
        'POST',
        'adapter.queryOperation',
        { externalObjectId: task.externalApprovalInstanceId },
        () =>
          this.adapter.queryOperation(actorCtx, {
            externalObjectId: task.externalApprovalInstanceId!,
            objectType: 'APPROVAL',
          })
      );
      if (queryResult.found && queryResult.approvalStatus) {
        this.repo.updateTaskStatus(taskId, 'SUBMITTED', {
          approvalStatus: queryResult.approvalStatus,
        });
      }
    }

    return this.getTaskDetail(actor, taskId);
  }

  async retryTask(
    actor: ActorContext,
    taskId: string,
    options?: { waitForExecution?: boolean }
  ): Promise<TaskDetailResponse> {
    const task = this.assertTaskAccess(actor, taskId);
    const steps = this.repo.listTaskSteps(taskId);

    // 严禁对未知写入结果盲目重试！
    const unknownSteps = steps.filter(
      (s) => s.status === 'UNKNOWN_RESULT' || s.status === 'RUNNING'
    );
    if (unknownSteps.length > 0 || task.status === 'RECONCILIATION_REQUIRED') {
      throw new AppError(
        'CONFLICT_ERROR',
        '任务存在未知写入结果的步骤，系统禁止盲目重试！请先执行「外部核对 (reconcile)」确认是否已创建成功。'
      );
    }

    if (task.status !== 'FAILED_RETRYABLE') {
      throw new AppError(
        'VALIDATION_ERROR',
        `当前任务状态为 ${task.status}，仅 FAILED_RETRYABLE 状态允许安全重试`
      );
    }

    this.repo.updateTaskStatus(taskId, 'QUEUED', {
      lastErrorCode: null,
      lastErrorMessage: null,
    });
    const p = this.queue.enqueue(taskId, () => this.executeTaskWorkflow(taskId, false));
    if (options?.waitForExecution) {
      await p;
    }
    return this.getTaskDetail(actor, taskId);
  }

  /**
   * 接口实验室白名单调用器（非任意 URL 代理；写操作需人工二次确认标志）。
   */
  async runLabOperation(
    actor: ActorContext,
    operation: string,
    input: { confirmWrite: boolean; payload: Record<string, unknown> }
  ): Promise<{
    operation: string;
    isMock: boolean;
    durationMs: number;
    success: boolean;
    result?: unknown;
    error?: Record<string, unknown>;
  }> {
    const meta = LAB_OPERATIONS[operation];
    if (!meta) {
      throw new AppError('VALIDATION_ERROR', `非法的接口实验室操作（不在白名单中）: ${operation}`);
    }

    if (this.options.environment === 'production' && meta.isWrite) {
      const err = new AppError(
        'FORBIDDEN_ERROR',
        `生产环境已硬禁用接口实验室写操作 [${meta.label}]`
      );
      return {
        operation,
        isMock: false,
        durationMs: 0,
        success: false,
        error: err.toJSON(),
      };
    }

    if (meta.isWrite && !input.confirmWrite) {
      throw new AppError(
        'VALIDATION_ERROR',
        `操作 [${meta.label}] 具有写入副作用，必须勾选人工确认（confirmWrite=true）后方可执行`
      );
    }

    const ctx: ActorContext = { ...actor, environment: this.options.environment };
    const started = Date.now();
    const traceId = `LAB-${randomUUID().slice(0, 10)}`;

    try {
      let result: unknown;
      switch (operation) {
        case 'capabilities':
          result = await this.adapter.getCapabilities(ctx);
          break;
        case 'auth':
          if (this.adapter instanceof RealFenbeitongAdapter) {
            result = await this.adapter.fetchAccessToken(Boolean(input.payload.forceRefresh));
          } else {
            result = {
              isMock: true,
              tokenMasked: 'MOCK****TOKEN',
              expiresInSeconds: 7200,
              note: 'Mock 模拟鉴权成功，未访问外部网络',
            };
          }
          break;
        case 'getEmployee':
          result = await this.adapter.getEmployee(ctx);
          break;
        case 'listCategories':
          result = await this.adapter.listCategories(ctx);
          break;
        case 'getFormSchema':
          result = await this.adapter.getFormSchema(
            ctx,
            typeof input.payload.categoryId === 'string'
              ? input.payload.categoryId
              : undefined
          );
          break;
        case 'uploadAttachment': {
          const opKey = `lab:${ctx.employeeId}:att:${String(input.payload.operationKey ?? randomUUID().slice(0, 8))}`;
          result = await this.adapter.uploadAttachment(
            ctx,
            {
              fileId: 'LAB-FILE',
              fileName: String(input.payload.fileName ?? 'lab-sample.pdf'),
              mimeType: 'application/pdf',
              sizeBytes: 128,
              sha256: 'lab-demo-hash',
              content: Buffer.from('%PDF-1.4\n%%EOF'),
            },
            opKey
          );
          break;
        }
        case 'createExpense': {
          const opKey = `lab:${ctx.employeeId}:exp:${String(input.payload.operationKey ?? randomUUID().slice(0, 8))}`;
          result = await this.adapter.createExpense(
            ctx,
            {
              itemId: 'LAB-ITEM',
              categoryId: String(input.payload.categoryId ?? 'MOCK_CITY_TRANSPORT'),
              amount: String(input.payload.amount ?? '50.00'),
              currency: 'CNY',
              purpose: String(input.payload.purpose ?? '接口实验室测试费用'),
              fields: {},
              attachmentIds: [],
              invoiceNumbersMasked: [],
            },
            opKey
          );
          break;
        }
        case 'createReimbursement': {
          if (!this.adapter.createReimbursement) {
            throw new AppError('UNSUPPORTED', '当前适配器不支持独立创建报销单');
          }
          const opKey = `lab:${ctx.employeeId}:rmb:${String(input.payload.operationKey ?? randomUUID().slice(0, 8))}`;
          result = await this.adapter.createReimbursement(
            ctx,
            {
              taskId: 'LAB-TASK',
              purpose: String(input.payload.purpose ?? '接口实验室测试报销单'),
              totalAmount: String(input.payload.totalAmount ?? '50.00'),
              currency: 'CNY',
              expenseIds: Array.isArray(input.payload.expenseIds)
                ? (input.payload.expenseIds as string[])
                : ['LAB-EXP-01'],
            },
            opKey
          );
          break;
        }
        case 'submitReimbursement': {
          if (!this.adapter.submitReimbursement) {
            throw new AppError(
              'UNSUPPORTED',
              '当前适配器不支持独立提交审批（分贝通真实接口由创建报销单触发）'
            );
          }
          const opKey = `lab:${ctx.employeeId}:sub:${String(input.payload.operationKey ?? randomUUID().slice(0, 8))}`;
          result = await this.adapter.submitReimbursement(
            ctx,
            {
              taskId: 'LAB-TASK',
              reimbursementId: String(input.payload.reimbursementId ?? 'MOCK-RMB-LAB'),
            },
            opKey
          );
          break;
        }
        case 'queryOperation':
          result = await this.adapter.queryOperation(ctx, {
            operationKey:
              typeof input.payload.operationKey === 'string'
                ? input.payload.operationKey
                : undefined,
            externalObjectId:
              typeof input.payload.externalObjectId === 'string'
                ? input.payload.externalObjectId
                : undefined,
          });
          break;
      }

      const durationMs = Date.now() - started;
      const safeResult = redactSensitiveData(result);
      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId: null,
        environment: this.options.environment,
        operation: `lab:${operation}`,
        method: meta.isWrite ? 'POST' : 'GET',
        target: `fenbeitong:${this.options.environment}:${operation}`,
        durationMs,
        success: true,
        errorCode: null,
        errorMessage: null,
        requestSummary: redactSensitiveData(input.payload),
        responseSummary:
          typeof safeResult === 'object' && safeResult !== null
            ? (safeResult as Record<string, unknown>)
            : { value: safeResult },
        isMock: this.options.environment === 'mock',
        createdAt: new Date().toISOString(),
      });

      return {
        operation,
        isMock: this.options.environment === 'mock',
        durationMs,
        success: true,
        result: safeResult,
      };
    } catch (err) {
      const durationMs = Date.now() - started;
      const appErr = isAppError(err)
        ? err
        : new AppError('INTERNAL_ERROR', err instanceof Error ? err.message : '未知错误');

      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId: null,
        environment: this.options.environment,
        operation: `lab:${operation}`,
        method: meta.isWrite ? 'POST' : 'GET',
        target: `fenbeitong:${this.options.environment}:${operation}`,
        durationMs,
        success: false,
        errorCode: appErr.code,
        errorMessage: appErr.message,
        requestSummary: redactSensitiveData(input.payload),
        responseSummary: redactSensitiveData(appErr.toJSON()),
        isMock: this.options.environment === 'mock',
        createdAt: new Date().toISOString(),
      });

      return {
        operation,
        isMock: this.options.environment === 'mock',
        durationMs,
        success: false,
        error: appErr.toJSON(),
      };
    }
  }

  private async executeTaskWorkflow(taskId: string, isRecovery = false): Promise<void> {
    const task = this.repo.getTask(taskId);
    if (!task) return;
    if (task.status === 'SUBMITTED' || task.status === 'CANCELLED') return;

    const draft = this.repo.getDraftByTaskId(taskId);
    if (!draft) return;

    const actorCtx: ActorContext = {
      tenantId: task.tenantId,
      employeeId: task.employeeId,
      organizationId: task.organizationId,
      legalEntityId: task.legalEntityId,
      environment: task.environment,
    };

    this.repo.updateTaskStatus(taskId, 'EXECUTING');

    const files = this.repo.listInvoiceFilesByTask(taskId);
    const invoices = this.repo.listInvoicesByTask(taskId);
    const invMap = new Map(invoices.map((i) => [i.id, i]));
    const capabilities = await this.adapter.getCapabilities(actorCtx);

    const attachmentIdByFileId = new Map<string, string>();
    const createdExpenseIds: string[] = [];

    try {
      // 阶段 1：逐份获取分贝通票夹发票 ID（按 operationKey 幂等）
      // 优先通过已开通的 available_list (id=473) 精准匹配员工分贝通票夹中已有的真发票 fb_inv_id，
      // 命中后直接关联绑定、免重复导入（也能绕开 ocr_sync 临时故障）；未命中再走 ocr_sync (source_type=1/2)。
      const allCategories = this.repo.listCategories(this.options.environment);
      const catById = new Map(allCategories.map((c) => [c.id, c]));
      const walletCacheByCategoryCode = new Map<string, FenbeitongWalletInvoice[]>();
      const claimedWalletIds = new Set<string>();

      const resolveWalletMatch = async (
        fileId: string
      ): Promise<FenbeitongWalletInvoice | null> => {
        if (!(this.adapter instanceof RealFenbeitongAdapter)) return null;
        const linkedInv = invoices.find((inv) => inv.fileIds.includes(fileId));
        if (!linkedInv) return null;
        const linkedItem = draft.items.find((it) => it.invoiceIds.includes(linkedInv.id));
        const cat = linkedItem?.categoryId ? catById.get(linkedItem.categoryId) : undefined;
        // available_list 要求传 5 位左右费用类别编码（如 "10010"），不传 24 位 hex form_id
        const categoryCode = cat?.code?.trim();
        if (!categoryCode || /^[0-9a-f]{24}$/i.test(categoryCode)) {
          return null;
        }

        let walletList = walletCacheByCategoryCode.get(categoryCode);
        if (!walletList) {
          try {
            walletList = await this.invokeAdapterLogged(
              taskId,
              'LIST_WALLET_INVOICES',
              'POST',
              `fenbeitong:${this.options.environment}:/openapi/reimbursement/invoice/v1/available_list`,
              { categoryCode, thirdEmployeeId: actorCtx.employeeId },
              () =>
                (this.adapter as RealFenbeitongAdapter).listAvailableWalletInvoices({
                  thirdEmployeeId: actorCtx.employeeId,
                  costCategoryCode: categoryCode,
                  businessType: 1,
                })
            );
          } catch {
            walletList = [];
          }
          walletCacheByCategoryCode.set(categoryCode, walletList);
        }

        const targetNo = linkedInv.invoiceNumber?.trim();
        if (targetNo) {
          const exactByNo = walletList.find(
            (w) =>
              !claimedWalletIds.has(w.fbInvId) &&
              w.invoiceNumber?.trim() === targetNo
          );
          if (exactByNo) {
            claimedWalletIds.add(exactByNo.fbInvId);
            return exactByNo;
          }
        }

        const targetAmt = linkedInv.totalAmount ? Number(linkedInv.totalAmount) : NaN;
        const targetDate = linkedInv.invoiceDate?.trim();
        if (Number.isFinite(targetAmt) && targetAmt > 0 && targetDate) {
          const byDateAndAmt = walletList.find(
            (w) =>
              !claimedWalletIds.has(w.fbInvId) &&
              w.issuedDate?.slice(0, 10) === targetDate &&
              w.totalAmount !== null &&
              Math.abs(w.totalAmount - targetAmt) < 0.005
          );
          if (byDateAndAmt) {
            claimedWalletIds.add(byDateAndAmt.fbInvId);
            return byDateAndAmt;
          }
        }
        return null;
      };

      for (const file of files) {
        const opKey = `op:${taskId}:rev${draft.revision}:att:${file.id}`;
        const extId = await this.executeSingleWriteStep({
          taskId,
          actor: actorCtx,
          stepType: 'UPLOAD_ATTACHMENT',
          operationKey: opKey,
          payloadSummary: {
            fileId: file.id,
            fileName: file.originalName,
            sizeBytes: file.sizeBytes,
            mode: this.options.publicFileBaseUrl ? 'wallet_or_public_url' : 'wallet_or_base64',
          },
          isRecovery,
          call: async () => {
            const matchedWallet = await resolveWalletMatch(file.id);
            if (matchedWallet) {
              return {
                externalId: matchedWallet.fbInvId,
                status: 'MATCHED_WALLET_INVOICE',
                note: `已通过分贝通 available_list 自动匹配到你票夹中的真实发票（${matchedWallet.fbInvId}），免重复导入，直接关联至待报销费用单。`,
              };
            }

            const buf = this.storage.readFile(file.storageKey);
            const publicUrl = this.issueEphemeralFileUrl(file) ?? undefined;
            const res = await this.adapter.uploadAttachment(
              actorCtx,
              {
                fileId: file.id,
                fileName: file.originalName,
                mimeType: file.detectedMimeType,
                sizeBytes: file.sizeBytes,
                sha256: file.sha256,
                content: buf,
                publicUrl,
              },
              opKey
            );

            // 若 ocr_sync 成功入票夹但未在响应中直接回传 fb_inv_id，立即刷新一次票夹 available_list 反查真实 fb_inv_id
            let resolvedExternalId = res.externalAttachmentId;
            let resolvedNote = res.skippedReason;
            if (res.importedToWallet !== false && res.needsWalletLookup) {
              walletCacheByCategoryCode.clear();
              const postImportMatch = await resolveWalletMatch(file.id);
              if (postImportMatch) {
                resolvedExternalId = postImportMatch.fbInvId;
                resolvedNote = `已通过 ocr_sync 导入票夹并自动关联真实票夹发票 ID（${postImportMatch.fbInvId}）。`;
              }
            }

            return {
              externalId: resolvedExternalId,
              status:
                res.importedToWallet === false
                  ? 'SKIPPED_413_NO_PUBLIC_URL'
                  : 'UPLOADED',
              note: resolvedNote,
            };
          },
        });
        attachmentIdByFileId.set(file.id, extId);
      }

      // 阶段 2：逐条创建费用（补齐真实部门 ID 与发票日期，兼容无 third_dept_id 场景）
      const employeeRecord = this.resolveEmployeeOrThrow(actorCtx);
      for (const item of draft.items) {
        const opKey = `op:${taskId}:rev${draft.revision}:exp:${item.id}`;
        const linkedInvoices = item.invoiceIds
          .map((id) => invMap.get(id))
          .filter((x): x is Invoice => Boolean(x));
        const attIds = linkedInvoices.flatMap((inv) =>
          inv.fileIds
            .map((fid) => attachmentIdByFileId.get(fid))
            .filter((x): x is string => Boolean(x))
        );

        const extId = await this.executeSingleWriteStep({
          taskId,
          actor: actorCtx,
          stepType: 'CREATE_EXPENSE',
          operationKey: opKey,
          payloadSummary: {
            itemId: item.id,
            categoryId: item.categoryId,
            amount: item.amount,
            currency: item.currency,
          },
          isRecovery,
          call: async () => {
            const matchedCat = item.categoryId ? catById.get(item.categoryId) : undefined;
            const customAttributions: ExpenseCustomAttributionInput[] = Array.isArray(
              item.fields.customAttributions
            )
              ? (item.fields.customAttributions as Array<Record<string, unknown>>)
                  .filter(
                    (x) =>
                      typeof x.archiveId === 'string' &&
                      x.archiveId.trim() &&
                      typeof x.projectId === 'string' &&
                      x.projectId.trim()
                  )
                  .map((x) => ({
                    archiveId: String(x.archiveId).trim(),
                    projectId: String(x.projectId).trim(),
                    archiveName:
                      typeof x.archiveName === 'string' ? x.archiveName : undefined,
                    projectName:
                      typeof x.projectName === 'string' ? x.projectName : undefined,
                    weight: typeof x.weight === 'number' ? x.weight : 100,
                  }))
              : [];

            const attachmentControlId =
              typeof item.fields.attachmentControlId === 'string' &&
              item.fields.attachmentControlId.trim()
                ? item.fields.attachmentControlId.trim()
                : 'FYFJ__c';
            const supportingAttachmentUrls: ExpenseSupportingAttachmentInput[] = [];
            if (Array.isArray(item.fields.supportingFiles)) {
              for (const sf of item.fields.supportingFiles as Array<
                Record<string, unknown>
              >) {
                if (typeof sf.storageKey !== 'string') continue;
                const url = this.issueEphemeralStorageUrl({
                  storageKey: sf.storageKey,
                  originalName: String(sf.originalName ?? 'attachment.pdf'),
                  mimeType: String(sf.detectedMimeType ?? 'application/octet-stream'),
                });
                if (url) {
                  supportingAttachmentUrls.push({
                    controlId: attachmentControlId,
                    url,
                    fileName: String(sf.originalName ?? 'attachment'),
                  });
                }
              }
            }

            const paymentDateOverride =
              typeof item.fields.paymentDate === 'string' &&
              /^\d{4}-\d{2}-\d{2}$/.test(item.fields.paymentDate.trim())
                ? item.fields.paymentDate.trim()
                : linkedInvoices[0]?.invoiceDate ?? null;

            const res = await this.adapter.createExpense(
              actorCtx,
              {
                itemId: item.id,
                categoryId: item.categoryId!,
                categoryName: matchedCat?.name,
                amount: item.amount!,
                currency: item.currency,
                purpose: item.purpose || draft.purpose,
                fields: item.fields,
                attachmentIds: attIds,
                invoiceNumbersMasked: linkedInvoices.map((inv) =>
                  inv.invoiceNumber ? maskString(inv.invoiceNumber) : ''
                ),
                thirdInvoices: linkedInvoices
                  .filter((inv) => Boolean(inv.invoiceNumber?.trim()))
                  .map((inv) => ({
                    invoiceNumber: inv.invoiceNumber!,
                    invoiceCode: inv.invoiceCode,
                    invoiceType: inv.invoiceType,
                    amount: inv.amount,
                    taxAmount: inv.taxAmount,
                    totalAmount: inv.totalAmount,
                  })),
                customAttributions:
                  customAttributions.length > 0 ? customAttributions : undefined,
                supportingAttachmentUrls:
                  supportingAttachmentUrls.length > 0
                    ? supportingAttachmentUrls
                    : undefined,
                paymentDate: paymentDateOverride,
                thirdProposerId: employeeRecord.employeeId,
                departmentId: employeeRecord.departmentId,
                departmentName: employeeRecord.departmentName,
              },
              opKey
            );
            return {
              externalId: res.externalId,
              status: res.status,
              note:
                typeof res.rawSummary?.note === 'string'
                  ? res.rawSummary.note
                  : undefined,
            };
          },
        });

        this.repo.updateExpenseItemExternalId(item.id, extId);
        createdExpenseIds.push(extId);
      }

      // 阶段 3：创建报销单（安全待报销模式下 requiresSeparateReimbursement=false，跳过以免绕过自选审批人）
      let reimbursementExtId: string | null = createdExpenseIds[0] ?? null;
      let approvalInstanceId: string | null = null;
      const expenseOnlyCompleted =
        capabilities.requiresSeparateReimbursement === false;

      if (!expenseOnlyCompleted && this.adapter.createReimbursement) {
        const rmbOpKey = `op:${taskId}:rev${draft.revision}:rmb`;
        const rmbRes = await this.executeSingleWriteStep({
          taskId,
          actor: actorCtx,
          stepType: 'CREATE_REIMBURSEMENT',
          operationKey: rmbOpKey,
          payloadSummary: {
            expenseCount: createdExpenseIds.length,
            totalAmount: draft.totalAmount,
          },
          isRecovery,
          call: async () => {
            const res = await this.adapter.createReimbursement!(
              actorCtx,
              {
                taskId,
                purpose: draft.purpose,
                totalAmount: draft.totalAmount ?? '0.00',
                currency: draft.currency,
                expenseIds: createdExpenseIds,
              },
              rmbOpKey
            );
            return {
              externalId: res.externalId,
              status: res.status,
              approvalInstanceId: res.approvalInstanceId,
            };
          },
        });
        reimbursementExtId = rmbRes;
      }

      // 阶段 4：提交审批（仅当适配器独立支持时执行）
      if (
        !expenseOnlyCompleted &&
        this.adapter.submitReimbursement &&
        capabilities.capabilities.submitReimbursement?.supported
      ) {
        const subOpKey = `op:${taskId}:rev${draft.revision}:sub`;
        const subResult = await this.executeSingleWriteStepDetailed({
          taskId,
          actor: actorCtx,
          stepType: 'SUBMIT_REIMBURSEMENT',
          operationKey: subOpKey,
          payloadSummary: { reimbursementId: reimbursementExtId },
          isRecovery,
          call: async () => {
            const res = await this.adapter.submitReimbursement!(
              actorCtx,
              {
                taskId,
                reimbursementId: reimbursementExtId!,
              },
              subOpKey
            );
            return {
              externalId: res.externalId,
              status: res.status,
              approvalInstanceId: res.approvalInstanceId ?? res.externalId,
            };
          },
        });
        approvalInstanceId = subResult.approvalInstanceId ?? subResult.externalId;
      } else if (!expenseOnlyCompleted) {
        approvalInstanceId = reimbursementExtId;
      }

      // 仅推待报销费用单时 approvalStatus 保持 NOT_SUBMITTED，绝不冒充已发起审批
      this.repo.updateTaskStatus(taskId, 'SUBMITTED', {
        approvalStatus: expenseOnlyCompleted ? 'NOT_SUBMITTED' : 'PENDING_APPROVAL',
        externalReimbursementId: reimbursementExtId,
        externalApprovalInstanceId: approvalInstanceId,
        lastErrorCode: null,
        lastErrorMessage: null,
      });
    } catch (err) {
      const appErr = isAppError(err)
        ? err
        : new AppError('INTERNAL_ERROR', err instanceof Error ? err.message : '执行失败');

      if (appErr.code === 'UNKNOWN_WRITE_RESULT') {
        this.repo.updateTaskStatus(taskId, 'RECONCILIATION_REQUIRED', {
          lastErrorCode: appErr.code,
          lastErrorMessage: appErr.message,
        });
      } else if (
        appErr.code === 'DEFINITE_WRITE_FAILURE' ||
        appErr.code === 'RATE_LIMITED' ||
        appErr.code === 'RETRYABLE_READ_ERROR'
      ) {
        this.repo.updateTaskStatus(taskId, 'FAILED_RETRYABLE', {
          lastErrorCode: appErr.code,
          lastErrorMessage: appErr.message,
        });
      } else {
        this.repo.updateTaskStatus(taskId, 'FAILED_FINAL', {
          lastErrorCode: appErr.code,
          lastErrorMessage: appErr.message,
        });
      }
    }
  }

  private async executeSingleWriteStep(params: {
    taskId: string;
    actor: ActorContext;
    stepType: TaskStepRecord['stepType'];
    operationKey: string;
    payloadSummary: Record<string, unknown>;
    isRecovery: boolean;
    call: () => Promise<{
      externalId: string;
      status: string;
      approvalInstanceId?: string;
      note?: string;
    }>;
  }): Promise<string> {
    const res = await this.executeSingleWriteStepDetailed(params);
    return res.externalId;
  }

  private async executeSingleWriteStepDetailed(params: {
    taskId: string;
    actor: ActorContext;
    stepType: TaskStepRecord['stepType'];
    operationKey: string;
    payloadSummary: Record<string, unknown>;
    isRecovery: boolean;
    call: () => Promise<{
      externalId: string;
      status: string;
      approvalInstanceId?: string;
      note?: string;
    }>;
  }): Promise<{ externalId: string; approvalInstanceId?: string }> {
    const existing = this.repo.getTaskStepByOperationKey(
      params.actor.environment,
      params.operationKey
    );

    // 已经成功或已核对完成的步骤，直接复用外部对象 ID，绝不重复创建！
    // 特例：若此前因未配置 PUBLIC_FILE_BASE_URL 而产生 LOCAL_ONLY_413 本地占位，
    // 当服务端已配置公网临时文件域名时，安全重试应自动升级为 source_type=1 真实上传原件入票夹。
    const canUpgradeLocal413Placeholder =
      params.stepType === 'UPLOAD_ATTACHMENT' &&
      Boolean(this.options.publicFileBaseUrl?.trim()) &&
      Boolean(existing?.externalObjectId?.startsWith('LOCAL_ONLY_413:'));

    if (
      existing &&
      (existing.status === 'SUCCEEDED' || existing.status === 'RECONCILED') &&
      existing.externalObjectId &&
      !canUpgradeLocal413Placeholder
    ) {
      return {
        externalId: existing.externalObjectId,
        approvalInstanceId:
          typeof existing.reconciliationInfo?.approvalInstanceId === 'string'
            ? existing.reconciliationInfo.approvalInstanceId
            : existing.externalObjectId,
      };
    }

    // 重启恢复或存在未决步骤：先通过 queryOperation 核对，严禁盲目重写！
    if (
      existing &&
      (existing.status === 'RUNNING' || existing.status === 'UNKNOWN_RESULT')
    ) {
      const reconciled = await this.tryReconcileStep(
        params.taskId,
        params.actor,
        existing
      );
      if (reconciled) {
        return reconciled;
      }
      throw new AppError(
        'UNKNOWN_WRITE_RESULT',
        `步骤 ${params.stepType}（${params.operationKey}）状态未知且暂无法自动核对，已冻结写入等待人工处理`
      );
    }

    // 先持久化操作意图（PENDING -> RUNNING），再发起外部请求
    const now = new Date().toISOString();
    let step = existing;
    if (!step) {
      step = {
        id: `STP-${randomUUID().slice(0, 12).toUpperCase()}`,
        taskId: params.taskId,
        stepType: params.stepType,
        operationKey: params.operationKey,
        status: 'PENDING',
        attempts: 0,
        externalObjectId: null,
        externalStatus: null,
        errorCode: null,
        errorMessage: null,
        reconciliationInfo: null,
        payloadSummary: redactSensitiveData(params.payloadSummary),
        createdAt: now,
        updatedAt: now,
      };
      this.repo.createTaskStep(step, params.actor.environment);
    }

    step = this.repo.updateTaskStep(step.id, {
      status: 'RUNNING',
      attempts: step.attempts + 1,
      errorCode: null,
      errorMessage: null,
    });

    try {
      const res = await this.invokeAdapterLogged(
        params.taskId,
        params.stepType,
        'POST',
        `fenbeitong:${params.actor.environment}:${params.stepType}`,
        { operationKey: params.operationKey, ...params.payloadSummary },
        params.call
      );

      this.repo.updateTaskStep(step.id, {
        status: 'SUCCEEDED',
        externalObjectId: res.externalId,
        externalStatus: res.status,
        reconciliationInfo:
          res.approvalInstanceId || res.note
            ? {
                ...(res.approvalInstanceId
                  ? { approvalInstanceId: res.approvalInstanceId }
                  : {}),
                ...(res.note ? { note: res.note } : {}),
              }
            : null,
      });

      return {
        externalId: res.externalId,
        approvalInstanceId: res.approvalInstanceId,
      };
    } catch (err) {
      const appErr = isAppError(err)
        ? err
        : new AppError('UNKNOWN_WRITE_RESULT', err instanceof Error ? err.message : '未知异常');

      if (appErr.code === 'UNKNOWN_WRITE_RESULT') {
        step = this.repo.updateTaskStep(step.id, {
          status: 'UNKNOWN_RESULT',
          errorCode: appErr.code,
          errorMessage: appErr.message,
        });

        // 触发自动核对（T11）：若核对证实外部已成功落库，则回填 ID 安全继续；无法核对则冻结转人工！
        const reconciled = await this.tryReconcileStep(params.taskId, params.actor, step);
        if (reconciled) {
          return reconciled;
        }
        throw appErr;
      }

      this.repo.updateTaskStep(step.id, {
        status: 'FAILED_DEFINITE',
        errorCode: appErr.code,
        errorMessage: appErr.message,
      });
      throw appErr;
    }
  }

  private async tryReconcileStep(
    taskId: string,
    actor: ActorContext,
    step: TaskStepRecord
  ): Promise<{ externalId: string; approvalInstanceId?: string } | null> {
    try {
      const query = await this.invokeAdapterLogged(
        taskId,
        'RECONCILE_QUERY',
        'POST',
        `fenbeitong:${actor.environment}:queryOperation`,
        { operationKey: step.operationKey },
        () => this.adapter.queryOperation(actor, { operationKey: step.operationKey })
      );

      if (query.found && query.externalObjectId) {
        this.repo.updateTaskStep(step.id, {
          status: 'RECONCILED',
          externalObjectId: query.externalObjectId,
          externalStatus: query.status,
          errorCode: null,
          errorMessage: null,
          reconciliationInfo: {
            autoReconciled: true,
            reconciledAt: new Date().toISOString(),
            approvalInstanceId: query.approvalInstanceId ?? null,
          },
        });
        return {
          externalId: query.externalObjectId,
          approvalInstanceId: query.approvalInstanceId ?? undefined,
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  private async invokeAdapterLogged<T>(
    taskId: string | null,
    operation: string,
    method: string,
    target: string,
    requestSummary: Record<string, unknown>,
    fn: () => Promise<T>
  ): Promise<T> {
    const started = Date.now();
    const traceId = `TRC-${randomUUID().slice(0, 10)}`;
    try {
      const result = await fn();
      const safeResp = redactSensitiveData(result);
      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId,
        environment: this.options.environment,
        operation,
        method,
        target,
        durationMs: Date.now() - started,
        success: true,
        errorCode: null,
        errorMessage: null,
        requestSummary: redactSensitiveData(requestSummary),
        responseSummary:
          typeof safeResp === 'object' && safeResp !== null
            ? (safeResp as Record<string, unknown>)
            : { value: safeResp },
        isMock: this.options.environment === 'mock',
        createdAt: new Date().toISOString(),
      });
      return result;
    } catch (err) {
      const appErr = isAppError(err)
        ? err
        : new AppError('INTERNAL_ERROR', err instanceof Error ? err.message : '调用异常');
      this.repo.insertApiCallLog({
        id: `LOG-${randomUUID().slice(0, 12)}`,
        traceId,
        taskId,
        environment: this.options.environment,
        operation,
        method,
        target,
        durationMs: Date.now() - started,
        success: false,
        errorCode: appErr.code,
        errorMessage: appErr.message,
        requestSummary: redactSensitiveData(requestSummary),
        responseSummary: redactSensitiveData(appErr.toJSON()),
        isMock: this.options.environment === 'mock',
        createdAt: new Date().toISOString(),
      });
      throw err;
    }
  }

  private computeLocalDuplicateCheck(
    taskId: string,
    file: InvoiceFileRecord,
    invoice: Invoice,
    otherInvoicesInSameTask: Invoice[]
  ): DuplicateCheckResult {
    const hashMatches = this.repo.findFilesBySha256(
      this.options.environment,
      file.sha256,
      taskId
    );
    const sameTaskHashMatches = this.repo
      .listInvoiceFilesByTask(taskId)
      .filter((f) => f.id !== file.id && f.sha256 === file.sha256);

    const fileDuplicate = hashMatches.length > 0 || sameTaskHashMatches.length > 0;

    let businessMatches: Invoice[] = [];
    if (invoice.invoiceNumber) {
      businessMatches = this.repo.findInvoicesByBusinessKey(
        this.options.environment,
        invoice.invoiceNumber,
        invoice.invoiceCode,
        taskId
      );
      const sameTaskBiz = otherInvoicesInSameTask.filter(
        (o) =>
          o.id !== invoice.id &&
          o.invoiceNumber === invoice.invoiceNumber &&
          (!invoice.invoiceCode || !o.invoiceCode || o.invoiceCode === invoice.invoiceCode)
      );
      businessMatches = [...businessMatches, ...sameTaskBiz];
    }

    const businessDuplicate = businessMatches.length > 0;
    const matchedTaskIds = [
      ...new Set([
        ...hashMatches.map((m) => m.taskId),
        ...businessMatches.map((m) => m.taskId),
        ...(sameTaskHashMatches.length > 0 ? [taskId] : []),
      ]),
    ];
    const matchedInvoiceIds = [...new Set(businessMatches.map((m) => m.id))];

    let message = '本地未发现重复（仅限本机当前环境查重，不代表分贝通全集团查重通过）';
    if (fileDuplicate && businessDuplicate) {
      message = `本地查重告警（范围：仅本机 ${this.options.environment} 环境）：同时命中相同文件哈希与相同发票号码，关联任务 ${matchedTaskIds.join(', ')}`;
    } else if (fileDuplicate) {
      message = `本地文件查重告警（范围：仅本机 ${this.options.environment} 环境）：上传过完全相同的文件，关联任务 ${matchedTaskIds.join(', ')}`;
    } else if (businessDuplicate) {
      message = `本地业务查重告警（范围：仅本机 ${this.options.environment} 环境）：相同发票号码已存在（可能为同一发票的不同截图或重复导出），关联任务 ${matchedTaskIds.join(', ')}`;
    }

    return {
      scope: 'local_only',
      fileDuplicate,
      businessDuplicate,
      matchedTaskIds,
      matchedInvoiceIds,
      message,
    };
  }

  private evaluateValidation(
    actor: ActorContext,
    task: ReimbursementTaskRecord,
    draft: ReimbursementDraft,
    files: InvoiceFileRecord[],
    invoices: Invoice[]
  ): ValidationResult {
    const issues: ValidationIssue[] = [];
    const employee = this.resolveEmployeeOrThrow(actor);
    const categories = this.repo.listCategories(this.options.environment);
    const allowedCategories = filterAllowedCategories(
      categories,
      employee,
      draft.actor.legalEntityId
    );
    const allowedIds = new Set(allowedCategories.map((c) => c.id));
    const formSchemas = this.repo.listFormSchemas(this.options.environment);
    const orgs = this.repo.listOrganizations(this.options.environment, actor.tenantId);
    const selectedOrg = orgs.find((o) => o.legalEntityId === draft.actor.legalEntityId);

    // 1. 绝不允许把失败/不支持附件无声排除后直接提交（T03 / T05）
    const failedFiles = files.filter(
      (f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED'
    );
    for (const ff of failedFiles) {
      issues.push({
        code: 'FAILED_ATTACHMENT_BLOCKING',
        severity: 'error',
        message: `附件「${ff.originalName}」处理失败或格式不受支持（${ff.errorMessage ?? ff.status}），禁止无声跳过并直接提交`,
      });
    }

    if (draft.items.length === 0) {
      issues.push({
        code: 'EMPTY_EXPENSE_ITEMS',
        severity: 'error',
        message: '报销草稿尚未生成有效费用明细，请先上传并识别发票',
      });
    }

    if (!draft.purpose.trim()) {
      issues.push({
        code: 'MISSING_DRAFT_PURPOSE',
        severity: 'error',
        field: 'purpose',
        message: '请填写整体报销事由',
      });
    }

    // 2. 逐张发票完整性与法人匹配校验（T07）
    const invMap = new Map(invoices.map((i) => [i.id, i]));
    for (const inv of invoices) {
      if (inv.status === 'FAILED') {
        issues.push({
          code: 'FAILED_INVOICE_BLOCKING',
          severity: 'error',
          invoiceId: inv.id,
          message: `发票 ${inv.id} 识别失败，请先修正或重新上传清晰原件`,
        });
      }
      for (const issue of inv.issues) {
        issues.push(issue);
      }

      // 法人与发票抬头/税号严格不匹配检查（T07）
      if (
        selectedOrg?.taxNumber &&
        inv.buyerTaxNumber &&
        selectedOrg.taxNumber.toUpperCase() !== inv.buyerTaxNumber.toUpperCase()
      ) {
        issues.push({
          code: 'LEGAL_ENTITY_MISMATCH_BLOCKING',
          severity: 'error',
          invoiceId: inv.id,
          field: 'legalEntityId',
          message: `发票购方税号与当前所选报销法人「${selectedOrg.legalEntityName}」不一致，请切换正确法人主体或人工核实`,
        });
      }
    }

    // 3. 逐条明细类别合法性、权限、抬头板块归属、金额与动态必填项校验（T05 / T06 / T07）
    const selectedSectorProfile = resolveLegalEntitySectorProfile({
      legalEntityName: selectedOrg?.legalEntityName,
      taxNumber: selectedOrg?.taxNumber,
    });
    const categoryById = new Map(categories.map((c) => [c.id, c]));
    const coveredInvoiceIds = new Set<string>();
    for (const item of draft.items) {
      for (const invId of item.invoiceIds) {
        coveredInvoiceIds.add(invId);
        if (!invMap.has(invId)) {
          issues.push({
            code: 'MISSING_LINKED_INVOICE',
            severity: 'error',
            itemId: item.id,
            message: `费用明细 ${item.id} 关联的发票 ${invId} 不存在`,
          });
        }
      }

      if (!item.categoryId) {
        issues.push({
          code: 'MISSING_CATEGORY',
          severity: 'error',
          itemId: item.id,
          field: 'categoryId',
          message: `费用明细 ${item.id} 尚未确定费用类别`,
        });
      } else if (!allowedIds.has(item.categoryId)) {
        issues.push({
          code: 'UNAUTHORIZED_CATEGORY',
          severity: 'error',
          itemId: item.id,
          field: 'categoryId',
          message: `费用明细 ${item.id} 所选类别 ${item.categoryId} 不在当前员工或法人合法授权范围内`,
        });
      } else {
        const pickedCat = categoryById.get(item.categoryId);
        const pickedSector = pickedCat ? extractCategorySector(pickedCat) : null;
        if (
          selectedSectorProfile &&
          pickedSector &&
          !selectedSectorProfile.allowedSectors.includes(pickedSector)
        ) {
          issues.push({
            code: 'CATEGORY_SECTOR_MISMATCH',
            severity: 'error',
            itemId: item.id,
            field: 'categoryId',
            message: `费用明细 ${item.id} 所选类别「${pickedCat?.name ?? item.categoryId}」属于「${pickedSector}」板块，但报销主体「${selectedOrg?.legalEntityName ?? draft.actor.legalEntityId}」归属 ${selectedSectorProfile.region}（仅限 ${selectedSectorProfile.allowedSectors.join(' / ')} 板块），请重新选择对应板块费用类别`,
          });
        }
        const missingFields = computeMissingFormFields(
          item.categoryId,
          item.fields,
          formSchemas
        );
        const schema = formSchemas.find((s) => s.categoryId === item.categoryId);
        for (const mf of missingFields) {
          const label = schema?.fields.find((f) => f.key === mf)?.label ?? mf;
          issues.push({
            code: 'MISSING_DYNAMIC_FIELD',
            severity: 'error',
            itemId: item.id,
            field: mf,
            message: `费用明细 ${item.id} 缺少动态必填项「${label}」(${mf})`,
          });
        }
      }

      if (!item.amount || !isValidMoney(item.amount) || item.amount === '0.00') {
        issues.push({
          code: 'INVALID_ITEM_AMOUNT',
          severity: 'error',
          itemId: item.id,
          field: 'amount',
          message: `费用明细 ${item.id} 金额缺失或无效`,
        });
      }
    }

    // 确保所有已识别发票都包含在草稿中，不允许缺失票据被静默忽略（T05）
    for (const inv of invoices) {
      if (!coveredInvoiceIds.has(inv.id)) {
        issues.push({
          code: 'UNLINKED_INVOICE_BLOCKING',
          severity: 'error',
          invoiceId: inv.id,
          message: `发票 ${inv.id} 未关联到任何费用明细，不能被静默忽略`,
        });
      }
    }

    // 4. 定点总金额核对
    const computedTotal = sumMoney(draft.items.map((i) => i.amount));
    if (draft.totalAmount && draft.totalAmount !== computedTotal) {
      issues.push({
        code: 'TOTAL_AMOUNT_MISMATCH',
        severity: 'error',
        message: `草稿汇总金额 (${draft.totalAmount}) 与明细累加金额 (${computedTotal}) 不一致`,
      });
    }

    // 5. 任务级法人与员工归属提醒 + 集团《凭证规范明细》替票核查与依据汇总
    if (employee.isMock && draft.actor.legalEntityId !== employee.legalEntityId) {
      issues.push({
        code: 'CROSS_LEGAL_ENTITY_WARNING',
        severity: 'warning',
        field: 'legalEntityId',
        policyId: 'VCH-SPEC-02',
        policyBasis: '《凭证规范明细·特殊·子母公司现金流与发票流不一致》',
        message:
          '当前所选报销法人与员工默认法人不同。依据 [VCH-SPEC-02]：请确认具有跨法人报销权限，子母公司代付/跨主体开票须附三方协议。',
      });
    }

    const catMap = new Map(categories.map((c) => [c.id, c]));
    const fileMap = new Map(files.map((f) => [f.id, f]));
    const citationMap = new Map<string, PolicyCitation>();
    const attachmentSet = new Set<string>();

    for (const item of draft.items) {
      const cat = item.categoryId ? catMap.get(item.categoryId) : undefined;
      const linkedInvs = item.invoiceIds
        .map((id) => invMap.get(id))
        .filter((x): x is Invoice => Boolean(x));

      for (const inv of linkedInvs) {
        const primaryFile = fileMap.get(inv.fileIds[0] ?? '');
        const hasMismatch = issues.some(
          (i) =>
            i.invoiceId === inv.id &&
            (i.code === 'LEGAL_ENTITY_MISMATCH_BLOCKING' ||
              i.code === 'BUYER_TAX_MISMATCH')
        );
        const matched = matchVoucherCitations({
          invoice: inv,
          fileMimeType: primaryFile?.detectedMimeType ?? null,
          categoryName: cat?.name ?? null,
          purpose: item.purpose || draft.purpose,
          hasLegalEntityMismatch: hasMismatch,
        });
        for (const c of matched.citations) {
          citationMap.set(c.policyId, c);
        }
        for (const a of matched.requiredAttachments) {
          attachmentSet.add(a);
        }

        // 不得出现替票交叉核查 (VCH-SPEC-01)
        const goods = inv.goodsName ?? '';
        const catName = cat?.name ?? '';
        if (goods && catName) {
          const isTransportInv = /交通运输|客运|网约车|出租车/.test(goods);
          const isDiningInv = /餐饮|餐费/.test(goods);
          const isOfficeInv = /办公用品|文具|打印/.test(goods);
          const mismatchSubstitute =
            (isTransportInv && /办公|宣传|广告|租赁|水电/.test(catName)) ||
            (isOfficeInv && /交通|住宿|餐饮|招待|加油/.test(catName)) ||
            (isDiningInv && /办公|交通|住宿|通讯|水电|租赁/.test(catName));
          if (mismatchSubstitute) {
            issues.push({
              code: 'SUSPECTED_SUBSTITUTE_INVOICE',
              severity: 'warning',
              itemId: item.id,
              invoiceId: inv.id,
              policyId: 'VCH-SPEC-01',
              policyBasis: '《凭证规范明细·特殊·不得出现替票》',
              message: `票面商品「${goods}」与所选费用类别「${catName}」差异较大。依据 [VCH-SPEC-01]：严禁替票，报销业务须与所附发票项目一致，请人工复核确认。`,
            });
          }
        }
      }
    }

    const hasError = issues.some((i) => i.severity === 'error');
    const hasWarning = issues.some((i) => i.severity === 'warning');
    return {
      valid: !hasError && !hasWarning,
      canConfirm: !hasError && task.status !== 'SUBMITTED' && task.status !== 'CANCELLED',
      needsReview: hasError || hasWarning,
      issues,
      policyCitations: [...citationMap.values()],
      requiredAttachments: [...attachmentSet],
    };
  }

  private assertTaskAccess(actor: ActorContext, taskId: string): ReimbursementTaskRecord {
    const task = this.repo.getTask(taskId);
    if (!task) {
      throw new AppError('NOT_FOUND', `任务不存在: ${taskId}`);
    }
    if (
      task.tenantId !== actor.tenantId ||
      task.environment !== this.options.environment ||
      task.employeeId !== actor.employeeId
    ) {
      throw new AppError(
        'FORBIDDEN_ERROR',
        '越权访问被拒绝：您只能访问本人且当前运行环境下的报销任务'
      );
    }
    return task;
  }

  private assertTaskEditable(task: ReimbursementTaskRecord): void {
    if (task.archivedAt) {
      throw new AppError('CONFLICT_ERROR', '已归档的历史任务已锁定，不可编辑或重新提交');
    }
    const lockedStatuses = new Set([
      'QUEUED',
      'EXECUTING',
      'SUBMITTED',
      'RECONCILIATION_REQUIRED',
      'CANCELLED',
    ]);
    if (lockedStatuses.has(task.status)) {
      throw new AppError(
        'CONFLICT_ERROR',
        `任务当前状态为 ${task.status}，草稿已锁定不可编辑`
      );
    }
  }

  /**
   * M1.5.3：聚合质量、记忆治理与模型用量管理报告（供财务审核员/制度管理员/系统管理员查看）。
   * 严格区分「员工采纳率」与「财务审核正确率」（无真实财务标注时正确率明确返回 null 并标 N/A）。
   */
  public getAdminQualityReport(tenantId: string): AdminQualityReport {
    const env = this.options.environment;
    const feedbacks = this.repo.listClassificationFeedback(env, 2000);

    let employeeAdoptedCount = 0;
    let employeeModifiedCount = 0;
    let financeConfirmedCount = 0;
    let financeRejectedCount = 0;
    let unknownAuditCount = 0;

    for (const fb of feedbacks) {
      const hasRec = Boolean(fb.recommendedCategoryId);
      if (hasRec && fb.selectedCategoryId === fb.recommendedCategoryId) {
        employeeAdoptedCount += 1;
      } else {
        employeeModifiedCount += 1;
      }

      if (fb.outcomeStatus === 'FINANCE_CONFIRMED') {
        financeConfirmedCount += 1;
      } else if (fb.outcomeStatus === 'FINANCE_REJECTED') {
        financeRejectedCount += 1;
      } else {
        unknownAuditCount += 1;
      }
    }

    const totalConfirmedDecisions = employeeAdoptedCount + employeeModifiedCount;
    const adoptionRate =
      totalConfirmedDecisions > 0
        ? Number((employeeAdoptedCount / totalConfirmedDecisions).toFixed(4))
        : null;

    const financeReviewedTotal = financeConfirmedCount + financeRejectedCount;
    const financeAccuracyRate =
      financeReviewedTotal > 0
        ? Number((financeConfirmedCount / financeReviewedTotal).toFixed(4))
        : null;
    const financeAccuracyNote =
      financeReviewedTotal > 0
        ? `基于 ${financeReviewedTotal} 条人工财务审核标注统计（正确 ${financeConfirmedCount} / 错误 ${financeRejectedCount}）`
        : 'N/A（尚无财务人工审核标注记录；严禁以员工采纳率替代财务正确率）';

    const policies = this.repo.listAgentMemories({
      tenantId,
      environment: env,
      layer: 'L4_POLICY',
      limit: 500,
    });
    const deptCases = this.repo.listAgentMemories({
      tenantId,
      environment: env,
      layer: 'L3_DEPT_CASE',
      limit: 1000,
    });
    const personalMems = this.repo.listAgentMemories({
      tenantId,
      environment: env,
      layer: 'L2_PERSONAL',
      limit: 2000,
    });

    const usages = this.repo.listModelUsage({
      tenantId,
      environment: env,
      limit: 2000,
    });

    let successCalls = 0;
    let fallbackCalls = 0;
    let budgetExceededCalls = 0;
    let errorCalls = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCachedTokens = 0;
    let totalLatency = 0;
    let knownCostSum = 0;
    let knownCostRecords = 0;

    for (const u of usages) {
      if (u.status === 'SUCCESS') successCalls += 1;
      else if (u.status === 'FALLBACK') fallbackCalls += 1;
      else if (u.status === 'BUDGET_EXCEEDED') budgetExceededCalls += 1;
      else errorCalls += 1;

      totalInputTokens += u.inputTokens ?? 0;
      totalOutputTokens += u.outputTokens ?? 0;
      totalCachedTokens += u.cachedTokens ?? 0;
      totalLatency += u.latencyMs ?? 0;
      if (u.costEstimateSource === 'configured_rate' && u.costEstimateCny !== null) {
        knownCostSum += u.costEstimateCny;
        knownCostRecords += 1;
      }
    }

    return {
      environment: env,
      generatedAt: new Date().toISOString(),
      feedbackSummary: {
        totalFeedback: feedbacks.length,
        employeeAdoptedCount,
        employeeModifiedCount,
        financeConfirmedCount,
        financeRejectedCount,
        unknownAuditCount,
        adoptionRate,
        financeAccuracyRate,
        financeAccuracyNote,
      },
      memoryGovernance: {
        activePolicies: policies.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE' && m.approved).length,
        approvedDeptCases: deptCases.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE' && m.approved).length,
        pendingDeptCases: deptCases.filter((m) => !m.approved && (m.status ?? 'CANDIDATE') === 'CANDIDATE').length,
        needsReverifyDeptCases: deptCases.filter((m) => m.status === 'NEEDS_REVERIFY').length,
        activePersonalPreferences: personalMems.filter((m) => (m.status ?? 'ACTIVE') === 'ACTIVE' && m.approved).length,
        candidatePersonalPreferences: personalMems.filter((m) => m.status === 'CANDIDATE').length,
      },
      modelGovernance: {
        totalCalls: usages.length,
        successCalls,
        fallbackCalls,
        budgetExceededCalls,
        errorCalls,
        totalInputTokens,
        totalOutputTokens,
        totalCachedTokens,
        estimatedCostCny:
          knownCostRecords > 0 ? Number(knownCostSum.toFixed(6)) : null,
        costNote:
          knownCostRecords > 0
            ? `依据配置的模型单价估算（覆盖 ${knownCostRecords}/${usages.length} 条记录，非账单实测成本）`
            : '未配置模型估算单价（LLM_INPUT_COST_PER_1K_CNY / LLM_OUTPUT_COST_PER_1K_CNY），成本标为 unknown',
        avgLatencyMs:
          usages.length > 0 ? Math.round(totalLatency / usages.length) : 0,
      },
    };
  }

  public getMockAdapterForTesting(): MockFenbeitongAdapter | null {
    return this.adapter instanceof MockFenbeitongAdapter ? this.adapter : null;
  }
}
