#!/usr/bin/env node
/**
 * M1.5.4 隔离 Mock 压测脚本（10 / 30 / 100 模拟活跃员工混合负载）：
 * - 仅运行于本地临时 SQLite + Mock 适配器，绝不调用真实分贝通或外部模型；
 * - 混合场景：任务列表只读查询 + 任务创建 + 样例导入 + 统一确定性分析；
 * - 输出真实实测 p50 / p95 / max 延迟、失败率、堆内存占用与队列统计。
 *
 * 运行前请先执行 `pnpm build`，然后执行：
 *   node scripts/benchmark-m1.5.4.mjs
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { DEFAULT_TENANT_ID } from '../packages/shared/dist/index.js';
import { createApp } from '../apps/api-server/dist/app.js';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[Math.max(0, idx)].toFixed(2));
}

async function runConcurrencyLevel(userCount) {
  const dir = mkdtempSync(join(tmpdir(), `fbt-bench-${userCount}-`));
  const rt = await createApp(
    {
      appEnv: 'mock',
      databaseUrl: `file:${join(dir, 'bench.db')}`,
      fileStoragePath: join(dir, 'files'),
      llmProvider: 'disabled',
      queueMaxLength: 500,
      queueMaxJobsPerEmployee: 20,
      writeRateLimitMaxPerMinute: 10_000,
    },
    { enableLogger: false }
  );

  // 为压测写入 userCount 个隔离模拟员工
  const mockEmps = Array.from({ length: userCount }, (_, i) => ({
    tenantId: DEFAULT_TENANT_ID,
    employeeId: `BENCH-EMP-${String(i + 1).padStart(3, '0')}`,
    name: `压测员工${i + 1}`,
    organizationId: 'ORG-HQ',
    departmentId: `DEPT-${(i % 5) + 1}`,
    departmentName: `部门${(i % 5) + 1}`,
    legalEntityId: 'LE-GROUP-HQ',
    legalEntityName: '星辰科技集团有限公司（MOCK）',
    allowedCategoryIds: ['*'],
    fenbeitongEmployeeId: `FBT-BENCH-${i + 1}`,
  }));
  rt.repo.upsertEmployees('mock', mockEmps);

  const readLatencies = [];
  const acceptLatencies = [];
  let failures = 0;
  let sqliteBusyErrors = 0;

  const startedAt = performance.now();
  await Promise.all(
    mockEmps.map(async (emp) => {
      const headers = { 'x-mock-employee-id': emp.employeeId };
      try {
        // 1. 只读查询：GET /api/tasks
        const rStart = performance.now();
        const listRes = await rt.app.inject({ method: 'GET', url: '/api/tasks', headers });
        readLatencies.push(performance.now() - rStart);
        if (listRes.statusCode !== 200) failures += 1;

        // 2. 创建任务（受理延迟）
        const cStart = performance.now();
        const createRes = await rt.app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers,
          payload: { purpose: '市内打车拜访客户' },
        });
        acceptLatencies.push(performance.now() - cStart);
        if (createRes.statusCode !== 201) {
          failures += 1;
          return;
        }
        const taskId = createRes.json().task.id;

        // 3. 挂载样例并触发统一分析
        const sampleRes = await rt.app.inject({
          method: 'POST',
          url: `/api/tasks/${taskId}/mock-samples/SAMPLE_CITY_TAXI`,
          headers,
        });
        if (sampleRes.statusCode !== 200 && sampleRes.statusCode !== 201) {
          failures += 1;
          return;
        }

        const anaRes = await rt.app.inject({
          method: 'POST',
          url: `/api/tasks/${taskId}/analysis-runs`,
          headers,
          payload: {},
        });
        if (anaRes.statusCode !== 202) {
          failures += 1;
        }

        // 4. 查询任务作业与统一预审（只读）
        const r2Start = performance.now();
        const revRes = await rt.app.inject({
          method: 'GET',
          url: `/api/tasks/${taskId}/review`,
          headers,
        });
        readLatencies.push(performance.now() - r2Start);
        if (revRes.statusCode !== 200) failures += 1;
      } catch (err) {
        failures += 1;
        if (String(err).includes('SQLITE_BUSY') || String(err).includes('locked')) {
          sqliteBusyErrors += 1;
        }
      }
    })
  );

  const wallMs = Number((performance.now() - startedAt).toFixed(1));
  const memMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(1));
  const queueStats = rt.queue.getStats();

  await rt.app.close();
  rmSync(dir, { recursive: true, force: true });

  readLatencies.sort((a, b) => a - b);
  acceptLatencies.sort((a, b) => a - b);

  return {
    activeUsers: userCount,
    totalOperations: userCount * 5,
    wallMs,
    failures,
    failureRate: Number((failures / (userCount * 5)).toFixed(4)),
    sqliteBusyErrors,
    readApiMs: {
      p50: percentile(readLatencies, 50),
      p95: percentile(readLatencies, 95),
      max: percentile(readLatencies, 100),
    },
    taskAcceptMs: {
      p50: percentile(acceptLatencies, 50),
      p95: percentile(acceptLatencies, 95),
      max: percentile(acceptLatencies, 100),
    },
    rssMb: memMb,
    queueCompleted: queueStats.completedCount,
    queueFailed: queueStats.failedCount,
  };
}

const results = [];
for (const level of [10, 30, 100]) {
  results.push(await runConcurrencyLevel(level));
}

console.log(
  JSON.stringify(
    {
      scope: 'MOCK_ISOLATED_LOCAL_SQLITE (不含真实分贝通与外部大模型耗时)',
      generatedAt: new Date().toISOString(),
      results,
    },
    null,
    2
  )
);
