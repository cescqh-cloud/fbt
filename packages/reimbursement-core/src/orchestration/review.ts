import {
  DEFAULT_POLICY_VERSION,
  FRIENDLY_PUSH_STATUS_LABELS,
  sumMoney,
  type ClassificationRecommendation,
  type ExpenseCategory,
  type FormSchema,
  type FriendlyPushStatus,
  type Invoice,
  type InvoiceFileRecord,
  type OrchestrationStage,
  type ReimbursementDraft,
  type ReimbursementEventGroup,
  type ReimbursementTaskRecord,
  type ReviewIssue,
  type ReviewQuestion,
  type TaskStepRecord,
  type UnifiedReviewResponse,
  type ValidationResult,
} from '@ai-reimbursement/shared';

export const PRECHECK_DISCLAIMER =
  '预审通过仅表示符合当前本地规则与集团凭证规范校验，不代表财务审核通过。';

export const POST_PUSH_DISCLAIMER =
  '已推送至分贝通「待报销费用单」，后续审批与打款进度请以分贝通系统实际状态为准。';

export function deriveOrchestrationState(params: {
  task: ReimbursementTaskRecord;
  files: InvoiceFileRecord[];
  invoices: Invoice[];
  steps: TaskStepRecord[];
  validation: ValidationResult;
}): {
  stage: OrchestrationStage;
  friendlyStatus: FriendlyPushStatus;
  friendlyStatusLabel: string;
} {
  const { task, files, invoices, steps, validation } = params;

  if (task.status === 'CANCELLED') {
    return {
      stage: 'RECONCILE',
      friendlyStatus: 'CANCELLED',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.CANCELLED,
    };
  }
  if (task.status === 'RECONCILIATION_REQUIRED') {
    return {
      stage: 'RECONCILE',
      friendlyStatus: 'PARTIAL_OR_RECONCILE',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.PARTIAL_OR_RECONCILE,
    };
  }
  if (task.status === 'SUBMITTED') {
    const hasPartialWarning = steps.some(
      (s) => s.status === 'UNKNOWN_RESULT' || s.status === 'FAILED_DEFINITE'
    );
    const friendlyStatus: FriendlyPushStatus = hasPartialWarning
      ? 'PARTIAL_OR_RECONCILE'
      : 'EXPENSE_CREATED';
    return {
      stage: 'RECONCILE',
      friendlyStatus,
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS[friendlyStatus],
    };
  }
  if (task.status === 'QUEUED' || task.status === 'EXECUTING') {
    return {
      stage: 'PUSH',
      friendlyStatus: 'PUSHING',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.PUSHING,
    };
  }
  if (task.status === 'FAILED_RETRYABLE') {
    return {
      stage: 'PUSH',
      friendlyStatus: 'FAILED_RETRYABLE',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.FAILED_RETRYABLE,
    };
  }
  if (task.status === 'FAILED_FINAL') {
    return {
      stage: 'PUSH',
      friendlyStatus: 'FAILED_FINAL',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.FAILED_FINAL,
    };
  }
  if (task.status === 'AWAITING_CONFIRMATION') {
    return {
      stage: 'PREVIEW',
      friendlyStatus: 'READY_TO_CONFIRM',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.READY_TO_CONFIRM,
    };
  }
  if (task.status === 'RECOGNIZING' || task.status === 'CLASSIFYING') {
    return {
      stage: task.status === 'RECOGNIZING' ? 'RECOGNIZE' : 'CLASSIFY',
      friendlyStatus: 'RECOGNIZING',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.RECOGNIZING,
    };
  }
  if (files.length === 0) {
    return {
      stage: 'INGEST',
      friendlyStatus: 'NEEDS_INPUT',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.NEEDS_INPUT,
    };
  }
  if (invoices.length === 0) {
    return {
      stage: 'RECOGNIZE',
      friendlyStatus: 'NEEDS_INPUT',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.NEEDS_INPUT,
    };
  }
  if (validation.canConfirm) {
    return {
      stage: 'READY',
      friendlyStatus: 'READY_TO_CONFIRM',
      friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.READY_TO_CONFIRM,
    };
  }
  return {
    stage: 'NEEDS_INPUT',
    friendlyStatus: 'NEEDS_INPUT',
    friendlyStatusLabel: FRIENDLY_PUSH_STATUS_LABELS.NEEDS_INPUT,
  };
}

function classifyIssueActionAndSeverity(code: string, rawSeverity: 'error' | 'warning'): {
  severity: ReviewIssue['severity'];
  blocksPush: boolean;
  action: string;
} {
  if (rawSeverity === 'warning') {
    return {
      severity: 'WARNING',
      blocksPush: false,
      action: '请人工复核确认，必要时补充佐证材料',
    };
  }

  switch (code) {
    case 'MISSING_DRAFT_PURPOSE':
      return {
        severity: 'NEEDS_INPUT',
        blocksPush: true,
        action: '请填写一句话报销事由或选择常见业务场景',
      };
    case 'MISSING_CATEGORY':
      return {
        severity: 'NEEDS_INPUT',
        blocksPush: true,
        action: '请选择费用类别或补充用途场景以便确定分类',
      };
    case 'MISSING_DYNAMIC_FIELD':
      return {
        severity: 'NEEDS_INPUT',
        blocksPush: true,
        action: '请在集中追问区补充必填字段',
      };
    case 'FAILED_ATTACHMENT_BLOCKING':
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请移除不支持/损坏文件，或重新上传清晰 PDF/图片发票',
      };
    case 'FAILED_INVOICE_BLOCKING':
    case 'INVALID_ITEM_AMOUNT':
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请手动校正识别失败的发票字段或重新上传清晰原件',
      };
    case 'LEGAL_ENTITY_MISMATCH_BLOCKING':
    case 'BUYER_TAX_MISMATCH':
    case 'BUYER_NAME_MISMATCH':
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请切换与发票抬头/税号一致的报销法人主体，或核实发票开具主体',
      };
    case 'CATEGORY_SECTOR_MISMATCH':
    case 'UNAUTHORIZED_CATEGORY':
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请更换为当前报销主体授权板块内的费用类别',
      };
    case 'UNLINKED_INVOICE_BLOCKING':
    case 'TOTAL_AMOUNT_MISMATCH':
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请重新整理费用明细，确保所有有效发票关联且金额守恒',
      };
    default:
      return {
        severity: 'BLOCK',
        blocksPush: true,
        action: '请修正该阻塞问题后再确认推送',
      };
  }
}

/**
 * 构建统一预审结果与去重集中追问（M1.5.2 3.4）：
 * - 阻塞级别完全由确定性规则决定，绝不被 LLM 降级；
 * - 同一字段（如 travelApplicationId、purpose、场景歧义）去重聚合，只追问一次；
 * - 显式标明未执行的外部核验范围。
 */
export function buildUnifiedReview(params: {
  task: ReimbursementTaskRecord;
  draft: ReimbursementDraft;
  files: InvoiceFileRecord[];
  invoices: Invoice[];
  steps: TaskStepRecord[];
  validation: ValidationResult;
  recommendations: ClassificationRecommendation[];
  formSchemas: FormSchema[];
  categories: ExpenseCategory[];
  events: ReimbursementEventGroup[];
  latestAnalysisRunId: string | null;
}): UnifiedReviewResponse {
  const {
    task,
    draft,
    files,
    invoices,
    steps,
    validation,
    recommendations,
    formSchemas,
    categories,
    events,
    latestAnalysisRunId,
  } = params;

  const { stage, friendlyStatus, friendlyStatusLabel } = deriveOrchestrationState({
    task,
    files,
    invoices,
    steps,
    validation,
  });

  const policyVersion = draft.policyVersion || DEFAULT_POLICY_VERSION;
  const issues: ReviewIssue[] = [];
  let issueSeq = 1;

  for (const vi of validation.issues) {
    const mapped = classifyIssueActionAndSeverity(vi.code, vi.severity);
    const targetType: ReviewIssue['targetType'] = vi.itemId
      ? 'item'
      : vi.invoiceId
        ? 'invoice'
        : vi.code === 'FAILED_ATTACHMENT_BLOCKING'
          ? 'file'
          : 'task';
    issues.push({
      id: `ISS-${issueSeq++}`,
      code: vi.code,
      severity: mapped.severity,
      blocksPush: mapped.blocksPush,
      targetId: vi.itemId ?? vi.invoiceId ?? task.id,
      targetType,
      field: vi.field ?? null,
      message: vi.message,
      action: mapped.action,
      policyRef: vi.policyId
        ? {
            policyId: vi.policyId,
            policyBasis: vi.policyBasis ?? vi.policyId,
            policyVersion,
          }
        : null,
      evidence: [],
      source: vi.policyId ? 'voucher_policy' : 'rule',
    });
  }

  // 补充本地查重告警作为 INFO/WARNING（并清晰标明 local_only 查验边界）
  const unverifiedScopes = new Set<string>([
    '本地查重仅覆盖本机当前环境历史记录，未执行分贝通全集团查重与国家税务总局真伪查验',
  ]);
  for (const inv of invoices) {
    if (inv.duplicateCheck?.fileDuplicate || inv.duplicateCheck?.businessDuplicate) {
      issues.push({
        id: `ISS-${issueSeq++}`,
        code: 'LOCAL_DUPLICATE_WARNING',
        severity: 'WARNING',
        blocksPush: false,
        targetId: inv.id,
        targetType: 'invoice',
        field: 'invoiceNumber',
        message: inv.duplicateCheck.message,
        action: '请确认是否重复上传了同一张发票',
        policyRef: null,
        evidence: inv.duplicateCheck.matchedTaskIds.map((tid) => `历史任务 ${tid}`),
        source: 'system',
      });
    }
    if (inv.verificationStatus === 'UNVERIFIED') {
      unverifiedScopes.add('部分发票尚未完成外部税局验真（状态：UNVERIFIED）');
    }
  }

  // 必附佐证材料提醒（来自集团凭证规范明细）
  if (validation.requiredAttachments && validation.requiredAttachments.length > 0) {
    const hasSupporting = draft.items.some(
      (it) => Array.isArray(it.fields.supportingFiles) && it.fields.supportingFiles.length > 0
    );
    if (!hasSupporting) {
      const firstPolicy = validation.policyCitations?.[0];
      issues.push({
        id: `ISS-${issueSeq++}`,
        code: 'RECOMMENDED_SUPPORTING_ATTACHMENTS',
        severity: 'INFO',
        blocksPush: false,
        targetId: task.id,
        targetType: 'task',
        field: 'supportingFiles',
        message: `依据集团凭证规范，建议补充佐证材料：${validation.requiredAttachments.join('、')}`,
        action: '可点击「补充佐证材料」上传行程单/审批单等附件（推单时自动挂入费用附件）',
        policyRef: firstPolicy
          ? {
              policyId: firstPolicy.policyId,
              policyBasis: firstPolicy.title,
              policyVersion: firstPolicy.policyVersion,
            }
          : null,
        evidence: validation.requiredAttachments,
        source: 'voucher_policy',
      });
    }
  }

  // 集中追问：按 field 去重聚合，同一字段只问一次
  const questionByField = new Map<string, ReviewQuestion>();
  const eventByItemId = new Map<string, string>();
  for (const ev of events) {
    for (const itemId of ev.itemIds) {
      eventByItemId.set(itemId, ev.id);
    }
  }

  // 1) 整体事由缺失
  if (!draft.purpose.trim() && invoices.length > 0) {
    questionByField.set('purpose', {
      id: 'Q-purpose',
      field: 'purpose',
      label: '报销事由',
      prompt: '请用一句话说明本次报销的业务事由（例如：拜访客户打车、赴上海出差住宿）',
      inputType: 'text',
      required: true,
      scope: 'task',
      targetIds: [task.id],
      eventId: events.length === 1 ? events[0]!.id : null,
      currentValue: draft.purpose || null,
    });
  }

  // 2) 未定类明细（尤其是餐饮等歧义票）：聚合为一个场景/类别追问
  const uncategorizedItems = draft.items.filter((it) => !it.categoryId);
  if (uncategorizedItems.length > 0) {
    const recWithQuestion = recommendations.find(
      (r) => uncategorizedItems.some((it) => it.id === r.itemId) && r.question
    );
    const hasDining = uncategorizedItems.some((it) =>
      it.invoiceIds.some((iid) => {
        const inv = invoices.find((x) => x.id === iid);
        return Boolean(inv?.goodsName && /餐饮|餐费|餐厅|食品/.test(inv.goodsName));
      })
    );
    if (hasDining) {
      questionByField.set('businessScenario', {
        id: 'Q-businessScenario',
        field: 'businessScenario',
        label: '业务场景',
        prompt:
          recWithQuestion?.question ??
          '检测到餐饮类发票，请选择实际业务场景以便精准确定费用类别',
        inputType: 'select',
        required: true,
        scope: 'item',
        targetIds: uncategorizedItems.map((it) => it.id),
        eventId: eventByItemId.get(uncategorizedItems[0]!.id) ?? null,
        options: [
          { label: '出差餐补 / 差旅餐饮', value: 'business_travel' },
          { label: '商务接待 / 客户招待', value: 'client_entertainment' },
          { label: '部门团建 / 员工福利', value: 'team_building' },
          { label: '加班工作餐', value: 'overtime_meal' },
        ],
      });
    } else {
      questionByField.set('categoryId', {
        id: 'Q-categoryId',
        field: 'categoryId',
        label: '费用类别',
        prompt: `有 ${uncategorizedItems.length} 笔费用尚未确定类别，请补充选择费用类别`,
        inputType: 'select',
        required: true,
        scope: 'item',
        targetIds: uncategorizedItems.map((it) => it.id),
        eventId: eventByItemId.get(uncategorizedItems[0]!.id) ?? null,
        options: categories.slice(0, 30).map((c) => ({ label: c.name, value: c.id })),
      });
    }
  }

  // 3) 动态必填项按 field 聚合（同一字段跨多条明细只问一次，例如多张差旅票共用同一出差申请单号）
  const schemaByCat = new Map(formSchemas.map((s) => [s.categoryId, s]));
  for (const vi of validation.issues) {
    if (vi.code !== 'MISSING_DYNAMIC_FIELD' || !vi.field || !vi.itemId) continue;
    const existingQ = questionByField.get(vi.field);
    if (existingQ) {
      if (!existingQ.targetIds.includes(vi.itemId)) {
        existingQ.targetIds.push(vi.itemId);
      }
      continue;
    }
    const item = draft.items.find((it) => it.id === vi.itemId);
    const schema = item?.categoryId ? schemaByCat.get(item.categoryId) : undefined;
    const fieldSpec = schema?.fields.find((f) => f.key === vi.field);
    questionByField.set(vi.field, {
      id: `Q-${vi.field}`,
      field: vi.field,
      label: fieldSpec?.label ?? vi.field,
      prompt: `请补充必填项「${fieldSpec?.label ?? vi.field}」${fieldSpec?.placeholder ? `（例如：${fieldSpec.placeholder}）` : ''}`,
      inputType:
        fieldSpec?.type === 'number'
          ? 'number'
          : fieldSpec?.type === 'select'
            ? 'select'
            : fieldSpec?.type === 'date'
              ? 'date'
              : 'text',
      required: true,
      scope: events.length === 1 ? 'event' : 'item',
      targetIds: [vi.itemId],
      eventId: eventByItemId.get(vi.itemId) ?? null,
      options: fieldSpec?.options,
      policyBasis: vi.policyBasis ?? null,
    });
  }

  const failedFileCount = files.filter(
    (f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED'
  ).length;
  const blockCount = issues.filter((i) => i.blocksPush).length;
  const totalAmount =
    draft.totalAmount ?? sumMoney(draft.items.map((i) => i.amount));
  const summary =
    task.status === 'SUBMITTED'
      ? `已推送 ${invoices.length} 张发票（合计 ¥${totalAmount}）至分贝通待报销费用单。`
      : blockCount === 0 && invoices.length > 0
        ? `共识别 ${invoices.length} 张发票（${events.length} 个报销事件，合计 ¥${totalAmount}），当前无阻塞项，可进入人工确认推送。`
        : `共 ${invoices.length} 张发票（合计 ¥${totalAmount}），当前有 ${blockCount} 项待处理阻塞问题、${questionByField.size} 项集中待补充信息。`;

  return {
    taskId: task.id,
    revision: draft.revision,
    stage,
    friendlyStatus,
    friendlyStatusLabel,
    canConfirm: validation.canConfirm,
    precheckDisclaimer: PRECHECK_DISCLAIMER,
    postPushDisclaimer:
      task.status === 'SUBMITTED' || task.status === 'RECONCILIATION_REQUIRED'
        ? POST_PUSH_DISCLAIMER
        : null,
    policyVersion,
    totalAmount,
    invoiceCount: invoices.length,
    failedFileCount,
    events,
    issues,
    questions: [...questionByField.values()],
    confirmedFields: draft.confirmedFields ?? [],
    unverifiedScopes: [...unverifiedScopes],
    latestAnalysisRunId,
    summary,
  };
}
