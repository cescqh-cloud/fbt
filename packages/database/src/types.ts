import type {
  ActorContext,
  AgentMemoryRecord,
  AgentSessionRecord,
  AnalysisRunRecord,
  ApiCallLogRecord,
  ApprovalStatus,
  AsyncJobRecord,
  AsyncJobState,
  AsyncJobStore,
  AsyncJobType,
  AuditEventRecord,
  ClassificationFeedback,
  ClassificationRule,
  ConfirmationSummary,
  EmployeeProfile,
  Environment,
  ExpenseCategory,
  ExpenseItem,
  FormSchema,
  Invoice,
  InvoiceFileRecord,
  MemoryLayer,
  MemoryStatus,
  ModelUsageRecord,
  ReimbursementDraft,
  ReimbursementTaskRecord,
  RoleGrantRecord,
  RoleGrantSubjectType,
  StepStatus,
  TaskStatus,
  TaskStepRecord,
} from '@ai-reimbursement/shared';

export interface ConfirmationTokenRecord {
  token: string;
  taskId: string;
  tenantId: string;
  employeeId: string;
  environment: Environment;
  revision: number;
  nonce: string;
  summaryHash: string;
  summary: ConfirmationSummary;
  expiresAt: string;
  usedAt: string | null;
  invalidatedAt: string | null;
  createdAt: string;
}

export interface OrganizationRecord {
  id: string;
  tenantId: string;
  environment: Environment;
  organizationId: string;
  organizationName: string;
  legalEntityId: string;
  legalEntityName: string;
  taxNumber: string | null;
  isMock: boolean;
}

export interface ReimbursementRepository extends AsyncJobStore {
  migrate(): void;
  seedMockDefaults(): void;
  close(): void;
  withTransaction<T>(fn: () => T): T;

  // 员工与组织
  listEmployees(environment: Environment, tenantId: string): EmployeeProfile[];
  getEmployee(
    environment: Environment,
    tenantId: string,
    employeeId: string
  ): EmployeeProfile | null;
  getEmployeeByDingTalkUserId(
    environment: Environment,
    tenantId: string,
    dingtalkUserId: string
  ): EmployeeProfile | null;
  bindEmployeeDingTalkUserId(
    environment: Environment,
    tenantId: string,
    employeeId: string,
    dingtalkUserId: string
  ): void;
  upsertEmployees(environment: Environment, employees: EmployeeProfile[]): void;
  listOrganizations(environment: Environment, tenantId: string): OrganizationRecord[];
  upsertOrganizations(orgs: OrganizationRecord[]): void;

  // 费用类别、表单与分类规则
  listCategories(environment: Environment, legalEntityId?: string): ExpenseCategory[];
  getCategory(environment: Environment, categoryId: string): ExpenseCategory | null;
  upsertCategories(categories: ExpenseCategory[]): void;

  listFormSchemas(environment: Environment, categoryId?: string): FormSchema[];
  getFormSchema(environment: Environment, categoryId: string): FormSchema | null;
  upsertFormSchemas(schemas: FormSchema[]): void;

  listClassificationRules(environment: Environment): ClassificationRule[];
  upsertClassificationRule(rule: ClassificationRule): void;
  deleteClassificationRule(environment: Environment, ruleId: string): boolean;

  // 任务与草稿
  createTaskWithDraft(task: ReimbursementTaskRecord, draft: ReimbursementDraft): void;
  getTask(taskId: string): ReimbursementTaskRecord | null;
  listTasks(
    actor: ActorContext,
    options?: { includeArchived?: boolean }
  ): ReimbursementTaskRecord[];
  listUnfinishedTasks(environment: Environment): ReimbursementTaskRecord[];
  deleteTask(taskId: string): boolean;
  archiveTask(taskId: string): boolean;
  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    options?: {
      expectedRevision?: number;
      bumpRevision?: boolean;
      approvalStatus?: ApprovalStatus;
      externalReimbursementId?: string | null;
      externalApprovalInstanceId?: string | null;
      lastErrorCode?: string | null;
      lastErrorMessage?: string | null;
    }
  ): ReimbursementTaskRecord;

  getDraftByTaskId(taskId: string): ReimbursementDraft | null;
  saveDraftWithOptimisticLock(
    draft: ReimbursementDraft,
    expectedRevision: number
  ): ReimbursementDraft;
  updateExpenseItemExternalId(itemId: string, externalExpenseId: string): void;

  // 附件与发票
  insertInvoiceFile(file: InvoiceFileRecord): void;
  listInvoiceFilesByTask(taskId: string): InvoiceFileRecord[];
  getInvoiceFile(fileId: string): InvoiceFileRecord | null;
  updateInvoiceFileStatus(
    fileId: string,
    status: InvoiceFileRecord['status'],
    errorMessage: string | null,
    derivedStorageKey?: string | null
  ): void;
  findFilesBySha256(
    environment: Environment,
    sha256: string,
    excludeTaskId?: string
  ): InvoiceFileRecord[];

  upsertInvoiceRecord(invoice: Invoice): void;
  getInvoiceRecord(invoiceId: string): Invoice | null;
  listInvoicesByTask(taskId: string): Invoice[];
  findInvoicesByBusinessKey(
    environment: Environment,
    invoiceNumber: string,
    invoiceCode: string | null,
    excludeTaskId?: string
  ): Invoice[];

  // 确认令牌
  createConfirmationToken(record: ConfirmationTokenRecord): void;
  getConfirmationToken(token: string): ConfirmationTokenRecord | null;
  getConfirmationTokenByNonce(
    environment: Environment,
    nonce: string
  ): ConfirmationTokenRecord | null;
  markConfirmationTokenUsed(token: string, usedAt: string): boolean;
  invalidateConfirmationTokensForTask(taskId: string, invalidatedAt: string): void;

  // 执行步骤
  createTaskStep(step: TaskStepRecord, environment: Environment): void;
  getTaskStepByOperationKey(
    environment: Environment,
    operationKey: string
  ): TaskStepRecord | null;
  listTaskSteps(taskId: string): TaskStepRecord[];
  updateTaskStep(
    stepId: string,
    patch: {
      status: StepStatus;
      attempts?: number;
      externalObjectId?: string | null;
      externalStatus?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      reconciliationInfo?: Record<string, unknown> | null;
    }
  ): TaskStepRecord;

  // 日志与分类反馈
  insertApiCallLog(log: ApiCallLogRecord): void;
  listApiCallLogs(options: {
    environment: Environment;
    taskId?: string;
    limit?: number;
  }): ApiCallLogRecord[];

  insertClassificationFeedback(feedback: ClassificationFeedback): void;
  getClassificationFeedback(id: string): ClassificationFeedback | null;
  reviewClassificationFeedback(
    id: string,
    patch: {
      outcomeStatus: 'FINANCE_CONFIRMED' | 'FINANCE_REJECTED';
      reasonCode?: string | null;
      reviewedBy: string;
      reviewedAt: string;
    }
  ): ClassificationFeedback | null;
  listClassificationFeedback(
    environment: Environment,
    limit?: number
  ): ClassificationFeedback[];

  // M2：Agent 会话与四层业务记忆
  getAgentSession(
    tenantId: string,
    environment: Environment,
    employeeId: string,
    taskId: string
  ): AgentSessionRecord | null;
  upsertAgentSession(session: AgentSessionRecord): void;

  upsertAgentMemory(memory: AgentMemoryRecord): void;
  listAgentMemories(filter: {
    tenantId: string;
    environment: Environment;
    layer?: MemoryLayer;
    ownerEmployeeId?: string;
    departmentId?: string;
    approvedOnly?: boolean;
    limit?: number;
  }): AgentMemoryRecord[];
  getAgentMemory(id: string): AgentMemoryRecord | null;
  approveAgentMemory(
    id: string,
    approved: boolean,
    options?: { reviewerId?: string | null; status?: MemoryStatus }
  ): AgentMemoryRecord | null;
  updateAgentMemoryStatus(
    id: string,
    status: MemoryStatus,
    options?: { confirmedAt?: string | null; reviewerId?: string | null }
  ): AgentMemoryRecord | null;
  markL3CasesNeedsReverify(
    tenantId: string,
    environment: Environment,
    excludePolicyVersion: string
  ): number;
  touchAgentMemoryUsed(id: string): void;
  deleteAgentMemory(id: string): boolean;
  clearPersonalMemories(
    tenantId: string,
    environment: Environment,
    ownerEmployeeId: string
  ): number;

  // M1.5.1：RBAC 角色授权、不可删审计事件与会话撤销
  listRoleGrants(filter: {
    tenantId: string;
    environment: Environment;
    subjectType?: RoleGrantSubjectType;
    subjectId?: string;
    includeRevoked?: boolean;
  }): RoleGrantRecord[];
  upsertRoleGrant(grant: RoleGrantRecord): RoleGrantRecord;
  revokeRoleGrant(id: string): boolean;

  insertAuditEvent(event: AuditEventRecord): void;
  listAuditEvents(filter: {
    tenantId: string;
    environment: Environment;
    actorId?: string;
    action?: string;
    limit?: number;
  }): AuditEventRecord[];

  revokeSession(sessionId: string, expiresAt: string, reason: string): void;
  isSessionRevoked(sessionId: string): boolean;
  purgeExpiredRevokedSessions(): number;

  // M1.5.2：统一分析运行记录
  createAnalysisRun(run: AnalysisRunRecord): AnalysisRunRecord;
  updateAnalysisRun(run: AnalysisRunRecord): AnalysisRunRecord;
  getAnalysisRun(id: string): AnalysisRunRecord | null;
  getLatestAnalysisRunByTask(taskId: string): AnalysisRunRecord | null;
  findCompletedAnalysisRunByHash(taskId: string, inputHash: string): AnalysisRunRecord | null;

  // M1.5.3：模型调用与 Token/成本治理统计
  insertModelUsage(record: ModelUsageRecord): void;
  listModelUsage(filter: {
    tenantId: string;
    environment: Environment;
    employeeId?: string;
    sinceIso?: string;
    limit?: number;
  }): ModelUsageRecord[];
  getDailyModelUsageSummary(filter: {
    tenantId: string;
    environment: Environment;
    employeeId: string;
    sinceIso: string;
  }): { callCount: number; totalTokens: number };

  // 持久化公网原件访问令牌（供分贝通异步归档及财务审批人长期查看原件）
  upsertPublicFileToken(record: PublicFileTokenRecord): void;
  getPublicFileToken(token: string): PublicFileTokenRecord | null;
  findReusablePublicFileToken(
    storageKey: string,
    minExpiresAtIso: string
  ): PublicFileTokenRecord | null;
  consumePublicFileToken(token: string): PublicFileTokenRecord | null;
  purgeExpiredPublicFileTokens(): number;
}

export interface PublicFileTokenRecord {
  token: string;
  storageKey: string;
  fileName: string;
  mimeType: string;
  expiresAt: string;
  remainingUses: number | null;
  createdAt: string;
}
