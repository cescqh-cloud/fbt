export interface QueueStats {
  activeCount: number;
  queuedKeys: number;
  completedCount: number;
  failedCount: number;
}

export interface TaskQueue {
  /**
   * 按 partitionKey（如 taskId）串行执行作业，避免同一任务并发写入。
   */
  enqueue<T>(partitionKey: string, job: () => Promise<T>): Promise<T>;
  drain(): Promise<void>;
  getStats(): QueueStats;
}

export class LocalTaskQueue implements TaskQueue {
  private readonly chains = new Map<string, Promise<unknown>>();
  private activeCount = 0;
  private completedCount = 0;
  private failedCount = 0;

  enqueue<T>(partitionKey: string, job: () => Promise<T>): Promise<T> {
    const prev = this.chains.get(partitionKey) ?? Promise.resolve();
    const next = prev
      .catch(() => undefined)
      .then(async () => {
        this.activeCount += 1;
        try {
          const result = await job();
          this.completedCount += 1;
          return result;
        } catch (err) {
          this.failedCount += 1;
          throw err;
        } finally {
          this.activeCount -= 1;
        }
      });

    const cleanup = next.finally(() => {
      if (this.chains.get(partitionKey) === cleanup) {
        this.chains.delete(partitionKey);
      }
    });
    this.chains.set(partitionKey, cleanup);

    return next;
  }

  async drain(): Promise<void> {
    await Promise.allSettled([...this.chains.values()]);
  }

  getStats(): QueueStats {
    return {
      activeCount: this.activeCount,
      queuedKeys: this.chains.size,
      completedCount: this.completedCount,
      failedCount: this.failedCount,
    };
  }
}
