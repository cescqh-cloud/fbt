import { mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import {
  deriveSessionSecret,
  generateSessionId,
  signSessionToken,
} from '../apps/api-server/src/auth.js';
import { extractInvoiceFilesFromZip } from '../apps/api-server/src/invoice-pool/archive.js';
import {
  INITIAL_SQLITE_SQL,
  INVOICE_POOL_SQL,
  LEARNING_GOVERNANCE_SQL,
  ORCHESTRATION_RUNS_SQL,
  SECURITY_RBAC_AUDIT_SQL,
  SqliteReimbursementRepository,
} from '@ai-reimbursement/database';
import {
  assertBatchUploadLimits,
  cleanupOrphanStorageFiles,
  LocalFileStorage,
} from '@ai-reimbursement/storage';
import {
  computeBackoffWithJitter,
  LocalTaskQueue,
  PersistentJobQueue,
} from '@ai-reimbursement/task-queue';
import { DEFAULT_TENANT_ID, type Role } from '@ai-reimbursement/shared';
import {
  backupSqliteDatabase,
  verifyBackupRestoreDrill,
} from '../scripts/backup-and-restore-sqlite.mjs';

const dirs: string[] = [];
const runtimes: AppRuntime[] = [];
const TEST_SESSION_SECRET = 'm154-stability-queue-secret-key-2026!';

function makeDir(prefix = 'ai-reimb-m154-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function issueDingTalkCookie(employeeId: string): string {
  const token = signSessionToken(
    {
      sessionId: generateSessionId(),
      authType: 'dingtalk',
      employeeId,
      dingtalkUserId: `dt-${employeeId}`,
      displayName: employeeId,
      isAdmin: false,
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
    deriveSessionSecret([TEST_SESSION_SECRET])
  );
  return `ai_reimb_session=${token}`;
}

function grantRole(rt: AppRuntime, employeeId: string, role: Role) {
  const now = new Date().toISOString();
  rt.repo.upsertRoleGrant({
    id: `RG-${employeeId}-${role}`,
    tenantId: DEFAULT_TENANT_ID,
    environment: rt.config.appEnv,
    subjectType: 'employee',
    subjectId: employeeId,
    role,
    scope: { legalEntityIds: [], departmentIds: [], allEntities: true },
    grantedBy: 'test-bootstrap',
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  });
}

function seedSandboxUsers(rt: AppRuntime) {
  rt.repo.upsertOrganizations([
    {
      id: 'ORG-SB-HQ',
      tenantId: DEFAULT_TENANT_ID,
      environment: 'sandbox',
      organizationId: 'ORG-HQ',
      organizationName: '集团总部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      taxNumber: '91310000MA1TEST001',
      isMock: false,
    },
  ]);
  rt.repo.upsertEmployees('sandbox', [
    {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-A',
      name: '员工甲',
      organizationId: 'ORG-HQ',
      departmentId: 'DEPT-TECH',
      departmentName: '技术部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      allowedCategoryIds: ['*'],
      fenbeitongEmployeeId: 'FBT-A',
      dingtalkUserId: 'dt-EMP-A',
    },
    {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-B',
      name: '员工乙',
      organizationId: 'ORG-HQ',
      departmentId: 'DEPT-SALES',
      departmentName: '销售部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      allowedCategoryIds: ['*'],
      fenbeitongEmployeeId: 'FBT-B',
      dingtalkUserId: 'dt-EMP-B',
    },
    {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-ADMIN',
      name: '系统管理员',
      organizationId: 'ORG-HQ',
      departmentId: 'DEPT-IT',
      departmentName: '信息部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      allowedCategoryIds: ['*'],
      fenbeitongEmployeeId: 'FBT-ADMIN',
      dingtalkUserId: 'dt-EMP-ADMIN',
    },
  ]);
}

/** 构造最小合法无压缩（method=0）标准 ZIP Buffer，便于单元测试嵌套 ZIP 防护 */
function buildStoredZip(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(0, 8); // store
    lfh.writeUInt32LE(entry.data.length, 18);
    lfh.writeUInt32LE(entry.data.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);

    localParts.push(lfh, nameBuf, entry.data);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt32LE(entry.data.length, 20);
    cdh.writeUInt32LE(entry.data.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);

    offset += lfh.length + nameBuf.length + entry.data.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.app.close();
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.5.4 工程稳定性、持久化队列、资源治理与恢复演练测试 (Q01 - Q06)', () => {
  it('Q01: LocalTaskQueue 修复 Promise 清理链未处理拒绝与 drain 漏等新任务，且全局分类信号量与单人上限生效', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      const q = new LocalTaskQueue({
        OCR: 2,
        AI: 2,
        maxJobsPerEmployee: 3,
        maxQueueLength: 10,
      });

      // 1. 验证失败作业不会产生 UnhandledPromiseRejection，且后续同分区任务正常执行
      await expect(
        q.enqueue('p1', async () => {
          throw new Error('simulated failure');
        })
      ).rejects.toThrow('simulated failure');

      const afterFail = await q.enqueue('p1', async () => 'recovered-ok');
      expect(afterFail).toBe('recovered-ok');

      // 2. 验证 drain() 在等待期间动态新增的任务也会被完整等待排空
      let secondFinished = false;
      const first = q.enqueue('p-drain', async () => {
        await new Promise((r) => setTimeout(r, 20));
        void q.enqueue('p-drain-nested', async () => {
          await new Promise((r) => setTimeout(r, 30));
          secondFinished = true;
        });
      });
      await q.drain();
      await first;
      expect(secondFinished).toBe(true);

      // 3. 验证全局资源信号量（OCR 并发上限 = 2，6 个并发任务峰值并发严格 <= 2）
      let running = 0;
      let peak = 0;
      await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          q.enqueue(
            `ocr-${i}`,
            async () => {
              running += 1;
              peak = Math.max(peak, running);
              await new Promise((r) => setTimeout(r, 20));
              running -= 1;
            },
            { type: 'OCR', actorId: `emp-${i}` }
          )
        )
      );
      expect(peak).toBeLessThanOrEqual(2);

      // 4. 验证每员工并发/排队上限（maxJobsPerEmployee=3，第 4 个立即抛 RATE_LIMITED）
      let released = false;
      const blockers: Array<() => void> = [];
      const holdPromises = Array.from({ length: 3 }, (_, i) =>
        q.enqueue(
          `emp-limit-${i}`,
          () =>
            released
              ? Promise.resolve()
              : new Promise<void>((res) => blockers.push(res)),
          { type: 'AI', actorId: 'EMP-FLOOD' }
        )
      );
      await new Promise((r) => setTimeout(r, 10));
      await expect(
        q.enqueue('emp-limit-overflow', async () => 'no', {
          type: 'AI',
          actorId: 'EMP-FLOOD',
        })
      ).rejects.toThrow(/上限/);

      released = true;
      while (blockers.length > 0) {
        blockers.pop()!();
      }
      await Promise.all(holdPromises);
      await q.drain();

      await new Promise((r) => setTimeout(r, 20));
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('Q02: PersistentJobQueue 原子领取防双消费、dedupeKey 幂等去重、读操作退避重试', async () => {
    const dir = makeDir();
    const repo = new SqliteReimbursementRepository(join(dir, 'q02.db'));
    try {
      repo.migrate();
      const local = new LocalTaskQueue();
      const pq = new PersistentJobQueue(repo, local, {
        environment: 'mock',
        baseRetryDelayMs: 10,
        maxRetryDelayMs: 50,
      });

      // 1. dedupeKey 幂等去重
      const sub1 = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'mock',
        actorId: 'EMP-1',
        taskId: 'TSK-1',
        type: 'FBT_READ',
        dedupeKey: 'READ:TSK-1:V1',
        maxAttempts: 2,
      });
      const sub2 = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'mock',
        actorId: 'EMP-1',
        taskId: 'TSK-1',
        type: 'FBT_READ',
        dedupeKey: 'READ:TSK-1:V1',
        maxAttempts: 2,
      });
      expect(sub1.deduplicated).toBe(false);
      expect(sub2.deduplicated).toBe(true);
      expect(sub2.job.id).toBe(sub1.job.id);

      // 2. 双 worker 竞争原子领取：仅 1 个拿到作业，另 1 个为 null（0 重复消费）
      const claimA = repo.claimNextAsyncJob({
        environment: 'mock',
        types: ['FBT_READ'],
        workerId: 'worker-A',
        leaseMs: 10_000,
      });
      const claimB = repo.claimNextAsyncJob({
        environment: 'mock',
        types: ['FBT_READ'],
        workerId: 'worker-B',
        leaseMs: 10_000,
      });
      expect(claimA?.id).toBe(sub1.job.id);
      expect(claimB).toBeNull();

      // 3. 退避加 jitter 计算与读任务失败自动 retry_wait -> 重试成功
      const d1 = computeBackoffWithJitter(1, 100, 1000, () => 0.5);
      const d2 = computeBackoffWithJitter(2, 100, 1000, () => 0.5);
      expect(d1).toBeGreaterThanOrEqual(100);
      expect(d2).toBeGreaterThan(d1);

      const subRetry = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'mock',
        actorId: 'EMP-1',
        type: 'OCR',
        maxAttempts: 2,
      });
      let attempts = 0;
      const r1 = await pq.claimAndRunOne(['OCR'], async () => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary OCR timeout');
        return { parsed: true };
      });
      expect(r1?.job.state).toBe('retry_wait');

      // 等待短退避后第 2 次领取并成功
      await new Promise((r) => setTimeout(r, 40));
      const r2 = await pq.claimAndRunOne(['OCR'], async () => {
        attempts += 1;
        return { parsed: true };
      });
      expect(r2?.job.id).toBe(subRetry.job.id);
      expect(r2?.job.state).toBe('succeeded');
      expect(attempts).toBe(2);
    } finally {
      repo.close();
    }
  });

  it('Q03: 启动恢复过期 lease——普通任务安全重试，FBT_WRITE 外部写入严禁盲重试并转为 reconcile_required', async () => {
    const dir = makeDir();
    const repo = new SqliteReimbursementRepository(join(dir, 'q03.db'));
    try {
      repo.migrate();
      const local = new LocalTaskQueue();
      const pq = new PersistentJobQueue(repo, local, { environment: 'sandbox' });

      const ocrJob = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'sandbox',
        actorId: 'EMP-A',
        taskId: 'TSK-OCR',
        type: 'OCR',
        maxAttempts: 3,
      }).job;
      const writeJob = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'sandbox',
        actorId: 'EMP-A',
        taskId: 'TSK-WRITE',
        type: 'FBT_WRITE',
      }).job;

      // 模拟旧进程领取后崩溃导致租约过期（先按当前时间合法领取，再以未来时间触发租约回收）
      const claimedOcr = repo.claimNextAsyncJob({
        environment: 'sandbox',
        types: ['OCR'],
        workerId: 'crashed-worker',
        leaseMs: 1000,
      });
      const claimedWrite = repo.claimNextAsyncJob({
        environment: 'sandbox',
        types: ['FBT_WRITE'],
        workerId: 'crashed-worker',
        leaseMs: 1000,
      });
      expect(claimedOcr?.id).toBe(ocrJob.id);
      expect(claimedWrite?.id).toBe(writeJob.id);

      const futureIso = new Date(Date.now() + 60_000).toISOString();
      const recovery = pq.recoverOnStartup(futureIso);
      expect(recovery.recoveredToRetry.map((j) => j.id)).toContain(ocrJob.id);
      expect(recovery.markedReconcileRequired.map((j) => j.id)).toContain(writeJob.id);
      expect(repo.getAsyncJob(writeJob.id)?.state).toBe('reconcile_required');

      // 在线执行 FBT_WRITE 遭遇网络超时 -> 也必须转 reconcile_required 而非 retry_wait
      const writeJob2 = pq.submit({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'sandbox',
        actorId: 'EMP-A',
        taskId: 'TSK-WRITE-2',
        type: 'FBT_WRITE',
      }).job;
      const res = await pq.claimAndRunOne(['FBT_WRITE'], async () => {
        throw new Error('upstream gateway timeout 504');
      });
      expect(res?.job.id).toBe(writeJob2.id);
      expect(res?.job.state).toBe('reconcile_required');
    } finally {
      repo.close();
    }
  });

  it('Q04: 持久化队列 API 强认证与跨员工隔离、/api/queue/stats RBAC 与 PERSISTENT_QUEUE 功能开关', async () => {
    const dir = makeDir();
    const rt = await createApp(
      {
        appEnv: 'sandbox',
        sessionSecret: TEST_SESSION_SECRET,
        databaseUrl: `file:${join(dir, 'q04.db')}`,
        fileStoragePath: join(dir, 'files'),
        persistentQueue: true,
      },
      { enableLogger: false }
    );
    runtimes.push(rt);
    seedSandboxUsers(rt);
    grantRole(rt, 'EMP-ADMIN', 'SYSTEM_ADMIN');

    const cookieA = issueDingTalkCookie('EMP-A');
    const cookieB = issueDingTalkCookie('EMP-B');
    const cookieAdmin = issueDingTalkCookie('EMP-ADMIN');

    // 1. 员工 A 创建任务并执行分析 -> 自动记录一条 AI 异步作业
    const createRes = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: cookieA },
      payload: { purpose: '市内打车' },
    });
    expect(createRes.statusCode).toBe(201);
    const taskId = createRes.json().task.id as string;

    const runRes = await rt.app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/analysis-runs`,
      headers: { cookie: cookieA },
      payload: {},
    });
    expect(runRes.statusCode).toBe(202);
    const jobId = runRes.json().jobId as string;
    expect(jobId).toBeTruthy();

    // 2. 员工 A 可查询本人任务作业与作业详情
    const selfTaskJobs = await rt.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/jobs`,
      headers: { cookie: cookieA },
    });
    expect(selfTaskJobs.statusCode).toBe(200);
    expect(selfTaskJobs.json().jobs.some((j: { id: string }) => j.id === jobId)).toBe(true);

    // 3. 员工 B 访问员工 A 的作业/任务作业均严格返回 403；普通员工查 /api/queue/stats 返回 403
    expect(
      (
        await rt.app.inject({
          method: 'GET',
          url: `/api/jobs/${jobId}`,
          headers: { cookie: cookieB },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await rt.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}/jobs`,
          headers: { cookie: cookieB },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await rt.app.inject({
          method: 'GET',
          url: '/api/queue/stats',
          headers: { cookie: cookieA },
        })
      ).statusCode
    ).toBe(403);

    // 4. SYSTEM_ADMIN 查询 /api/queue/stats 返回 200 与全局资源信号量状态
    const statsRes = await rt.app.inject({
      method: 'GET',
      url: '/api/queue/stats',
      headers: { cookie: cookieAdmin },
    });
    expect(statsRes.statusCode).toBe(200);
    expect(statsRes.json().persistentQueueEnabled).toBe(true);
    expect(statsRes.json().localQueue.byType.OCR.limit).toBe(4);
    expect(statsRes.json().localQueue.byType.FBT_WRITE.limit).toBe(2);

    // 5. 验证 /api/settings 返回全部 4 个功能开关
    const settingsRes = await rt.app.inject({
      method: 'GET',
      url: '/api/settings',
      headers: { cookie: cookieA },
    });
    expect(settingsRes.statusCode).toBe(200);
    expect(settingsRes.json().featureFlags).toMatchObject({
      simpleWorkbench: true,
      unifiedAnalysis: true,
      memoryLearning: true,
      persistentQueue: true,
    });
  });

  it('Q05: 文件与归档资源治理——禁止嵌套 ZIP 展开、批次上限校验与孤立清理保护已推送原件', () => {
    const dir = makeDir();

    // 1. 嵌套 ZIP 防护
    const innerZip = buildStoredZip([
      { name: 'inner.pdf', data: Buffer.from('%PDF-1.4\n%%EOF') },
    ]);
    const outerZip = buildStoredZip([
      { name: 'nested.zip', data: innerZip },
      { name: 'normal.pdf', data: Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Page >>\nendobj\n%%EOF') },
    ]);
    const extracted = extractInvoiceFilesFromZip(outerZip, {
      maxEntries: 10,
      maxFileBytes: 1024 * 1024,
      maxTotalBytes: 5 * 1024 * 1024,
    });
    expect(extracted.nestedArchiveSkipped).toBe(1);
    expect(extracted.files.map((f) => f.originalName)).toEqual(['normal.pdf']);

    // 2. 批次上传总字节与总数量限制
    expect(() =>
      assertBatchUploadLimits(
        [{ sizeBytes: 6 * 1024 * 1024 }, { sizeBytes: 6 * 1024 * 1024 }],
        { maxFiles: 10, maxTotalBytes: 10 * 1024 * 1024 }
      )
    ).toThrow(/总大小/);
    expect(() =>
      assertBatchUploadLimits(
        [{ sizeBytes: 10 }, { sizeBytes: 10 }, { sizeBytes: 10 }],
        { maxFiles: 2, maxTotalBytes: 10 * 1024 * 1024 }
      )
    ).toThrow(/文件数/);

    // 3. 安全清理孤立文件：严格保护已推送任务原件，只清理超期孤立文件
    const storage = new LocalFileStorage(join(dir, 'files'));
    const pushedKey = storage.saveOriginal(Buffer.from('pushed-invoice-pdf'), '.pdf');
    const orphanOldKey = storage.saveOriginal(Buffer.from('failed-orphan-upload'), '.pdf');
    const orphanFreshKey = storage.saveDerived(Buffer.from('recent-temp'), '.png');

    // 将前两个文件的 mtime 设为 48 小时前
    const oldDate = new Date(Date.now() - 48 * 3600 * 1000);
    utimesSync(join(dir, 'files', pushedKey), oldDate, oldDate);
    utimesSync(join(dir, 'files', orphanOldKey), oldDate, oldDate);

    const report = cleanupOrphanStorageFiles({
      rootDir: join(dir, 'files'),
      protectedStorageKeys: new Set([pushedKey]),
      minAgeMs: 24 * 3600 * 1000,
    });

    expect(report.protectedSkipped).toBe(1);
    expect(report.tooRecentSkipped).toBe(1);
    expect(report.removedKeys).toEqual([orphanOldKey]);
    expect(storage.exists(pushedKey)).toBe(true); // 已推送原件完好保留！
    expect(storage.exists(orphanFreshKey)).toBe(true);
    expect(storage.exists(orphanOldKey)).toBe(false);
  });

  it('Q06: 数据库 006 增量迁移对旧库（001–005）幂等无损升级，且 SQLite 备份与恢复演练 100% 校验通过', async () => {
    const dir = makeDir();
    const dbPath = join(dir, 'legacy-005.db');

    // 1. 构造 001-005 旧库并写入存量数据
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec(INITIAL_SQLITE_SQL);
      rawDb.exec(INVOICE_POOL_SQL);
      rawDb.exec(SECURITY_RBAC_AUDIT_SQL);
      rawDb.exec(ORCHESTRATION_RUNS_SQL);
      rawDb.exec(LEARNING_GOVERNANCE_SQL);
      const now = '2026-11-30T00:00:00.000Z';
      rawDb
        .prepare(
          `INSERT INTO reimbursement_task (
            id, tenant_id, employee_id, organization_id, legal_entity_id, environment,
            status, approval_status, revision, external_reimbursement_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'TSK-KEEP-1',
          DEFAULT_TENANT_ID,
          'EMP-KEEP',
          'ORG-HQ',
          'LE-HQ',
          'production',
          'SUBMITTED',
          'PENDING',
          2,
          'FBT-EXP-999',
          now,
          now
        );
      rawDb
        .prepare(
          `INSERT INTO reimbursement_draft (
            id, task_id, revision, tenant_id, employee_id, organization_id,
            legal_entity_id, environment, purpose, total_amount, currency,
            schema_version, policy_version, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'DRF-KEEP-1',
          'TSK-KEEP-1',
          2,
          DEFAULT_TENANT_ID,
          'EMP-KEEP',
          'ORG-HQ',
          'LE-HQ',
          'production',
          '存量已推送出差费',
          '1288.50',
          'CNY',
          '1.0',
          'GROUP-VOUCHER-2026.1',
          now
        );
    } finally {
      rawDb.close();
    }

    // 2. 连续两次 migrate() 升级至 006 验证幂等且存量完好
    const repo1 = new SqliteReimbursementRepository(dbPath);
    try {
      repo1.migrate();
      repo1.migrate();
      expect(repo1.getTask('TSK-KEEP-1')?.externalReimbursementId).toBe('FBT-EXP-999');
      expect(repo1.getDraftByTaskId('TSK-KEEP-1')?.totalAmount).toBe('1288.50');
    } finally {
      repo1.close();
    }

    // 3. 执行真实 SQLite 一致性热备（VACUUM INTO）与恢复演练比对
    const backupPath = join(dir, 'backups', 'prod.backup.db');
    const drillPath = join(dir, 'backups', 'prod.drill.db');
    const backupInfo = backupSqliteDatabase(dbPath, backupPath);
    expect(backupInfo.sha256).toMatch(/^[0-9a-f]{64}$/);

    const drill = verifyBackupRestoreDrill(dbPath, backupPath, drillPath);
    expect(drill.ok).toBe(true);
    expect(drill.mismatches).toEqual([]);
    expect(drill.restoredStats.integrityCheck).toBe('ok');
    expect(drill.restoredStats.taskCount).toBe(1);
    expect(drill.restoredStats.externalPushedTaskCount).toBe(1);
    expect(drill.restoredStats.draftTotalAmount).toBe(1288.5);
  });
});
