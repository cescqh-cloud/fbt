import { randomUUID } from 'node:crypto';
import {
  AppError,
  type AsyncJobRecord,
  type AsyncJobStore,
  type AsyncJobType,
  type Environment,
  type QueueConcurrencyConfig,
} from '@ai-reimbursement/shared';
import { DEFAULT_QUEUE_CONCURRENCY, LocalTaskQueue } from './index.js';

export interface PersistentJobSubmitInput {
  tenantId: string;
  environment: Environment;
  actorId: string;
  taskId?: string | null;
  type: AsyncJobType;
  dedupeKey?: string | null;
  payloadRef?: Record<string, unknown> | null;
  maxAttempts?: number;
  traceId?: string;
}

export interface PersistentJobQueueOptions {
  environment: Environment;
  enabled?: boolean;
  workerId?: string;
  concurrency?: Partial<QueueConcurrencyConfig>;
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
}

/**
 * 计算带随机抖动（jitter）的指数退避毫秒数，避免并发失败同时重试引发雪崩。
 */
export function computeBackoffWithJitter(
  attempt: number,
  baseMs = 500,
  maxMs = 30_000,
  randomFn: () => number = Math.random
): number {
  const exp = Math.min(maxMs, baseMs * Math.pow(2, Math.max(0, attempt - 1)));
  const jitter = Math.floor(exp * 0.25 * randomFn());
  return Math.min(maxMs, Math.round(exp + jitter));
}

/**
 * M1.5.4 持久化任务队列协调器：
 * - 持久化作业状态到 async_jobs 表，支持进程重启后回收过期 lease；
 * - 强制按员工上限与队列总上限保护，防单人刷爆全局资源；
 * - 读操作（OCR/AI/MAILBOX/FBT_READ）允许有界退避重试；
 * - 外部写操作（FBT_WRITE）在超时、状态未知或进程崩溃租约过期时一律转 reconcile_required，严禁盲重试或从头推送！
 * - 受 PERSISTENT_QUEUE 开关控制：关闭时直接退化为 LocalTaskQueue 内存执行，不阻断主业务。
 */
export class PersistentJobQueue {
  private readonly workerId: string;
  private readonly concurrency: QueueConcurrencyConfig;
  private readonly baseRetryDelayMs: number;
  private readonly maxRetryDelayMs: number;
  readonly enabled: boolean;

  constructor(
    private readonly store: AsyncJobStore,
    private readonly localQueue: LocalTaskQueue,
    private readonly options: PersistentJobQueueOptions
  ) {
    this.workerId = options.workerId ?? `worker-${process.pid}-${randomUUID().slice(0, 6)}`;
    this.concurrency = { ...DEFAULT_QUEUE_CONCURRENCY, ...options.concurrency };
    this.baseRetryDelayMs = options.baseRetryDelayMs ?? 500;
    this.maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
    this.enabled = options.enabled !== false;
  }

  /**
   * 启动恢复：回收所有过期的 running 租约。
   * - FBT_WRITE 自动转 reconcile_required（必须先核对，禁止盲重推）；
   * - 其余可重试作业转 retry_wait，超次转 failed。
   */
  recoverOnStartup(nowIso?: string) {
    return this.store.recoverExpiredAsyncJobLeases(this.options.environment, nowIso);
  }

  /**
   * 提交一条持久化异步作业（带 dedupeKey 幂等去重、员工上限与队列总长度保护）。
   */
  submit(input: PersistentJobSubmitInput): {
    job: AsyncJobRecord;
    deduplicated: boolean;
  } {
    const totalActive = this.store.countActiveJobsTotal(input.environment);
    if (totalActive >= this.concurrency.maxQueueLength) {
      throw new AppError(
        'RATE_LIMITED',
        `持久化任务队列已满（当前活跃 ${totalActive} / 上限 ${this.concurrency.maxQueueLength}），请稍后重试`
      );
    }

    const actorActive = this.store.countActiveJobsByActor(
      input.tenantId,
      input.environment,
      input.actorId
    );
    if (actorActive >= this.concurrency.maxJobsPerEmployee) {
      throw new AppError(
        'RATE_LIMITED',
        `您当前进行中的异步任务数已达上限（${this.concurrency.maxJobsPerEmployee}），请稍后重试`
      );
    }

    const now = new Date().toISOString();
    // 外部写入任务默认最大尝试次数为 1（禁止盲重试）
    const defaultMaxAttempts = input.type === 'FBT_WRITE' ? 1 : 3;
    const record: AsyncJobRecord = {
      id: `JOB-${randomUUID().slice(0, 12).toUpperCase()}`,
      tenantId: input.tenantId,
      environment: input.environment,
      actorId: input.actorId,
      taskId: input.taskId ?? null,
      type: input.type,
      dedupeKey: input.dedupeKey ?? null,
      payloadRef: input.payloadRef ?? null,
      state: 'pending',
      attempt: 0,
      maxAttempts: Math.max(1, input.maxAttempts ?? defaultMaxAttempts),
      nextRunAt: now,
      leaseOwner: null,
      leaseUntil: null,
      traceId: input.traceId ?? `TRC-${randomUUID().slice(0, 10).toUpperCase()}`,
      lastError: null,
      result: null,
      createdAt: now,
      updatedAt: now,
    };
    return this.store.enqueueAsyncJob(record);
  }

  /**
   * 原子领取下一条可执行作业并执行（防止多 worker 重复消费）。
   */
  async claimAndRunOne<T extends Record<string, unknown> | void>(
    types: AsyncJobType[],
    handler: (job: AsyncJobRecord) => Promise<T>,
    options?: { leaseMs?: number; timeoutMs?: number; workerId?: string }
  ): Promise<{ job: AsyncJobRecord; result?: T; error?: Error } | null> {
    const claimed = this.store.claimNextAsyncJob({
      environment: this.options.environment,
      types,
      workerId: options?.workerId ?? this.workerId,
      leaseMs: options?.leaseMs ?? this.concurrency.defaultLeaseMs,
    });
    if (!claimed) return null;

    const partitionKey = claimed.taskId ? `task:${claimed.taskId}` : `job:${claimed.id}`;
    try {
      const result = await this.localQueue.enqueue(
        partitionKey,
        () => handler(claimed),
        {
          type: claimed.type,
          actorId: claimed.actorId,
          timeoutMs: options?.timeoutMs,
        }
      );
      const completed = this.store.completeAsyncJob(
        claimed.id,
        result && typeof result === 'object' ? (result as Record<string, unknown>) : null
      )!;
      return { job: completed, result };
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      const nextJob = this.handleFailure(claimed, errorObj);
      return { job: nextJob, error: errorObj };
    }
  }

  /**
   * 追踪包装一个在线异步操作（写入持久化 async_jobs 生命周期 + 经过全局资源信号量与分区锁）：
   * - PERSISTENT_QUEUE=false 时直接退化为 LocalTaskQueue 执行；
   * - 发生异常时按 FBT_WRITE 规则标 reconcile_required 或 failed，绝不隐藏错误。
   */
  async trackAndExecute<T>(
    input: PersistentJobSubmitInput,
    executor: () => Promise<T>,
    options?: {
      partitionKey?: string;
      timeoutMs?: number;
      summarizeResult?: (value: T) => Record<string, unknown>;
    }
  ): Promise<{ value: T; job: AsyncJobRecord | null }> {
    const partitionKey =
      options?.partitionKey ??
      (input.taskId ? `task:${input.taskId}` : `actor:${input.actorId}:${input.type}`);

    if (!this.enabled) {
      const value = await this.localQueue.enqueue(partitionKey, executor, {
        type: input.type,
        actorId: input.actorId,
        timeoutMs: options?.timeoutMs,
      });
      return { value, job: null };
    }

    const { job } = this.submit({ ...input, maxAttempts: 1 });
    // 立即标记为本 worker 持有 lease（在单实例内联执行模式下仍完整持久化生命周期）
    const now = new Date().toISOString();
    const claimed = this.store.claimNextAsyncJob({
      environment: input.environment,
      types: [input.type],
      workerId: this.workerId,
      leaseMs: this.concurrency.defaultLeaseMs,
      nowIso: now,
    });
    const trackedId = claimed?.id ?? job.id;

    try {
      const value = await this.localQueue.enqueue(partitionKey, executor, {
        type: input.type,
        actorId: input.actorId,
        timeoutMs: options?.timeoutMs,
      });
      const done = this.store.completeAsyncJob(
        trackedId,
        options?.summarizeResult ? options.summarizeResult(value) : { ok: true }
      );
      return { value, job: done ?? claimed ?? job };
    } catch (err) {
      const errorObj = err instanceof Error ? err : new Error(String(err));
      const latest = this.store.getAsyncJob(trackedId) ?? claimed ?? job;
      this.handleFailure(latest, errorObj);
      throw err;
    }
  }

  private handleFailure(job: AsyncJobRecord, err: Error): AsyncJobRecord {
    const msg = err.message || '未知任务执行错误';
    // 安全铁律：外部写操作（FBT_WRITE）出现超时或不确定状态时，严禁盲重试，必须标 reconcile_required
    if (job.type === 'FBT_WRITE') {
      const isUncertain =
        /timeout|超时|ECONNRESET|ETIMEDOUT|network|网络|未知|502|503|504/i.test(msg);
      return this.store.failOrRetryAsyncJob(job.id, {
        state: isUncertain ? 'reconcile_required' : 'failed',
        lastError: isUncertain
          ? `外部写入结果未知，已冻结待核对（禁止盲重试）：${msg}`
          : msg,
      })!;
    }

    if (job.attempt < job.maxAttempts) {
      const delayMs = computeBackoffWithJitter(
        job.attempt,
        this.baseRetryDelayMs,
        this.maxRetryDelayMs
      );
      const nextRunAt = new Date(Date.now() + delayMs).toISOString();
      return this.store.failOrRetryAsyncJob(job.id, {
        state: 'retry_wait',
        nextRunAt,
        lastError: msg,
      })!;
    }

    return this.store.failOrRetryAsyncJob(job.id, {
      state: 'failed',
      lastError: msg,
    })!;
  }
}
