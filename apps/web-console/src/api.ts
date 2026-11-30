import type {
  AdminQualityReport,
  AgentMemoryRecord,
  AgentSessionMessage,
  AgentSessionRecord,
  AgentToolTraceItem,
  AiAnalysisReport,
  AnalysisRunRecord,
  ApiCallLogRecord,
  CapabilityReport,
  ClassificationFeedback,
  ClassificationRecommendation,
  ClassificationRule,
  CompanySectorEntry,
  ConfirmationPreview,
  EmployeeProfile,
  Environment,
  ExpenseCategory,
  FormSchema,
  Invoice,
  InvoiceFileRecord,
  PoolInvoiceView,
  PoolInvoiceData,
  MailboxStatusResponse,
  PrincipalScope,
  ReimbursementDraft,
  ReimbursementTaskRecord,
  Role,
  TaskStepRecord,
  UnifiedReviewResponse,
  ValidationResult,
} from '@ai-reimbursement/shared';

export interface DialogueMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  extractedFields?: Record<string, unknown>;
  engine?: 'llm' | 'rule_fallback';
  model?: string | null;
  createdAt: string;
}

export interface TaskDetail {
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

export interface OrganizationItem {
  id: string;
  organizationId: string;
  organizationName: string;
  legalEntityId: string;
  legalEntityName: string;
  taxNumber: string | null;
  isMock: boolean;
}

export interface SupportingFileItem {
  id: string;
  originalName: string;
  detectedMimeType: string;
  sizeBytes: number;
  label: string;
  uploadedAt: string;
}

export interface FenbeitongTemplateControl {
  id: string;
  name: string;
  title: string;
  required: boolean;
  type?: string;
  options?: Array<{ id: string; name: string }>;
}

export interface FenbeitongArchiveFieldSpec {
  archiveId: string;
  archiveName: string;
  required: boolean;
  recommendedProjectId: string | null;
  recommendedProjectName: string | null;
  options: Array<{ id: string; code?: string; name: string }>;
}

export interface FenbeitongExpenseTemplateResponse {
  template: {
    categoryId: string;
    categoryCode: string;
    categoryName: string;
    categoryGroup: string;
    attachmentControlId: string;
    attachmentControlName: string;
    invoiceRequired: boolean;
    costAttributionRequired: boolean;
    businessControls: FenbeitongTemplateControl[];
    extraControls: FenbeitongTemplateControl[];
    customAttributions: FenbeitongArchiveFieldSpec[];
    departmentPath: string;
    isMock: boolean;
  };
  walletMatches: Array<{
    invoiceId: string;
    invoiceNumberMasked: string;
    matched: boolean;
    fbInvId: string | null;
    amount: string | null;
  }>;
}

export interface SampleDefinition {
  sampleId: string;
  label: string;
  description: string;
  fileName: string;
  defaultPurpose: string;
}

export interface SettingsResponse {
  modelSettings: ModelSettingsSummary;
  environment: Environment;
  isMock: boolean;
  host: string;
  port: number;
  enableProductionWrites: boolean;
  fenbeitongConfigured: boolean;
  fenbeitongBaseUrl: string | null;
  fenbeitongExpenseOnlyMode?: boolean;
  fenbeitongApprovalFlowAuthorized: boolean;
  secretsStoredServerSideOnly: boolean;
  featureFlags?: {
    simpleWorkbench: boolean;
    unifiedAnalysis: boolean;
    memoryLearning?: boolean;
    persistentQueue?: boolean;
  };
  limits: {
    maxFileMb: number;
    maxFilesPerTask: number;
    maxPdfPages: number;
  };
  providers: {
    ocr: {
      provider: string;
      localHttpReady?: boolean;
      visionReady?: boolean;
      supportsStructuredPdf: boolean;
      supportsManualFallback: boolean;
      note: string;
    };
    llm: {
      provider: string;
      ready: boolean;
      model: string | null;
      note: string;
    };
    aiAnalyzer?: {
      provider: string;
      ready: boolean;
      model: string | null;
      endpointType: string;
      note: string;
    };
    queue: {
      activeCount: number;
      queuedKeys: number;
      completedCount: number;
      failedCount: number;
    };
  };
  agentRuntime?: {
    llmReady: boolean;
    provider: string;
    model: string | null;
    endpointType: string;
    registeredTools: string[];
    skills: Array<{ id: string; title: string; description: string }>;
  };
  capabilities: CapabilityReport;
}

export interface ModelSettingsSummary {
  protocol: 'openai_compatible';
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  ready: boolean;
  source: 'environment' | 'settings';
  updatedAt: string | null;
  loadError: boolean;
}

export interface ModelSettingsInput {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
}

export interface LabOperationMeta {
  operation: string;
  label: string;
  isWrite: boolean;
  description: string;
}

export interface AuthMeResponse {
  authRequired: boolean;
  authenticated: boolean;
  authType: 'dingtalk' | 'password' | 'open' | 'mock_open' | null;
  username: string | null;
  employeeId: string | null;
  displayName: string | null;
  roles?: Role[];
  permissions?: string[];
  scope?: PrincipalScope | null;
  isAdmin: boolean;
  canSwitchEmployee: boolean;
  dingtalk: {
    enabled: boolean;
    corpId: string | null;
    agentId: string | null;
  };
}

export class ApiClientError extends Error {
  constructor(
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

let activeEmployeeId = 'EMP-MOCK-001';

export function setActiveEmployeeId(employeeId: string) {
  activeEmployeeId = employeeId;
}

export function getActiveEmployeeId(): string {
  return activeEmployeeId;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const headers = new Headers(init?.headers ?? {});
  headers.set('x-mock-employee-id', activeEmployeeId);
  if (init?.body && !(init.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...init, headers, credentials: 'include' });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { error: { code: `HTTP_${res.status}`, message: text.slice(0, 200) } };
    }
  }

  if (!res.ok) {
    const errObj = (data?.error as Record<string, unknown>) ?? {};
    throw new ApiClientError(
      String(errObj.code ?? (res.status === 401 ? 'AUTH_REQUIRED' : `HTTP_${res.status}`)),
      String(errObj.message ?? `请求失败 (${res.status})`),
      errObj.details
    );
  }
  return data as T;
}

export const api = {
  getInvoicePool: () => request<{invoices:PoolInvoiceView[]}>('/api/invoice-pool'),
  getMailbox: () => request<MailboxStatusResponse>('/api/mailbox'),
  bindMailbox: (email:string,authorizationCode:string,provider?:string) => request<MailboxStatusResponse>('/api/mailbox',
    {method:'PUT',body:JSON.stringify(provider?{email,authorizationCode,provider}:{email,authorizationCode})}),
  testMailbox: (email:string,authorizationCode:string,provider?:string) => request<{ok:boolean;message:string}>('/api/mailbox/test',
    {method:'POST',body:JSON.stringify(provider?{email,authorizationCode,provider}:{email,authorizationCode})}),
  unbindMailbox: () => request<{unbound:boolean}>('/api/mailbox',{method:'DELETE'}),
  syncMailbox: () => request<{accepted:boolean}>('/api/mailbox/sync',{method:'POST'}),
  uploadPoolFiles: (files:File[]) => {
    const body=new FormData();for(const file of files)body.append('files',file);
    return request<{results:Array<{invoice:PoolInvoiceView;duplicate:boolean}>}>('/api/invoice-pool/upload',{method:'POST',body});
  },
  patchPoolInvoice: (id:string,fields:Partial<PoolInvoiceData>) => request<{invoice:PoolInvoiceView}>(`/api/invoice-pool/${encodeURIComponent(id)}`,
    {method:'PATCH',body:JSON.stringify(fields)}),
  recognizePoolInvoice: (id:string) => request<{invoice:PoolInvoiceView}>(`/api/invoice-pool/${encodeURIComponent(id)}/recognize`,{method:'POST'}),
  deletePoolInvoice: (id:string) => request<{deleted:boolean}>(`/api/invoice-pool/${encodeURIComponent(id)}`,{method:'DELETE'}),
  createDraftFromPool: (invoiceIds:string[],purpose:string) => request<TaskDetail>('/api/invoice-pool/drafts',
    {method:'POST',body:JSON.stringify({invoiceIds,purpose})}),
  downloadPoolOriginal: async (id:string,name:string) => {
    const res=await fetch(`/api/invoice-pool/${encodeURIComponent(id)}/original`,
      {credentials:'include',headers:{'x-mock-employee-id':activeEmployeeId}});
    if(!res.ok)throw new ApiClientError(`HTTP_${res.status}`,'下载失败，请检查登录状态');
    const url=URL.createObjectURL(await res.blob());const link=document.createElement('a');
    link.href=url;link.download=name;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  },
  getAuthMe: () => request<AuthMeResponse>('/api/auth/me'),
  loginWithPassword: (username: string, password: string) =>
    request<{ ok: boolean; authType: string; username?: string; isAdmin?: boolean }>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, password }),
      }
    ),
  loginWithDingTalk: (code: string) =>
    request<
      | {
          ok: true;
          needsPhoneBind: false;
          matchedBy: string;
          employee: EmployeeProfile;
        }
      | {
          ok: false;
          needsPhoneBind: true;
          bindToken: string;
          dingtalkName: string;
        }
    >('/api/auth/dingtalk/login', {
      method: 'POST',
      body: JSON.stringify({ code }),
    }),
  bindDingTalkPhone: (bindToken: string, phone: string) =>
    request<{ ok: boolean; employee: EmployeeProfile }>('/api/auth/dingtalk/bind-phone', {
      method: 'POST',
      body: JSON.stringify({ bindToken, phone }),
    }),
  logout: () => request<{ ok: boolean }>('/api/auth/logout', { method: 'POST' }),

  saveModelSettings: (body: ModelSettingsInput) =>
    request<ModelSettingsSummary>('/api/settings/llm', { method: 'PUT', body: JSON.stringify(body) }),
  listModels: (body: ModelSettingsInput) =>
    request<{ models: string[] }>('/api/settings/llm/models', { method: 'POST', body: JSON.stringify(body) }),
  testModelSettings: (body: ModelSettingsInput) =>
    request<{ ok: boolean; model: string | null; durationMs: number; message: string }>(
      '/api/settings/llm/test', { method: 'POST', body: JSON.stringify(body) }
    ),
  getSettings: () => request<SettingsResponse>('/api/settings'),
  getEmployees: () =>
    request<{ environment: Environment; isMock: boolean; employees: EmployeeProfile[] }>(
      '/api/metadata/employees'
    ),
  getOrganizations: () =>
    request<{
      environment: Environment;
      isMock: boolean;
      organizations: OrganizationItem[];
      sectorEntries?: CompanySectorEntry[];
    }>('/api/metadata/organizations'),
  getCategories: (legalEntityId?: string) =>
    request<{ environment: Environment; isMock: boolean; categories: ExpenseCategory[] }>(
      `/api/metadata/categories${legalEntityId ? `?legalEntityId=${encodeURIComponent(legalEntityId)}` : ''}`
    ),
  getFormSchemas: (categoryId?: string) =>
    request<{ environment: Environment; isMock: boolean; schemas: FormSchema[] }>(
      `/api/metadata/form-schema${categoryId ? `?categoryId=${encodeURIComponent(categoryId)}` : ''}`
    ),
  getSamples: () =>
    request<{ environment: Environment; available: boolean; samples: SampleDefinition[] }>(
      '/api/metadata/samples'
    ),
  syncMetadata: () =>
    request<{
      environment: Environment;
      legalEntitiesCount: number;
      categoriesCount: number;
      employeesCount: number;
      formsCount: number;
      warnings: string[];
    }>('/api/metadata/sync', { method: 'POST' }),
  lookupFenbeitongEmployee: (body: {
    phone?: string;
    code?: string;
    employeeId?: string;
  }) =>
    request<{
      lookup: {
        found: boolean;
        fenbeitongEmployeeId: string | null;
        thirdEmployeeId: string | null;
        name: string | null;
        phoneMasked: string | null;
        departmentId: string | null;
        thirdDepartmentId: string | null;
        legalEntityId: string | null;
        legalEntityName: string | null;
        canPushExpense: boolean;
        blockReason: string | null;
      };
      syncedEmployeeId: string | null;
    }>('/api/fenbeitong/lookup-employee', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  createFenbeitongLoginLink: (body?: {
    phone?: string;
    thirdUserId?: string;
    userCode?: string;
  }) =>
    request<{
      pcUrl: string;
      h5Url: string;
      expiresInDays: number;
      isMock: boolean;
      note: string;
    }>('/api/fenbeitong/login-link', {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  deleteExternalExpense: (taskId: string) =>
    request<{ deletedCount: number; task: ReimbursementTaskRecord }>(
      `/api/tasks/${encodeURIComponent(taskId)}/delete-external-expense`,
      { method: 'POST' }
    ),
  getFenbeitongExpenseTemplate: (categoryId: string, taskId?: string, itemId?: string) => {
    const qs = new URLSearchParams({ categoryId });
    if (taskId) qs.set('taskId', taskId);
    if (itemId) qs.set('itemId', itemId);
    return request<FenbeitongExpenseTemplateResponse>(
      `/api/fenbeitong/expense-template?${qs.toString()}`
    );
  },
  groupTaskItems: (taskId: string, mode: 'category_supplier' | 'per_invoice') =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/group-items`, {
      method: 'POST',
      body: JSON.stringify({ mode }),
    }),
  uploadSupportingFiles: (
    taskId: string,
    files: File[],
    options?: { itemId?: string; label?: string }
  ) => {
    const formData = new FormData();
    files.forEach((f) => formData.append('file', f));
    const qs = new URLSearchParams();
    if (options?.itemId) qs.set('itemId', options.itemId);
    if (options?.label) qs.set('label', options.label);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return request<{
      uploaded: SupportingFileItem[];
      detail: TaskDetail;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/supporting-files${suffix}`, {
      method: 'POST',
      body: formData,
    });
  },
  deleteSupportingFile: (taskId: string, fileId: string) =>
    request<{ deleted: boolean; detail: TaskDetail }>(
      `/api/tasks/${encodeURIComponent(taskId)}/supporting-files/${encodeURIComponent(fileId)}`,
      { method: 'DELETE' }
    ),

  listTasks: () =>
    request<{ environment: Environment; isMock: boolean; tasks: ReimbursementTaskRecord[] }>(
      '/api/tasks'
    ),
  createTask: (purpose = '') =>
    request<TaskDetail>('/api/tasks', {
      method: 'POST',
      body: JSON.stringify({ purpose }),
    }),
  getTask: (taskId: string) => request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}`),
  deleteTask: (taskId: string) =>
    request<{ deleted: boolean; taskId: string }>(
      `/api/tasks/${encodeURIComponent(taskId)}`,
      { method: 'DELETE' }
    ),
  clearAllTasks: () =>
    request<{ deletedCount: number; skippedCount: number }>('/api/tasks', {
      method: 'DELETE',
    }),
  uploadFiles: (taskId: string, files: File[], signal?: AbortSignal) => {
    const formData = new FormData();
    files.forEach((f) => formData.append('file', f));
    return request<{
      uploaded: Array<{ file: InvoiceFileRecord; duplicateWarning: string | null }>;
      detail: TaskDetail;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/files`, {
      method: 'POST',
      body: formData,
      signal,
    });
  },
  loadMockSample: (taskId: string, sampleId: string) =>
    request<{
      uploaded: { file: InvoiceFileRecord; duplicateWarning: string | null };
      detail: TaskDetail;
    }>(
      `/api/tasks/${encodeURIComponent(taskId)}/mock-samples/${encodeURIComponent(sampleId)}`,
      { method: 'POST' }
    ),
  recognizeTask: (taskId: string, signal?: AbortSignal) =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/recognize`, {
      method: 'POST',
      signal,
    }),
  classifyTask: (taskId: string) =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/classify`, {
      method: 'POST',
    }),
  analyzeTask: (taskId: string) =>
    request<{
      reply: string;
      report: AiAnalysisReport;
      extractedFields: Record<string, unknown>;
      detail: TaskDetail;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/analyze`, {
      method: 'POST',
    }),
  chatTask: (taskId: string, message: string) =>
    request<{
      reply: string;
      report: AiAnalysisReport;
      extractedFields: Record<string, unknown>;
      detail: TaskDetail;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/chat`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),
  getAgentSession: (taskId: string) =>
    request<AgentSessionRecord>(`/api/tasks/${encodeURIComponent(taskId)}/agent/session`),
  agentChat: (taskId: string, message: string) =>
    request<{
      sessionId: string;
      reply: string;
      engine: 'llm' | 'rule_fallback';
      model: string | null;
      activeSkills: string[];
      toolTraces: AgentToolTraceItem[];
      fallbackReason: string | null;
      detail: TaskDetail;
      messages: AgentSessionMessage[];
    }>(`/api/tasks/${encodeURIComponent(taskId)}/agent/chat`, {
      method: 'POST',
      body: JSON.stringify({ message }),
    }),
  testAgentLlm: () =>
    request<{ ok: boolean; model: string | null; durationMs: number; message: string }>(
      '/api/agent/test-connection',
      { method: 'POST' }
    ),

  getMemories: () =>
    request<{
      environment: Environment;
      policies: AgentMemoryRecord[];
      deptCases: AgentMemoryRecord[];
      personal: AgentMemoryRecord[];
    }>('/api/memory'),
  savePersonalMemory: (body: {
    title: string;
    summary: string;
    tags: string[];
    content: Record<string, unknown>;
  }) =>
    request<{ memory: AgentMemoryRecord }>('/api/memory/personal', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  clearPersonalMemories: () =>
    request<{ clearedCount: number }>('/api/memory/personal', { method: 'DELETE' }),
  submitDeptCase: (body: {
    title: string;
    summary: string;
    tags: string[];
    content: Record<string, unknown>;
    policyVersion?: string;
  }) =>
    request<{ memory: AgentMemoryRecord }>('/api/memory/cases', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reviewDeptCase: (id: string, approved: boolean) =>
    request<{ memory: AgentMemoryRecord }>(
      `/api/memory/cases/${encodeURIComponent(id)}/review`,
      {
        method: 'POST',
        body: JSON.stringify({ approved }),
      }
    ),
  saveGroupPolicy: (body: {
    id?: string;
    title: string;
    summary: string;
    policyVersion: string;
    tags: string[];
    rules: string[];
  }) =>
    request<{ memory: AgentMemoryRecord }>('/api/memory/policies', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteMemory: (id: string) =>
    request<{ deleted: boolean }>(`/api/memory/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    }),
  confirmPersonalCandidate: (id: string, action: 'confirm' | 'disable') =>
    request<{ memory: AgentMemoryRecord }>(
      `/api/memory/candidates/${encodeURIComponent(id)}/confirm`,
      {
        method: 'POST',
        body: JSON.stringify({ action }),
      }
    ),
  patchDraft: (taskId: string, body: Record<string, unknown>) =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/draft`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  validateTask: (taskId: string) =>
    request<ValidationResult>(`/api/tasks/${encodeURIComponent(taskId)}/validate`, {
      method: 'POST',
    }),
  startAnalysisRun: (
    taskId: string,
    body?: { userNote?: string; scenario?: string; forceRecompute?: boolean }
  ) =>
    request<{
      runId: string;
      run: AnalysisRunRecord;
      detail: TaskDetail;
      review: UnifiedReviewResponse;
    }>(`/api/tasks/${encodeURIComponent(taskId)}/analysis-runs`, {
      method: 'POST',
      body: JSON.stringify(body ?? {}),
    }),
  getAnalysisRun: (taskId: string, runId: string) =>
    request<{ run: AnalysisRunRecord }>(
      `/api/tasks/${encodeURIComponent(taskId)}/analysis-runs/${encodeURIComponent(runId)}`
    ),
  getUnifiedReview: (taskId: string) =>
    request<UnifiedReviewResponse>(`/api/tasks/${encodeURIComponent(taskId)}/review`),
  patchTaskEvents: (
    taskId: string,
    body: {
      expectedRevision: number;
      events: Array<{
        id?: string;
        title: string;
        scenario?: string | null;
        invoiceIds: string[];
        travelApplicationId?: string | null;
      }>;
    }
  ) =>
    request<{ detail: TaskDetail; review: UnifiedReviewResponse }>(
      `/api/tasks/${encodeURIComponent(taskId)}/events`,
      {
        method: 'PATCH',
        body: JSON.stringify(body),
      }
    ),
  submitReviewAnswers: (
    taskId: string,
    body: {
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
  ) =>
    request<{ detail: TaskDetail; review: UnifiedReviewResponse }>(
      `/api/tasks/${encodeURIComponent(taskId)}/answers`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  createPreview: (taskId: string) =>
    request<ConfirmationPreview>(`/api/tasks/${encodeURIComponent(taskId)}/preview`, {
      method: 'POST',
    }),
  confirmTask: (
    taskId: string,
    body: {
      token: string;
      nonce: string;
      expectedRevision: number;
      confirmedByUser: true;
    }
  ) =>
    request<{
      accepted: boolean;
      idempotentReplay: boolean;
      task: ReimbursementTaskRecord;
      steps: TaskStepRecord[];
    }>(`/api/tasks/${encodeURIComponent(taskId)}/confirm`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  reconcileTask: (taskId: string) =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/reconcile`, {
      method: 'POST',
    }),
  retryTask: (taskId: string) =>
    request<TaskDetail>(`/api/tasks/${encodeURIComponent(taskId)}/retry`, {
      method: 'POST',
    }),
  getTaskLogs: (taskId: string) =>
    request<{ environment: Environment; isMock: boolean; logs: ApiCallLogRecord[] }>(
      `/api/tasks/${encodeURIComponent(taskId)}/logs`
    ),
  getAllLogs: () =>
    request<{ environment: Environment; isMock: boolean; logs: ApiCallLogRecord[] }>(
      '/api/logs'
    ),

  getRules: () =>
    request<{ environment: Environment; isMock: boolean; rules: ClassificationRule[] }>(
      '/api/rules'
    ),
  saveRule: (body: Record<string, unknown>) =>
    request<{ rule: ClassificationRule }>('/api/rules', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  deleteRule: (ruleId: string) =>
    request<{ deleted: boolean }>(`/api/rules/${encodeURIComponent(ruleId)}`, {
      method: 'DELETE',
    }),
  getFeedback: () =>
    request<{ environment: Environment; feedback: ClassificationFeedback[] }>(
      '/api/feedback'
    ),
  reviewFeedback: (
    id: string,
    body: { outcomeStatus: 'FINANCE_CONFIRMED' | 'FINANCE_REJECTED'; reasonCode?: string }
  ) =>
    request<{ feedback: ClassificationFeedback }>(
      `/api/feedback/${encodeURIComponent(id)}/review`,
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
  getAdminQuality: () => request<AdminQualityReport>('/api/admin/quality'),

  getLabOperations: () =>
    request<{
      environment: Environment;
      isMock: boolean;
      operations: LabOperationMeta[];
    }>('/api/lab/operations'),
  runLabOperation: (
    operation: string,
    body: { confirmWrite: boolean; payload: Record<string, unknown> }
  ) =>
    request<{
      operation: string;
      isMock: boolean;
      durationMs: number;
      success: boolean;
      result?: unknown;
      error?: Record<string, unknown>;
    }>(`/api/lab/${encodeURIComponent(operation)}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getMockFault: () =>
    request<{
      supported: boolean;
      faultConfig: { mode: string; targetStep: string; once: boolean } | null;
    }>('/api/lab/mock-fault'),
  setMockFault: (body: { mode: string; targetStep: string; once: boolean }) =>
    request<{ updated: boolean; faultConfig: { mode: string; targetStep: string; once: boolean } }>(
      '/api/lab/mock-fault',
      {
        method: 'POST',
        body: JSON.stringify(body),
      }
    ),
};
