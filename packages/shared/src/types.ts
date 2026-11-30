export type Environment = 'mock' | 'sandbox' | 'production';

/**
 * 十进制定点字符串，例如 "344.00"；严禁以 JS 浮点数汇总金额。
 */
export type Money = string;

export interface ActorContext {
  tenantId: string;
  employeeId: string;
  organizationId: string;
  legalEntityId: string;
  environment: Environment;
}

export interface EmployeeProfile {
  employeeId: string;
  tenantId: string;
  name: string;
  departmentId: string;
  departmentName: string;
  organizationId: string;
  legalEntityId: string;
  legalEntityName: string;
  allowedCategoryIds: string[];
  isMock: boolean;
}

export type InvoiceSource = 'structured' | 'ocr' | 'vision' | 'manual' | 'mock';

export interface FieldEvidence {
  source: string;
  confidence?: number;
  rawValue?: string;
}

export interface PolicyCitation {
  policyId: string;
  policyVersion: string;
  section: string;
  title: string;
  ruleExcerpt: string;
  requiredAttachments?: string[];
  legalBasis?: string;
}

export interface Invoice {
  id: string;
  taskId: string;
  fileIds: string[];
  invoiceType: string | null;
  invoiceNumber: string | null;
  invoiceCode: string | null;
  invoiceDate: string | null; // YYYY-MM-DD
  buyerName: string | null;
  buyerTaxNumber: string | null;
  sellerName: string | null;
  sellerTaxNumber: string | null;
  goodsName: string | null;
  amount: Money | null;
  taxAmount: Money | null;
  totalAmount: Money | null;
  currency: string;
  source: InvoiceSource;
  status: 'PENDING' | 'RECOGNIZED' | 'NEEDS_REVIEW' | 'FAILED';
  issues: ValidationIssue[];
  fieldEvidence: Record<string, FieldEvidence>;
  duplicateCheck?: DuplicateCheckResult;
  verificationStatus: 'UNVERIFIED' | 'VERIFIED' | 'FAILED';
  policyCitations?: PolicyCitation[];
  requiredAttachments?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface InvoiceFileRecord {
  id: string;
  taskId: string;
  environment: Environment;
  originalName: string;
  mimeType: string;
  detectedMimeType: string;
  sizeBytes: number;
  sha256: string;
  storageKey: string;
  derivedStorageKey: string | null;
  pageCount: number | null;
  status: 'STORED' | 'PROCESSED' | 'UNSUPPORTED' | 'FAILED';
  errorMessage: string | null;
  isMockSample: boolean;
  createdAt: string;
}

export interface DuplicateCheckResult {
  scope: 'local_only' | 'fenbeitong_verified';
  fileDuplicate: boolean;
  businessDuplicate: boolean;
  matchedTaskIds: string[];
  matchedInvoiceIds: string[];
  message: string;
}

export interface ExpenseItem {
  id: string;
  invoiceIds: string[];
  categoryId: string | null;
  purpose: string;
  amount: Money | null;
  currency: string;
  fields: Record<string, unknown>;
  externalExpenseId?: string | null;
}

export interface ReimbursementDraft {
  id: string;
  taskId: string;
  revision: number;
  actor: ActorContext;
  purpose: string;
  items: ExpenseItem[];
  totalAmount: Money | null;
  currency: string;
  schemaVersion: string;
  policyVersion: string;
  updatedAt: string;
  /** M1.5.2：报销业务事件建议/确认分组（不影响分贝通费用单拆分契约） */
  events?: ReimbursementEventGroup[];
  /** M1.5.2：员工手动确认过的字段保护列表（重新分析时不得静默覆盖） */
  confirmedFields?: string[];
}

export type TaskStatus =
  | 'RECEIVED'
  | 'RECOGNIZING'
  | 'CLASSIFYING'
  | 'NEEDS_INPUT'
  | 'DRAFT_READY'
  | 'AWAITING_CONFIRMATION'
  | 'QUEUED'
  | 'EXECUTING'
  | 'SUBMITTED'
  | 'FAILED_RETRYABLE'
  | 'FAILED_FINAL'
  | 'RECONCILIATION_REQUIRED'
  | 'CANCELLED';

export type ApprovalStatus =
  | 'NOT_SUBMITTED'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'RETURNED'
  | 'UNKNOWN';

export type StepStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED_DEFINITE'
  | 'UNKNOWN_RESULT'
  | 'RECONCILED'
  | 'SKIPPED';

export interface TaskStepRecord {
  id: string;
  taskId: string;
  stepType:
    | 'UPLOAD_ATTACHMENT'
    | 'CREATE_EXPENSE'
    | 'CREATE_REIMBURSEMENT'
    | 'SUBMIT_REIMBURSEMENT';
  operationKey: string;
  status: StepStatus;
  attempts: number;
  externalObjectId: string | null;
  externalStatus: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  reconciliationInfo: Record<string, unknown> | null;
  payloadSummary: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface ValidationIssue {
  code: string;
  severity: 'error' | 'warning';
  field?: string;
  itemId?: string;
  invoiceId?: string;
  policyId?: string;
  policyBasis?: string;
  message: string;
}

export interface ValidationResult {
  valid: boolean;
  canConfirm: boolean;
  needsReview: boolean;
  issues: ValidationIssue[];
  policyCitations?: PolicyCitation[];
  requiredAttachments?: string[];
}

export interface ConfirmationSummary {
  taskId: string;
  revision: number;
  environment: Environment;
  isMock: boolean;
  actor: ActorContext;
  employeeName: string;
  legalEntityName: string;
  purpose: string;
  totalAmount: Money;
  currency: string;
  schemaVersion: string;
  policyVersion: string;
  items: Array<{
    itemId: string;
    categoryId: string;
    categoryName: string;
    purpose: string;
    amount: Money;
    invoiceCount: number;
    invoiceNumbersMasked: string[];
    fields: Record<string, unknown>;
  }>;
  dataSources: string[];
  summaryHash: string;
}

export interface ConfirmationPreview {
  token: string;
  nonce: string;
  expiresAt: string;
  summary: ConfirmationSummary;
}

export interface ExpenseCategory {
  id: string;
  environment: Environment;
  code: string;
  name: string;
  description: string;
  legalEntityIds: string[];
  version: string;
  isMock: boolean;
  syncedAt: string;
}

export interface FormFieldSchema {
  key: string;
  label: string;
  type: 'text' | 'number' | 'select' | 'date' | 'boolean';
  required: boolean;
  placeholder?: string;
  options?: Array<{ label: string; value: string }>;
  description?: string;
}

export interface FormSchema {
  id: string;
  environment: Environment;
  categoryId: string;
  legalEntityIds: string[];
  version: string;
  fields: FormFieldSchema[];
  isMock: boolean;
  syncedAt: string;
}

export interface ClassificationRecommendation {
  itemId: string;
  recommendedCategoryId: string | null;
  alternatives: string[];
  reason: string;
  missingFields: string[];
  question: string | null;
  needsReview: boolean;
  source: 'rule' | 'llm' | 'hybrid';
  ruleVersion: string;
  citations?: PolicyCitation[];
  requiredAttachments?: string[];
}

export interface AiRiskAlert {
  severity: 'info' | 'warning';
  title: string;
  detail: string;
  policyId?: string;
}

export interface AiAnalysisReport {
  engine: 'llm' | 'rule_fallback';
  model: string | null;
  summary: string;
  suggestedDraftPurpose: string | null;
  riskAlerts: AiRiskAlert[];
  followUpQuestions: string[];
  citations?: PolicyCitation[];
  requiredAttachments?: string[];
  fallbackReason?: string | null;
  analyzedAt: string;
}

export type MemoryLayer = 'L1_TASK' | 'L2_PERSONAL' | 'L3_DEPT_CASE' | 'L4_POLICY';

export type MemoryStatus = 'CANDIDATE' | 'ACTIVE' | 'DISABLED' | 'NEEDS_REVERIFY';

export interface MemoryScope {
  legalEntityId?: string | null;
  sector?: string | null;
  departmentId?: string | null;
  categoryId?: string | null;
}

export interface AgentMemoryRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  layer: MemoryLayer;
  ownerEmployeeId: string | null;
  departmentId: string | null;
  policyVersion: string | null;
  title: string;
  summary: string;
  tags: string[];
  content: Record<string, unknown>;
  approved: boolean;
  createdAt: string;
  updatedAt: string;
  // M1.5.3：记忆治理与生命周期元数据（向后兼容旧记录）
  status?: MemoryStatus;
  scope?: MemoryScope | null;
  sourceType?: 'manual' | 'feedback_candidate' | 'policy_seed' | 'finance_review' | null;
  sourceId?: string | null;
  evidenceCount?: number;
  lastUsedAt?: string | null;
  lastConfirmedAt?: string | null;
  expiresAt?: string | null;
  reviewerId?: string | null;
  revision?: number;
  validFrom?: string | null;
  validTo?: string | null;
}

export interface AgentToolTraceItem {
  toolName: string;
  argsSummary: Record<string, unknown>;
  success: boolean;
  durationMs: number;
  resultSummary: Record<string, unknown>;
}

export interface AgentSessionMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  engine?: 'llm' | 'rule_fallback';
  model?: string | null;
  activeSkills?: string[];
  toolTraces?: AgentToolTraceItem[];
  extractedFields?: Record<string, unknown>;
  createdAt: string;
}

export interface AgentSessionRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  employeeId: string;
  taskId: string;
  messages: AgentSessionMessage[];
  createdAt: string;
  updatedAt: string;
}

export interface ClassificationRule {
  id: string;
  environment: Environment;
  categoryId: string;
  keywords: string[];
  goodsPatterns: string[];
  priority: number;
  requiresPurposeDisambiguation: boolean;
  disambiguationQuestion: string | null;
  enabled: boolean;
  version: string;
  updatedAt: string;
}

export type FeedbackOutcomeStatus =
  | 'EMPLOYEE_ADOPTED'
  | 'FINANCE_CONFIRMED'
  | 'FINANCE_REJECTED'
  | 'UNKNOWN';

export interface ClassificationFeedback {
  id: string;
  taskId: string;
  itemId: string;
  environment: Environment;
  employeeId: string;
  recommendedCategoryId: string | null;
  selectedCategoryId: string;
  reason: string;
  policyVersion: string;
  createdAt: string;
  // M1.5.3：扩展反馈学习字段（不覆盖原表历史记录）
  candidates?: string[];
  evidence?: string[];
  modelVersion?: string | null;
  promptVersion?: string | null;
  outcomeStatus?: FeedbackOutcomeStatus;
  reasonCode?: string | null;
  scenario?: string | null;
  eventId?: string | null;
  revision?: number | null;
  dedupeKey?: string | null;
  reviewedBy?: string | null;
  reviewedAt?: string | null;
}

export type CapabilityStatus = 'VERIFIED' | 'UNVERIFIED' | 'UNSUPPORTED' | 'MOCK_ONLY';

export interface CapabilityItem {
  operation: string;
  supported: boolean;
  verified: boolean;
  status: CapabilityStatus;
  hasWriteSideEffect: boolean;
  description: string;
  docReference?: string;
}

export interface CapabilityReport {
  environment: Environment;
  isMock: boolean;
  productionWritesEnabled: boolean;
  configured: boolean;
  createExpenseTriggersApproval: boolean | 'UNKNOWN';
  requiresSeparateReimbursement: boolean | 'UNKNOWN';
  supportsIdempotencyKey: boolean | 'UNKNOWN';
  capabilities: Record<string, CapabilityItem>;
  warnings: string[];
}

export interface ApiCallLogRecord {
  id: string;
  traceId: string;
  taskId: string | null;
  environment: Environment;
  operation: string;
  method: string;
  target: string;
  durationMs: number;
  success: boolean;
  errorCode: string | null;
  errorMessage: string | null;
  requestSummary: Record<string, unknown>;
  responseSummary: Record<string, unknown>;
  isMock: boolean;
  createdAt: string;
}

export interface ReimbursementTaskRecord {
  id: string;
  tenantId: string;
  employeeId: string;
  organizationId: string;
  legalEntityId: string;
  environment: Environment;
  status: TaskStatus;
  approvalStatus: ApprovalStatus;
  revision: number;
  externalReimbursementId: string | null;
  externalApprovalInstanceId: string | null;
  lastErrorCode: string | null;
  lastErrorMessage: string | null;
  createdAt: string;
  updatedAt: string;
  /** 面向业务员工的清晰中文名称，例如 "交通费 · ¥18.73（11-25）" */
  displayTitle?: string;
  /** 面向业务员工的中文状态名，例如 "待确认"、"已推分贝通" */
  statusLabel?: string;
  /** 主费用类别名称 */
  categoryName?: string | null;
  /** 草稿总金额 */
  totalAmount?: Money | null;
  /** 发票数量 */
  invoiceCount?: number;
  /** 已产生外部写入的任务归档隐藏时间（保留核对凭证与审计追踪，不物理销毁） */
  archivedAt?: string | null;
}

export type Role =
  | 'EMPLOYEE'
  | 'FINANCE_REVIEWER'
  | 'POLICY_ADMIN'
  | 'SYSTEM_ADMIN'
  | 'DEV_OPERATOR';

export const ALL_ROLES: readonly Role[] = [
  'EMPLOYEE',
  'FINANCE_REVIEWER',
  'POLICY_ADMIN',
  'SYSTEM_ADMIN',
  'DEV_OPERATOR',
] as const;

export type PrincipalAuthType = 'dingtalk' | 'password' | 'mock_open';

export interface PrincipalScope {
  legalEntityIds: string[];
  departmentIds: string[];
  allEntities?: boolean;
}

export interface AuthPrincipal {
  tenantId: string;
  environment: Environment;
  employeeId: string | null;
  username: string | null;
  dingtalkUserId: string | null;
  displayName: string | null;
  roles: Role[];
  scope: PrincipalScope;
  sessionId: string | null;
  authType: PrincipalAuthType;
}

export type RoleGrantSubjectType = 'employee' | 'username' | 'dingtalk_user';

export interface RoleGrantRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  subjectType: RoleGrantSubjectType;
  subjectId: string;
  role: Role;
  scope: PrincipalScope;
  grantedBy: string;
  revokedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type AuditResult = 'ALLOWED' | 'DENIED' | 'ERROR';

export interface AuditEventRecord {
  id: string;
  traceId: string;
  tenantId: string;
  environment: Environment;
  actorId: string;
  actorRoles: Role[];
  scope: PrincipalScope | null;
  action: string;
  objectType: string;
  objectId: string | null;
  objectVersion: string | null;
  result: AuditResult;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  createdAt: string;
}

// ===== M1.5.2：确定性报销编排、报销事件归组与统一预审契约 =====

export type OrchestrationStage =
  | 'INGEST'
  | 'RECOGNIZE'
  | 'NORMALIZE'
  | 'GROUP_CANDIDATES'
  | 'CLASSIFY'
  | 'VALIDATE'
  | 'READY'
  | 'NEEDS_INPUT'
  | 'PREVIEW'
  | 'CONFIRM'
  | 'PUSH'
  | 'RECONCILE';

export type FriendlyPushStatus =
  | 'RECOGNIZING'
  | 'NEEDS_INPUT'
  | 'READY_TO_CONFIRM'
  | 'PUSHING'
  | 'EXPENSE_CREATED'
  | 'PARTIAL_OR_RECONCILE'
  | 'FAILED_RETRYABLE'
  | 'FAILED_FINAL'
  | 'CANCELLED';

export const FRIENDLY_PUSH_STATUS_LABELS: Record<FriendlyPushStatus, string> = {
  RECOGNIZING: '识别中',
  NEEDS_INPUT: '待补充',
  READY_TO_CONFIRM: '可确认',
  PUSHING: '推送中',
  EXPENSE_CREATED: '已生成待报销费用',
  PARTIAL_OR_RECONCILE: '部分成功/待核对',
  FAILED_RETRYABLE: '失败可重试',
  FAILED_FINAL: '推送失败',
  CANCELLED: '已取消',
};

export type EventEvidenceLevel = 'strong' | 'weak' | 'single' | 'manual';

export interface ReimbursementEventGroup {
  id: string;
  title: string;
  scenario: string | null;
  invoiceIds: string[];
  itemIds: string[];
  totalAmount: Money;
  invoiceCount: number;
  currency: string;
  legalEntityId: string;
  travelApplicationId: string | null;
  dateRange: { start: string | null; end: string | null };
  evidenceLevel: EventEvidenceLevel;
  evidence: string[];
  userLocked: boolean;
}

export type ReviewIssueSeverity = 'BLOCK' | 'NEEDS_INPUT' | 'WARNING' | 'INFO';

export interface ReviewIssue {
  id: string;
  code: string;
  severity: ReviewIssueSeverity;
  blocksPush: boolean;
  targetId: string | null;
  targetType: 'task' | 'event' | 'item' | 'invoice' | 'file';
  field: string | null;
  message: string;
  action: string;
  policyRef: {
    policyId: string;
    policyBasis: string;
    policyVersion: string;
  } | null;
  evidence: string[];
  source: 'rule' | 'voucher_policy' | 'system';
}

export interface ReviewQuestion {
  id: string;
  field: string;
  label: string;
  prompt: string;
  inputType: 'text' | 'select' | 'number' | 'date';
  required: boolean;
  scope: 'task' | 'event' | 'item';
  targetIds: string[];
  eventId: string | null;
  options?: Array<{ label: string; value: string }>;
  currentValue?: string | number | null;
  policyBasis?: string | null;
}

export type AnalysisRunStatus =
  | 'PENDING'
  | 'RUNNING'
  | 'COMPLETED'
  | 'FAILED'
  | 'STALE_DISCARDED';

export interface AnalysisSuggestedPatch {
  targetType: 'draft' | 'item' | 'event';
  targetId: string;
  field: string;
  suggestedValue: unknown;
  reason: string;
  applied: boolean;
  skippedReason?: string;
}

export interface AnalysisRunRecord {
  id: string;
  taskId: string;
  tenantId: string;
  environment: Environment;
  employeeId: string;
  revision: number;
  appliedRevision: number | null;
  inputHash: string;
  stage: OrchestrationStage;
  status: AnalysisRunStatus;
  deduplicated: boolean;
  invoiceIds: string[];
  events: ReimbursementEventGroup[];
  suggestedPatches: AnalysisSuggestedPatch[];
  issues: ReviewIssue[];
  questions: ReviewQuestion[];
  summary: string;
  sources: string[];
  policyVersion: string;
  modelTraceId: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface UnifiedReviewResponse {
  taskId: string;
  revision: number;
  stage: OrchestrationStage;
  friendlyStatus: FriendlyPushStatus;
  friendlyStatusLabel: string;
  canConfirm: boolean;
  precheckDisclaimer: string;
  postPushDisclaimer: string | null;
  policyVersion: string;
  totalAmount: Money;
  invoiceCount: number;
  failedFileCount: number;
  events: ReimbursementEventGroup[];
  issues: ReviewIssue[];
  questions: ReviewQuestion[];
  confirmedFields: string[];
  unverifiedScopes: string[];
  latestAnalysisRunId: string | null;
  summary: string;
}

// ===== M1.5.3：证据评分、ModelGateway 用量统计与管理质量聚合契约 =====

export type EvidenceRoutingDecision =
  | 'AUTO_DRAFT'
  | 'RECOMMEND_AND_CONFIRM'
  | 'MANUAL_SELECT';

export interface CategoryEvidenceCandidate {
  categoryId: string;
  categoryName: string;
  /** 证据强度排序分（0–100，非统计概率） */
  score: number;
  breakdown: {
    invoiceKeywordScore: number; // 0–25
    purposeScenarioScore: number; // 0–30
    rulePolicyScore: number; // 0–25
    historyCaseScore: number; // 0–20（负样本可扣分）
  };
  evidence: string[];
  rejectedReasons: string[];
}

export interface EvidenceScoringResult {
  itemId: string;
  decision: EvidenceRoutingDecision;
  topCategoryId: string | null;
  topScore: number;
  runnerUpMargin: number;
  requiresLlmDisambiguation: boolean;
  hasCriticalConflict: boolean;
  conflictReason: string | null;
  candidates: CategoryEvidenceCandidate[];
  scoreSemanticsNote: string;
}

export type ModelUsageStatus =
  | 'SUCCESS'
  | 'FALLBACK'
  | 'BUDGET_EXCEEDED'
  | 'TIMEOUT'
  | 'ERROR';

export interface ModelUsageRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  employeeId: string;
  taskId: string | null;
  traceId: string;
  model: string;
  provider: string;
  promptVersion: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cachedTokens: number | null;
  tokenUsageSource: 'provider' | 'estimated' | 'unknown';
  latencyMs: number;
  status: ModelUsageStatus;
  costEstimateCny: number | null;
  costEstimateSource: 'configured_rate' | 'unknown';
  createdAt: string;
}

export interface AdminQualityReport {
  environment: Environment;
  generatedAt: string;
  feedbackSummary: {
    totalFeedback: number;
    employeeAdoptedCount: number;
    employeeModifiedCount: number;
    financeConfirmedCount: number;
    financeRejectedCount: number;
    unknownAuditCount: number;
    /** 员工采纳率（未修改推荐 / 已确认推荐），不等于财务正确率 */
    adoptionRate: number | null;
    /** 财务标注正确率（无真实审核标注时明确返回 null 并标记 N/A） */
    financeAccuracyRate: number | null;
    financeAccuracyNote: string;
  };
  memoryGovernance: {
    activePolicies: number;
    approvedDeptCases: number;
    pendingDeptCases: number;
    needsReverifyDeptCases: number;
    activePersonalPreferences: number;
    candidatePersonalPreferences: number;
  };
  modelGovernance: {
    totalCalls: number;
    successCalls: number;
    fallbackCalls: number;
    budgetExceededCalls: number;
    errorCalls: number;
    totalInputTokens: number;
    totalOutputTokens: number;
    totalCachedTokens: number;
    estimatedCostCny: number | null;
    costNote: string;
    avgLatencyMs: number;
  };
}

export interface ModelGatewayChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

export interface ModelGatewayChatRequest {
  actor: ActorContext;
  taskId?: string | null;
  traceId?: string;
  promptVersion: string;
  messages: ModelGatewayChatMessage[];
  tools?: Array<Record<string, unknown>>;
  toolChoice?: 'auto' | 'none';
  responseFormat?: { type: 'json_object' };
  temperature?: number;
  reasoningEffort?: 'minimal' | 'low' | 'medium' | 'high';
  timeoutMs?: number;
  deadlineAtMs?: number;
  maxTotalTokensInTurn?: number;
  usedTokensInTurn?: number;
}

export interface ModelGatewayChatResult {
  ok: boolean;
  status: ModelUsageStatus;
  traceId: string;
  model: string | null;
  provider: string;
  content: string | null;
  toolCalls: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  usage: {
    inputTokens: number | null;
    outputTokens: number | null;
    cachedTokens: number | null;
    source: 'provider' | 'estimated' | 'unknown';
  };
  costEstimateCny: number | null;
  costEstimateSource: 'configured_rate' | 'unknown';
  latencyMs: number;
  fallbackReason: string | null;
}

export interface ModelGatewayInterface {
  isReady(): boolean;
  getModelName(): string | null;
  getProviderName(): string;
  getEndpointType(): 'local_loopback' | 'external_or_intranet' | 'none';
  chatCompletion(req: ModelGatewayChatRequest): Promise<ModelGatewayChatResult>;
}

// ===== M1.5.4：持久化异步任务队列、全局资源信号量与稳定性治理契约 =====

export type AsyncJobType =
  | 'OCR'
  | 'AI'
  | 'MAILBOX'
  | 'FBT_READ'
  | 'FBT_WRITE';

export type AsyncJobState =
  | 'pending'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'retry_wait'
  | 'reconcile_required'
  | 'cancelled';

export interface AsyncJobRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  actorId: string;
  taskId: string | null;
  type: AsyncJobType;
  dedupeKey: string | null;
  payloadRef: Record<string, unknown> | null;
  state: AsyncJobState;
  attempt: number;
  maxAttempts: number;
  nextRunAt: string;
  leaseOwner: string | null;
  leaseUntil: string | null;
  traceId: string;
  lastError: string | null;
  result: Record<string, unknown> | null;
  createdAt: string;
  updatedAt: string;
}

export interface QueueConcurrencyConfig {
  OCR: number;
  AI: number;
  MAILBOX: number;
  FBT_READ: number;
  FBT_WRITE: number;
  /** 单员工同时处于 pending/running 的最大作业数 */
  maxJobsPerEmployee: number;
  /** 队列总待处理/运行上限 */
  maxQueueLength: number;
  /** 默认单次租约时长（毫秒） */
  defaultLeaseMs: number;
}

export interface AsyncJobStore {
  enqueueAsyncJob(job: AsyncJobRecord): { job: AsyncJobRecord; deduplicated: boolean };
  claimNextAsyncJob(options: {
    environment: Environment;
    types?: AsyncJobType[];
    workerId: string;
    leaseMs: number;
    nowIso?: string;
  }): AsyncJobRecord | null;
  completeAsyncJob(
    id: string,
    result?: Record<string, unknown> | null
  ): AsyncJobRecord | null;
  failOrRetryAsyncJob(
    id: string,
    patch: {
      state: 'retry_wait' | 'failed' | 'reconcile_required';
      nextRunAt?: string;
      lastError: string;
    }
  ): AsyncJobRecord | null;
  cancelAsyncJob(id: string, reason?: string): AsyncJobRecord | null;
  recoverExpiredAsyncJobLeases(
    environment: Environment,
    nowIso?: string
  ): {
    recoveredToRetry: AsyncJobRecord[];
    markedReconcileRequired: AsyncJobRecord[];
    markedFailed: AsyncJobRecord[];
  };
  getAsyncJob(id: string): AsyncJobRecord | null;
  listAsyncJobs(filter: {
    tenantId?: string;
    environment: Environment;
    actorId?: string;
    taskId?: string;
    type?: AsyncJobType;
    state?: AsyncJobState;
    limit?: number;
  }): AsyncJobRecord[];
  countActiveJobsByActor(
    tenantId: string,
    environment: Environment,
    actorId: string
  ): number;
  countActiveJobsTotal(environment: Environment): number;
}
