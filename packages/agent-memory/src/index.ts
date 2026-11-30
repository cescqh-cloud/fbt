import { randomUUID } from 'node:crypto';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import {
  AppError,
  DEFAULT_POLICY_VERSION,
  redactSensitiveData,
  type ActorContext,
  type AgentMemoryRecord,
  type Environment,
} from '@ai-reimbursement/shared';
import {
  buildGroupVoucherPolicyMemories,
  GROUP_VOUCHER_POLICY_VERSION,
} from './voucher-standards.js';

export * from './voucher-standards.js';

function scoreTextRelevance(query: string, haystacks: string[]): number {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return 1;
  const full = haystacks.join(' ').toLowerCase();
  let score = 0;

  // 整体命中
  if (full.includes(normalizedQuery)) score += 20;

  // 拆分中文/英文词元（支持 2 字 bigram 提升中文召回率）
  const tokens = normalizedQuery
    .split(/[\s,，。；;、/]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  for (const tok of tokens) {
    if (full.includes(tok)) score += 8;
    if (tok.length >= 2) {
      for (let i = 0; i < tok.length - 1; i += 1) {
        const bg = tok.slice(i, i + 2);
        if (/^[\u4e00-\u9fa5]{2}$/.test(bg) && full.includes(bg)) {
          score += 3;
        }
      }
    }
  }
  return score;
}

/**
 * M2 四层业务记忆与受控检索服务：
 * - L1：当前任务上下文（由 Task/Draft/AgentSession 承载）
 * - L2：员工本人已确认偏好与常用场景（按 ownerEmployeeId 强隔离，本人可清理）
 * - L3：经财务审核通过（approved=true）的部门脱敏案例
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
      this.repo.upsertAgentMemory(pol);
    }
  }

  /**
   * 检索生效且已审核的 L4 集团报销制度。
   */
  searchPolicies(
    actor: ActorContext,
    query: string,
    limit = 5
  ): AgentMemoryRecord[] {
    this.ensureDefaultPolicies(actor.tenantId, actor.environment);
    const all = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      approvedOnly: true,
      limit: 100,
    });

    const scored = all
      .map((rec) => ({
        rec,
        score: scoreTextRelevance(query, [
          rec.title,
          rec.summary,
          rec.tags.join(' '),
          JSON.stringify(rec.content),
        ]),
      }))
      .filter((x) => (query.trim() ? x.score > 0 : true))
      .sort((a, b) => b.score - a.score);

    return (scored.length > 0 ? scored : all.map((rec) => ({ rec, score: 0 })))
      .slice(0, limit)
      .map((x) => x.rec);
  }

  /**
   * 检索受控相似案例（仅返回 L3 已财务审核的脱敏部门案例 + L2 当前员工本人偏好）。
   * 严禁跨员工返回他人私有偏好，严禁返回未审核案例。
   */
  searchSimilarCases(
    actor: ActorContext,
    departmentId: string | null,
    query: string,
    limit = 5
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
      limit: 50,
    });

    const deptAll = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L3_DEPT_CASE',
      departmentId: departmentId ?? undefined,
      approvedOnly: true,
      limit: 50,
    });

    const rank = (items: AgentMemoryRecord[]) =>
      items
        .map((rec) => ({
          rec,
          score: scoreTextRelevance(query, [
            rec.title,
            rec.summary,
            rec.tags.join(' '),
            JSON.stringify(rec.content),
          ]),
        }))
        .filter((x) => (query.trim() ? x.score > 0 : true))
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((x) => x.rec);

    return {
      personalPreferences: rank(personalAll),
      approvedDeptCases: rank(deptAll),
      precedenceNotice:
        '历史案例与个人习惯仅供参考；若与当前生效的 L4 集团制度冲突，一律以 L4 集团制度为准。',
    };
  }

  /**
   * 保存或更新当前员工本人的 L2 常用偏好（脱敏存储）。
   */
  savePersonalPreference(
    actor: ActorContext,
    input: {
      id?: string;
      title: string;
      summary: string;
      tags?: string[];
      content: Record<string, unknown>;
    }
  ): AgentMemoryRecord {
    const now = new Date().toISOString();
    const record: AgentMemoryRecord = {
      id: input.id || `MEM-L2-${randomUUID().slice(0, 10).toUpperCase()}`,
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L2_PERSONAL',
      ownerEmployeeId: actor.employeeId,
      departmentId: null,
      policyVersion: null,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: redactSensitiveData(input.content),
      approved: true,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);
    return record;
  }

  clearPersonalPreferences(actor: ActorContext): number {
    return this.repo.clearPersonalMemories(
      actor.tenantId,
      actor.environment,
      actor.employeeId
    );
  }

  /**
   * 创建待财务审核的 L3 部门脱敏案例（默认 approved=false，审核通过后方可供 Agent 检索）。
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
      policyVersion: input.policyVersion ?? DEFAULT_POLICY_VERSION,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: redactSensitiveData(input.content),
      approved: false, // 强制先待财务审核
      createdAt: now,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);
    return record;
  }

  /**
   * 财务审核 L3 部门案例（审批通过后方进入 Agent 可检索池）。
   */
  reviewDeptCase(id: string, approved: boolean): AgentMemoryRecord {
    const existing = this.repo.getAgentMemory(id);
    if (!existing || existing.layer !== 'L3_DEPT_CASE') {
      throw new AppError('NOT_FOUND', `未找到 L3 部门案例: ${id}`);
    }
    return this.repo.approveAgentMemory(id, approved)!;
  }

  /**
   * 财务/管理员维护 L4 集团版本化制度（不向 Agent 暴露此写能力）。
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
    }
  ): AgentMemoryRecord {
    const now = new Date().toISOString();
    const record: AgentMemoryRecord = {
      id: input.id || `POL-${actor.environment.toUpperCase()}-${randomUUID().slice(0, 8).toUpperCase()}`,
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      ownerEmployeeId: null,
      departmentId: null,
      policyVersion: input.policyVersion.trim() || DEFAULT_POLICY_VERSION,
      title: input.title.trim(),
      summary: input.summary.trim(),
      tags: input.tags ?? [],
      content: {
        rules: input.rules,
        authority: '集团财务制度（L4 最高优先级）',
      },
      approved: true,
      createdAt: now,
      updatedAt: now,
    };
    this.repo.upsertAgentMemory(record);
    return record;
  }

  listMemoriesForUi(actor: ActorContext) {
    this.ensureDefaultPolicies(actor.tenantId, actor.environment);
    const policies = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L4_POLICY',
      limit: 100,
    });
    const deptCases = this.repo.listAgentMemories({
      tenantId: actor.tenantId,
      environment: actor.environment,
      layer: 'L3_DEPT_CASE',
      limit: 100,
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

  deleteMemoryForActor(actor: ActorContext, id: string): boolean {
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
    if (
      existing.layer === 'L2_PERSONAL' &&
      existing.ownerEmployeeId !== actor.employeeId
    ) {
      throw new AppError('FORBIDDEN_ERROR', '只能清理本人的 L2 个人记忆');
    }
    return this.repo.deleteAgentMemory(id);
  }
}
