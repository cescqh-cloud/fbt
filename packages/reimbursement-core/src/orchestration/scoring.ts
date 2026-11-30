import type {
  AgentMemoryRecord,
  CategoryEvidenceCandidate,
  ClassificationFeedback,
  ClassificationRule,
  EvidenceRoutingDecision,
  EvidenceScoringResult,
  ExpenseCategory,
  ExpenseItem,
  Invoice,
  PolicyCitation,
} from '@ai-reimbursement/shared';

export interface ScoringThresholds {
  /** >=90 且分差足够且无关键冲突 -> 可生成推荐草稿并跳过 LLM */
  autoDraftMinScore: number;
  /** 自动草稿要求的第 1 名与第 2 名最小分差 */
  autoDraftMinMargin: number;
  /** 70–89 -> 推荐并补问/确认 */
  recommendMinScore: number;
  /** 候选分差小于此值视作存在歧义信号 */
  ambiguousMarginThreshold: number;
}

export const DEFAULT_SCORING_THRESHOLDS: ScoringThresholds = {
  autoDraftMinScore: 90,
  autoDraftMinMargin: 15,
  recommendMinScore: 70,
  ambiguousMarginThreshold: 10,
};

export interface ScoreExpenseItemInput {
  item: ExpenseItem;
  invoices: Invoice[];
  taskPurpose: string;
  scenario?: string | null;
  dialogueText?: string | null;
  /** 已经过法人/员工权限/板块硬规则过滤后的合法费用类别集合 */
  allowedCategories: ExpenseCategory[];
  rules: ClassificationRule[];
  policyCitations?: PolicyCitation[];
  /** 已审核且生效的 L3 部门案例 */
  approvedDeptCases?: AgentMemoryRecord[];
  /** 本人已确认且生效的 L2 个人偏好 */
  activePersonalPrefs?: AgentMemoryRecord[];
  /** 同环境历史反馈（用于识别财务标注负样本 FINANCE_REJECTED 与矛盾反馈） */
  feedbackHistory?: ClassificationFeedback[];
  /** 当前员工部门 ID */
  departmentId?: string | null;
  /** 是否存在硬性合规/字段冲突（如抬头税号冲突、必附材料/制度强制阻塞等） */
  hasCriticalConflict?: boolean;
  criticalConflictReason?: string | null;
  thresholds?: Partial<ScoringThresholds>;
}

const VAGUE_DINING_PATTERNS = new Set([
  '',
  '吃饭',
  '餐饮',
  '餐费',
  '聚餐',
  '报销',
  '吃饭报销',
  '餐饮报销',
  '报销餐费',
]);

function normalizeText(value: string | null | undefined): string {
  return (value ?? '').trim().toLowerCase();
}

function isDiningInvoice(invoices: Invoice[]): boolean {
  const combined = invoices
    .map((inv) => `${inv.goodsName ?? ''} ${inv.sellerName ?? ''} ${inv.invoiceType ?? ''}`)
    .join(' ');
  return /餐饮|饮食|餐厅|饭店|酒楼|咖啡|茶饮|外卖|美食/.test(combined);
}

function hasExplicitDiningScenario(text: string): boolean {
  return /招待|宴请|客户|客情|出差|差旅|团建|部门聚餐|会务|会议|加班餐|工作餐/.test(text);
}

/**
 * 确定性多维证据评分引擎（M1.5.3）：
 * - 输入类别已先经过硬规则授权过滤（员工权限 + 法人实体 + 业务板块）；
 * - 四维打分（0–100）：发票关键词 25 + 明确事由/场景 30 + 规则/制度证据 25 + 历史适用案例/个人偏好 20（财务负样本扣分）；
 * - 评分代表证据排序强度，不是统计概率；
 * - 存在关键事实缺失、歧义冲突（如模糊餐饮）或硬性冲突时，无论分数高低均不得 AUTO_DRAFT，进入人工选择；
 * - 保留全部候选明细、分项得分与拒绝原因，支持完全可解释推荐与规则优先路由（高确定性可跳过 LLM）。
 */
export function scoreExpenseItemCandidates(
  input: ScoreExpenseItemInput
): EvidenceScoringResult {
  const thresholds: ScoringThresholds = {
    ...DEFAULT_SCORING_THRESHOLDS,
    ...input.thresholds,
  };

  const linkedInvoices = input.invoices.filter((inv) =>
    input.item.invoiceIds.includes(inv.id)
  );
  const invoicesForItem = linkedInvoices.length > 0 ? linkedInvoices : input.invoices;

  const invoiceText = normalizeText(
    invoicesForItem
      .map((i) => `${i.goodsName ?? ''} ${i.sellerName ?? ''} ${i.invoiceType ?? ''}`)
      .join(' ')
  );
  const purposeText = normalizeText(
    [input.item.purpose, input.taskPurpose, input.scenario, input.dialogueText]
      .filter(Boolean)
      .join(' ')
  );
  const fullText = `${invoiceText} ${purposeText}`.trim();

  // 关键歧义/冲突检测：餐饮发票无明确场景必须人工选择，严禁武断定类
  let hasCriticalConflict = Boolean(input.hasCriticalConflict);
  let conflictReason = input.criticalConflictReason ?? null;

  const diningInv = isDiningInvoice(invoicesForItem);
  const rawPurposeOnly = normalizeText(
    [input.item.purpose, input.taskPurpose, input.scenario].filter(Boolean).join('')
  );
  if (
    diningInv &&
    (VAGUE_DINING_PATTERNS.has(rawPurposeOnly) || !hasExplicitDiningScenario(purposeText))
  ) {
    hasCriticalConflict = true;
    conflictReason =
      conflictReason ||
      '餐饮类发票缺少明确业务场景（差旅餐/业务招待/团建/会务），依据 [VCH-FEE-DINING-01] 禁止自动定类';
  }

  const enabledRules = input.rules.filter((r) => r.enabled);
  const rulesByCat = new Map<string, ClassificationRule[]>();
  for (const rule of enabledRules) {
    const arr = rulesByCat.get(rule.categoryId) ?? [];
    arr.push(rule);
    rulesByCat.set(rule.categoryId, arr);
  }

  const candidates: CategoryEvidenceCandidate[] = [];

  for (const cat of input.allowedCategories) {
    const evidence: string[] = [];
    const rejectedReasons: string[] = [];
    const catRules = rulesByCat.get(cat.id) ?? [];

    // 维度 1：发票关键词/品目匹配（0–25）
    let invoiceKeywordScore = 0;
    let matchedExactGoodsPattern = false;
    const matchedGoods: string[] = [];
    for (const rule of catRules) {
      for (const pattern of rule.goodsPatterns) {
        const p = normalizeText(pattern);
        if (p && invoiceText.includes(p)) {
          matchedExactGoodsPattern = true;
          matchedGoods.push(pattern);
        }
      }
      for (const kw of rule.keywords) {
        const k = normalizeText(kw);
        if (k && invoiceText.includes(k)) {
          matchedGoods.push(kw);
        }
      }
    }
    const catNameNorm = normalizeText(cat.name);
    if (catNameNorm && invoiceText.includes(catNameNorm)) {
      matchedGoods.push(cat.name);
    }
    const uniqueGoods = [...new Set(matchedGoods)];
    if (uniqueGoods.length > 0) {
      invoiceKeywordScore = matchedExactGoodsPattern
        ? Math.min(25, 20 + uniqueGoods.length * 3)
        : Math.min(25, 15 + uniqueGoods.length * 5);
      evidence.push(`发票品目/销方命中关键词：${uniqueGoods.slice(0, 4).join('、')}`);
    } else {
      rejectedReasons.push('发票票面品目未直接命中该类别关键词');
    }

    // 维度 2：明确事由与业务场景匹配（0–30）
    let purposeScenarioScore = 0;
    const matchedPurposeTokens: string[] = [];
    for (const rule of catRules) {
      for (const kw of rule.keywords) {
        const k = normalizeText(kw);
        if (k && purposeText.includes(k)) {
          matchedPurposeTokens.push(kw);
        }
      }
    }
    if (catNameNorm && purposeText.includes(catNameNorm)) {
      matchedPurposeTokens.push(cat.name);
    }
    // 针对餐饮细类做显式场景语义检查
    if (/招待/.test(cat.name) && /招待|宴请|客户|客情/.test(purposeText)) {
      matchedPurposeTokens.push('客户招待场景');
    }
    if (/差旅|出差/.test(cat.name) && /出差|差旅|异地|驻场/.test(purposeText)) {
      matchedPurposeTokens.push('出差场景');
    }
    if (/团建|福利/.test(cat.name) && /团建|部门聚餐|团队活动/.test(purposeText)) {
      matchedPurposeTokens.push('团建场景');
    }
    if (/交通|打车/.test(cat.name) && /打车|网约车|滴滴|高德|市内交通|通勤|拜访/.test(purposeText)) {
      matchedPurposeTokens.push('交通出行场景');
    }

    const uniquePurpose = [...new Set(matchedPurposeTokens)];
    if (uniquePurpose.length > 0) {
      purposeScenarioScore = Math.min(30, 18 + uniquePurpose.length * 6);
      evidence.push(`事由/场景明确指向：${uniquePurpose.slice(0, 4).join('、')}`);
    } else if (purposeText.length === 0) {
      rejectedReasons.push('任务与明细尚无明确业务事由说明');
    } else {
      rejectedReasons.push('当前业务事由未指向该费用类别');
    }

    // 维度 3：规则与集团制度（L4）证据（0–25）
    let rulePolicyScore = 0;
    let ruleRequiresDisambiguation = false;
    const matchedRuleIds: string[] = [];
    for (const rule of catRules) {
      const kwHit = rule.keywords.some((kw) => fullText.includes(normalizeText(kw)));
      const goodsHit = rule.goodsPatterns.some((gp) => invoiceText.includes(normalizeText(gp)));
      if (kwHit || goodsHit) {
        matchedRuleIds.push(rule.id);
        if (rule.requiresPurposeDisambiguation) {
          ruleRequiresDisambiguation = true;
        }
      }
    }
    if (matchedRuleIds.length > 0) {
      rulePolicyScore += 18;
      evidence.push(`命中分类规则 ${matchedRuleIds.slice(0, 2).join(', ')}`);
      if (ruleRequiresDisambiguation && purposeScenarioScore === 0) {
        rejectedReasons.push('命中的规则要求先明确具体业务事由消歧');
        rulePolicyScore = Math.max(5, rulePolicyScore - 10);
      }
    }
    const matchingCitations = (input.policyCitations ?? []).filter((c) => {
      const cText = normalizeText(`${c.title} ${c.section} ${c.ruleExcerpt}`);
      return (
        (catNameNorm && cText.includes(catNameNorm)) ||
        (/交通|打车/.test(cat.name) && c.policyId === 'VCH-FEE-TRAVEL-01') ||
        (/差旅|机票|住宿/.test(cat.name) && c.policyId === 'VCH-FEE-TRAVEL-02') ||
        (/招待|餐饮/.test(cat.name) && c.policyId === 'VCH-FEE-DINING-01') ||
        (/会务|会议/.test(cat.name) && c.policyId === 'VCH-FEE-CONF-01') ||
        (/汽车|油|通行/.test(cat.name) && c.policyId === 'VCH-FEE-AUTO-01')
      );
    });
    if (matchingCitations.length > 0) {
      rulePolicyScore = Math.min(25, rulePolicyScore + 7);
      evidence.push(
        `符合 L4 集团制度 ${matchingCitations.map((c) => `[${c.policyId}]`).join(' ')}`
      );
    }

    // 维度 4：历史适用案例（L3）+ 本人已确认偏好（L2 ACTIVE）+ 财务负样本扣分（0–20，负样本可扣至 -15）
    let historyCaseScore = 0;

    // 4.1 经财务审核生效的 L3 部门案例
    const matchedL3 = (input.approvedDeptCases ?? []).filter((m) => {
      const c = m.content as Record<string, unknown>;
      return c.categoryId === cat.id || c.preferredCategoryId === cat.id || m.scope?.categoryId === cat.id;
    });
    if (matchedL3.length > 0) {
      const sameDept = matchedL3.some(
        (m) => input.departmentId && m.departmentId === input.departmentId
      );
      historyCaseScore += sameDept ? 14 : 10;
      evidence.push(
        `参考经审核 L3 部门案例「${matchedL3[0]!.title}」`
      );
    }

    // 4.2 本人已确认 ACTIVE 的 L2 个人偏好
    const matchedL2 = (input.activePersonalPrefs ?? []).filter((m) => {
      const c = m.content as Record<string, unknown>;
      return (
        (m.status ?? 'ACTIVE') === 'ACTIVE' &&
        m.approved &&
        (c.preferredCategoryId === cat.id ||
          c.categoryId === cat.id ||
          m.scope?.categoryId === cat.id)
      );
    });
    if (matchedL2.length > 0) {
      const hasConflictWarn = matchedL2.some(
        (m) => (m.content as Record<string, unknown>).conflictWarning === true
      );
      historyCaseScore += hasConflictWarn ? 2 : 12;
      evidence.push(
        hasConflictWarn
          ? `命中本人 L2 偏好「${matchedL2[0]!.title}」（存在历史矛盾，已降权）`
          : `命中本人已确认 L2 偏好「${matchedL2[0]!.title}」`
      );
    }

    historyCaseScore = Math.min(20, historyCaseScore);

    // 4.3 财务标注负样本（FINANCE_REJECTED）：同一场景下若该类别曾被财务退回/标注错误，显著扣分
    const rejectedSamples = (input.feedbackHistory ?? []).filter((f) => {
      if (f.outcomeStatus !== 'FINANCE_REJECTED') return false;
      const matchesCat =
        f.recommendedCategoryId === cat.id || f.selectedCategoryId === cat.id;
      if (!matchesCat) return false;
      const sampleText = normalizeText(`${f.scenario ?? ''} ${f.reason ?? ''}`);
      if (!sampleText) return true;
      // 只要同场景或事由关键词重叠，即作为负样本参考
      const tokens = sampleText.split(/[\s,，。；;、]+/).filter((t) => t.length >= 2);
      return tokens.length === 0 || tokens.some((t) => fullText.includes(t));
    });
    if (rejectedSamples.length > 0) {
      const penalty = Math.min(25, rejectedSamples.length * 15);
      historyCaseScore -= penalty;
      rejectedReasons.push(
        `命中 ${rejectedSamples.length} 条财务标注错误负样本（FINANCE_REJECTED），已扣减 ${penalty} 分`
      );
    }

    const rawTotal =
      invoiceKeywordScore +
      purposeScenarioScore +
      rulePolicyScore +
      historyCaseScore;
    const score = Math.max(0, Math.min(100, rawTotal));

    candidates.push({
      categoryId: cat.id,
      categoryName: cat.name,
      score,
      breakdown: {
        invoiceKeywordScore,
        purposeScenarioScore,
        rulePolicyScore,
        historyCaseScore,
      },
      evidence,
      rejectedReasons,
    });
  }

  candidates.sort((a, b) => b.score - a.score);
  const top1 = candidates[0] ?? null;
  const top2 = candidates[1] ?? null;
  const topScore = top1?.score ?? 0;
  const runnerUpMargin = top1 ? top1.score - (top2?.score ?? 0) : 0;

  let decision: EvidenceRoutingDecision = 'MANUAL_SELECT';
  let requiresLlmDisambiguation = true;

  if (hasCriticalConflict || !top1 || topScore < thresholds.recommendMinScore) {
    decision = 'MANUAL_SELECT';
    requiresLlmDisambiguation = true;
  } else if (
    topScore >= thresholds.autoDraftMinScore &&
    runnerUpMargin >= thresholds.autoDraftMinMargin
  ) {
    decision = 'AUTO_DRAFT';
    // 规则与证据高度确定且无分差歧义时，直接跳过 LLM（0 Token！）
    requiresLlmDisambiguation = false;
  } else {
    decision = 'RECOMMEND_AND_CONFIRM';
    requiresLlmDisambiguation =
      runnerUpMargin < thresholds.ambiguousMarginThreshold || topScore < 80;
  }

  return {
    itemId: input.item.id,
    decision,
    topCategoryId:
      decision === 'MANUAL_SELECT' && hasCriticalConflict
        ? null
        : top1 && topScore > 0
          ? top1.categoryId
          : null,
    topScore,
    runnerUpMargin,
    requiresLlmDisambiguation,
    hasCriticalConflict,
    conflictReason,
    candidates,
    scoreSemanticsNote:
      '评分为多维证据排序强度（0–100，非统计概率）；存在关键事实缺失、场景歧义或强制制度冲突时，无论分数高低均禁止自动提交。',
  };
}
