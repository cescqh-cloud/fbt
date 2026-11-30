import type { ApprovalStatus, TaskStatus } from './types.js';

export const TASK_STATUS_LABELS: Record<TaskStatus, string> = {
  RECEIVED: '待上传',
  RECOGNIZING: '识别中',
  CLASSIFYING: '分类中',
  NEEDS_INPUT: '待补信息',
  DRAFT_READY: '待核对',
  AWAITING_CONFIRMATION: '待确认',
  QUEUED: '推送中',
  EXECUTING: '推送中',
  SUBMITTED: '已推分贝通',
  FAILED_RETRYABLE: '推送未完成',
  FAILED_FINAL: '推送失败',
  RECONCILIATION_REQUIRED: '待核对状态',
  CANCELLED: '已取消',
};

export const APPROVAL_STATUS_LABELS: Record<ApprovalStatus, string> = {
  NOT_SUBMITTED: '待自选审批人',
  PENDING_APPROVAL: '审批中',
  APPROVED: '已通过',
  REJECTED: '已驳回',
  RETURNED: '已退回',
  UNKNOWN: '待查询',
};

function formatShortCnDate(isoOrDate: string | null | undefined, withTime = false): string {
  if (!isoOrDate) return '';
  // YYYY-MM-DD 直接取月-日
  const pureDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoOrDate.trim());
  if (pureDate && !withTime) {
    return `${pureDate[2]}-${pureDate[3]}`;
  }
  const d = new Date(isoOrDate);
  if (Number.isNaN(d.getTime())) return '';
  // 转为东八区展示，避免用户看到 UTC 时差
  const cn = new Date(d.getTime() + 8 * 3600_000);
  const mm = String(cn.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(cn.getUTCDate()).padStart(2, '0');
  if (!withTime) return `${mm}-${dd}`;
  const hh = String(cn.getUTCHours()).padStart(2, '0');
  const mi = String(cn.getUTCMinutes()).padStart(2, '0');
  return `${mm}-${dd} ${hh}:${mi}`;
}

function cleanGoodsLabel(raw: string | null | undefined): string {
  if (!raw) return '';
  // 去除税务编码前缀，如 "*运输服务*客运服务费" -> "客运服务费"
  const stripped = raw.replace(/^\*[^*]+\*/, '').trim();
  const text = stripped || raw.trim();
  return text.length > 10 ? `${text.slice(0, 10)}…` : text;
}

/**
 * 为报销任务生成业务员工一眼能看懂的中文名称，替代冰冷的 TSK-XXXX 编号。
 */
export function buildTaskDisplayTitle(input: {
  categoryName?: string | null;
  purpose?: string | null;
  goodsName?: string | null;
  totalAmount?: string | null;
  invoiceCount?: number;
  invoiceDate?: string | null;
  createdAt?: string | null;
}): string {
  const count = input.invoiceCount ?? 0;
  const amountNum = input.totalAmount ? Number(input.totalAmount) : NaN;
  const hasMoney = Number.isFinite(amountNum) && amountNum > 0;
  const moneyText = hasMoney ? `¥${amountNum.toFixed(2)}` : '';

  const cat = input.categoryName?.trim() || '';
  const goods = cleanGoodsLabel(input.goodsName);
  const purposeClean = (input.purpose ?? '').trim();
  const shortPurpose =
    purposeClean.length > 12 ? `${purposeClean.slice(0, 12)}…` : purposeClean;

  const subject = cat || goods || shortPurpose;
  const dateTag = formatShortCnDate(input.invoiceDate || input.createdAt, false);

  if (!subject && !hasMoney && count === 0) {
    const ts = formatShortCnDate(input.createdAt, true);
    return ts ? `新报销单 · ${ts}` : '新报销单';
  }

  const head = subject
    ? count > 1
      ? `${subject}等${count}张`
      : subject
    : count > 1
      ? `${count}张发票报销`
      : '报销单';

  const parts = [head];
  if (moneyText) parts.push(moneyText);
  const base = parts.join(' · ');
  return dateTag ? `${base}（${dateTag}）` : base;
}

export const ALLOWED_UPLOAD_MIME_TYPES = new Set([
  'image/jpeg',
  'image/png',
  'application/pdf',
]);

export const DEFERRED_INVOICE_EXTENSIONS = new Set(['.ofd', '.xml']);

export const DEFAULT_POLICY_VERSION = 'MOCK-POLICY-2026.1';
export const DEFAULT_SCHEMA_VERSION = 'MOCK-SCHEMA-2026.1';
export const DEFAULT_TENANT_ID = 'TENANT-GROUP-LOCAL';

export const VALID_TASK_TRANSITIONS: Record<TaskStatus, TaskStatus[]> = {
  RECEIVED: ['RECOGNIZING', 'NEEDS_INPUT', 'DRAFT_READY', 'CANCELLED'],
  RECOGNIZING: [
    'CLASSIFYING',
    'NEEDS_INPUT',
    'DRAFT_READY',
    'FAILED_RETRYABLE',
    'FAILED_FINAL',
    'CANCELLED',
  ],
  CLASSIFYING: [
    'NEEDS_INPUT',
    'DRAFT_READY',
    'FAILED_RETRYABLE',
    'FAILED_FINAL',
    'CANCELLED',
  ],
  NEEDS_INPUT: [
    'RECOGNIZING',
    'CLASSIFYING',
    'NEEDS_INPUT',
    'DRAFT_READY',
    'AWAITING_CONFIRMATION',
    'CANCELLED',
  ],
  DRAFT_READY: [
    'RECOGNIZING',
    'CLASSIFYING',
    'NEEDS_INPUT',
    'DRAFT_READY',
    'AWAITING_CONFIRMATION',
    'CANCELLED',
  ],
  AWAITING_CONFIRMATION: [
    'NEEDS_INPUT',
    'DRAFT_READY',
    'AWAITING_CONFIRMATION',
    'QUEUED',
    'CANCELLED',
  ],
  QUEUED: ['EXECUTING', 'FAILED_RETRYABLE', 'FAILED_FINAL', 'RECONCILIATION_REQUIRED'],
  EXECUTING: [
    'SUBMITTED',
    'FAILED_RETRYABLE',
    'FAILED_FINAL',
    'RECONCILIATION_REQUIRED',
  ],
  SUBMITTED: ['SUBMITTED'],
  FAILED_RETRYABLE: ['QUEUED', 'EXECUTING', 'RECONCILIATION_REQUIRED', 'CANCELLED', 'NEEDS_INPUT'],
  FAILED_FINAL: ['CANCELLED', 'NEEDS_INPUT'],
  RECONCILIATION_REQUIRED: ['SUBMITTED', 'FAILED_FINAL', 'QUEUED', 'RECONCILIATION_REQUIRED'],
  CANCELLED: ['CANCELLED'],
};

export function canTransitionTaskStatus(from: TaskStatus, to: TaskStatus): boolean {
  return VALID_TASK_TRANSITIONS[from]?.includes(to) ?? false;
}
