import { randomUUID } from 'node:crypto';
import type { ReimbursementRepository } from '@ai-reimbursement/database';
import type {
  AgentSessionMessage,
  ModelGatewayChatMessage,
  ModelGatewayChatRequest,
  ModelGatewayChatResult,
  ModelGatewayInterface,
  ModelUsageRecord,
  ModelUsageStatus,
} from '@ai-reimbursement/shared';

export interface ModelGatewayRuntimeConfig {
  provider: 'disabled' | 'openai_compatible';
  baseUrl?: string;
  apiKey?: string;
  model?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** 单员工自然日调用次数上限（<=0 或未配置表示不限制） */
  dailyCallLimitPerEmployee?: number;
  /** 单员工自然日总 Token 上限（<=0 或未配置表示不限制） */
  dailyTokenLimitPerEmployee?: number;
  /** 可选配置单价：每千输入 Token 估算成本（人民币）；未配置时严格标 unknown */
  inputCostPer1kCny?: number | null;
  /** 可选配置单价：每千输出 Token 估算成本（人民币）；未配置时严格标 unknown */
  outputCostPer1kCny?: number | null;
}

function isLocalEndpoint(url?: string): boolean {
  if (!url) return false;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/i.test(url.trim());
}

function estimateTokensFromText(text: string): number {
  const len = text.trim().length;
  if (len === 0) return 0;
  // 中文与 JSON 混合文本的保守估算（绝不冒充供应商真实计费值）
  return Math.max(1, Math.ceil(len / 3));
}

function startOfTodayIso(now = new Date()): string {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

/**
 * 裁剪超长工具输出，防止单步工具 JSON 挤爆上下文窗口。
 */
export function truncateToolOutput(
  output: unknown,
  maxChars = 4000
): string {
  const raw = typeof output === 'string' ? output : JSON.stringify(output);
  if (raw.length <= maxChars) return raw;
  return `${raw.slice(0, maxChars)}...(输出已安全裁剪，原始长度 ${raw.length} 字符)`;
}

/**
 * 对早期历史对话提炼结构化事实摘要，避免仅截取近 8 条消息导致早期约束（出差单号、客户、人数、城市、条款依据）丢失。
 */
export function buildContextWindowMessages(
  history: AgentSessionMessage[],
  recentCount = 8
): {
  summaryMessage: ModelGatewayChatMessage | null;
  recentMessages: ModelGatewayChatMessage[];
} {
  if (history.length <= recentCount) {
    return {
      summaryMessage: null,
      recentMessages: history.map((m) => ({
        role: m.role,
        content: m.content,
      })),
    };
  }

  const earlier = history.slice(0, history.length - recentCount);
  const recent = history.slice(-recentCount);
  const facts: string[] = [];

  earlier.forEach((msg, idx) => {
    const turnLabel = `第${idx + 1}条(${msg.role === 'user' ? '员工' : '助手'})`;
    const text = msg.content.trim();
    if (!text) return;

    const extracted: string[] = [];
    const travelMatches = text.match(/\b(?:TRV|CC|TRIP)[-_]?[A-Z0-9-]{4,24}\b/gi);
    if (travelMatches) extracted.push(`单号=${[...new Set(travelMatches)].join(',')}`);

    const policyMatches = text.match(/VCH-[A-Z0-9-]+/g);
    if (policyMatches) extracted.push(`制度依据=${[...new Set(policyMatches)].join(',')}`);

    const cityMatch = text.match(
      /(北京|上海|深圳|广州|杭州|南京|成都|武汉|苏州|西安|重庆|天津|厦门|青岛|长沙|合肥|宁波)/
    );
    if (cityMatch?.[1]) extracted.push(`城市=${cityMatch[1]}`);

    const guestMatch = text.match(
      /(?:招待|宴请|拜访)\s*([\u4e00-\u9fa5A-Za-z0-9]{2,24}(?:公司|集团|银行|医院|研究院|学院|中心|客户))/
    );
    if (guestMatch?.[1]) extracted.push(`客户=${guestMatch[1]}`);

    const countMatch = text.match(/(?:共|一起|招待|参与|人数[:：]?)\s*(\d{1,3})\s*(?:人|位)/);
    if (countMatch?.[1]) extracted.push(`人数=${countMatch[1]}`);

    if (extracted.length > 0) {
      facts.push(`[${turnLabel}] ${extracted.join('；')}`);
    } else if (msg.role === 'user') {
      facts.push(`[${turnLabel}] 员工原话要点：${text.slice(0, 60)}`);
    }
  });

  const summaryMessage: ModelGatewayChatMessage | null =
    facts.length > 0
      ? {
          role: 'system',
          content: [
            `早期对话关键事实摘要（共折叠 ${earlier.length} 条较早消息，请保留以下前置约束，不可遗忘）：`,
            ...facts.slice(0, 12),
          ].join('\n'),
        }
      : null;

  return {
    summaryMessage,
    recentMessages: recent.map((m) => ({
      role: m.role,
      content: m.content,
    })),
  };
}

/**
 * M1.5.3 统一模型调用网关（ModelGateway）：
 * - 供 AiReimbursementAnalyzer 与 ReimbursementAgentRuntime 共用；
 * - 按员工/租户/自然日执行可配置调用次数与 Token 配额检查，超限自动拒绝外呼并降级规则模式；
 * - 支持单轮总 deadline 与单轮 Token 预算保护；
 * - 每次调用（成功/超时/429/超限/异常）均落库 model_usage，如实区分 provider/estimated/unknown 与 configured_rate/unknown；
 * - 严禁跨员工缓存任何敏感模型输出。
 */
export class ModelGateway implements ModelGatewayInterface {
  private readonly getConfigFn: () => ModelGatewayRuntimeConfig;

  constructor(
    private readonly repo: ReimbursementRepository,
    configOrGetter: ModelGatewayRuntimeConfig | (() => ModelGatewayRuntimeConfig)
  ) {
    this.getConfigFn =
      typeof configOrGetter === 'function' ? configOrGetter : () => configOrGetter;
  }

  private cfg(): ModelGatewayRuntimeConfig {
    return this.getConfigFn();
  }

  isReady(): boolean {
    const c = this.cfg();
    if (c.provider !== 'openai_compatible') return false;
    if (!c.baseUrl?.trim() || !c.model?.trim()) return false;
    if (isLocalEndpoint(c.baseUrl)) return true;
    return Boolean(c.apiKey?.trim());
  }

  getModelName(): string | null {
    return this.isReady() ? this.cfg().model?.trim() || null : null;
  }

  getProviderName(): string {
    return this.cfg().provider;
  }

  getEndpointType(): 'local_loopback' | 'external_or_intranet' | 'none' {
    if (!this.isReady()) return 'none';
    return isLocalEndpoint(this.cfg().baseUrl)
      ? 'local_loopback'
      : 'external_or_intranet';
  }

  private computeCostEstimate(
    inputTokens: number | null,
    outputTokens: number | null
  ): { costEstimateCny: number | null; costEstimateSource: 'configured_rate' | 'unknown' } {
    const c = this.cfg();
    const inRate =
      typeof c.inputCostPer1kCny === 'number' && Number.isFinite(c.inputCostPer1kCny) && c.inputCostPer1kCny >= 0
        ? c.inputCostPer1kCny
        : null;
    const outRate =
      typeof c.outputCostPer1kCny === 'number' && Number.isFinite(c.outputCostPer1kCny) && c.outputCostPer1kCny >= 0
        ? c.outputCostPer1kCny
        : null;

    if (inRate === null && outRate === null) {
      return { costEstimateCny: null, costEstimateSource: 'unknown' };
    }
    if (inputTokens === null && outputTokens === null) {
      return { costEstimateCny: null, costEstimateSource: 'unknown' };
    }

    const inCost = ((inputTokens ?? 0) / 1000) * (inRate ?? 0);
    const outCost = ((outputTokens ?? 0) / 1000) * (outRate ?? 0);
    return {
      costEstimateCny: Number((inCost + outCost).toFixed(6)),
      costEstimateSource: 'configured_rate',
    };
  }

  private persistUsage(record: ModelUsageRecord): void {
    try {
      this.repo.insertModelUsage(record);
    } catch {
      // 统计落库异常不阻断业务降级链路
    }
  }

  async chatCompletion(
    req: ModelGatewayChatRequest
  ): Promise<ModelGatewayChatResult> {
    const c = this.cfg();
    const traceId = req.traceId || `LLM-${randomUUID().slice(0, 12).toUpperCase()}`;
    const model = c.model?.trim() || 'unconfigured';
    const provider = c.provider;
    const started = Date.now();

    const makeFailResult = (
      status: ModelUsageStatus,
      fallbackReason: string,
      inputTokens: number | null = null,
      outputTokens: number | null = null,
      tokenUsageSource: 'provider' | 'estimated' | 'unknown' = 'unknown'
    ): ModelGatewayChatResult => {
      const latencyMs = Date.now() - started;
      const cost = this.computeCostEstimate(inputTokens, outputTokens);
      this.persistUsage({
        id: `USG-${randomUUID().slice(0, 12).toUpperCase()}`,
        tenantId: req.actor.tenantId,
        environment: req.actor.environment,
        employeeId: req.actor.employeeId,
        taskId: req.taskId ?? null,
        traceId,
        model,
        provider,
        promptVersion: req.promptVersion,
        inputTokens,
        outputTokens,
        cachedTokens: null,
        tokenUsageSource,
        latencyMs,
        status,
        costEstimateCny: cost.costEstimateCny,
        costEstimateSource: cost.costEstimateSource,
        createdAt: new Date().toISOString(),
      });
      return {
        ok: false,
        status,
        traceId,
        model: this.isReady() ? model : null,
        provider,
        content: null,
        toolCalls: [],
        usage: {
          inputTokens,
          outputTokens,
          cachedTokens: null,
          source: tokenUsageSource,
        },
        costEstimateCny: cost.costEstimateCny,
        costEstimateSource: cost.costEstimateSource,
        latencyMs,
        fallbackReason,
      };
    };

    if (!this.isReady()) {
      return makeFailResult(
        'FALLBACK',
        '当前未配置完整的模型网关参数，已自动切换为确定性规则模式'
      );
    }

    // 1. 单轮总 deadline 检查
    if (req.deadlineAtMs && Date.now() >= req.deadlineAtMs) {
      return makeFailResult(
        'TIMEOUT',
        '已超过单轮智能体总处理时限（deadline），已降级为确定性规则模式'
      );
    }

    // 2. 单轮 Token 预算检查
    if (
      req.maxTotalTokensInTurn &&
      req.maxTotalTokensInTurn > 0 &&
      (req.usedTokensInTurn ?? 0) >= req.maxTotalTokensInTurn
    ) {
      return makeFailResult(
        'BUDGET_EXCEEDED',
        `已达到单轮 Token 预算上限（${req.maxTotalTokensInTurn}），已切换为规则模式`
      );
    }

    // 3. 按员工/租户/自然日软硬限额检查
    const callLimit = c.dailyCallLimitPerEmployee ?? 0;
    const tokenLimit = c.dailyTokenLimitPerEmployee ?? 0;
    if (callLimit > 0 || tokenLimit > 0) {
      const todaySummary = this.repo.getDailyModelUsageSummary({
        tenantId: req.actor.tenantId,
        environment: req.actor.environment,
        employeeId: req.actor.employeeId,
        sinceIso: startOfTodayIso(),
      });
      if (callLimit > 0 && todaySummary.callCount >= callLimit) {
        return makeFailResult(
          'BUDGET_EXCEEDED',
          `今日模型调用次数已达单员工上限（${callLimit} 次），已自动降级为确定性规则模式`
        );
      }
      if (tokenLimit > 0 && todaySummary.totalTokens >= tokenLimit) {
        return makeFailResult(
          'BUDGET_EXCEEDED',
          `今日模型 Token 消耗已达单员工上限（${tokenLimit}），已自动降级为确定性规则模式`
        );
      }
    }

    // 4. 计算实际本次超时（取 timeoutMs 与剩余 deadline 的较小值）
    const baseTimeout = req.timeoutMs ?? c.timeoutMs ?? 25_000;
    const remainingDeadline = req.deadlineAtMs
      ? Math.max(100, req.deadlineAtMs - Date.now())
      : baseTimeout;
    const effectiveTimeout = Math.min(baseTimeout, remainingDeadline);

    const endpoint = `${c.baseUrl!.replace(/\/$/, '')}/chat/completions`;
    const fetchFn = c.fetchImpl ?? fetch;
    const payload: Record<string, unknown> = {
      model,
      temperature: req.temperature ?? 0.1,
      messages: req.messages,
    };
    if (req.reasoningEffort) payload.reasoning_effort = req.reasoningEffort;
    if (req.responseFormat) payload.response_format = req.responseFormat;
    if (req.tools && req.tools.length > 0) {
      payload.tools = req.tools;
      payload.tool_choice = req.toolChoice ?? 'auto';
    }

    const requestSerialized = JSON.stringify(payload);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeout);

    let res: Response;
    try {
      res = await fetchFn(endpoint, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${c.apiKey?.trim() || 'local-ollama'}`,
        },
        body: requestSerialized,
      });
    } catch (err) {
      clearTimeout(timer);
      const isAbort =
        err instanceof Error &&
        (err.name === 'AbortError' || /abort|timeout/i.test(err.message));
      return makeFailResult(
        isAbort ? 'TIMEOUT' : 'ERROR',
        isAbort
          ? `模型网关请求超时（${effectiveTimeout}ms），已自动降级为确定性规则模式`
          : `模型网关网络异常（${err instanceof Error ? err.message : '未知错误'}），已降级为规则模式`
      );
    } finally {
      clearTimeout(timer);
    }

    if (!res.ok) {
      const status: ModelUsageStatus = res.status === 429 ? 'FALLBACK' : 'ERROR';
      return makeFailResult(
        status,
        res.status === 429
          ? '上游模型网关触发限流（HTTP 429），已自动降级为确定性规则模式'
          : `上游模型网关返回 HTTP ${res.status}，已自动降级为确定性规则模式`
      );
    }

    let rawBody: {
      choices?: Array<{
        message?: {
          role?: 'assistant';
          content?: string | null;
          tool_calls?: Array<{
            id: string;
            type: 'function';
            function: { name: string; arguments: string };
          }>;
        };
      }>;
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        cached_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
      };
    };

    try {
      rawBody = (await res.json()) as typeof rawBody;
    } catch {
      return makeFailResult(
        'ERROR',
        '上游模型返回非合法 JSON 响应体，已拒绝凭空生成结果并降级规则模式'
      );
    }

    const msg = rawBody.choices?.[0]?.message;
    if (!msg) {
      return makeFailResult(
        'ERROR',
        '上游模型未返回有效 message 字段，已降级为确定性规则模式'
      );
    }

    const content = typeof msg.content === 'string' ? msg.content : null;
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    // 5. 解析 Token 用量：优先采用供应商真实返回 usage，缺失时诚实标 estimated / unknown
    let inputTokens: number | null = null;
    let outputTokens: number | null = null;
    let cachedTokens: number | null = null;
    let tokenUsageSource: 'provider' | 'estimated' | 'unknown' = 'unknown';

    if (
      rawBody.usage &&
      (typeof rawBody.usage.prompt_tokens === 'number' ||
        typeof rawBody.usage.completion_tokens === 'number')
    ) {
      inputTokens =
        typeof rawBody.usage.prompt_tokens === 'number'
          ? Math.max(0, Math.round(rawBody.usage.prompt_tokens))
          : null;
      outputTokens =
        typeof rawBody.usage.completion_tokens === 'number'
          ? Math.max(0, Math.round(rawBody.usage.completion_tokens))
          : null;
      const rawCached =
        rawBody.usage.prompt_tokens_details?.cached_tokens ??
        rawBody.usage.cached_tokens;
      cachedTokens =
        typeof rawCached === 'number' ? Math.max(0, Math.round(rawCached)) : null;
      tokenUsageSource = 'provider';
    } else {
      const estIn = estimateTokensFromText(requestSerialized);
      const estOut = estimateTokensFromText(
        (content ?? '') + (toolCalls.length > 0 ? JSON.stringify(toolCalls) : '')
      );
      if (estIn > 0 || estOut > 0) {
        inputTokens = estIn;
        outputTokens = estOut;
        tokenUsageSource = 'estimated';
      }
    }

    const latencyMs = Date.now() - started;
    const cost = this.computeCostEstimate(inputTokens, outputTokens);

    this.persistUsage({
      id: `USG-${randomUUID().slice(0, 12).toUpperCase()}`,
      tenantId: req.actor.tenantId,
      environment: req.actor.environment,
      employeeId: req.actor.employeeId,
      taskId: req.taskId ?? null,
      traceId,
      model,
      provider,
      promptVersion: req.promptVersion,
      inputTokens,
      outputTokens,
      cachedTokens,
      tokenUsageSource,
      latencyMs,
      status: 'SUCCESS',
      costEstimateCny: cost.costEstimateCny,
      costEstimateSource: cost.costEstimateSource,
      createdAt: new Date().toISOString(),
    });

    return {
      ok: true,
      status: 'SUCCESS',
      traceId,
      model,
      provider,
      content,
      toolCalls,
      usage: {
        inputTokens,
        outputTokens,
        cachedTokens,
        source: tokenUsageSource,
      },
      costEstimateCny: cost.costEstimateCny,
      costEstimateSource: cost.costEstimateSource,
      latencyMs,
      fallbackReason: null,
    };
  }
}
