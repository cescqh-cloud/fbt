import type { ReimbursementRepository } from '@ai-reimbursement/database';
import type { AdminQualityReport, Environment } from '@ai-reimbursement/shared';

/**
 * M1.5.4 从 ReimbursementService 渐进拆分的管理质量聚合服务：
 * - 严格区分「员工采纳率」与「财务标注正确率」（无标注时正确率严格返回 null 并标 N/A）；
 * - 汇总四层记忆治理分布与 ModelGateway 用量/估算成本统计。
 */
export function buildAdminQualityReport(
  repo: ReimbursementRepository,
  tenantId: string,
  environment: Environment
): AdminQualityReport {
  const feedbacks = repo.listClassificationFeedback(environment, 2000);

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

  const policies = repo.listAgentMemories({
    tenantId,
    environment,
    layer: 'L4_POLICY',
    limit: 500,
  });
  const deptCases = repo.listAgentMemories({
    tenantId,
    environment,
    layer: 'L3_DEPT_CASE',
    limit: 1000,
  });
  const personalMems = repo.listAgentMemories({
    tenantId,
    environment,
    layer: 'L2_PERSONAL',
    limit: 2000,
  });

  const usages = repo.listModelUsage({
    tenantId,
    environment,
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
    environment,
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
