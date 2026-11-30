import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { AppError } from '@ai-reimbursement/shared';

export interface BatchUploadLimits {
  maxFiles: number;
  maxTotalBytes: number;
}

/**
 * 校验单批次上传的总文件数与总字节数，防大批量上传耗尽内存与磁盘。
 */
export function assertBatchUploadLimits(
  files: ReadonlyArray<{ sizeBytes: number }>,
  limits: BatchUploadLimits
): void {
  if (files.length > limits.maxFiles) {
    throw new AppError(
      'VALIDATION_ERROR',
      `单批次上传文件数 ${files.length} 超过上限（最多 ${limits.maxFiles} 个）`
    );
  }
  const totalBytes = files.reduce((acc, f) => acc + Math.max(0, f.sizeBytes), 0);
  if (totalBytes > limits.maxTotalBytes) {
    throw new AppError(
      'VALIDATION_ERROR',
      `单批次上传总大小 ${(totalBytes / (1024 * 1024)).toFixed(2)} MB 超过上限（最多 ${(limits.maxTotalBytes / (1024 * 1024)).toFixed(0)} MB）`
    );
  }
}

export interface StorageCleanupOptions {
  rootDir: string;
  /** 受保护的存储键集合（包含全部已推送任务、活跃任务及票池引用的原件，严禁删除） */
  protectedStorageKeys: ReadonlySet<string>;
  /** 仅清理早于该毫秒数的未引用临时/失败文件（默认 24 小时） */
  minAgeMs?: number;
  /** 为 true 时仅演练统计，不物理删除 */
  dryRun?: boolean;
  nowMs?: number;
}

export interface StorageCleanupReport {
  scanned: number;
  protectedSkipped: number;
  tooRecentSkipped: number;
  removedKeys: string[];
  freedBytes: number;
  dryRun: boolean;
}

/**
 * 安全清理未被引用的失败上传/临时派生文件：
 * - 严格按 protectedStorageKeys 跳过一切已推送任务留存原件与在用附件；
 * - 仅清理超过保留保护窗口（默认 24 小时）的孤立文件；
 * - 支持 dryRun 演练模式。
 */
export function cleanupOrphanStorageFiles(
  options: StorageCleanupOptions
): StorageCleanupReport {
  const root = resolve(options.rootDir);
  const minAgeMs = options.minAgeMs ?? 24 * 60 * 60 * 1000;
  const nowMs = options.nowMs ?? Date.now();
  const dryRun = Boolean(options.dryRun);

  let scanned = 0;
  let protectedSkipped = 0;
  let tooRecentSkipped = 0;
  const removedKeys: string[] = [];
  let freedBytes = 0;

  for (const bucket of ['originals', 'derived'] as const) {
    const dirPath = resolve(root, bucket);
    if (!existsSync(dirPath)) continue;
    const entries = readdirSync(dirPath);
    for (const fileName of entries) {
      const storageKey = `${bucket}/${fileName}`;
      const absPath = resolve(dirPath, fileName);
      let st;
      try {
        st = statSync(absPath);
      } catch {
        continue;
      }
      if (!st.isFile()) continue;

      scanned += 1;
      if (options.protectedStorageKeys.has(storageKey)) {
        protectedSkipped += 1;
        continue;
      }
      if (nowMs - st.mtimeMs < minAgeMs) {
        tooRecentSkipped += 1;
        continue;
      }

      if (!dryRun) {
        try {
          unlinkSync(absPath);
        } catch {
          continue;
        }
      }
      removedKeys.push(storageKey);
      freedBytes += st.size;
    }
  }

  return {
    scanned,
    protectedSkipped,
    tooRecentSkipped,
    removedKeys,
    freedBytes,
    dryRun,
  };
}
