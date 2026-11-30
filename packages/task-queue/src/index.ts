import {
  AppError,
  type AsyncJobType,
  type QueueConcurrencyConfig,
} from '@ai-reimbursement/shared';

export const DEFAULT_QUEUE_CONCURRENCY: QueueConcurrencyConfig = {
  // 任务书初始起始值（需按实际供应商配额与压测校准）
  OCR: 4,
  AI: 6,
  MAILBOX: 3,
  FBT_READ: 4,
  FBT_WRITE: 2,
  maxJobsPerEmployee: 12,
  maxQueueLength: 200,
  defaultLeaseMs: 120_000,
};

export interface QueueStats {
  activeCount: number;
  queuedKeys: number;
  completedCount: number;
  failedCount: number;
  byType?: Record<AsyncJobType, { active: number; waiting: number; limit: number }>;
  totalWaiting?: number;
}

export interface EnqueueOptions {
  type?: AsyncJobType;
  actorId?: string;
  timeoutMs?: number;
}

export interface TaskQueue {
  /**
   * 按 partitionKey（如 taskId）串行执行作业，避免同一任务并发写入；
   * 可选附带资源类型（OCR/AI/MAILBOX/FBT_READ/FBT_WRITE）与员工公平限流。
   */
  enqueue<T>(
    partitionKey: string,
    job: () => Promise<T>,
    options?: EnqueueOptions
  ): Promise<T>;
  drain(): Promise<void>;
  getStats(): QueueStats;
}

interface Waiter {
  actorId: string;
  resolve: () => void;
  reject: (err: Error) => void;
}

/**
 * 全局分类资源信号量池（带每员工限流与总排队上限 + 简单轮询公平出队）：
 * 防止高并发下 OCR / LLM / 邮箱同步 / 分贝通读写互相拖垮。
 */
export class ResourceSemaphorePool {
  private readonly config: QueueConcurrencyConfig;
  private readonly activeByType: Record<AsyncJobType, number> = {
    OCR: 0,
    AI: 0,
    MAILBOX: 0,
    FBT_READ: 0,
    FBT_WRITE: 0,
  };
  private readonly waitersByType: Record<AsyncJobType, Waiter[]> = {
    OCR: [],
    AI: [],
    MAILBOX: [],
    FBT_READ: [],
    FBT_WRITE: [],
  };
  private readonly activeOrWaitingByActor = new Map<string, number>();
  private lastActorCursor = 0;

  constructor(overrides?: Partial<QueueConcurrencyConfig>) {
    this.config = { ...DEFAULT_QUEUE_CONCURRENCY, ...overrides };
  }

  getConfig(): QueueConcurrencyConfig {
    return { ...this.config };
  }

  getTotalWaiting(): number {
    return (
      this.waitersByType.OCR.length +
      this.waitersByType.AI.length +
      this.waitersByType.MAILBOX.length +
      this.waitersByType.FBT_READ.length +
      this.waitersByType.FBT_WRITE.length
    );
  }

  getTotalActive(): number {
    return (
      this.activeByType.OCR +
      this.activeByType.AI +
      this.activeByType.MAILBOX +
      this.activeByType.FBT_READ +
      this.activeByType.FBT_WRITE
    );
  }

  async acquire(type: AsyncJobType, actorId = 'system'): Promise<() => void> {
    const limit = Math.max(1, this.config[type]);
    const totalPending = this.getTotalActive() + this.getTotalWaiting();
    if (totalPending >= this.config.maxQueueLength) {
      throw new AppError(
        'RATE_LIMITED',
        `系统任务队列已满（上限 ${this.config.maxQueueLength}），请稍后重试`
      );
    }

    const actorCount = this.activeOrWaitingByActor.get(actorId) ?? 0;
    if (actorId !== 'system' && actorCount >= this.config.maxJobsPerEmployee) {
      throw new AppError(
        'RATE_LIMITED',
        `您当前排队或处理中的任务数已达上限（${this.config.maxJobsPerEmployee}），请等待已有任务完成`
      );
    }

    this.activeOrWaitingByActor.set(actorId, actorCount + 1);

    if (this.activeByType[type] < limit) {
      this.activeByType[type] += 1;
      return this.createReleaser(type, actorId);
    }

    await new Promise<void>((resolve, reject) => {
      this.waitersByType[type].push({ actorId, resolve, reject });
    });

    return this.createReleaser(type, actorId);
  }

  private createReleaser(type: AsyncJobType, actorId: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;

      const curActor = this.activeOrWaitingByActor.get(actorId) ?? 1;
      if (curActor <= 1) {
        this.activeOrWaitingByActor.delete(actorId);
      } else {
        this.activeOrWaitingByActor.set(actorId, curActor - 1);
      }

      const waiters = this.waitersByType[type];
      if (waiters.length > 0) {
        // 简单公平调度：尽量优先选择与上一次不同的员工，避免单一员工刷屏饿死其他用户
        let pickIdx = 0;
        if (waiters.length > 1) {
          const altIdx = waiters.findIndex((w) => w.actorId !== actorId);
          if (altIdx >= 0) {
            pickIdx = altIdx;
          } else {
            pickIdx = this.lastActorCursor % waiters.length;
            this.lastActorCursor += 1;
          }
        }
        const [next] = waiters.splice(pickIdx, 1);
        next!.resolve();
      } else {
        this.activeByType[type] = Math.max(0, this.activeByType[type] - 1);
      }
    };
  }

  getStatsByType(): Record<AsyncJobType, { active: number; waiting: number; limit: number }> {
    return {
      OCR: { active: this.activeByType.OCR, waiting: this.waitersByType.OCR.length, limit: this.config.OCR },
      AI: { active: this.activeByType.AI, waiting: this.waitersByType.AI.length, limit: this.config.AI },
      MAILBOX: { active: this.activeByType.MAILBOX, waiting: this.waitersByType.MAILBOX.length, limit: this.config.MAILBOX },
      FBT_READ: { active: this.activeByType.FBT_READ, waiting: this.waitersByType.FBT_READ.length, limit: this.config.FBT_READ },
      FBT_WRITE: { active: this.activeByType.FBT_WRITE, waiting: this.waitersByType.FBT_WRITE.length, limit: this.config.FBT_WRITE },
    };
  }
}

async function runWithOptionalTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs?: number
): Promise<T> {
  if (!timeoutMs || timeoutMs <= 0) {
    return fn();
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new AppError('RETRYABLE_READ_ERROR', `异步任务执行超时（${timeoutMs}ms）`));
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * M1.5.4 增强型本地任务队列（向后兼容 TaskQueue 接口）：
 * - 修复原 Promise 清理链未处理拒绝（UnhandledPromiseRejection）问题；
 * - 修复原 drain() 漏掉等待期间新入队任务的问题（循环排空直到 chains 为空）；
 * - 内置全局分类资源信号量（OCR/AI/MAILBOX/FBT_READ/FBT_WRITE）与每员工公平限流。
 */
export class LocalTaskQueue implements TaskQueue {
  private readonly chains = new Map<string, Promise<void>>();
  private readonly pool: ResourceSemaphorePool;
  private activeCount = 0;
  private completedCount = 0;
  private failedCount = 0;

  constructor(concurrencyOverrides?: Partial<QueueConcurrencyConfig>) {
    this.pool = new ResourceSemaphorePool(concurrencyOverrides);
  }

  getSemaphorePool(): ResourceSemaphorePool {
    return this.pool;
  }

  enqueue<T>(
    partitionKey: string,
    job: () => Promise<T>,
    options?: EnqueueOptions
  ): Promise<T> {
    const prev = this.chains.get(partitionKey) ?? Promise.resolve();

    const next = prev.then(async () => {
      const release = options?.type
        ? await this.pool.acquire(options.type, options.actorId ?? 'system')
        : null;
      this.activeCount += 1;
      try {
        const result = await runWithOptionalTimeout(job, options?.timeoutMs);
        this.completedCount += 1;
        return result;
      } catch (err) {
        this.failedCount += 1;
        throw err;
      } finally {
        this.activeCount -= 1;
        if (release) release();
      }
    });

    // 安全清理链：先吞掉异常分支防止触发 Node.js UnhandledPromiseRejection，再清理 Map 键
    const cleanup: Promise<void> = next
      .then(
        () => undefined,
        () => undefined
      )
      .finally(() => {
        if (this.chains.get(partitionKey) === cleanup) {
          this.chains.delete(partitionKey);
        }
      });

    this.chains.set(partitionKey, cleanup);
    return next;
  }

  /**
   * 循环等待直到队列彻底排空（防止 drain 期间新增的任务被漏掉）。
   */
  async drain(): Promise<void> {
    while (this.chains.size > 0) {
      const snapshot = [...this.chains.values()];
      await Promise.allSettled(snapshot);
    }
  }

  getStats(): QueueStats {
    return {
      activeCount: this.activeCount,
      queuedKeys: this.chains.size,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
      byType: this.pool.getStatsByType(),
      totalWaiting: this.pool.getTotalWaiting(),
    };
  }
}

export * from './persistent-queue.js';
