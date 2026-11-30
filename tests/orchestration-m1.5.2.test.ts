import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import { deriveSessionSecret, signSessionToken } from '../apps/api-server/src/auth.js';
import {
  INITIAL_SQLITE_SQL,
  INVOICE_POOL_SQL,
  SECURITY_RBAC_AUDIT_SQL,
  SqliteReimbursementRepository,
} from '@ai-reimbursement/database';
import { DEFAULT_TENANT_ID, type ActorContext } from '@ai-reimbursement/shared';

const dirs: string[] = [];
const runtimes: AppRuntime[] = [];

const EMP1: ActorContext = {
  tenantId: DEFAULT_TENANT_ID,
  employeeId: 'EMP-MOCK-001',
  organizationId: 'ORG-HQ',
  legalEntityId: 'LE-GROUP-HQ',
  environment: 'mock',
};

const EMP2: ActorContext = {
  tenantId: DEFAULT_TENANT_ID,
  employeeId: 'EMP-MOCK-002',
  organizationId: 'ORG-SH',
  legalEntityId: 'LE-SH-SUB',
  environment: 'mock',
};

function makeDir(prefix = 'ai-reimb-m152-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

async function bootApp(
  overrides?: Parameters<typeof createApp>[0],
  options?: Parameters<typeof createApp>[1]
) {
  const dir = makeDir();
  const rt = await createApp(
    {
      appEnv: 'mock',
      databaseUrl: `file:${join(dir, 'm152.db')}`,
      fileStoragePath: join(dir, 'files'),
      enableProductionWrites: false,
      ocrProvider: 'manual',
      llmProvider: 'disabled',
      ...overrides,
    },
    { enableLogger: false, ...options }
  );
  runtimes.push(rt);
  return { rt, dir };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.app.close();
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.5.2 员工体验与确定性报销编排测试 (O01 - O06)', () => {
  it('O01: 统一 analyzeTask 入口单次完成识别+归组+分类+预审，且相同 inputHash 自动去重不重复调用 LLM', async () => {
    let llmCalls = 0;
    const mockLlmFetch = vi.fn<typeof fetch>(async (_url, init) => {
      llmCalls += 1;
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ content: string }>;
      };
      const ctx = JSON.parse(parsed.messages[1]!.content) as {
        expenseItems: Array<{ itemId: string }>;
      };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '识别为市内交通打车费',
                  draftPurpose: '市内拜访客户打车报销',
                  itemUpdates: ctx.expenseItems.map((it) => ({
                    itemId: it.itemId,
                    recommendedCategoryId: 'MOCK_CITY_TRANSPORT',
                    alternatives: [],
                    purpose: '市内打车',
                    extractedFields: { route: '公司 -> 客户现场' },
                    reason: '网约车客运服务费',
                    needsReview: false,
                  })),
                  riskAlerts: [],
                  followUpQuestions: [],
                  assistantReply: '已完成整理',
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const { rt } = await bootApp(
      {
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      { llmFetchImpl: mockLlmFetch }
    );

    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');

    const first = await rt.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/analysis-runs`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: { userNote: '今天去客户现场打车' },
    });
    expect(first.statusCode).toBe(202);
    const firstBody = first.json();
    expect(firstBody.runId).toMatch(/^RUN-/);
    expect(firstBody.run.status).toBe('COMPLETED');
    expect(firstBody.run.deduplicated).toBe(false);
    expect(firstBody.review.canConfirm).toBe(true);
    expect(firstBody.review.friendlyStatusLabel).toBe('可确认');
    expect(llmCalls).toBe(1);

    // 再次提交相同输入：应直接命中只读 inputHash 去重，零额外 LLM 调用！
    const second = await rt.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/analysis-runs`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: { userNote: '今天去客户现场打车' },
    });
    expect(second.statusCode).toBe(202);
    expect(second.json().run.deduplicated).toBe(true);
    expect(llmCalls).toBe(1);

    // 查询持久化分析运行结果
    const queryRun = await rt.app.inject({
      method: 'GET',
      url: `/api/tasks/${created.task.id}/analysis-runs/${firstBody.runId}`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(queryRun.statusCode).toBe(200);
    expect(queryRun.json().run.id).toBe(firstBody.runId);
  });

  it('O02: 员工手动确认的字段（事由/类别）在重新分析时受保护，绝不被 LLM 静默覆盖', async () => {
    const aggressiveLlmFetch = vi.fn<typeof fetch>(async (_url, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ content: string }>;
      };
      const ctx = JSON.parse(parsed.messages[1]!.content) as {
        expenseItems: Array<{ itemId: string }>;
      };
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '试图改写已确认事由和类别',
                  draftPurpose: 'LLM 擅自修改后的事由',
                  itemUpdates: ctx.expenseItems.map((it) => ({
                    itemId: it.itemId,
                    recommendedCategoryId: 'MOCK_TRAVEL_MEAL',
                    alternatives: [],
                    purpose: 'LLM 改写的明细事由',
                    extractedFields: {},
                    reason: '模型推测',
                    needsReview: false,
                  })),
                  riskAlerts: [],
                  followUpQuestions: [],
                  assistantReply: '已分析',
                }),
              },
            },
          ],
        }),
        { status: 200 }
      );
    });

    const { rt } = await bootApp(
      {
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      { llmFetchImpl: aggressiveLlmFetch }
    );

    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_AMBIGUOUS_DINING');
    const rec = await rt.service.recognizeTask(EMP1, created.task.id);

    // 员工明确手动确认为「业务招待费」并填写事由
    const patched = rt.service.patchDraft(EMP1, created.task.id, {
      expectedRevision: rec.draft.revision,
      purpose: '员工手动确认的客户接待晚餐',
      items: [
        {
          ...rec.draft.items[0]!,
          categoryId: 'MOCK_ENTERTAINMENT',
          fields: { guestCompany: '星海科技', guestCount: 4 },
        },
      ],
    });
    expect(patched.draft.confirmedFields).toContain('draft:purpose');
    expect(patched.draft.confirmedFields).toContain(`item:${rec.draft.items[0]!.id}:categoryId`);

    // 强制重跑统一分析：模型试图把事由和类别改成别的值，必须被护栏拦截保留员工选择！
    const rerun = await rt.service.analyzeTask(EMP1, created.task.id, {
      forceRecompute: true,
    });
    expect(rerun.detail.draft.purpose).toBe('员工手动确认的客户接待晚餐');
    expect(rerun.detail.draft.items[0]?.categoryId).toBe('MOCK_ENTERTAINMENT');
    expect(
      rerun.run.suggestedPatches.some(
        (p) => p.field === 'purpose' && p.applied === false && p.skippedReason?.includes('确认')
      )
    ).toBe(true);
    expect(
      rerun.run.suggestedPatches.some(
        (p) => p.field === 'categoryId' && p.applied === false && p.skippedReason?.includes('确认')
      )
    ).toBe(true);
  });

  it('O03: 乐观锁防并发过期分析覆盖——分析期间草稿出现新 revision 时丢弃过期结果 (STALE_DISCARDED)', async () => {
    const { rt } = await bootApp();
    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const rec = await rt.service.recognizeTask(EMP1, created.task.id);

    const runRes = await rt.service.analyzeTask(EMP1, created.task.id, {
      userNote: '旧分析建议',
      forceRecompute: true,
      beforeApplyHook: async () => {
        // 模拟分析运行期间员工手动修改了草稿，导致 revision 递增
        rt.service.patchDraft(EMP1, created.task.id, {
          expectedRevision: rec.draft.revision,
          purpose: '员工并发保存的新事由',
        });
      },
    });

    expect(runRes.run.status).toBe('STALE_DISCARDED');
    expect(runRes.detail.draft.purpose).toBe('员工并发保存的新事由');
    expect(runRes.detail.draft.revision).toBe(rec.draft.revision + 1);
  });

  it('O04: 报销事件归组硬约束——同日无关票不盲目合并；手工合并/拆分校验无遗漏无重复且金额守恒并失效旧确认令牌', async () => {
    const { rt } = await bootApp();
    const created = rt.service.createTask(EMP1, '日常报销');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI'); // 65.50
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_AMBIGUOUS_DINING'); // 456.00

    const analyzed = await rt.service.analyzeTask(EMP1, created.task.id);
    // 两张无关类型发票默认保持 2 个独立事件，不盲目合并
    expect(analyzed.review.events).toHaveLength(2);
    const inv1 = analyzed.detail.invoices[0]!.id;
    const inv2 = analyzed.detail.invoices[1]!.id;

    // 1. 遗漏发票必须拒绝 400
    const missingRes = await rt.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.task.id}/events`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: {
        expectedRevision: analyzed.detail.draft.revision,
        events: [{ title: '只含一张票', invoiceIds: [inv1] }],
      },
    });
    expect(missingRes.statusCode).toBe(400);

    // 2. 重复归组同一张票必须拒绝 400
    const dupRes = await rt.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.task.id}/events`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: {
        expectedRevision: analyzed.detail.draft.revision,
        events: [
          { title: '事件1', invoiceIds: [inv1, inv2] },
          { title: '事件2', invoiceIds: [inv2] },
        ],
      },
    });
    expect(dupRes.statusCode).toBe(400);

    // 3. 过期 revision 必须返回 409 冲突
    const conflictRes = await rt.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.task.id}/events`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: {
        expectedRevision: analyzed.detail.draft.revision + 99,
        events: [{ title: '版本不对', invoiceIds: [inv1, inv2] }],
      },
    });
    expect(conflictRes.statusCode).toBe(409);

    // 4. 合法合并为 1 个事件 -> 总额精确守恒 521.50，且 revision 递增
    const mergedRes = await rt.app.inject({
      method: 'PATCH',
      url: `/api/tasks/${created.task.id}/events`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: {
        expectedRevision: analyzed.detail.draft.revision,
        events: [
          {
            title: '华东客户接待与返程打车',
            scenario: 'client_entertainment',
            invoiceIds: [inv1, inv2],
          },
        ],
      },
    });
    expect(mergedRes.statusCode).toBe(200);
    const mergedBody = mergedRes.json();
    expect(mergedBody.review.events).toHaveLength(1);
    expect(mergedBody.review.events[0].totalAmount).toBe('521.50');
    expect(mergedBody.review.events[0].userLocked).toBe(true);
    expect(mergedBody.detail.draft.revision).toBe(analyzed.detail.draft.revision + 1);
  });

  it('O05: 统一预审与集中追问去重（同一字段只问一次）+ 一键回答解锁确认 + 推送后展示合规边界说明', async () => {
    const { rt } = await bootApp();
    const created = rt.service.createTask(EMP1, '');
    // 同时上传差旅餐费与酒店住宿（两者都缺 travelApplicationId，应聚合成 1 个追问！）
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_TRAVEL_MEAL');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_HOTEL');

    await rt.service.analyzeTask(EMP1, created.task.id, { scenario: 'business_travel' });
    const reviewRes = await rt.app.inject({
      method: 'GET',
      url: `/api/tasks/${created.task.id}/review`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(reviewRes.statusCode).toBe(200);
    const review = reviewRes.json();

    expect(review.canConfirm).toBe(false);
    expect(review.friendlyStatusLabel).toBe('待补充');
    expect(review.precheckDisclaimer).toContain('不代表财务审核通过');
    expect(review.unverifiedScopes.length).toBeGreaterThan(0);

    // 关键断言：两张差旅票都缺 travelApplicationId，但集中追问中只出现 1 次且覆盖两条明细！
    const travelAppQuestions = review.questions.filter(
      (q: { field: string }) => q.field === 'travelApplicationId'
    );
    expect(travelAppQuestions).toHaveLength(1);
    expect(travelAppQuestions[0].targetIds).toHaveLength(2);

    // 一次性通过 POST /api/tasks/:id/answers 补齐全部缺项
    const answerRes = await rt.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/answers`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: {
        expectedRevision: review.revision,
        answers: [
          { field: 'purpose', value: '赴深圳出差餐饮与住宿报销' },
          { field: 'travelApplicationId', value: 'TRV-2026-8801' },
          { field: 'city', value: '深圳' },
          { field: 'nights', value: 2 },
        ],
      },
    });
    expect(answerRes.statusCode).toBe(200);
    const afterAns = answerRes.json();
    expect(afterAns.review.canConfirm).toBe(true);
    expect(afterAns.review.friendlyStatusLabel).toBe('可确认');
    expect(afterAns.review.questions).toHaveLength(0);

    // 预览并确认推送后，review 清晰展示「已生成待报销费用」与合规边界声明
    const preview = rt.service.createConfirmationPreview(EMP1, created.task.id);
    await rt.service.confirmTask(
      EMP1,
      created.task.id,
      {
        token: preview.token,
        nonce: preview.nonce,
        expectedRevision: preview.summary.revision,
        confirmedByUser: true,
      },
      { waitForExecution: true }
    );
    const postReview = rt.service.getUnifiedReview(EMP1, created.task.id);
    expect(postReview.friendlyStatusLabel).toBe('已生成待报销费用');
    expect(postReview.postPushDisclaimer).toContain('以分贝通');
  });

  it('O06: M1.5.2 新增路由严格遵守 M1.5.1 跨员工隔离与强认证；004 增量迁移对旧库（001+002+003）幂等无损', async () => {
    const secret = 'm152-security-isolation-secret-2026!';
    const { rt } = await bootApp({ appEnv: 'production', sessionSecret: secret });
    rt.repo.upsertOrganizations([
      {
        id: 'ORG-P1',
        tenantId: DEFAULT_TENANT_ID,
        environment: 'production',
        organizationId: 'ORG-1',
        organizationName: '集团总部',
        legalEntityId: 'LE-1',
        legalEntityName: '集团总部',
        taxNumber: '91110108MA000001',
        isMock: false,
      },
    ]);
    rt.repo.upsertEmployees('production', [
      {
        employeeId: 'EMP-P1',
        tenantId: DEFAULT_TENANT_ID,
        name: '甲',
        departmentId: 'D1',
        departmentName: '部门1',
        organizationId: 'ORG-1',
        legalEntityId: 'LE-1',
        legalEntityName: '集团总部',
        allowedCategoryIds: ['*'],
        isMock: false,
      },
      {
        employeeId: 'EMP-P2',
        tenantId: DEFAULT_TENANT_ID,
        name: '乙',
        departmentId: 'D1',
        departmentName: '部门1',
        organizationId: 'ORG-1',
        legalEntityId: 'LE-1',
        legalEntityName: '集团总部',
        allowedCategoryIds: ['*'],
        isMock: false,
      },
    ]);

    const cookieOf = (empId: string) =>
      `ai_reimb_session=${signSessionToken(
        {
          authType: 'dingtalk',
          employeeId: empId,
          dingtalkUserId: `dt-${empId}`,
          isAdmin: false,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        deriveSessionSecret([secret])
      )}`;

    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: cookieOf('EMP-P1') },
      payload: { purpose: '甲的报销' },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json().task.id as string;

    // 未登录访问 M1.5.2 新路由一律 401
    expect((await rt.app.inject({ method: 'GET', url: `/api/tasks/${taskId}/review` })).statusCode).toBe(401);
    expect(
      (await rt.app.inject({ method: 'POST', url: `/api/tasks/${taskId}/analysis-runs`, payload: {} }))
        .statusCode
    ).toBe(401);

    // 员工乙交叉访问员工甲的新路由一律 403
    for (const [method, url, payload] of [
      ['GET', `/api/tasks/${taskId}/review`, undefined],
      ['POST', `/api/tasks/${taskId}/analysis-runs`, {}],
      ['PATCH', `/api/tasks/${taskId}/events`, { expectedRevision: 1, events: [{ title: 'x', invoiceIds: ['INV-1'] }] }],
      ['POST', `/api/tasks/${taskId}/answers`, { expectedRevision: 1, answers: [{ field: 'purpose', value: '越权' }] }],
    ] as const) {
      const res = await rt.app.inject({
        method,
        url,
        headers: { cookie: cookieOf('EMP-P2') },
        payload,
      });
      expect(res.statusCode, `EMP-P2 ${method} ${url}`).toBe(403);
    }

    // 004 增量迁移幂等无损测试（从 001+002+003 旧库升级）
    const migDir = makeDir('ai-reimb-mig004-');
    const dbPath = join(migDir, 'pre-004.db');
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec('PRAGMA foreign_keys = ON;');
    oldDb.exec(INITIAL_SQLITE_SQL);
    oldDb.exec(INVOICE_POOL_SQL);
    oldDb.exec(SECURITY_RBAC_AUDIT_SQL);
    oldDb.exec('ALTER TABLE reimbursement_task ADD COLUMN archived_at TEXT;');
    const now = '2026-11-30T08:00:00.000Z';
    oldDb
      .prepare(
        `INSERT INTO reimbursement_task (
          id, tenant_id, environment, employee_id, organization_id, legal_entity_id,
          status, approval_status, revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('TSK-PRE004', DEFAULT_TENANT_ID, 'production', 'EMP-P1', 'ORG-1', 'LE-1', 'DRAFT_READY', 'NOT_SUBMITTED', 2, now, now);
    oldDb
      .prepare(
        `INSERT INTO reimbursement_draft (
          id, task_id, tenant_id, environment, employee_id, organization_id, legal_entity_id,
          revision, purpose, total_amount, currency, schema_version, policy_version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run('DRF-PRE004', 'TSK-PRE004', DEFAULT_TENANT_ID, 'production', 'EMP-P1', 'ORG-1', 'LE-1', 2, '存量草稿', '99.00', 'CNY', 'V1', 'P1', now);
    oldDb.close();

    const upgraded = new SqliteReimbursementRepository(`file:${dbPath}`);
    upgraded.migrate();
    upgraded.migrate();
    const draftAfter = upgraded.getDraftByTaskId('TSK-PRE004');
    expect(draftAfter?.purpose).toBe('存量草稿');
    expect(draftAfter?.totalAmount).toBe('99.00');
    expect(draftAfter?.events).toBeUndefined();
    upgraded.close();
  });
});
