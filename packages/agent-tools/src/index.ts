import type { AgentMemoryService } from '@ai-reimbursement/agent-memory';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import { filterAllowedCategories } from '@ai-reimbursement/expense-classifier';
import type { ReimbursementService } from '@ai-reimbursement/reimbursement-core';
import {
  AppError,
  maskString,
  redactSensitiveData,
  type ActorContext,
  type AgentToolTraceItem,
} from '@ai-reimbursement/shared';

export interface AgentToolExecutionContext {
  /** 由服务端强制注入，绝不接受模型传入任意身份 */
  readonly actor: ActorContext;
  readonly taskId: string;
  readonly repo: ReimbursementRepository;
  readonly service: ReimbursementService;
  readonly memory: AgentMemoryService;
}

export interface AgentToolDefinition {
  name: string;
  description: string;
  mutatesLocalDraft: boolean;
  parameters: Record<string, unknown>;
  execute: (
    ctx: AgentToolExecutionContext,
    args: Record<string, unknown>
  ) => Promise<Record<string, unknown>>;
}

/**
 * M2 白名单业务工具集（严格按开发任务书第 10 节定义）：
 * - 默认关闭 Bash、任意文件读写、任意网络访问等危险通用工具；
 * - 严禁向 Agent 暴露任何无条件发起外部财务写入/确认提交的工具；
 * - 每次工具执行均由服务端强制注入当前 ActorContext 并重新校验任务与类别权限。
 */
export function createWhitelistedAgentTools(): AgentToolDefinition[] {
  return [
    {
      name: 'recognize_invoice',
      description:
        '读取当前报销任务已上传附件的发票识别结果、来源证据与校验告警；如存在未识别附件可按需触发本地识别。',
      mutatesLocalDraft: false,
      parameters: {
        type: 'object',
        properties: {
          triggerIfEmpty: {
            type: 'boolean',
            description: '如果尚未识别，是否触发一次本地发票识别',
          },
        },
      },
      async execute(ctx, args) {
        let detail = ctx.service.getTaskDetail(ctx.actor, ctx.taskId);
        if (args.triggerIfEmpty && detail.invoices.length === 0 && detail.files.length > 0) {
          detail = await ctx.service.recognizeTask(ctx.actor, ctx.taskId);
        }
        return {
          fileCount: detail.files.length,
          invoiceCount: detail.invoices.length,
          invoices: detail.invoices.map((inv) => ({
            invoiceId: inv.id,
            source: inv.source,
            status: inv.status,
            invoiceType: inv.invoiceType,
            invoiceNumberMasked: inv.invoiceNumber ? maskString(inv.invoiceNumber) : null,
            invoiceDate: inv.invoiceDate,
            buyerName: inv.buyerName,
            sellerName: inv.sellerName,
            goodsName: inv.goodsName,
            amount: inv.amount,
            taxAmount: inv.taxAmount,
            totalAmount: inv.totalAmount,
            currency: inv.currency,
            issues: inv.issues.map((i) => ({
              code: i.code,
              severity: i.severity,
              policyId: i.policyId ?? null,
              message: i.message,
            })),
            policyCitations: inv.policyCitations ?? [],
            requiredAttachments: inv.requiredAttachments ?? [],
          })),
        };
      },
    },
    {
      name: 'get_current_employee',
      description: '查询服务端注入的当前登录员工身份、部门与默认法人（不接受传入他人 ID）。',
      mutatesLocalDraft: false,
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const emp = ctx.service.resolveEmployeeOrThrow(ctx.actor);
        return {
          employeeId: emp.employeeId,
          name: emp.name,
          departmentId: emp.departmentId,
          departmentName: emp.departmentName,
          legalEntityId: emp.legalEntityId,
          legalEntityName: emp.legalEntityName,
          environment: ctx.actor.environment,
        };
      },
    },
    {
      name: 'get_expense_categories',
      description:
        '查询当前员工与当前任务法人合法授权范围内的费用类别列表，支持按关键字检索（防止越权选择非法类别）。',
      mutatesLocalDraft: false,
      parameters: {
        type: 'object',
        properties: {
          keyword: {
            type: 'string',
            description: '按类别名称或说明过滤的关键字，例如：交通、餐饮、住宿、招待、办公',
          },
          limit: {
            type: 'number',
            description: '最多返回条数，默认 20',
          },
        },
      },
      async execute(ctx, args) {
        const detail = ctx.service.getTaskDetail(ctx.actor, ctx.taskId);
        const emp = ctx.service.resolveEmployeeOrThrow(ctx.actor);
        const all = ctx.repo.listCategories(ctx.actor.environment);
        const allowed = filterAllowedCategories(
          all,
          emp,
          detail.draft.actor.legalEntityId
        );
        const kw = typeof args.keyword === 'string' ? args.keyword.trim() : '';
        const limit = Math.min(Number(args.limit ?? 20) || 20, 40);
        const filtered = kw
          ? allowed.filter(
              (c) =>
                c.name.includes(kw) ||
                c.description.includes(kw) ||
                c.code.toLowerCase().includes(kw.toLowerCase())
            )
          : allowed;
        return {
          totalAllowed: allowed.length,
          matchedCount: filtered.length,
          categories: filtered.slice(0, limit).map((c) => ({
            id: c.id,
            code: c.code,
            name: c.name,
            description: c.description,
          })),
        };
      },
    },
    {
      name: 'get_form_schema',
      description: '查询指定合法费用类别的动态表单必填字段与可选项。',
      mutatesLocalDraft: false,
      parameters: {
        type: 'object',
        properties: {
          categoryId: { type: 'string', description: '合法费用类别 ID' },
        },
        required: ['categoryId'],
      },
      async execute(ctx, args) {
        const categoryId = String(args.categoryId ?? '').trim();
        if (!categoryId) {
          throw new AppError('VALIDATION_ERROR', '缺少 categoryId');
        }
        const schema = ctx.repo.getFormSchema(ctx.actor.environment, categoryId);
        if (!schema) {
          return {
            categoryId,
            found: false,
            fields: [],
            note: '该费用类别当前未配置额外动态表单必填项。',
          };
        }
        return {
          categoryId,
          found: true,
          version: schema.version,
          fields: schema.fields,
        };
      },
    },
    {
      name: 'search_reimbursement_policy',
      description:
        '检索当前生效且已审核的 L4 集团报销制度（最高优先级，历史案例不可覆盖集团制度）。',
      mutatesLocalDraft: false,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '制度查询关键字，例如：餐饮、招待、差旅、交通、发票抬头',
          },
        },
        required: ['query'],
      },
      async execute(ctx, args) {
        const q = String(args.query ?? '').trim();
        const policies = ctx.memory.searchPolicies(ctx.actor, q, 5);
        return {
          count: policies.length,
          policies: policies.map((p) => ({
            id: p.id,
            policyId: p.content.policyId ?? p.id,
            section: p.content.section ?? '',
            version: p.policyVersion,
            title: p.title,
            summary: p.summary,
            rules: p.content.rules ?? [],
            requiredAttachments: p.content.requiredAttachments ?? [],
            legalBasis: p.content.legalBasis ?? null,
          })),
        };
      },
    },
    {
      name: 'search_similar_cases',
      description:
        '检索经财务审核通过的 L3 部门脱敏案例以及当前员工本人的 L2 常用报销偏好（绝不跨员工查询他人偏好）。',
      mutatesLocalDraft: false,
      parameters: {
        type: 'object',
        properties: {
          query: {
            type: 'string',
            description: '场景或票面商品关键字，例如：上海出差、网约车、客户招待',
          },
        },
        required: ['query'],
      },
      async execute(ctx, args) {
        const emp = ctx.service.resolveEmployeeOrThrow(ctx.actor);
        const q = String(args.query ?? '').trim();
        const result = ctx.memory.searchSimilarCases(
          ctx.actor,
          emp.departmentId,
          q,
          5
        );
        return {
          precedenceNotice: result.precedenceNotice,
          personalPreferences: result.personalPreferences.map((p) => ({
            id: p.id,
            title: p.title,
            summary: p.summary,
            content: p.content,
          })),
          approvedDeptCases: result.approvedDeptCases.map((c) => ({
            id: c.id,
            title: c.title,
            summary: c.summary,
            policyVersion: c.policyVersion,
            content: c.content,
          })),
        };
      },
    },
    {
      name: 'check_invoice_duplicate',
      description:
        '检查当前任务发票的本地查重状态，并返回准确的查重范围（仅限本机当前环境 local_only，不冒充分贝通全集团查重）。',
      mutatesLocalDraft: false,
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const detail = ctx.service.getTaskDetail(ctx.actor, ctx.taskId);
        return {
          scope: 'local_only',
          note: '以下结果仅代表本机当前环境查重，不代表分贝通全集团查重结果。',
          invoices: detail.invoices.map((inv) => ({
            invoiceId: inv.id,
            invoiceNumberMasked: inv.invoiceNumber ? maskString(inv.invoiceNumber) : null,
            duplicateCheck: inv.duplicateCheck ?? {
              scope: 'local_only',
              fileDuplicate: false,
              businessDuplicate: false,
              message: '未触发重复记录',
            },
          })),
        };
      },
    },
    {
      name: 'validate_expense',
      description: '运行确定性规则引擎校验当前报销草稿（法人匹配、类别权限、动态必填项、金额一致性与失败附件拦截）。',
      mutatesLocalDraft: false,
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const validation = ctx.service.validateTask(ctx.actor, ctx.taskId);
        return {
          valid: validation.valid,
          canConfirm: validation.canConfirm,
          needsReview: validation.needsReview,
          errorCount: validation.issues.filter((i) => i.severity === 'error').length,
          warningCount: validation.issues.filter((i) => i.severity === 'warning').length,
          issues: validation.issues,
          policyCitations: validation.policyCitations ?? [],
          requiredAttachments: validation.requiredAttachments ?? [],
        };
      },
    },
    {
      name: 'update_local_draft',
      description:
        '仅修改当前用户、当前未确认任务的本地报销草稿（自动校验乐观锁 revision 与合法类别白名单，修改即失效旧确认令牌；绝不发起外部提交）。',
      mutatesLocalDraft: true,
      parameters: {
        type: 'object',
        properties: {
          purpose: { type: 'string', description: '更新整体报销事由' },
          legalEntityId: { type: 'string', description: '可选：更新报销法人主体 ID' },
          itemUpdates: {
            type: 'array',
            description: '按 itemId 逐条更新草稿费用明细',
            items: {
              type: 'object',
              properties: {
                itemId: { type: 'string' },
                categoryId: { type: 'string', nullable: true },
                purpose: { type: 'string' },
                fields: { type: 'object' },
              },
              required: ['itemId'],
            },
          },
        },
      },
      async execute(ctx, args) {
        const detail = ctx.service.getTaskDetail(ctx.actor, ctx.taskId);
        const updates = Array.isArray(args.itemUpdates)
          ? (args.itemUpdates as Array<{
              itemId: string;
              categoryId?: string | null;
              purpose?: string;
              fields?: Record<string, unknown>;
            }>)
          : [];
        const updateMap = new Map(updates.map((u) => [u.itemId, u]));

        const mergedItems = detail.draft.items.map((item) => {
          const u = updateMap.get(item.id);
          if (!u) return item;
          return {
            ...item,
            categoryId: u.categoryId !== undefined ? u.categoryId : item.categoryId,
            purpose: u.purpose !== undefined ? u.purpose : item.purpose,
            fields: u.fields ? { ...item.fields, ...u.fields } : item.fields,
          };
        });

        const updated = ctx.service.patchDraft(ctx.actor, ctx.taskId, {
          expectedRevision: detail.draft.revision,
          purpose: typeof args.purpose === 'string' ? args.purpose : undefined,
          legalEntityId:
            typeof args.legalEntityId === 'string' && args.legalEntityId.trim()
              ? args.legalEntityId.trim()
              : undefined,
          items: updates.length > 0 ? mergedItems : undefined,
        });

        return {
          updated: true,
          newRevision: updated.draft.revision,
          status: updated.task.status,
          canConfirm: updated.validation.canConfirm,
          remainingErrors: updated.validation.issues
            .filter((i) => i.severity === 'error')
            .map((i) => i.message),
        };
      },
    },
    {
      name: 'request_confirmation',
      description:
        '在校验通过后为当前草稿生成绑定 revision 与一次性 nonce 的人工确认预览请求。注意：此工具绝不执行正式提交，必须由员工本人核对并点击确认按钮。',
      mutatesLocalDraft: true,
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const preview = ctx.service.createConfirmationPreview(ctx.actor, ctx.taskId);
        return {
          previewGenerated: true,
          requiresManualUserClick: true,
          revision: preview.summary.revision,
          totalAmount: preview.summary.totalAmount,
          currency: preview.summary.currency,
          legalEntityName: preview.summary.legalEntityName,
          expiresAt: preview.expiresAt,
          itemCount: preview.summary.items.length,
          note: '已生成人工确认预览摘要，请员工前往报销草稿核对并本人点击确认提交。',
        };
      },
    },
    {
      name: 'get_reimbursement_status',
      description: '查询当前任务的处理状态、外部对象 ID、执行步骤与独立审批状态（仅本人可查）。',
      mutatesLocalDraft: false,
      parameters: { type: 'object', properties: {} },
      async execute(ctx) {
        const detail = ctx.service.getTaskDetail(ctx.actor, ctx.taskId);
        return {
          taskId: detail.task.id,
          environment: detail.task.environment,
          status: detail.task.status,
          approvalStatus: detail.task.approvalStatus,
          revision: detail.task.revision,
          externalReimbursementId: detail.task.externalReimbursementId,
          externalApprovalInstanceId: detail.task.externalApprovalInstanceId,
          stepCount: detail.steps.length,
          steps: detail.steps.map((s) => ({
            stepType: s.stepType,
            status: s.status,
            externalObjectId: s.externalObjectId,
          })),
        };
      },
    },
  ];
}

export class AgentToolRegistry {
  private readonly toolMap: Map<string, AgentToolDefinition>;

  constructor(tools: AgentToolDefinition[] = createWhitelistedAgentTools()) {
    this.toolMap = new Map(tools.map((t) => [t.name, t]));
  }

  listToolNames(): string[] {
    return [...this.toolMap.keys()];
  }

  toOpenAiToolsSchema() {
    return [...this.toolMap.values()].map((t) => ({
      type: 'function' as const,
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }

  async invokeTool(
    ctx: AgentToolExecutionContext,
    toolName: string,
    rawArgs: Record<string, unknown>
  ): Promise<{ output: Record<string, unknown>; trace: AgentToolTraceItem }> {
    const tool = this.toolMap.get(toolName);
    const started = Date.now();
    const safeArgs = redactSensitiveData(rawArgs);

    if (!tool) {
      const errorOut = {
        error: 'FORBIDDEN_TOOL',
        message: `工具 [${toolName}] 不在服务端白名单中，已安全拒绝执行`,
      };
      return {
        output: errorOut,
        trace: {
          toolName,
          argsSummary: safeArgs,
          success: false,
          durationMs: Date.now() - started,
          resultSummary: errorOut,
        },
      };
    }

    try {
      const result = await tool.execute(ctx, rawArgs);
      const safeResult = redactSensitiveData(result);
      return {
        output: safeResult,
        trace: {
          toolName,
          argsSummary: safeArgs,
          success: true,
          durationMs: Date.now() - started,
          resultSummary: safeResult,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : '工具执行异常';
      const errorOut = {
        error: 'TOOL_EXECUTION_ERROR',
        message: msg,
      };
      return {
        output: errorOut,
        trace: {
          toolName,
          argsSummary: safeArgs,
          success: false,
          durationMs: Date.now() - started,
          resultSummary: errorOut,
        },
      };
    }
  }
}
