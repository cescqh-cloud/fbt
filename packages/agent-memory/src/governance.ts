import { randomUUID } from 'node:crypto';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import {
  AppError,
  redactSensitiveData,
  type ActorContext,
  type AgentMemoryRecord,
  type ClassificationFeedback,
} from '@ai-reimbursement/shared';

const FORBIDDEN_MEMORY_KEYS = new Set([
  'invoicenumber',
  'invoicecode',
  'buyertaxnumber',
  'sellertaxnumber',
  'taxnumber',
  'password',
  'authcode',
  'apikey',
  'accesstoken',
  'secret',
  'cookie',
  'authorization',
  'mobile',
  'phone',
  'idcard',
  'bankaccount',
]);

/**
 * 写入记忆前的强脱敏清理：
 * 禁止将完整发票号、税号、邮箱凭据、手机号或敏感证件写入长期记忆。
 */
export function sanitizeMemoryContent(
  content: Record<string, unknown>
): Record<string, unknown> {
  const redacted = redactSensitiveData(content) as Record<string, unknown>;
  const stripKeys = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripKeys);
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (FORBIDDEN_MEMORY_KEYS.has(k.toLowerCase())) {
          continue;
        }
        out[k] = stripKeys(v);
      }
      return out;
    }
    return value;
  };
  return stripKeys(redacted) as Record<string, unknown>;
}

/**
 * 归一化反馈业务场景键（剔除数字、日期与标点噪声，便于跨单据识别同一高频习惯）。
 */
export function normalizeScenarioKey(input: {
  scenario?: string | null;
  reason?: string | null;
}): string {
  const raw = (input.scenario?.trim() || input.reason?.trim() || '').toLowerCase();
  if (!raw) return '';
  const cleaned = raw
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, '')
    .replace(/[¥￥]?\d+(\.\d+)?元?/g, '')
    .replace(/[\s,，。；;、:!！?？()（）【】[\]'"“”‘’]+/g, '')
    .slice(0, 32);
  return cleaned;
}

export interface CandidateGenerationOptions {
  /** 功能开关 MEMORY_LEARNING，默认开启 */
  memoryLearningEnabled?: boolean;
  /** 生成 L2 个人偏好候选的重复确认次数阈值（初始建议 3，可配置） */
  threshold?: number;
  /** 当前规则允许的费用类别 ID 集合；若传入，不在允许列表内的类别绝不生成候选 */
  allowedCategoryIds?: ReadonlySet<string>;
  /** 可选类别名称映射，便于生成人类可读摘要 */
  categoryNameMap?: ReadonlyMap<string, string>;
}

export interface CandidateGenerationResult {
  action:
    | 'created'
    | 'updated'
    | 'conflict_downweighted'
    | 'skipped';
  reason: string;
  scenarioKey: string | null;
  evidenceCount: number;
  conflictDetected: boolean;
  candidate: AgentMemoryRecord | null;
}

/**
 * 反馈驱动的 L2 个人偏好候选评估与生成：
 * 1. 仅作用于当前员工本人的 L2_PERSONAL 候选，绝不修改 L4 集团制度，绝不自动晋升 L3 公共案例；
 * 2. 忽略财务标注为 FINANCE_REJECTED 的负样本；
 * 3. 若同一员工同一场景存在矛盾选择，降低已有候选权重且不误生成新候选；
 * 4. 仅当同一合法类别重复确认达到可配置阈值（默认 >=3）时，生成待本人确认的 CANDIDATE 记忆（approved=false）；
 * 5. 若员工曾主动停用该偏好（DISABLED），尊重员工选择不自动重新启用。
 */
export function evaluatePersonalCandidateFromFeedback(
  repo: ReimbursementRepository,
  actor: ActorContext,
  feedback: ClassificationFeedback,
  options?: CandidateGenerationOptions
): CandidateGenerationResult {
  if (options?.memoryLearningEnabled === false) {
    return {
      action: 'skipped',
      reason: 'MEMORY_LEARNING 功能开关已关闭',
      scenarioKey: null,
      evidenceCount: 0,
      conflictDetected: false,
      candidate: null,
    };
  }

  if (feedback.outcomeStatus === 'FINANCE_REJECTED') {
    return {
      action: 'skipped',
      reason: '财务负样本不用于生成推荐偏好候选',
      scenarioKey: null,
      evidenceCount: 0,
      conflictDetected: false,
      candidate: null,
    };
  }

  if (
    options?.allowedCategoryIds &&
    !options.allowedCategoryIds.has(feedback.selectedCategoryId)
  ) {
    return {
      action: 'skipped',
      reason: '所选费用类别不在当前授权允许列表内',
      scenarioKey: null,
      evidenceCount: 0,
      conflictDetected: false,
      candidate: null,
    };
  }

  const scenarioKey = normalizeScenarioKey({
    scenario: feedback.scenario,
    reason: feedback.reason,
  });
  if (!scenarioKey || scenarioKey.length < 2) {
    return {
      action: 'skipped',
      reason: '缺少可归因的业务场景描述',
      scenarioKey: null,
      evidenceCount: 0,
      conflictDetected: false,
      candidate: null,
    };
  }

  const threshold = Math.max(2, options?.threshold ?? 3);

  // 读取本员工同环境历史反馈并按场景聚合
  const history = repo
    .listClassificationFeedback(actor.environment, 500)
    .filter((f) => {
      if (f.employeeId !== actor.employeeId) return false;
      if (f.outcomeStatus === 'FINANCE_REJECTED') return false;
      const key = normalizeScenarioKey({ scenario: f.scenario, reason: f.reason });
      return key === scenarioKey;
    });

  // 按 dedupeKey 或 id 去重，并按时间倒序保留
  const dedupedMap = new Map<string, ClassificationFeedback>();
  for (const row of history) {
    const key = row.dedupeKey || row.id;
    if (!dedupedMap.has(key)) {
      dedupedMap.set(key, row);
    }
  }
  const deduped = [...dedupedMap.values()].sort((a, b) =>
    b.createdAt.localeCompare(a.createdAt)
  );

  const countByCat = new Map<string, number>();
  for (const row of deduped) {
    countByCat.set(
      row.selectedCategoryId,
      (countByCat.get(row.selectedCategoryId) ?? 0) + 1
    );
  }

  const selectedCount = countByCat.get(feedback.selectedCategoryId) ?? 0;
  const totalCount = deduped.length;
  const otherCount = totalCount - selectedCount;
  const recentWindow = deduped.slice(0, threshold);
  const recentDistinctCategories = new Set(recentWindow.map((r) => r.selectedCategoryId));
  const dominantRatio = totalCount > 0 ? selectedCount / totalCount : 0;

  // 检查是否已存在该员工同场景的 L2 候选/偏好
  const existingPersonal = repo.listAgentMemories({
    tenantId: actor.tenantId,
    environment: actor.environment,
    layer: 'L2_PERSONAL',
    ownerEmployeeId: actor.employeeId,
    limit: 200,
  });

  const findMatchingCandidate = (categoryId?: string) =>
    existingPersonal.find((m) => {
      const c = m.content as Record<string, unknown>;
      const sameScenario = c.scenarioKey === scenarioKey;
      if (!sameScenario) return false;
      if (categoryId) return c.preferredCategoryId === categoryId;
      return true;
    });

  // 矛盾反馈检测：若历史存在其他类别确认且最近窗口不一致或主选占比 < 75%
  const hasConflict =
    otherCount > 0 &&
    (recentDistinctCategories.size > 1 || dominantRatio < 0.75);

  if (hasConflict) {
    const existingAny = findMatchingCandidate();
    if (existingAny && (existingAny.status === 'CANDIDATE' || existingAny.status === 'ACTIVE')) {
      const updated: AgentMemoryRecord = {
        ...existingAny,
        content: sanitizeMemoryContent({
          ...existingAny.content,
          conflictWarning: true,
          conflictCategories: [...countByCat.keys()],
          weightPenalty: 10,
        }),
        revision: (existingAny.revision ?? 1) + 1,
        updatedAt: new Date().toISOString(),
      };
      repo.upsertAgentMemory(updated);
      return {
        action: 'conflict_downweighted',
        reason: '检测到同场景矛盾反馈，已降低推荐权重且不自动生成新候选',
        scenarioKey,
        evidenceCount: selectedCount,
        conflictDetected: true,
        candidate: updated,
      };
    }
    return {
      action: 'conflict_downweighted',
      reason: '检测到同场景矛盾反馈，暂不生成个人偏好候选',
      scenarioKey,
      evidenceCount: selectedCount,
      conflictDetected: true,
      candidate: null,
    };
  }

  if (selectedCount < threshold) {
    return {
      action: 'skipped',
      reason: `同场景确认次数 ${selectedCount} 次，未达到候选阈值 ${threshold} 次`,
      scenarioKey,
      evidenceCount: selectedCount,
      conflictDetected: false,
      candidate: null,
    };
  }

  const now = new Date().toISOString();
  const catLabel =
    options?.categoryNameMap?.get(feedback.selectedCategoryId) ??
    feedback.selectedCategoryId;
  const scenarioDisplay = feedback.scenario?.trim() || feedback.reason?.trim() || scenarioKey;

  const existingSame = findMatchingCandidate(feedback.selectedCategoryId);
  if (existingSame) {
    if (existingSame.status === 'DISABLED') {
      return {
        action: 'skipped',
        reason: '员工已主动停用该偏好候选，尊重员工选择不自动重开',
        scenarioKey,
        evidenceCount: selectedCount,
        conflictDetected: false,
        candidate: existingSame,
      };
    }

    const updated: AgentMemoryRecord = {
      ...existingSame,
      evidenceCount: selectedCount,
      sourceId: feedback.id,
      content: sanitizeMemoryContent({
        ...existingSame.content,
        scenarioKey,
        scenarioDisplay,
        preferredCategoryId: feedback.selectedCategoryId,
        preferredCategoryName: catLabel,
        conflictWarning: false,
      }),
      revision: (existingSame.revision ?? 1) + 1,
      updatedAt: now,
    };
    repo.upsertAgentMemory(updated);
    return {
      action: 'updated',
      reason: `已更新 L2 个人偏好候选证据计数（${selectedCount} 次）`,
      scenarioKey,
      evidenceCount: selectedCount,
      conflictDetected: false,
      candidate: updated,
    };
  }

  const candidate: AgentMemoryRecord = {
    id: `MEM-L2C-${randomUUID().slice(0, 10).toUpperCase()}`,
    tenantId: actor.tenantId,
    environment: actor.environment,
    layer: 'L2_PERSONAL',
    ownerEmployeeId: actor.employeeId,
    departmentId: null,
    policyVersion: feedback.policyVersion ?? null,
    title: `偏好候选：${scenarioDisplay.slice(0, 24)} → ${catLabel}`,
    summary: `您已在「${scenarioDisplay.slice(0, 32)}」场景下累计 ${selectedCount} 次选择「${catLabel}」，确认启用后仅用于您本人后续推荐参考（不覆盖集团 L4 制度）。`,
    tags: [scenarioDisplay.slice(0, 16), catLabel, '个人偏好候选'].filter(Boolean),
    content: sanitizeMemoryContent({
      scenarioKey,
      scenarioDisplay,
      preferredCategoryId: feedback.selectedCategoryId,
      preferredCategoryName: catLabel,
      conflictWarning: false,
      note: '由本人历史确认自动提炼，确认启用前不生效；可随时停用或删除。',
    }),
    approved: false,
    status: 'CANDIDATE',
    scope: {
      legalEntityId: actor.legalEntityId,
      categoryId: feedback.selectedCategoryId,
    },
    sourceType: 'feedback_candidate',
    sourceId: feedback.id,
    evidenceCount: selectedCount,
    lastUsedAt: null,
    lastConfirmedAt: null,
    expiresAt: null,
    reviewerId: null,
    revision: 1,
    validFrom: null,
    validTo: null,
    createdAt: now,
    updatedAt: now,
  };

  repo.upsertAgentMemory(candidate);
  return {
    action: 'created',
    reason: `已生成待本人确认的 L2 个人偏好候选（证据 ${selectedCount} 次）`,
    scenarioKey,
    evidenceCount: selectedCount,
    conflictDetected: false,
    candidate,
  };
}

/**
 * 本人确认启用或停用 L2 个人偏好候选（严格防跨人/跨层越权）。
 */
export function confirmOrDisablePersonalCandidate(
  repo: ReimbursementRepository,
  actor: ActorContext,
  memoryId: string,
  action: 'confirm' | 'disable'
): AgentMemoryRecord {
  const existing = repo.getAgentMemory(memoryId);
  if (!existing) {
    throw new AppError('NOT_FOUND', `未找到记忆候选: ${memoryId}`);
  }
  if (
    existing.tenantId !== actor.tenantId ||
    existing.environment !== actor.environment ||
    existing.layer !== 'L2_PERSONAL' ||
    existing.ownerEmployeeId !== actor.employeeId
  ) {
    throw new AppError('FORBIDDEN_ERROR', '仅允许本人确认或停用自己的 L2 个人偏好候选');
  }

  const now = new Date().toISOString();
  if (action === 'confirm') {
    return repo.updateAgentMemoryStatus(memoryId, 'ACTIVE', {
      confirmedAt: now,
      reviewerId: actor.employeeId,
    })!;
  }

  return repo.updateAgentMemoryStatus(memoryId, 'DISABLED', {
    reviewerId: actor.employeeId,
  })!;
}
