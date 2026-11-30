import type {
  ActorContext,
  ApprovalStatus,
  CapabilityReport,
  EmployeeProfile,
  Environment,
  ExpenseCategory,
  FormSchema,
  Invoice,
  Money,
} from '@ai-reimbursement/shared';

export interface FenbeitongWalletInvoice {
  fbInvId: string;
  invoiceNumber: string | null;
  invoiceCode: string | null;
  invoiceType: number | null;
  invoiceTypeName: string | null;
  totalAmount: number | null;
  amountWithoutTax: number | null;
  taxAmount: number | null;
  issuedDate: string | null;
  title: string | null;
  unreimbursedAmount: number | null;
}

export interface AttachmentInput {
  fileId: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  content: Buffer;
  /** 若服务端配置了公网临时签名文件地址，则优先按官方 id=525 的 source_type=1 (URL) 传入 */
  publicUrl?: string;
}

export interface AttachmentRef {
  externalAttachmentId: string;
  fileId: string;
  isMock: boolean;
  importedToWallet?: boolean;
  /** 若 ocr_sync 成功入票夹但未直接回传 fb_inv_id，则由上层立即通过 available_list 反查真实票夹 ID */
  needsWalletLookup?: boolean;
  skippedReason?: string;
}

export interface ExpenseThirdInvoiceInput {
  invoiceNumber: string;
  invoiceCode?: string | null;
  invoiceType?: string | null;
  amount?: string | null;
  taxAmount?: string | null;
  totalAmount?: string | null;
}

export interface ExpenseCustomAttributionInput {
  archiveId: string;
  projectId: string;
  archiveName?: string;
  projectName?: string;
  weight?: number;
}

export interface ExpenseSupportingAttachmentInput {
  controlId: string;
  url: string;
  fileName?: string;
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

export interface FenbeitongExpenseTemplateInfo {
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
}

export interface ExpenseInput {
  itemId: string;
  categoryId: string;
  categoryName?: string;
  amount: Money;
  currency: string;
  purpose: string;
  fields: Record<string, unknown>;
  attachmentIds: string[];
  invoiceNumbersMasked: string[];
  /** 未走票夹导入时，用于填充官方文档 id=141 的 third_invoice_info_list */
  thirdInvoices?: ExpenseThirdInvoiceInput[];
  /** 可选：显式指定的自定义档案归属（type=3） */
  customAttributions?: ExpenseCustomAttributionInput[];
  /** 可选：佐证材料（行程单/照片/合同等），按官方文档 id=141 挂入 cost.attachments (如 FYFJ__c) */
  supportingAttachmentUrls?: ExpenseSupportingAttachmentInput[];
  paymentDate?: string | null;
  thirdProposerId?: string | null;
  departmentId?: string | null;
  departmentName?: string | null;
  thirdDepartmentId?: string | null;
}

export interface FenbeitongLoginLinkResult {
  pcUrl: string;
  h5Url: string;
  expiresInDays: number;
  isMock: boolean;
  note: string;
}

export interface FenbeitongEmployeeLookupResult {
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
}

export interface ReimbursementInput {
  taskId: string;
  purpose: string;
  totalAmount: Money;
  currency: string;
  expenseIds: string[];
}

export interface SubmitInput {
  taskId: string;
  reimbursementId: string;
}

export interface ExternalRef {
  externalId: string;
  status: string;
  approvalInstanceId?: string;
  approvalStatus?: ApprovalStatus;
  isMock: boolean;
  rawSummary?: Record<string, unknown>;
}

export interface QueryInput {
  operationKey?: string;
  externalObjectId?: string;
  objectType?: 'ATTACHMENT' | 'EXPENSE' | 'REIMBURSEMENT' | 'APPROVAL';
}

export interface OperationResult {
  found: boolean;
  externalObjectId: string | null;
  status: string | null;
  approvalInstanceId?: string | null;
  approvalStatus?: ApprovalStatus;
  isMock: boolean;
  details?: Record<string, unknown>;
}

export interface DuplicateResult {
  scope: 'local_only' | 'fenbeitong_verified';
  duplicated: boolean;
  message: string;
}

export interface FenbeitongAdapter {
  readonly environment: Environment;
  getCapabilities(ctx: ActorContext): Promise<CapabilityReport>;
  getEmployee(ctx: ActorContext): Promise<EmployeeProfile>;
  listCategories(ctx: ActorContext): Promise<ExpenseCategory[]>;
  getFormSchema(ctx: ActorContext, categoryId?: string): Promise<FormSchema[]>;
  uploadAttachment(
    ctx: ActorContext,
    input: AttachmentInput,
    operationKey: string
  ): Promise<AttachmentRef>;
  checkDuplicate?(ctx: ActorContext, invoice: Invoice): Promise<DuplicateResult>;
  createExpense(
    ctx: ActorContext,
    input: ExpenseInput,
    operationKey: string
  ): Promise<ExternalRef>;
  createReimbursement?(
    ctx: ActorContext,
    input: ReimbursementInput,
    operationKey: string
  ): Promise<ExternalRef>;
  submitReimbursement?(
    ctx: ActorContext,
    input: SubmitInput,
    operationKey: string
  ): Promise<ExternalRef>;
  queryOperation(ctx: ActorContext, input: QueryInput): Promise<OperationResult>;
}

export type MockFaultMode =
  | 'NONE'
  | 'UNKNOWN_WRITE_AFTER_SUCCESS'
  | 'UNKNOWN_WRITE_UNRECONCILABLE'
  | 'DEFINITE_WRITE_FAILURE'
  | 'RATE_LIMITED';

export type MockFaultStep =
  | 'UPLOAD_ATTACHMENT'
  | 'CREATE_EXPENSE'
  | 'CREATE_REIMBURSEMENT'
  | 'SUBMIT_REIMBURSEMENT';

export interface MockFaultConfig {
  mode: MockFaultMode;
  targetStep: MockFaultStep;
  once: boolean;
}
