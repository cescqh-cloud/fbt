import { randomUUID } from 'node:crypto';
import type { FastifyRequest } from 'fastify';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import {
  ALL_ROLES,
  AppError,
  redactSensitiveData,
  type AuditEventRecord,
  type AuditResult,
  type AuthPrincipal,
  type PrincipalScope,
  type Role,
} from '@ai-reimbursement/shared';

export type SecurityAction =
  | 'rules:write'
  | 'memory:review_l3'
  | 'memory:delete_l3'
  | 'memory:write_l4'
  | 'memory:delete_l4'
  | 'feedback:read_all'
  | 'feedback:review'
  | 'admin:quality_read'
  | 'jobs:read_all'
  | 'logs:read_global'
  | 'audit:read'
  | 'roles:manage'
  | 'metadata:sync'
  | 'metadata:list_all_employees'
  | 'fenbeitong:lookup_employee'
  | 'fenbeitong:login_link_delegate'
  | 'settings:llm'
  | 'lab:read'
  | 'lab:write'
  | 'agent:test_connection';

/**
 * 显式 RBAC 权限矩阵：5 类角色严格隔离，不默认互相继承。
 * - EMPLOYEE：本人任务、附件、草稿、票池、邮箱、本人 L2 记忆、提交 L3 候选、本人免登
 * - FINANCE_REVIEWER：审批/管理 L3 部门案例、查看全量反馈与脱敏日志/审计，不得修改模型密钥或制度
 * - POLICY_ADMIN：维护 L4 集团制度与公共分类规则、审批/删除 L3 案例，不得修改模型密钥
 * - SYSTEM_ADMIN：模型设置、角色授权、元数据同步、全量员工列表与审计查询，不天然具备读取他人发票/任务权限
 * - DEV_OPERATOR：非生产实验室与只读诊断，生产环境硬禁实验室写入，不得修改模型密钥或制度
 */
export const ACTION_ROLE_MATRIX: Record<SecurityAction, readonly Role[]> = {
  'rules:write': ['POLICY_ADMIN', 'SYSTEM_ADMIN'],
  'memory:review_l3': ['FINANCE_REVIEWER', 'POLICY_ADMIN'],
  'memory:delete_l3': ['FINANCE_REVIEWER', 'POLICY_ADMIN'],
  'memory:write_l4': ['POLICY_ADMIN'],
  'memory:delete_l4': ['POLICY_ADMIN'],
  'feedback:read_all': ['FINANCE_REVIEWER', 'POLICY_ADMIN', 'SYSTEM_ADMIN'],
  'feedback:review': ['FINANCE_REVIEWER', 'POLICY_ADMIN'],
  'admin:quality_read': ['FINANCE_REVIEWER', 'POLICY_ADMIN', 'SYSTEM_ADMIN'],
  'jobs:read_all': ['SYSTEM_ADMIN', 'DEV_OPERATOR', 'FINANCE_REVIEWER'],
  'logs:read_global': ['SYSTEM_ADMIN', 'DEV_OPERATOR', 'FINANCE_REVIEWER'],
  'audit:read': ['SYSTEM_ADMIN', 'FINANCE_REVIEWER', 'POLICY_ADMIN'],
  'roles:manage': ['SYSTEM_ADMIN'],
  'metadata:sync': ['SYSTEM_ADMIN', 'DEV_OPERATOR'],
  'metadata:list_all_employees': ['SYSTEM_ADMIN', 'FINANCE_REVIEWER', 'DEV_OPERATOR'],
  'fenbeitong:lookup_employee': ['SYSTEM_ADMIN', 'DEV_OPERATOR'],
  'fenbeitong:login_link_delegate': ['SYSTEM_ADMIN', 'DEV_OPERATOR'],
  'settings:llm': ['SYSTEM_ADMIN'],
  'lab:read': ['DEV_OPERATOR', 'SYSTEM_ADMIN'],
  'lab:write': ['DEV_OPERATOR', 'SYSTEM_ADMIN'],
  'agent:test_connection': ['SYSTEM_ADMIN', 'DEV_OPERATOR'],
};

/** 公开/豁免登录门禁的显式白名单路径 */
export function isAuthExemptApiPath(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'GET' && (path === '/api/health' || path === '/api/auth/me')) return true;
  if (
    m === 'POST' &&
    (path === '/api/auth/login' ||
      path === '/api/auth/logout' ||
      path === '/api/auth/dingtalk/login' ||
      path === '/api/auth/dingtalk/bind-phone')
  ) {
    return true;
  }
  if (
    (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') &&
    path.startsWith('/api/public/temp-files/')
  ) {
    return true;
  }
  return false;
}

/** 显式注册过的受保护 API 路由匹配器（未声明路由默认拒绝） */
const REGISTERED_API_PATTERNS: Array<{ method: string; pattern: RegExp }> = [
  { method: 'GET', pattern: /^\/api\/health$/ },
  { method: 'GET', pattern: /^\/api\/auth\/me$/ },
  { method: 'POST', pattern: /^\/api\/auth\/login$/ },
  { method: 'POST', pattern: /^\/api\/auth\/logout$/ },
  { method: 'POST', pattern: /^\/api\/auth\/dingtalk\/login$/ },
  { method: 'POST', pattern: /^\/api\/auth\/dingtalk\/bind-phone$/ },
  { method: 'GET', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}$/ },
  { method: 'HEAD', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}$/ },
  { method: 'OPTIONS', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}$/ },
  { method: 'GET', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}\/[^/]+$/ },
  { method: 'HEAD', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}\/[^/]+$/ },
  { method: 'OPTIONS', pattern: /^\/api\/public\/temp-files\/[0-9a-f]{64}\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/settings$/ },
  { method: 'GET', pattern: /^\/api\/settings\/llm$/ },
  { method: 'PUT', pattern: /^\/api\/settings\/llm$/ },
  { method: 'POST', pattern: /^\/api\/settings\/llm\/models$/ },
  { method: 'POST', pattern: /^\/api\/settings\/llm\/test$/ },
  { method: 'GET', pattern: /^\/api\/metadata\/employees$/ },
  { method: 'GET', pattern: /^\/api\/metadata\/organizations$/ },
  { method: 'GET', pattern: /^\/api\/metadata\/categories$/ },
  { method: 'GET', pattern: /^\/api\/metadata\/form-schema$/ },
  { method: 'GET', pattern: /^\/api\/metadata\/samples$/ },
  { method: 'POST', pattern: /^\/api\/metadata\/sync$/ },
  { method: 'POST', pattern: /^\/api\/fenbeitong\/lookup-employee$/ },
  { method: 'POST', pattern: /^\/api\/fenbeitong\/login-link$/ },
  { method: 'GET', pattern: /^\/api\/fenbeitong\/expense-template$/ },
  { method: 'GET', pattern: /^\/api\/rules$/ },
  { method: 'POST', pattern: /^\/api\/rules$/ },
  { method: 'DELETE', pattern: /^\/api\/rules\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/feedback$/ },
  { method: 'POST', pattern: /^\/api\/feedback\/[^/]+\/review$/ },
  { method: 'GET', pattern: /^\/api\/admin\/quality$/ },
  { method: 'POST', pattern: /^\/api\/tasks$/ },
  { method: 'GET', pattern: /^\/api\/tasks$/ },
  { method: 'DELETE', pattern: /^\/api\/tasks$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/api\/tasks\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/files$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/supporting-files$/ },
  { method: 'DELETE', pattern: /^\/api\/tasks\/[^/]+\/supporting-files\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/supporting-files\/[^/]+\/content$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/files\/[^/]+\/content$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/mock-samples\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/recognize$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/classify$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/chat$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/analyze$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/analysis-runs$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/analysis-runs\/[^/]+$/ },
  { method: 'PATCH', pattern: /^\/api\/tasks\/[^/]+\/events$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/review$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/answers$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/validate$/ },
  { method: 'PATCH', pattern: /^\/api\/tasks\/[^/]+\/draft$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/group-items$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/preview$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/confirm$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/reconcile$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/retry$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/delete-external-expense$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/logs$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/agent\/session$/ },
  { method: 'POST', pattern: /^\/api\/tasks\/[^/]+\/agent\/chat$/ },
  { method: 'GET', pattern: /^\/api\/agent\/info$/ },
  { method: 'POST', pattern: /^\/api\/agent\/test-connection$/ },
  { method: 'GET', pattern: /^\/api\/memory$/ },
  { method: 'POST', pattern: /^\/api\/memory\/personal$/ },
  { method: 'DELETE', pattern: /^\/api\/memory\/personal$/ },
  { method: 'POST', pattern: /^\/api\/memory\/candidates\/[^/]+\/confirm$/ },
  { method: 'POST', pattern: /^\/api\/memory\/cases$/ },
  { method: 'POST', pattern: /^\/api\/memory\/cases\/[^/]+\/review$/ },
  { method: 'POST', pattern: /^\/api\/memory\/policies$/ },
  { method: 'DELETE', pattern: /^\/api\/memory\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/logs$/ },
  { method: 'GET', pattern: /^\/api\/lab\/operations$/ },
  { method: 'POST', pattern: /^\/api\/lab\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/lab\/mock-fault$/ },
  { method: 'POST', pattern: /^\/api\/lab\/mock-fault$/ },
  // 个人发票池与邮箱路由
  { method: 'GET', pattern: /^\/api\/mailbox$/ },
  { method: 'POST', pattern: /^\/api\/mailbox\/test$/ },
  { method: 'PUT', pattern: /^\/api\/mailbox$/ },
  { method: 'DELETE', pattern: /^\/api\/mailbox$/ },
  { method: 'POST', pattern: /^\/api\/mailbox\/sync$/ },
  { method: 'GET', pattern: /^\/api\/invoice-pool$/ },
  { method: 'POST', pattern: /^\/api\/invoice-pool\/upload$/ },
  { method: 'GET', pattern: /^\/api\/invoice-pool\/[^/]+\/original$/ },
  { method: 'PATCH', pattern: /^\/api\/invoice-pool\/[^/]+$/ },
  { method: 'DELETE', pattern: /^\/api\/invoice-pool\/[^/]+$/ },
  { method: 'POST', pattern: /^\/api\/invoice-pool\/[^/]+\/recognize$/ },
  { method: 'POST', pattern: /^\/api\/invoice-pool\/drafts$/ },
  // M1.5.1 RBAC 与审计查询接口
  { method: 'GET', pattern: /^\/api\/security\/audit-events$/ },
  { method: 'GET', pattern: /^\/api\/security\/role-grants$/ },
  { method: 'POST', pattern: /^\/api\/security\/role-grants$/ },
  { method: 'DELETE', pattern: /^\/api\/security\/role-grants\/[^/]+$/ },
  // M1.5.4 持久化任务队列与并发状态查询接口
  { method: 'GET', pattern: /^\/api\/jobs$/ },
  { method: 'GET', pattern: /^\/api\/jobs\/[^/]+$/ },
  { method: 'GET', pattern: /^\/api\/tasks\/[^/]+\/jobs$/ },
  { method: 'GET', pattern: /^\/api\/queue\/stats$/ },
];

export function isRegisteredApiRoute(method: string, path: string): boolean {
  const m = method.toUpperCase();
  if (m === 'OPTIONS' || m === 'HEAD') return true;
  return REGISTERED_API_PATTERNS.some((r) => r.method === m && r.pattern.test(path));
}

export function hasAnyRole(principal: AuthPrincipal, required: readonly Role[]): boolean {
  if (required.length === 0) return true;
  return principal.roles.some((role) => required.includes(role));
}

export function canPerformAction(principal: AuthPrincipal, action: SecurityAction): boolean {
  const allowed = ACTION_ROLE_MATRIX[action];
  return hasAnyRole(principal, allowed);
}

export function listAllowedActionsForPrincipal(principal: AuthPrincipal): SecurityAction[] {
  return (Object.keys(ACTION_ROLE_MATRIX) as SecurityAction[]).filter((action) =>
    canPerformAction(principal, action)
  );
}

export function isDepartmentInScope(
  principal: AuthPrincipal,
  departmentId: string | null | undefined
): boolean {
  if (!departmentId) return true;
  if (principal.scope.allEntities) return true;
  if (principal.scope.departmentIds.length === 0) return true;
  return principal.scope.departmentIds.includes(departmentId);
}

export function isLegalEntityInScope(
  principal: AuthPrincipal,
  legalEntityId: string | null | undefined
): boolean {
  if (!legalEntityId) return true;
  if (principal.scope.allEntities) return true;
  if (principal.scope.legalEntityIds.length === 0) return true;
  return principal.scope.legalEntityIds.includes(legalEntityId);
}

export function normalizeRoles(roles: Iterable<string>): Role[] {
  const valid = new Set<string>(ALL_ROLES);
  const out = new Set<Role>();
  for (const r of roles) {
    if (valid.has(r)) out.add(r as Role);
  }
  return [...out];
}

export function isLoopbackAddress(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function isHttpsRequest(
  req: FastifyRequest,
  trustedHttpsProxy = false
): boolean {
  if (req.protocol === 'https') return true;
  if (!trustedHttpsProxy) return false;
  if (!isLoopbackAddress(req.ip)) return false;
  const proto = String(req.headers['x-forwarded-proto'] ?? '')
    .split(',')[0]
    ?.trim()
    .toLowerCase();
  return proto === 'https';
}

/**
 * 统一 CSRF 同源防护：对写请求校验 Sec-Fetch-Site、Origin、Referer。
 */
export function assertSameOriginCsrf(
  req: FastifyRequest,
  options?: { trustedHttpsProxy?: boolean }
): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;

  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase().trim();
  if (fetchSite === 'cross-site') {
    throw new AppError('FORBIDDEN_ERROR', '拒绝跨站写入请求（CSRF 防护）');
  }

  const forwardedHost =
    options?.trustedHttpsProxy && isLoopbackAddress(req.ip)
      ? String(req.headers['x-forwarded-host'] ?? '').split(',')[0]?.trim().toLowerCase()
      : '';
  const host = String(req.headers.host ?? '').trim().toLowerCase();
  const allowedHosts = new Set([host, forwardedHost].filter(Boolean));

  const origin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
  if (origin) {
    if (origin === 'null') {
      throw new AppError('FORBIDDEN_ERROR', '拒绝匿名来源（Origin: null）的写入请求');
    }
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (allowedHosts.size > 0 && !allowedHosts.has(originHost)) {
        throw new AppError('FORBIDDEN_ERROR', '拒绝非同源 Origin 写入请求（CSRF 防护）');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('FORBIDDEN_ERROR', '非法 Origin 请求头');
    }
    return;
  }

  const referer = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
  if (referer) {
    try {
      const refererHost = new URL(referer).host.toLowerCase();
      if (allowedHosts.size > 0 && !allowedHosts.has(refererHost)) {
        throw new AppError('FORBIDDEN_ERROR', '拒绝非同源 Referer 写入请求（CSRF 防护）');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('FORBIDDEN_ERROR', '非法 Referer 请求头');
    }
  }
}

/**
 * 内存滑动窗口限流器（服务登录失败限速与写接口频控）。
 */
export class SlidingWindowRateLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly maxCount: number,
    private readonly windowMs: number
  ) {}

  check(key: string, now = Date.now()): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    if (list.length >= this.maxCount) {
      const oldest = list[0] ?? now;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.hits.set(key, list);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }
    this.hits.set(key, list);
    return { allowed: true, remaining: Math.max(0, this.maxCount - list.length), retryAfterSeconds: 0 };
  }

  record(key: string, now = Date.now()): void {
    const cutoff = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((ts) => ts > cutoff);
    list.push(now);
    this.hits.set(key, list);
  }

  reset(key: string): void {
    this.hits.delete(key);
  }
}

const AUDIT_FORBIDDEN_KEY_PATTERN =
  /token|password|secret|authorization|apikey|api_key|encrypted|cookie|invoice_?number|tax_?number|phone|mobile|content_?text|raw_?text/i;

function sanitizeAuditMetadata(
  input: Record<string, unknown> | null | undefined
): Record<string, unknown> | null {
  if (!input) return null;
  const cleaned: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (AUDIT_FORBIDDEN_KEY_PATTERN.test(k)) {
      cleaned[k] = '[REDACTED]';
      continue;
    }
    cleaned[k] = redactSensitiveData(v);
  }
  return cleaned;
}

export function recordAuditEvent(
  repo: ReimbursementRepository,
  params: {
    traceId: string;
    principal: Pick<AuthPrincipal, 'tenantId' | 'environment' | 'employeeId' | 'username' | 'dingtalkUserId' | 'roles' | 'scope'>;
    action: string;
    objectType: string;
    objectId?: string | null;
    objectVersion?: string | null;
    result: AuditResult;
    reason?: string | null;
    metadata?: Record<string, unknown> | null;
  }
): AuditEventRecord {
  const actorId =
    params.principal.employeeId ??
    params.principal.username ??
    params.principal.dingtalkUserId ??
    'anonymous';
  const event: AuditEventRecord = {
    id: `AUD-${randomUUID().slice(0, 12).toUpperCase()}`,
    traceId: params.traceId,
    tenantId: params.principal.tenantId,
    environment: params.principal.environment,
    actorId,
    actorRoles: [...params.principal.roles],
    scope: params.principal.scope ?? null,
    action: params.action,
    objectType: params.objectType,
    objectId: params.objectId ?? null,
    objectVersion: params.objectVersion ?? null,
    result: params.result,
    reason: params.reason ? String(params.reason).slice(0, 300) : null,
    metadata: sanitizeAuditMetadata(params.metadata),
    createdAt: new Date().toISOString(),
  };
  repo.insertAuditEvent(event);
  return event;
}

export function mergeScopes(scopes: PrincipalScope[]): PrincipalScope {
  const legalEntityIds = new Set<string>();
  const departmentIds = new Set<string>();
  let allEntities = false;
  for (const s of scopes) {
    if (s.allEntities) allEntities = true;
    for (const le of s.legalEntityIds ?? []) {
      if (le) legalEntityIds.add(le);
    }
    for (const dept of s.departmentIds ?? []) {
      if (dept) departmentIds.add(dept);
    }
  }
  return {
    legalEntityIds: [...legalEntityIds],
    departmentIds: [...departmentIds],
    allEntities,
  };
}
