import { randomUUID } from 'node:crypto';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import {
  AppError,
  DEFAULT_POLICY_VERSION,
  type ActorContext,
  type AgentMemoryRecord,
  type ClassificationFeedback,
  type Environment,
} from '@ai-reimbursement/shared';
import {
  buildGroupVoucherPolicyMemories,
  GROUP_VOUCHER_POLICY_VERSION,
} from './voucher-standards.js';
import {
  filterAndRankMemories,
  type MemoryScopeFilter,
} from './retrieval.js';
import {
  confirmOrDisablePersonalCandidate,
  evaluatePersonalCandidateFromFeedback,
  sanitizeMemoryContent,
  type CandidateGenerationOptions,
  type CandidateGenerationResult,
} from './governance.js';

export * from './voucher-standards.js';
export * from './retrieval.js';
export * from './governance.js';

/**
 * M2 + M1.5.3 四层业务记忆与受控检索治理服务：
 * - L1：当前任务上下文（由 Task/Draft/AgentSession 承载）
 * - L2：员工本人已确认偏好与常用场景（按 ownerEmployeeId 强隔离，候选需本人确认后生效，可停用/清理）
 * - L3：经财务审核通过（approved=true 且 status='ACTIVE'）的部门脱敏案例（绝不自动晋升；制度变更自动转 NEEDS_REVERIFY）
 * - L4：集团版本化制度（最高优先级，Agent 不可改写）
 */
export class AgentMemoryService {
  constructor(private readonly repo: ReimbursementRepository) {}

  ensureDefaultPolicies(tenantId: string, environment: Environment): void {
    const existing = this.repo.listAgentMemories({
      tenantId,
      environment,
      layer: 'L4_POLICY',
      limit: 100,
    });
    const hasLatestVoucherSet = existing.some(
      (m) => m.policyVersion === GROUP_VOUCHER_POLICY_VERSION
    );
    if (hasLatestVoucherSet) return;

    const now = new Date().toISOString();
    // 清理旧版内置简版示例条款（保留管理员手动添加的其他制度）
    for (const old of existing) {
      if (
        old.id.startsWith(`POL-${environment.toUpperCase()}-TRAVEL-01`) ||
        old.id.startsWith(`POL-${environment.toUpperCase()}-DINING-02`) ||
        old.id.startsWith(`POL-${environment.toUpperCase()}-INVOICE-03`)
      ) {
        this.repo.deleteAgentMemory(old.id);
      }
    }

    for (const pol of buildGroupVoucherPolicyMemories(tenantId, environment, now)) {
      this.repo.upsertAgentMemory({
        ...pol,
        status: 'ACTIVE',
        sourceType: 'policy_seed',
      });
    }
  }

  /**
   * 检索生效且已审核的 L4 集团报销制度：
   * - 严格先按租户、环境、状态（ACTIVE）、生效期（validFrom/validTo/expiresAt）与 scope 过滤；
   * - 再使用中文同义词 + 词元 + 2字 bigram 相关性排序；
   * - 无匹配时明确返回空数组（绝不塞无关默认条目充数）。
   */
  searchPolicies(
    actor: ActorContext,
    query: string,
    limit = 5,
    scopeFilter?: MemoryScopeFilter
  ): AgentMemoryRecord[] {
    this.ensureDefaultPolicies(actor.tenantId, actor.environment);
    const all = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      approvedOnly: true,
      limit: 200,
    });

    const hits = filterAndRankMemories(all, query, {
      limit,
      scopeFilter: {
        legalEntityId: scopeFilter?.legalEntityId ?? actor.legalEntityId,
        sector: scopeFilter?.sector ?? null,
        categoryId: scopeFilter?.categoryId ?? null,
      },
    });

    for (const hit of hits) {
      this.repo.touchAgentMemoryUsed(hit.record.id);
    }
    return hits.map((h) => h.record);
  }

  /**
   * 检索受控相似案例（仅返回 status='ACTIVE' 且 approved=true 的 L3 部门案例 + 本人已确认生效的 L2 偏好）。
   * - 严禁跨员工返回他人私有偏好；
   * - 严禁返回未审核/待复核（NEEDS_REVERIFY）/未确认候选（CANDIDATE）/已停用（DISABLED）/已过期条目；
   * - 部门为空时绝不扩大到特定部门的私有案例（仅命中 departmentId=null 的通用案例）。
   */
  searchSimilarCases(
    actor: ActorContext,
    departmentId: string | null,
    query: string,
    limit = 5,
    scopeFilter?: Omit<MemoryScopeFilter, 'departmentId'>
  ): {
    personalPreferences: AgentMemoryRecord[];
    approvedDeptCases: AgentMemoryRecord[];
    precedenceNotice: string;
  } {
    const personalAll = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L2_PERSONAL',
      ownerEmployeeId: actor.employeeId,
      approvedOnly: true,
      limit: 100,
    });

    // 注意：先取出当前租户/环境全部已审核 L3，再由 filterAndRankMemories 严格按 departmentId 边界过滤
    // 这样当 departmentId 为空时不会误扩大到其他部门的私有案例
    const deptAll = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L3_DEPT_CASE',
      approvedOnly: true,
      limit: 200,
    });

    const effectiveScope: MemoryScopeFilter = {
      legalEntityId: scopeFilter?.legalEntityId ?? actor.legalEntityId,
      departmentId: departmentId ?? null,
      sector: scopeFilter?.sector ?? null,
      categoryId: scopeFilter?.categoryId ?? null,
    };

    const personalHits = filterAndRankMemories(personalAll, query, {
      limit,
      scopeFilter: effectiveScope,
    });
    const deptHits = filterAndRankMemories(deptAll, query, {
      limit,
      scopeFilter: effectiveScope,
      preferDepartmentId: departmentId ?? null,
    });

    for (const h of [...personalHits, ...deptHits]) {
      this.repo.touchAgentMemoryUsed(h.record.id);
    }

    return {
      personalPreferences: personalHits.map((h) => h.record),
      approvedDeptCases: deptHits.map((h) => h.record),
      precedenceNotice:
        '历史案例与个人习惯仅供参考；若与当前生效的 L4 集团制度冲突，一律以 L4 集团制度为准。',
    };
  }

  /**
   * 保存或更新当前员工本人的 L2 常用偏好（脱敏存储）。
   * - 新建时 ID 一律由服务端生成；
   * - 更新已有记录时必须校验租户、环境、层级（L2_PERSONAL）及所有者完全匹配，防止跨所有者/跨层覆盖。
   */
  savePersonalPreference(
    actor: ActorContext,
    input: {
      id?: string;
      title: string;
      summary: string;
      tags?: string[];
      content: Record<string, unknown>;
      expiresAt?: string | null;
    }
  ): AgentMemoryRecord {
    const now = new Date().toISOString();
    let targetId = `MEM-L2-${randomUUID().slice(0, 10).toUpperCase()}`;
    let createdAt = now;
    let revision = 1;

    if (input.id?.trim()) {
      const existing = this.repo.getAgentMemory(input.id.trim());
      if (existing) {
        if (
          existing.tenantId !== actor.tenantId ||
          existing.environment !== actor.environment ||
          existing.layer !== 'L2_PERSONAL' ||
          existing.ownerEmployeeId !== actor.employeeId
        ) {
          throw new AppError(
            'FORBIDDEN_ERROR',
            '禁止跨所有者或跨层级修改已有记忆条目'
          );
        }
        targetId = existing.id;
        createdAt = existing.createdAt;
        revision = (existing.revision ?? 1) + 1;
      }
    }

    const record: AgentMemoryRecord = {
      id: targetId,
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L2_PERSONAL',
      ownerEmployeeId: actor.employeeId,
      departmentId: null,
      policyVersion: null,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: sanitizeMemoryContent(input.content),
      approved: true,
      status: 'ACTIVE',
      scope: {
        legalEntityId: actor.legalEntityId,
      },
      sourceType: 'manual',
      sourceId: null,
      evidenceCount: 1,
      lastConfirmedAt: now,
      expiresAt: input.expiresAt ?? null,
      reviewerId: actor.employeeId,
      revision,
      createdAt,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);
    return record;
  }

  /**
   * 根据员工反馈尝试生成或更新本人 L2 偏好候选（绝不修改 L4 规则，绝不自动晋升 L3）。
   */
  recordFeedbackAndEvaluateCandidate(
    actor: ActorContext,
    feedback: ClassificationFeedback,
    options?: CandidateGenerationOptions
  ): CandidateGenerationResult {
    return evaluatePersonalCandidateFromFeedback(
      this.repo,
      actor,
      feedback,
      options
    );
  }

  /**
   * 员工本人确认启用或停用 L2 偏好候选（严格本人校验）。
   */
  confirmPersonalCandidate(
    actor: ActorContext,
    memoryId: string,
    action: 'confirm' | 'disable'
  ): AgentMemoryRecord {
    return confirmOrDisablePersonalCandidate(this.repo, actor, memoryId, action);
  }

  clearPersonalPreferences(actor: ActorContext): number {
    return this.repo.clearPersonalMemories(
      actor.tenantId,
      actor.environment,
      actor.employeeId
    );
  }

  /**
   * 创建待财务审核的 L3 部门脱敏案例（默认 approved=false, status='CANDIDATE'，审核通过后方可供 Agent 检索）。
   */
  submitDeptCaseCandidate(
    actor: ActorContext,
    input: {
      departmentId?: string | null;
      title: string;
      summary: string;
      tags?: string[];
      content: Record<string, unknown>;
      policyVersion?: string;
      validFrom?: string | null;
      validTo?: string | null;
      expiresAt?: string | null;
    }
  ): AgentMemoryRecord {
    const now = new Date().toISOString();
    const record: AgentMemoryRecord = {
      id: `MEM-L3-${randomUUID().slice(0, 10).toUpperCase()}`,
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L3_DEPT_CASE',
      ownerEmployeeId: null,
      departmentId: input.departmentId ?? null,
      policyVersion: input.policyVersion ?? GROUP_VOUCHER_POLICY_VERSION,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: sanitizeMemoryContent(input.content),
      approved: false, // 强制先待财务审核
      status: 'CANDIDATE',
      scope: {
        departmentId: input.departmentId ?? null,
      },
      sourceType: 'manual',
      sourceId: actor.employeeId,
      evidenceCount: 1,
      validFrom: input.validFrom ?? null,
      validTo: input.validTo ?? null,
      expiresAt: input.expiresAt ?? null,
      revision: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);
    return record;
  }

  /**
   * 财务审核 L3 部门案例（审批通过后方进入 Agent 可检索池；也可将 NEEDS_REVERIFY 案例重新复核为 ACTIVE）。
   */
  reviewDeptCase(
    id: string,
    approved: boolean,
    options?: {
      tenantId?: string;
      environment?: Environment;
      allowedDepartmentIds?: string[];
      reviewerId?: string;
      policyVersion?: string;
    }
  ): AgentMemoryRecord {
    const existing = this.repo.getAgentMemory(id);
    if (!existing || existing.layer !== 'L3_DEPT_CASE') {
      throw new AppError('NOT_FOUND', `未找到 L3 部门案例: ${id}`);
    }
    if (
      (options?.tenantId && existing.tenantId !== options.tenantId) ||
      (options?.environment && existing.environment !== options.environment)
    ) {
      throw new AppError('FORBIDDEN_ERROR', '无权审核跨租户或跨环境的部门案例');
    }
    if (
      options?.allowedDepartmentIds &&
      options.allowedDepartmentIds.length > 0 &&
      existing.departmentId &&
      !options.allowedDepartmentIds.includes(existing.departmentId)
    ) {
      throw new AppError('FORBIDDEN_ERROR', '该案例所属部门不在当前审核员授权范围内');
    }

    if (options?.policyVersion && approved) {
      const now = new Date().toISOString();
      const refreshed: AgentMemoryRecord = {
        ...existing,
        policyVersion: options.policyVersion,
        approved: true,
        status: 'ACTIVE',
        lastConfirmedAt: now,
        reviewerId: options.reviewerId ?? existing.reviewerId ?? null,
        revision: (existing.revision ?? 1) + 1,
        updatedAt: now,
      };
      this.repo.upsertAgentMemory(refreshed);
      return refreshed;
    }

    return this.repo.approveAgentMemory(id, approved, {
      reviewerId: options?.reviewerId ?? null,
    })!;
  }

  /**
   * 制度管理员维护 L4 集团版本化制度（不向 Agent 暴露此写能力）。
   * - 新建时 ID 由服务端生成；
   * - 更新时校验原记录属于同租户/环境的 L4_POLICY，严禁跨层覆盖；
   * - 制度版本变化后，自动将旧版本 L3 案例置为 NEEDS_REVERIFY 移出自动检索池，待财务复核。
   */
  upsertGroupPolicy(
    actor: ActorContext,
    input: {
      id?: string;
      title: string;
      summary: string;
      policyVersion: string;
      tags?: string[];
      rules: string[];
      validFrom?: string | null;
      validTo?: string | null;
    }
  ): AgentMemoryRecord & { invalidatedL3Count?: number } {
    const now = new Date().toISOString();
    let targetId = `POL-${actor.environment.toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`;
    let createdAt = now;
    let revision = 1;

    if (input.id?.trim()) {
      const existing = this.repo.getAgentMemory(input.id.trim());
      if (existing) {
        if (
          existing.tenantId !== actor.tenantId ||
          existing.environment !== actor.environment ||
          existing.layer !== 'L4_POLICY'
        ) {
          throw new AppError(
            'FORBIDDEN_ERROR',
            '禁止通过制度维护接口覆盖非 L4 制度记录或跨环境数据'
          );
        }
        targetId = existing.id;
        createdAt = existing.createdAt;
        revision = (existing.revision ?? 1) + 1;
      }
    }

    const effectiveVersion = input.policyVersion.trim() || DEFAULT_POLICY_VERSION;
    const record: AgentMemoryRecord = {
      id: targetId,
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      ownerEmployeeId: null,
      departmentId: null,
      policyVersion: effectiveVersion,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: {
        rules: input.rules,
        authority: '集团财务制度（L4 最高优先级）',
      },
      approved: true,
      status: 'ACTIVE',
      sourceType: 'manual',
      reviewerId: actor.employeeId,
      revision,
      validFrom: input.validFrom ?? null,
      validTo: input.validTo ?? null,
      createdAt,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);

    // 制度变更触发旧版本 L3 案例待复核（NEEDS_REVERIFY）
    const invalidatedL3Count = this.repo.markL3CasesNeedsReverify(
      actor.tenantId,
      actor.environment,
      effectiveVersion
    );

    return {
      ...record,
      invalidatedL3Count,
    };
  }

  listMemoriesForUi(
    actor: ActorContext,
    options?: {
      canViewPendingL3?: boolean;
      departmentId?: string | null;
    }
  ) {
    this.ensureDefaultPolicies(actor.tenantId, actor.environment);
    const policies = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      limit: 100,
    });
    const allDeptCases = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L3_DEPT_CASE',
      approvedOnly: !options?.canViewPendingL3,
      limit: 100,
    });
    const deptCases = options?.canViewPendingL3
      ? allDeptCases
      : allDeptCases.filter((c) => {
          if ((c.status ?? 'ACTIVE') !== 'ACTIVE') return false;
          if (!options?.departmentId) return !c.departmentId;
          return !c.departmentId || c.departmentId === options.departmentId;
        });
    const personal = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L2_PERSONAL',
      ownerEmployeeId: actor.employeeId,
      limit: 100,
    });
    return { policies, deptCases, personal };
  }

  deleteMemoryForActor(
    actor: ActorContext,
    id: string,
    options?: {
      canDeleteL3?: boolean;
      canDeleteL4?: boolean;
      allowedDepartmentIds?: string[];
    }
  ): boolean {
    const existing = this.repo.getAgentMemory(id);
    if (!existing) {
      throw new AppError('NOT_FOUND', `记忆条目不存在: ${id}`);
    }
    if (
      existing.tenantId !== actor.tenantId ||
      existing.environment !== actor.environment
    ) {
      throw new AppError('FORBIDDEN_ERROR', '无权删除跨环境或跨租户记忆条目');
    }
    if (existing.layer === 'L2_PERSONAL') {
      if (existing.ownerEmployeeId !== actor.employeeId) {
        throw new AppError('FORBIDDEN_ERROR', '只能清理本人的 L2 个人记忆');
      }
      return this.repo.deleteAgentMemory(id);
    }
    if (existing.layer === 'L3_DEPT_CASE') {
      if (!options?.canDeleteL3) {
        throw new AppError('FORBIDDEN_ERROR', '删除 L3 部门案例需要财务审核员或制度管理员权限');
      }
      if (
        options.allowedDepartmentIds &&
        options.allowedDepartmentIds.length > 0 &&
        existing.departmentId &&
        !options.allowedDepartmentIds.includes(existing.departmentId)
      ) {
        throw new AppError('FORBIDDEN_ERROR', '该案例所属部门不在您的管理范围内');
      }
      return this.repo.deleteAgentMemory(id);
    }
    if (existing.layer === 'L4_POLICY') {
      if (!options?.canDeleteL4) {
        throw new AppError('FORBIDDEN_ERROR', '删除 L4 集团制度仅限制度管理员操作');
      }
      return this.repo.deleteAgentMemory(id);
    }
    throw new AppError('FORBIDDEN_ERROR', '无权删除该层级的记忆条目');
  }
}
