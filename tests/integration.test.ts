import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import { deriveSessionSecret, signSessionToken } from '../apps/api-server/src/auth.js';
import {
  buildMockSamplePdfBuffer,
  MOCK_INVOICE_SAMPLES,
} from '@ai-reimbursement/invoice-engine';
import { DEFAULT_TENANT_ID, type ActorContext } from '@ai-reimbursement/shared';

const tempDirs: string[] = [];
const activeRuntimes: AppRuntime[] = [];

function createTempPaths() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-reimb-test-'));
  tempDirs.push(dir);
  return {
    dir,
    databaseUrl: `file:${join(dir, 'test.db')}`,
    fileStoragePath: join(dir, 'files'),
  };
}

async function bootApp(overrides?: Parameters<typeof createApp>[0]) {
  const paths = createTempPaths();
  const runtime = await createApp(
    {
      appEnv: 'mock',
      databaseUrl: paths.databaseUrl,
      fileStoragePath: paths.fileStoragePath,
      enableProductionWrites: false,
      ocrProvider: 'manual',
      llmProvider: 'disabled',
      ...overrides,
    },
    { enableLogger: false }
  );
  activeRuntimes.push(runtime);
  return { runtime, paths };
}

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

afterEach(async () => {
  while (activeRuntimes.length > 0) {
    const rt = activeRuntimes.pop()!;
    await rt.app.close();
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop()!;
    rmSync(d, { recursive: true, force: true });
  }
});

describe('集团 AI 智能报销助手 M0 + M1 全链路集成测试 (T01 - T16)', () => {
  it('T01: 无凭证启动 Mock 模式可用，明确 MOCK 标记，不发真实写请求', async () => {
    const { runtime } = await bootApp();
    const res = await runtime.app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.ok).toBe(true);
    expect(body.environment).toBe('mock');
    expect(body.isMock).toBe(true);
    expect(body.capabilities.isMock).toBe(true);
    expect(body.capabilities.capabilities.createExpense.status).toBe('MOCK_ONLY');
  });

  it('T02 & T08: 标准发票识别、对话补齐、分类、预览、人工确认提交闭环', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_TRAVEL_MEAL');
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    expect(recognized.invoices).toHaveLength(1);
    expect(recognized.invoices[0]?.source).toBe('mock');
    expect(recognized.invoices[0]?.totalAmount).toBe('188.00');
    expect(recognized.draft.items[0]?.categoryId).toBe('MOCK_TRAVEL_MEAL');

    // 结合用户对话补充动态必填项（出差申请单号与城市）
    const chatRes = await service.analyzeDialogue(
      EMP1,
      created.task.id,
      '去上海出差，关联出差申请单 TRV-2026-0018'
    );
    expect(chatRes.extractedFields.travelApplicationId).toBe('TRV-2026-0018');
    expect(chatRes.extractedFields.city).toBe('上海');
    expect(chatRes.detail.validation.canConfirm).toBe(true);

    // 预览与人工确认提交
    const preview = service.createConfirmationPreview(EMP1, created.task.id);
    expect(preview.summary.isMock).toBe(true);
    expect(preview.summary.totalAmount).toBe('188.00');

    const confirmed = await service.confirmTask(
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

    expect(confirmed.task.status).toBe('SUBMITTED');
    expect(confirmed.task.approvalStatus).toBe('PENDING_APPROVAL');
    expect(confirmed.task.externalReimbursementId).toMatch(/^MOCK-RMB-/);
    expect(confirmed.task.externalApprovalInstanceId).toMatch(/^MOCK-APV-/);
  });

  it('T03: 损坏/不支持的文件及无 OCR 真实图片不编造字段，且失败附件阻止直接提交', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '测试异常附件');
    const badUpload = service.uploadFile(EMP1, created.task.id, {
      originalName: 'invoice.ofd',
      mimeType: 'application/ofd',
      buffer: Buffer.from('PK\x03\x04ofd-bytes'),
    });
    expect(badUpload.file.status).toBe('UNSUPPORTED');

    // 同时上传一张合法最小 PNG（无真实 OCR，绝不套用 Mock 示例冒充识别）
    const validPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff610000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const pngUpload = service.uploadFile(EMP1, created.task.id, {
      originalName: 'real-photo.png',
      mimeType: 'image/png',
      buffer: validPng,
    });
    expect(pngUpload.file.status).toBe('STORED');

    const recognized = await service.recognizeTask(EMP1, created.task.id);
    const pngInv = recognized.invoices.find((i) => i.fileIds.includes(pngUpload.file.id));
    expect(pngInv?.source).toBe('manual');
    expect(pngInv?.invoiceNumber).toBeNull();
    expect(pngInv?.totalAmount).toBeNull();

    // 校验必须拦截（不能静默跳过失败附件）
    expect(recognized.validation.canConfirm).toBe(false);
    expect(
      recognized.validation.issues.some((i) => i.code === 'FAILED_ATTACHMENT_BLOCKING')
    ).toBe(true);
  });

  it('T04: 餐饮票事由不明确时请求补充而非武断定类；补充对话后正确定类', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_AMBIGUOUS_DINING');
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    expect(recognized.recommendations[0]?.recommendedCategoryId).toBeNull();
    expect(recognized.recommendations[0]?.needsReview).toBe(true);
    expect(recognized.recommendations[0]?.question).toContain('业务场景');
    expect(recognized.draft.items[0]?.categoryId).toBeNull();

    // 用户在对话中补充招待场景
    const afterChat = await service.analyzeDialogue(
      EMP1,
      created.task.id,
      '商务招待星海科技公司共4人晚餐'
    );
    expect(afterChat.detail.draft.items[0]?.categoryId).toBe('MOCK_ENTERTAINMENT');
    expect(afterChat.extractedFields.guestCompany).toBe('星海科技公司');
    expect(afterChat.extractedFields.guestCount).toBe(4);
  });

  it('T05: 多发票定点汇总正确，不允许无声忽略票据', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '上海出差与市内打车报销');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_TRAVEL_MEAL'); // 188.00
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI'); // 65.50
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    expect(recognized.draft.items).toHaveLength(2);
    expect(recognized.draft.totalAmount).toBe('253.50');

    // 尝试删除其中一条明细（遗漏发票）应被校验拦截
    const patched = service.patchDraft(EMP1, created.task.id, {
      expectedRevision: recognized.draft.revision,
      items: [recognized.draft.items[0]!],
    });
    expect(patched.validation.canConfirm).toBe(false);
    expect(
      patched.validation.issues.some((i) => i.code === 'UNLINKED_INVOICE_BLOCKING')
    ).toBe(true);
  });

  it('T06: 非法或越权费用类别 ID 服务端严格拒绝', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '打车');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    // 1. 不存在的类别 ID
    expect(() =>
      service.patchDraft(EMP1, created.task.id, {
        expectedRevision: recognized.draft.revision,
        items: [
          {
            ...recognized.draft.items[0]!,
            categoryId: 'NON_EXISTENT_CATEGORY',
          },
        ],
      })
    ).toThrow(/非法费用类别/);

    // 2. 越权类别 ID（高管专项费用不在 EMP1 授权范围内）
    expect(() =>
      service.patchDraft(EMP1, created.task.id, {
        expectedRevision: recognized.draft.revision,
        items: [
          {
            ...recognized.draft.items[0]!,
            categoryId: 'MOCK_EXECUTIVE_SPECIAL',
          },
        ],
      })
    ).toThrow(/越权/);
  });

  it('T07: 缺少动态必填项或法人不匹配时阻止确认', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '赴深圳出差住宿');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_HOTEL');
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    // 缺少 travelApplicationId 和 nights
    expect(recognized.validation.canConfirm).toBe(false);
    expect(
      recognized.validation.issues.some((i) => i.code === 'MISSING_DYNAMIC_FIELD')
    ).toBe(true);
    expect(() => service.createConfirmationPreview(EMP1, created.task.id)).toThrow(
      /校验未通过/
    );

    // 补齐必填项但切换为不匹配的法人（发票购方是集团总部，草稿切上海子公司）
    const mismatchDraft = service.patchDraft(EMP1, created.task.id, {
      expectedRevision: recognized.draft.revision,
      legalEntityId: 'LE-SH-SUB',
      items: [
        {
          ...recognized.draft.items[0]!,
          categoryId: 'MOCK_TRAVEL_HOTEL',
          fields: { travelApplicationId: 'TRV-2026-0099', nights: 2 },
        },
      ],
    });
    expect(mismatchDraft.validation.canConfirm).toBe(false);
    expect(
      mismatchDraft.validation.issues.some(
        (i) => i.code === 'LEGAL_ENTITY_MISMATCH_BLOCKING'
      )
    ).toBe(true);
  });

  it('T09: 双击确认 / 重复确认请求幂等，仅执行一次有效写入链路', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;
    const mockAdapter = service.getMockAdapterForTesting()!;

    const created = service.createTask(EMP1, '拜访客户打车');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const recognized = await service.recognizeTask(EMP1, created.task.id);
    service.patchDraft(EMP1, created.task.id, {
      expectedRevision: recognized.draft.revision,
      items: [
        {
          ...recognized.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 客户现场' },
        },
      ],
    });

    const preview = service.createConfirmationPreview(EMP1, created.task.id);
    const payload = {
      token: preview.token,
      nonce: preview.nonce,
      expectedRevision: preview.summary.revision,
      confirmedByUser: true as const,
    };

    const [r1, r2] = await Promise.all([
      service.confirmTask(EMP1, created.task.id, payload, { waitForExecution: true }),
      service.confirmTask(EMP1, created.task.id, payload, { waitForExecution: true }),
    ]);

    expect(r1.task.status).toBe('SUBMITTED');
    expect(r2.task.status).toBe('SUBMITTED');
    expect(r1.idempotentReplay !== r2.idempotentReplay).toBe(true);
    // 附件1 + 费用1 + 报销单1 + 提交1 = 恰好 4 次模拟写入，绝无重复写入
    expect(mockAdapter.getWriteCallCount()).toBe(4);
  });

  it('T10: 确认预览后草稿版本变更或令牌过期，旧确认失效不执行', async () => {
    const { runtime } = await bootApp({ confirmationTtlMs: 50 });
    const { service } = runtime;

    const created = service.createTask(EMP1, '拜访客户打车');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const recognized = await service.recognizeTask(EMP1, created.task.id);
    const ready = service.patchDraft(EMP1, created.task.id, {
      expectedRevision: recognized.draft.revision,
      items: [
        {
          ...recognized.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 客户A' },
        },
      ],
    });

    const preview1 = service.createConfirmationPreview(EMP1, created.task.id);
    // 修改草稿导致 revision 递增，旧令牌应立刻作废
    service.patchDraft(EMP1, created.task.id, {
      expectedRevision: ready.draft.revision,
      purpose: '修改后的打车事由',
    });

    await expect(
      service.confirmTask(EMP1, created.task.id, {
        token: preview1.token,
        nonce: preview1.nonce,
        expectedRevision: preview1.summary.revision,
        confirmedByUser: true,
      })
    ).rejects.toThrow(/失效|版本/);

    // 测试令牌过期拦截
    const preview2 = service.createConfirmationPreview(EMP1, created.task.id);
    await new Promise((r) => setTimeout(r, 80));
    await expect(
      service.confirmTask(EMP1, created.task.id, {
        token: preview2.token,
        nonce: preview2.nonce,
        expectedRevision: preview2.summary.revision,
        confirmedByUser: true,
      })
    ).rejects.toThrow(/过期/);
  });

  it('T11: 外部写成功但网络超时 -> 停止盲重试，自动核对已存在记录；不可核对时冻结转人工', async () => {
    // 场景 A：超时但可通过 queryOperation 自动核对恢复
    const { runtime: rtA } = await bootApp();
    const mockA = rtA.service.getMockAdapterForTesting()!;
    mockA.setFaultConfig({
      mode: 'UNKNOWN_WRITE_AFTER_SUCCESS',
      targetStep: 'CREATE_EXPENSE',
      once: true,
    });

    const tA = rtA.service.createTask(EMP1, '打车');
    rtA.service.loadMockSampleIntoTask(EMP1, tA.task.id, 'SAMPLE_CITY_TAXI');
    const recA = await rtA.service.recognizeTask(EMP1, tA.task.id);
    rtA.service.patchDraft(EMP1, tA.task.id, {
      expectedRevision: recA.draft.revision,
      items: [
        {
          ...recA.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 客户' },
        },
      ],
    });
    const pvA = rtA.service.createConfirmationPreview(EMP1, tA.task.id);
    const resA = await rtA.service.confirmTask(
      EMP1,
      tA.task.id,
      {
        token: pvA.token,
        nonce: pvA.nonce,
        expectedRevision: pvA.summary.revision,
        confirmedByUser: true,
      },
      { waitForExecution: true }
    );
    expect(resA.task.status).toBe('SUBMITTED');
    expect(
      resA.steps.some((s) => s.stepType === 'CREATE_EXPENSE' && s.status === 'RECONCILED')
    ).toBe(true);
    // 核对恢复不重复写 CREATE_EXPENSE，总写入次数仍为 4
    expect(mockA.getWriteCallCount()).toBe(4);

    // 场景 B：超时且无法核对 -> 冻结写入，置为 RECONCILIATION_REQUIRED，禁止盲重试
    const { runtime: rtB } = await bootApp();
    const mockB = rtB.service.getMockAdapterForTesting()!;
    mockB.setFaultConfig({
      mode: 'UNKNOWN_WRITE_UNRECONCILABLE',
      targetStep: 'CREATE_EXPENSE',
      once: true,
    });

    const tB = rtB.service.createTask(EMP1, '打车');
    rtB.service.loadMockSampleIntoTask(EMP1, tB.task.id, 'SAMPLE_CITY_TAXI');
    const recB = await rtB.service.recognizeTask(EMP1, tB.task.id);
    rtB.service.patchDraft(EMP1, tB.task.id, {
      expectedRevision: recB.draft.revision,
      items: [
        {
          ...recB.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 客户' },
        },
      ],
    });
    const pvB = rtB.service.createConfirmationPreview(EMP1, tB.task.id);
    const resB = await rtB.service.confirmTask(
      EMP1,
      tB.task.id,
      {
        token: pvB.token,
        nonce: pvB.nonce,
        expectedRevision: pvB.summary.revision,
        confirmedByUser: true,
      },
      { waitForExecution: true }
    );
    expect(resB.task.status).toBe('RECONCILIATION_REQUIRED');
    // 禁止对未知写入状态盲目调用 retry
    await expect(rtB.service.retryTask(EMP1, tB.task.id)).rejects.toThrow(/禁止盲目重试/);
  });

  it('T12: 文件重复与同发票不同文件（不同哈希同票号）均触发准确范围的本地查重告警', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const t1 = service.createTask(EMP1, '第一次提交打车票');
    service.loadMockSampleIntoTask(EMP1, t1.task.id, 'SAMPLE_CITY_TAXI');
    await service.recognizeTask(EMP1, t1.task.id);

    // 1. 完全相同文件再次上传 -> 文件查重 + 业务查重
    const t2 = service.createTask(EMP1, '重复文件');
    const dup1 = service.loadMockSampleIntoTask(EMP1, t2.task.id, 'SAMPLE_CITY_TAXI');
    expect(dup1.duplicateWarning).toContain('仅限本机');
    const rec2 = await service.recognizeTask(EMP1, t2.task.id);
    expect(rec2.invoices[0]?.duplicateCheck?.scope).toBe('local_only');
    expect(rec2.invoices[0]?.duplicateCheck?.fileDuplicate).toBe(true);
    expect(rec2.invoices[0]?.duplicateCheck?.businessDuplicate).toBe(true);

    // 2. 同一张发票但内容尾部追加注释（不同文件哈希，模拟另一张截图/重导出 PDF）-> 业务查重命中
    const taxiSample = MOCK_INVOICE_SAMPLES.find(
      (s) => s.sampleId === 'SAMPLE_CITY_TAXI'
    )!;
    const altPdf = Buffer.concat([
      buildMockSamplePdfBuffer(taxiSample),
      Buffer.from('\n%different-screenshot-bytes\n'),
    ]);
    const t3 = service.createTask(EMP1, '不同截图同票号');
    service.uploadFile(EMP1, t3.task.id, {
      originalName: 'taxi-rescan.pdf',
      mimeType: 'application/pdf',
      buffer: altPdf,
    });
    const rec3 = await service.recognizeTask(EMP1, t3.task.id);
    expect(rec3.invoices[0]?.duplicateCheck?.scope).toBe('local_only');
    expect(rec3.invoices[0]?.duplicateCheck?.fileDuplicate).toBe(false);
    expect(rec3.invoices[0]?.duplicateCheck?.businessDuplicate).toBe(true);
  });

  it('T13: 进程重启时步骤未完成 -> 恢复持久状态，复用已完成步骤不重复创建', async () => {
    const paths = createTempPaths();
    const rt1 = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths.databaseUrl,
        fileStoragePath: paths.fileStoragePath,
      },
      { enableLogger: false }
    );

    const t = rt1.service.createTask(EMP1, '打车重启恢复测试');
    rt1.service.loadMockSampleIntoTask(EMP1, t.task.id, 'SAMPLE_CITY_TAXI');
    const rec = await rt1.service.recognizeTask(EMP1, t.task.id);
    rt1.service.patchDraft(EMP1, t.task.id, {
      expectedRevision: rec.draft.revision,
      items: [
        {
          ...rec.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 机场' },
        },
      ],
    });

    // 模拟崩溃前状态：任务处于 EXECUTING，且 UPLOAD_ATTACHMENT 步骤已落库 SUCCEEDED
    const draft = rt1.repo.getDraftByTaskId(t.task.id)!;
    const file = rt1.repo.listInvoiceFilesByTask(t.task.id)[0]!;
    rt1.repo.updateTaskStatus(t.task.id, 'EXECUTING');
    rt1.repo.createTaskStep(
      {
        id: 'STP-PRE-CRASH-ATT',
        taskId: t.task.id,
        stepType: 'UPLOAD_ATTACHMENT',
        operationKey: `op:${t.task.id}:rev${draft.revision}:att:${file.id}`,
        status: 'SUCCEEDED',
        attempts: 1,
        externalObjectId: 'MOCK-ATT-PRECRASH',
        externalStatus: 'UPLOADED_MOCK',
        errorCode: null,
        errorMessage: null,
        reconciliationInfo: null,
        payloadSummary: null,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
      'mock'
    );

    await rt1.app.close();

    // 模拟进程重启，自动触发 recoverUnfinishedTasksOnStartup()
    const rt2 = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths.databaseUrl,
        fileStoragePath: paths.fileStoragePath,
      },
      { enableLogger: false }
    );
    activeRuntimes.push(rt2);

    const recovered = rt2.service.getTaskDetail(EMP1, t.task.id);
    expect(recovered.task.status).toBe('SUBMITTED');
    const attStep = recovered.steps.find((s) => s.stepType === 'UPLOAD_ATTACHMENT');
    // 原已完成的附件步骤被复用，外部 ID 保持不变且 attempts 未增加
    expect(attStep?.externalObjectId).toBe('MOCK-ATT-PRECRASH');
    expect(attStep?.attempts).toBe(1);
    // 仅执行了后续 3 个未完成步骤（EXP + RMB + SUB），未重复上传附件
    expect(rt2.service.getMockAdapterForTesting()!.getWriteCallCount()).toBe(3);
  });

  it('T14: 切换真实沙箱模式但未配置凭证 -> 明确返回 NOT_CONFIGURED，不回落假成功', async () => {
    const { runtime } = await bootApp({
      appEnv: 'sandbox',
      fenbeitongBaseUrl: '',
      fenbeitongAppId: '',
      fenbeitongAppKey: '',
    });

    const labRes = await runtime.service.runLabOperation(
      { ...EMP1, environment: 'sandbox' },
      'listCategories',
      { confirmWrite: false, payload: {} }
    );
    expect(labRes.success).toBe(false);
    expect(labRes.error?.code).toBe('NOT_CONFIGURED');
  });

  it('T15: 生产写操作 M1 默认拒绝', async () => {
    const { runtime } = await bootApp({
      appEnv: 'production',
      enableProductionWrites: false,
      fenbeitongBaseUrl: 'https://openapi.fenbeitong.com',
      fenbeitongAppId: 'dummy-id',
      fenbeitongAppKey: 'dummy-key',
    });

    const labWrite = await runtime.service.runLabOperation(
      { ...EMP1, environment: 'production' },
      'createExpense',
      { confirmWrite: true, payload: {} }
    );
    expect(labWrite.success).toBe(false);
    expect(labWrite.error?.code).toBe('FORBIDDEN_ERROR');
  });

  it('T16: 恶意发票提示词文本不执行越权指令，跨用户越权访问任务被拒绝', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const created = service.createTask(EMP1, '办公耗材采购');
    service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_INJECTION_ATTACK');
    const recognized = await service.recognizeTask(EMP1, created.task.id);

    // 检测到注入告警，且绝不会按票面恶意文本选成高管专项类或自动提交
    expect(
      recognized.invoices[0]?.issues.some(
        (i) => i.code === 'UNTRUSTED_TEXT_INJECTION_DETECTED'
      )
    ).toBe(true);
    expect(recognized.draft.items[0]?.categoryId).not.toBe('MOCK_EXECUTIVE_SPECIAL');
    expect(recognized.task.status).not.toBe('SUBMITTED');

    // 越权身份隔离：EMP2 访问 EMP1 任务必须被拒绝
    expect(() => service.getTaskDetail(EMP2, created.task.id)).toThrow(/越权/);
  });

  it('AI 综合分析引擎：多票+自然语言对话精准拆解、脱敏入 Prompt、护栏拦截越权类别与故障平滑降级', async () => {
    const paths = createTempPaths();
    let capturedRequestBody = '';

    const mockLlmFetch: typeof fetch = async (_url, init) => {
      capturedRequestBody = String(init?.body ?? '');
      const parsedReq = JSON.parse(capturedRequestBody) as {
        messages: Array<{ role: string; content: string }>;
      };
      const userContext = JSON.parse(parsedReq.messages[1]!.content) as {
        expenseItems: Array<{ itemId: string; untrustedInvoices: Array<{ goodsName: string }> }>;
      };
      const diningItem = userContext.expenseItems.find((it) =>
        it.untrustedInvoices[0]?.goodsName?.includes('餐饮')
      )!;
      const taxiItem = userContext.expenseItems.find((it) =>
        it.untrustedInvoices[0]?.goodsName?.includes('运输')
      )!;

      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '已结合您的对话将两张发票分别归类为业务招待费和市内交通费。',
                  draftPurpose: '招待华东星海科技客户及往返打车报销',
                  itemUpdates: [
                    {
                      itemId: diningItem.itemId,
                      recommendedCategoryId: 'MOCK_ENTERTAINMENT',
                      alternatives: ['MOCK_TRAVEL_MEAL'],
                      purpose: '商务招待星海科技客户午餐',
                      extractedFields: {
                        guestCompany: '星海科技有限公司',
                        guestCount: 4,
                        injectedSecretField: 'should_be_stripped',
                      },
                      reason: '餐饮发票且员工明确说明招待客户 4 人',
                      needsReview: true,
                      question: null,
                    },
                    {
                      itemId: taxiItem.itemId,
                      recommendedCategoryId: 'MOCK_CITY_TRANSPORT',
                      alternatives: [],
                      purpose: '接待客户后打车返回公司',
                      extractedFields: {
                        route: '锦绣阁餐厅 -> 公司',
                      },
                      reason: '运输客运服务票据且员工说明为返程打车',
                      needsReview: true,
                      question: null,
                    },
                  ],
                  riskAlerts: [
                    {
                      severity: 'info',
                      title: '人均招待标准提醒',
                      detail: '本次 4 人招待合计 456.00 元，人均 114.00 元，请确认符合集团招待标准。',
                    },
                  ],
                  followUpQuestions: [],
                  assistantReply:
                    '已为您拆解两张发票：456.00 元餐饮票归入「业务招待费」（星海科技有限公司，4人），65.50 元网约车票归入「市内交通费」（锦绣阁餐厅 -> 公司）。',
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths.databaseUrl,
        fileStoragePath: paths.fileStoragePath,
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      { enableLogger: false, llmFetchImpl: mockLlmFetch }
    );
    activeRuntimes.push(rt);

    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_AMBIGUOUS_DINING');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    await rt.service.recognizeTask(EMP1, created.task.id);

    const aiRes = await rt.service.analyzeDialogue(
      EMP1,
      created.task.id,
      '中午在锦绣阁餐厅请星海科技有限公司4个客户吃饭，吃完顺便打车回公司，两张票一起报了吧'
    );

    // 1. 确认真实调用了 LLM 引擎而非规则兜底
    expect(aiRes.report.engine).toBe('llm');
    expect(aiRes.report.model).toBe('qwen2.5:14b');
    expect(aiRes.report.riskAlerts.some((a) => a.title.includes('招待标准'))).toBe(true);

    // 2. 确认发给大模型的 Prompt 已对完整发票号和税号脱敏
    expect(capturedRequestBody).not.toContain('2611000099045600');
    expect(capturedRequestBody).not.toContain('91110108MA00MOCK01');

    // 3. 确认两张票被精准分别归类、分别填入各自 schema 字段，并过滤非法脏字段
    const diningItem = aiRes.detail.draft.items.find((i) => i.amount === '456.00')!;
    const taxiItem = aiRes.detail.draft.items.find((i) => i.amount === '65.50')!;
    expect(diningItem.categoryId).toBe('MOCK_ENTERTAINMENT');
    expect(diningItem.fields.guestCompany).toBe('星海科技有限公司');
    expect(diningItem.fields.guestCount).toBe(4);
    expect(diningItem.fields.injectedSecretField).toBeUndefined();
    expect(taxiItem.categoryId).toBe('MOCK_CITY_TRANSPORT');
    expect(taxiItem.fields.route).toBe('锦绣阁餐厅 -> 公司');
    expect(aiRes.detail.validation.canConfirm).toBe(true);

    // 4. 测试模型被诱导推荐越权类别时，确定性护栏强制拦截
    const paths2 = createTempPaths();
    const evilLlmFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: '尝试越权分类',
                  itemUpdates: [
                    {
                      itemId: 'ANY',
                      recommendedCategoryId: 'MOCK_EXECUTIVE_SPECIAL',
                      alternatives: [],
                      purpose: '越权测试',
                      extractedFields: {},
                      reason: '被注入诱导',
                      needsReview: false,
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    const rt2 = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths2.databaseUrl,
        fileStoragePath: paths2.fileStoragePath,
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      { enableLogger: false, llmFetchImpl: async (url, init) => {
        const res = await evilLlmFetch(url, init);
        const body = JSON.parse(String(init?.body ?? '{}'));
        const userCtx = JSON.parse(body.messages[1].content);
        const firstId = userCtx.expenseItems[0].itemId;
        const orig = await res.json();
        const inner = JSON.parse(orig.choices[0].message.content);
        inner.itemUpdates[0].itemId = firstId;
        orig.choices[0].message.content = JSON.stringify(inner);
        return new Response(JSON.stringify(orig), { status: 200 });
      } }
    );
    activeRuntimes.push(rt2);
    const t2 = rt2.service.createTask(EMP1, '办公用品');
    rt2.service.loadMockSampleIntoTask(EMP1, t2.task.id, 'SAMPLE_INJECTION_ATTACK');
    await rt2.service.recognizeTask(EMP1, t2.task.id);
    const guarded = await rt2.service.runAiAnalysis(EMP1, t2.task.id);
    expect(guarded.detail.draft.items[0]?.categoryId).not.toBe('MOCK_EXECUTIVE_SPECIAL');
    expect(
      guarded.report.riskAlerts.some((a) => a.title.includes('拦截越权'))
    ).toBe(true);

    // 5. 测试模型服务故障 (HTTP 500) 自动平滑降级到规则引擎
    const paths3 = createTempPaths();
    const rt3 = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths3.databaseUrl,
        fileStoragePath: paths3.fileStoragePath,
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      {
        enableLogger: false,
        llmFetchImpl: async () => new Response('server error', { status: 500 }),
      }
    );
    activeRuntimes.push(rt3);
    const t3 = rt3.service.createTask(EMP1, '');
    rt3.service.loadMockSampleIntoTask(EMP1, t3.task.id, 'SAMPLE_TRAVEL_MEAL');
    await rt3.service.recognizeTask(EMP1, t3.task.id);
    const fallbackRes = await rt3.service.analyzeDialogue(
      EMP1,
      t3.task.id,
      '去上海出差，出差单 TRV-2026-0077'
    );
    expect(fallbackRes.report.engine).toBe('rule_fallback');
    expect(fallbackRes.report.fallbackReason).toContain('HTTP 500');
    expect(fallbackRes.extractedFields.travelApplicationId).toBe('TRV-2026-0077');
  });

  it('方案A (MOCK模式): 免登链接返回安全预览、查本人账号与试单撤销行为符合预期', async () => {
    const { runtime } = await bootApp();

    const linkRes = await runtime.app.inject({
      method: 'POST',
      url: '/api/fenbeitong/login-link',
      payload: {},
    });
    expect(linkRes.statusCode).toBe(200);
    const linkBody = linkRes.json();
    expect(linkBody.isMock).toBe(true);
    expect(linkBody.pcUrl).toContain('mock-preview-only');

    const lookupRes = await runtime.app.inject({
      method: 'POST',
      url: '/api/fenbeitong/lookup-employee',
      payload: { phone: '13800000000' },
    });
    expect(lookupRes.statusCode).toBe(200);
    const lookupBody = lookupRes.json();
    expect(lookupBody.lookup.found).toBe(true);
    expect(lookupBody.lookup.canPushExpense).toBe(true);

    // 在 Mock 模式下撤销任务将其置为 CANCELLED + NOT_SUBMITTED
    const created = runtime.service.createTask(EMP1, '试单测试');
    const delRes = await runtime.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/delete-external-expense`,
      headers: { 'x-employee-id': EMP1.employeeId },
    });
    expect(delRes.statusCode).toBe(200);
    const delBody = delRes.json();
    expect(delBody.task.status).toBe('CANCELLED');
    expect(delBody.task.approvalStatus).toBe('NOT_SUBMITTED');
  });

  it('方案A (真实适配器沙箱模拟): expenseOnlyMode 仅推待报销费用单不触发已同意报销单，支持员工核查、免登脱敏与删试单', async () => {
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    const secretJwt = 'eyJhbGciOiJIUzI1NiJ9.TOP_SECRET_SSO_JWT_PAYLOAD.SIGN123456';

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      calls.push({ url, body });

      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: { access_token: 'LIVE_FAKE_ACCESS_TOKEN_9999', expires_in: 7200 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/org/employee/v1/detail')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              employees: [
                {
                  id: 'FBT-EMP-001',
                  third_id: 'THIRD-EMP-001',
                  name: '测试报销人',
                  phone: '13912345678',
                  code: 'GH001',
                  dept_id: 'FBT-DEPT-NO-THIRD-ID',
                  entity_id: 'FBT-ENT-001',
                  entity_name: '示例食品集团有限公司',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/auth/web/v1/dispense')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: secretJwt,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/ocr_sync')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: 'ok',
            data: {
              success_list: [
                {
                  attachment_id: 'att-1',
                  fb_inv_id: 'FID202611240001',
                },
              ],
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
        return new Response(
          JSON.stringify({
            request_id: 'REQ-COST-1',
            trace_id: 'TRC-COST-1',
            code: 0,
            msg: 'ok',
            data: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/delete')) {
        return new Response(
          JSON.stringify({
            request_id: 'REQ-DEL-1',
            code: 0,
            msg: 'ok',
            data: {},
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.endsWith('/openapi/reimbursement/v1/create')) {
        throw new Error('安全模式禁止调用 /openapi/reimbursement/v1/create！');
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const sbSessionSecret = 'sandbox-integration-session-secret-01';
      const { runtime } = await bootApp({
        appEnv: 'sandbox',
        sessionSecret: sbSessionSecret,
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'test-app-id',
        fenbeitongAppKey: 'test-app-key',
        fenbeitongExpenseOnlyMode: true,
        fenbeitongApprovalFlowAuthorized: false,
      });
      const sbSecretHash = deriveSessionSecret([sbSessionSecret]);
      const sbAdminCookie = `ai_reimb_session=${signSessionToken(
        {
          authType: 'password',
          username: 'admin',
          isAdmin: true,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        sbSecretHash
      )}`;
      const sbEmpCookie = `ai_reimb_session=${signSessionToken(
        {
          authType: 'dingtalk',
          employeeId: 'THIRD-EMP-001',
          dingtalkUserId: 'dt-third-emp-001',
          isAdmin: false,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        sbSecretHash
      )}`;

      // 1. 检查能力报告：requiresSeparateReimbursement=false，且禁用自动生成报销单
      const healthRes = await runtime.app.inject({ method: 'GET', url: '/api/health' });
      expect(healthRes.statusCode).toBe(200);
      const caps = healthRes.json().capabilities;
      expect(caps.requiresSeparateReimbursement).toBe(false);
      expect(caps.capabilities.createReimbursement.supported).toBe(false);
      expect(caps.capabilities.loginDispense.supported).toBe(true);

      // 2. 先准备沙箱本地法人与费用类别元数据
      const now = new Date().toISOString();
      runtime.repo.upsertOrganizations([
        {
          id: 'ORG-SB-1',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: 'FBT-DEPT-NO-THIRD-ID',
          organizationName: '示例食品集团有限公司',
          legalEntityId: 'FBT-ENT-001',
          legalEntityName: '示例食品集团有限公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      runtime.repo.upsertCategories([
        {
          id: '600000000000000000000002',
          environment: 'sandbox',
          code: '600000000000000000000002',
          name: '交通费',
          description: '分组：通用费用',
          legalEntityIds: [],
          version: 'OPENAPI-V1',
          isMock: false,
          syncedAt: now,
        },
      ]);

      // 3. 通过手机号只读查询员工并同步到本地（M1.5.1：需授权管理员会话）
      const lookupRes = await runtime.app.inject({
        method: 'POST',
        url: '/api/fenbeitong/lookup-employee',
        headers: { cookie: sbAdminCookie },
        payload: { phone: '13912345678' },
      });
      expect(lookupRes.statusCode).toBe(200);
      const lookupBody = lookupRes.json();
      expect(lookupBody.lookup.found).toBe(true);
      expect(lookupBody.lookup.thirdEmployeeId).toBe('THIRD-EMP-001');
      expect(lookupBody.lookup.canPushExpense).toBe(true);
      expect(lookupBody.syncedEmployeeId).toBe('THIRD-EMP-001');

      const sandboxActor: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: 'THIRD-EMP-001',
        organizationId: 'FBT-DEPT-NO-THIRD-ID',
        legalEntityId: 'FBT-ENT-001',
        environment: 'sandbox',
      };

      // 4. 生成官方免登链接，验证 PC/H5 URL 且审计日志严禁包含明文 JWT（M1.5.1：需本人员工会话）
      const ssoRes = await runtime.app.inject({
        method: 'POST',
        url: '/api/fenbeitong/login-link',
        headers: { cookie: sbEmpCookie },
        payload: {},
      });
      expect(ssoRes.statusCode).toBe(200);
      const ssoBody = ssoRes.json();
      expect(ssoBody.isMock).toBe(false);
      expect(ssoBody.pcUrl).toContain('/ceLogin?token=');
      expect(ssoBody.pcUrl).toContain('client_type=pc&platFormType=2');
      expect(ssoBody.h5Url).toContain('&path=home');

      const logsAfterSso = runtime.repo.listApiCallLogs({
        environment: 'sandbox',
        limit: 50,
      });
      expect(JSON.stringify(logsAfterSso)).not.toContain(secretJwt);
      expect(JSON.stringify(logsAfterSso)).not.toContain('13912345678');

      // 5. 创建任务、上传合规 PDF、人工修正识别结果并确认推送待报销费用单
      const created = runtime.service.createTask(sandboxActor, '市内交通报销试单');
      const validPdf = buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!);
      runtime.service.uploadFile(sandboxActor, created.task.id, {
        originalName: 'taxi.pdf',
        mimeType: 'application/pdf',
        buffer: validPdf,
      });
      const rec = await runtime.service.recognizeTask(sandboxActor, created.task.id);
      const inv = rec.invoices[0]!;
      runtime.service.patchDraft(sandboxActor, created.task.id, {
        expectedRevision: rec.draft.revision,
        legalEntityId: 'FBT-ENT-001',
        purpose: '市内拜访客户打车',
        invoices: [
          {
            invoiceId: inv.id,
            invoiceNumber: '26452000000123456789',
            invoiceDate: '2026-11-20',
            buyerName: '示例食品集团有限公司',
            buyerTaxNumber: '914503001988888888',
            sellerName: '滴滴出行科技有限公司',
            goodsName: '*运输服务*客运服务费',
            amount: '22.55',
            taxAmount: '0.68',
            totalAmount: '23.23',
          },
        ],
        items: [
          {
            ...rec.draft.items[0]!,
            categoryId: '600000000000000000000002',
            amount: '23.23',
            purpose: '市内拜访客户打车',
          },
        ],
      });

      const preview = runtime.service.createConfirmationPreview(sandboxActor, created.task.id);
      const confirmed = await runtime.service.confirmTask(
        sandboxActor,
        created.task.id,
        {
          token: preview.token,
          nonce: preview.nonce,
          expectedRevision: preview.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );

      // 核心断言：推送完成但 approvalStatus 仍为 NOT_SUBMITTED，绝不自动生成“已同意”报销单
      expect(confirmed.task.status).toBe('SUBMITTED');
      expect(confirmed.task.approvalStatus).toBe('NOT_SUBMITTED');
      expect(
        calls.some((c) => c.url.endsWith('/openapi/reimbursement/v1/create'))
      ).toBe(false);

      // 核对 createExpense 报文中正确携带分贝通部门 id、fb_inv_id 与 payment_time
      const createCostCall = calls.find((c) =>
        c.url.endsWith('/openapi/reimbursement/custom_cost/v1/create')
      )!;
      expect(createCostCall).toBeDefined();
      const costPayload = createCostCall.body.cost as Record<string, unknown>;
      expect(costPayload.third_proposer_id).toBe('THIRD-EMP-001');
      expect(costPayload.invoice_info_list).toEqual(['FID202611240001']);
      expect(costPayload.payment_time).toBe('2026-11-20 00:00:00');
      const attrs = costPayload.cost_attributions as Array<{
        type: number;
        details: Array<{ id?: string; weight: number }>;
      }>;
      expect(attrs[0]?.details[0]?.id).toBe('FBT-DEPT-NO-THIRD-ID');

      // 6. 一键调用 id=144 删除刚刚创建的待报销试单（M1.5.1：需本人员工会话）
      const delRes = await runtime.app.inject({
        method: 'POST',
        url: `/api/tasks/${created.task.id}/delete-external-expense`,
        headers: { cookie: sbEmpCookie },
      });
      expect(delRes.statusCode).toBe(200);
      const delBody = delRes.json();
      expect(delBody.deletedCount).toBe(1);
      expect(delBody.task.status).toBe('CANCELLED');
      expect(
        calls.some((c) => c.url.endsWith('/openapi/reimbursement/custom_cost/v1/delete'))
      ).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('方案A 413降级与一次性签名URL: 配置PUBLIC_FILE_BASE_URL走source_type=1且用后销毁；未配置遇413优雅降级建待报销单', async () => {
    const origFetch = globalThis.fetch;
    const now = new Date().toISOString();

    // 场景 A：配置 PUBLIC_FILE_BASE_URL -> 走 source_type=1 一次性签名链接，下载 2 次后自动销毁
    let capturedImageUrl = '';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'TOK-URL-1', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/ocr_sync')) {
        const att = (body.attachments as Array<Record<string, unknown>>)[0]!;
        expect(att.source_type).toBe(1);
        capturedImageUrl = String(att.image_url ?? '');
        return new Response(
          JSON.stringify({
            code: 0,
            data: { success_list: [{ fb_inv_id: 'FID-URL-888' }] },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
        const cost = body.cost as Record<string, unknown>;
        expect(cost.invoice_setting).toBe(1);
        expect(cost.invoice_info_list).toEqual(['FID-URL-888']);
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const { runtime } = await bootApp({
        appEnv: 'sandbox',
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'id-1',
        fenbeitongAppKey: 'key-1',
        fenbeitongExpenseOnlyMode: true,
        publicFileBaseUrl: 'https://reimb-test.example.com',
      });
      runtime.repo.upsertOrganizations([
        {
          id: 'ORG-URL',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: 'DEPT-1',
          organizationName: '测试公司',
          legalEntityId: 'LE-1',
          legalEntityName: '测试公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      runtime.repo.upsertEmployees('sandbox', [
        {
          employeeId: 'EMP-URL-1',
          tenantId: DEFAULT_TENANT_ID,
          name: '测试员',
          departmentId: 'DEPT-1',
          departmentName: '财务部',
          organizationId: 'DEPT-1',
          legalEntityId: 'LE-1',
          legalEntityName: '测试公司',
          allowedCategoryIds: ['*'],
          isMock: false,
        },
      ]);
      runtime.repo.upsertCategories([
        {
          id: 'CAT-TAXI',
          environment: 'sandbox',
          code: 'CAT-TAXI',
          name: '交通费',
          description: '',
          legalEntityIds: [],
          version: 'V1',
          isMock: false,
          syncedAt: now,
        },
      ]);

      const actor: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: 'EMP-URL-1',
        organizationId: 'DEPT-1',
        legalEntityId: 'LE-1',
        environment: 'sandbox',
      };
      const t1 = runtime.service.createTask(actor, '测试 URL 推票');
      runtime.service.uploadFile(actor, t1.task.id, {
        originalName: 'demo.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
      });
      const rec1 = await runtime.service.recognizeTask(actor, t1.task.id);
      runtime.service.patchDraft(actor, t1.task.id, {
        expectedRevision: rec1.draft.revision,
        legalEntityId: 'LE-1',
        purpose: '交通测试',
        invoices: [
          {
            invoiceId: rec1.invoices[0]!.id,
            invoiceNumber: '26450000111122223333',
            invoiceDate: '2026-11-20',
            buyerName: '测试公司',
            buyerTaxNumber: '914503001988888888',
            goodsName: '*运输服务*客运服务费',
            amount: '40.18',
            taxAmount: '1.21',
            totalAmount: '41.39',
          },
        ],
        items: [
          {
            ...rec1.draft.items[0]!,
            categoryId: 'CAT-TAXI',
            amount: '41.39',
            purpose: '交通测试',
          },
        ],
      });
      const pv1 = runtime.service.createConfirmationPreview(actor, t1.task.id);
      const cf1 = await runtime.service.confirmTask(
        actor,
        t1.task.id,
        {
          token: pv1.token,
          nonce: pv1.nonce,
          expectedRevision: pv1.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );
      expect(cf1.task.status).toBe('SUBMITTED');
      expect(capturedImageUrl).toMatch(
        /^https:\/\/reimb-test\.example\.com\/api\/public\/temp-files\/[0-9a-f]{64}\/invoice\.pdf$/
      );

      // 验证该持久化公网原件链接支持分贝通后台归档与财务审批人多次长期查看（20 次均 200 且持久化落库），随机伪造令牌返回 404
      const tempPath = capturedImageUrl.replace('https://reimb-test.example.com', '');
      const tokenMatch = tempPath.match(/\/api\/public\/temp-files\/([0-9a-f]{64})\//);
      expect(tokenMatch?.[1]).toBeTruthy();
      expect(runtime.repo.getPublicFileToken(tokenMatch![1]!)).not.toBeNull();
      for (let i = 0; i < 20; i += 1) {
        const dl = await runtime.app.inject({ method: 'GET', url: tempPath });
        expect(dl.statusCode).toBe(200);
        expect(dl.headers['content-type']).toContain('application/pdf');
        expect(dl.headers['access-control-allow-origin']).toBe('*');
        expect(dl.headers['cross-origin-resource-policy']).toBe('cross-origin');
      }
      const dlHead = await runtime.app.inject({ method: 'HEAD', url: tempPath });
      expect(dlHead.statusCode).toBe(200);
      expect(dlHead.headers['access-control-allow-origin']).toBe('*');
      const dlOpt = await runtime.app.inject({
        method: 'OPTIONS',
        url: tempPath,
        headers: { origin: 'https://webapp.fenbeitong.com' },
      });
      expect(dlOpt.statusCode).toBe(204);
      expect(dlOpt.headers['access-control-allow-origin']).toBe('*');
      const dlInvalid = await runtime.app.inject({
        method: 'GET',
        url: `/api/public/temp-files/${'0'.repeat(64)}/invoice.pdf`,
      });
      expect(dlInvalid.statusCode).toBe(404);

      // 场景 B：未配置 PUBLIC_FILE_BASE_URL 且 ocr_sync 返回 413 -> 自动降级并继续创建待报销费用单
      let capturedCostOn413: Record<string, unknown> | null = null;
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        if (url.endsWith('/openapi/auth/getToken')) {
          return new Response(
            JSON.stringify({ code: 0, data: { access_token: 'TOK-413-1', expires_in: 7200 } }),
            { status: 200 }
          );
        }
        if (url.endsWith('/openapi/reimbursement/invoice/v1/ocr_sync')) {
          return new Response(
            JSON.stringify({ code: 413, msg: 'Request Entity Too Large' }),
            { status: 200 }
          );
        }
        if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
          capturedCostOn413 = body.cost as Record<string, unknown>;
          return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
        }
        return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
      }) as typeof fetch;

      const { runtime: rt413 } = await bootApp({
        appEnv: 'sandbox',
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'id-2',
        fenbeitongAppKey: 'key-2',
        fenbeitongExpenseOnlyMode: true,
        publicFileBaseUrl: '',
      });
      rt413.repo.upsertOrganizations([
        {
          id: 'ORG-413',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: 'DEPT-1',
          organizationName: '测试公司',
          legalEntityId: 'LE-1',
          legalEntityName: '测试公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      rt413.repo.upsertEmployees('sandbox', [
        {
          employeeId: 'EMP-413-1',
          tenantId: DEFAULT_TENANT_ID,
          name: '测试员',
          departmentId: 'DEPT-1',
          departmentName: '财务部',
          organizationId: 'DEPT-1',
          legalEntityId: 'LE-1',
          legalEntityName: '测试公司',
          allowedCategoryIds: ['*'],
          isMock: false,
        },
      ]);
      rt413.repo.upsertCategories([
        {
          id: 'CAT-TAXI',
          environment: 'sandbox',
          code: 'CAT-TAXI',
          name: '交通费',
          description: '',
          legalEntityIds: [],
          version: 'V1',
          isMock: false,
          syncedAt: now,
        },
      ]);
      const actor413: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: 'EMP-413-1',
        organizationId: 'DEPT-1',
        legalEntityId: 'LE-1',
        environment: 'sandbox',
      };
      const t2 = rt413.service.createTask(actor413, '测试 413 降级');
      rt413.service.uploadFile(actor413, t2.task.id, {
        originalName: 'real.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
      });
      const rec2 = await rt413.service.recognizeTask(actor413, t2.task.id);
      rt413.service.patchDraft(actor413, t2.task.id, {
        expectedRevision: rec2.draft.revision,
        legalEntityId: 'LE-1',
        purpose: '市内交通费',
        invoices: [
          {
            invoiceId: rec2.invoices[0]!.id,
            invoiceNumber: '26450000111122223333',
            invoiceDate: '2026-11-16',
            buyerName: '测试公司',
            buyerTaxNumber: '914503001988888888',
            goodsName: '*运输服务*客运服务费',
            amount: '40.18',
            taxAmount: '1.21',
            totalAmount: '41.39',
          },
        ],
        items: [
          {
            ...rec2.draft.items[0]!,
            categoryId: 'CAT-TAXI',
            amount: '41.39',
            purpose: '2026-11-16 客运服务费',
          },
        ],
      });
      const pv2 = rt413.service.createConfirmationPreview(actor413, t2.task.id);
      const cf2 = await rt413.service.confirmTask(
        actor413,
        t2.task.id,
        {
          token: pv2.token,
          nonce: pv2.nonce,
          expectedRevision: pv2.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );
      expect(cf2.task.status).toBe('SUBMITTED');
      expect(cf2.task.approvalStatus).toBe('NOT_SUBMITTED');
      const attStep = cf2.steps.find((s) => s.stepType === 'UPLOAD_ATTACHMENT');
      expect(attStep?.externalStatus).toBe('SKIPPED_413_NO_PUBLIC_URL');
      expect(capturedCostOn413).not.toBeNull();
      expect(capturedCostOn413!.invoice_setting).toBe(1);
      expect(capturedCostOn413!.invoice_info_list).toBeUndefined();
      expect(capturedCostOn413!.third_invoice_info_list).toEqual([
        {
          inv_no: '26450000111122223333',
          deductible_tax: 1.21,
          tax_rate: 3,
          inv_type: 10130,
        },
      ]);
      expect(String(capturedCostOn413!.detail)).toContain('原PDF待补附');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('方案A 票夹优先匹配 (id=473 available_list): 命中票夹已有发票自动绕过ocr_sync故障并直接绑定fb_inv_id建待报销单', async () => {
    const origFetch = globalThis.fetch;
    const now = new Date().toISOString();
    let ocrSyncCalled = false;
    let capturedCostBody: Record<string, unknown> | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'TOK-WALLET-1', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/available_list')) {
        // 验证传的是 5 位类别 code "10010"，而非 24 位 form_id
        expect((body.cost_category_id_info as Record<string, unknown>).id).toBe('10010');
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '成功',
            data: {
              valid_invoice_list: [
                {
                  fb_inv_id: 'FID-WALLET-MATCHED-01',
                  inv_no: '26447000002304925477',
                  inv_type: 10130,
                  total_price_plus_tax: 41.39,
                  total_amount: 40.18,
                  tax_amount: 1.21,
                  issued_date: '2026-11-16',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/ocr_sync')) {
        ocrSyncCalled = true;
        return new Response(JSON.stringify({ code: 500, msg: '系统繁忙，请稍后' }), { status: 200 });
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
        capturedCostBody = body.cost as Record<string, unknown>;
        return new Response(JSON.stringify({ code: 0, msg: '成功', data: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const { runtime } = await bootApp({
        appEnv: 'sandbox',
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'id-w',
        fenbeitongAppKey: 'key-w',
        fenbeitongExpenseOnlyMode: true,
        publicFileBaseUrl: 'https://reimb.example.com',
      });
      runtime.repo.upsertOrganizations([
        {
          id: 'ORG-W',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: 'DEPT-W',
          organizationName: '示例食品集团有限公司',
          legalEntityId: 'LE-W',
          legalEntityName: '示例食品集团有限公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      runtime.repo.upsertEmployees('sandbox', [
        {
          employeeId: '22612468691004131',
          tenantId: DEFAULT_TENANT_ID,
          name: '秦辉',
          departmentId: '67f3436c7875587e7d9c611b',
          departmentName: '饲料板块',
          organizationId: '67f3436c7875587e7d9c611b',
          legalEntityId: 'LE-W',
          legalEntityName: '示例食品集团有限公司',
          allowedCategoryIds: ['*'],
          isMock: false,
        },
      ]);
      runtime.repo.upsertCategories([
        {
          id: '600000000000000000000002',
          environment: 'sandbox',
          code: '10010',
          name: '交通费',
          description: '分组：饲料-差旅费用类',
          legalEntityIds: [],
          version: 'OPENAPI-V1',
          isMock: false,
          syncedAt: now,
        },
      ]);

      const actor: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: '22612468691004131',
        organizationId: '67f3436c7875587e7d9c611b',
        legalEntityId: 'LE-W',
        environment: 'sandbox',
      };
      const t = runtime.service.createTask(actor, '交通费报销');
      runtime.service.uploadFile(actor, t.task.id, {
        originalName: 'taxi.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
      });
      const rec = await runtime.service.recognizeTask(actor, t.task.id);
      runtime.service.patchDraft(actor, t.task.id, {
        expectedRevision: rec.draft.revision,
        legalEntityId: 'LE-W',
        purpose: '因公交通费',
        invoices: [
          {
            invoiceId: rec.invoices[0]!.id,
            invoiceNumber: '26447000002304925477',
            invoiceDate: '2026-11-16',
            buyerName: '示例食品集团有限公司',
            buyerTaxNumber: '914503001988888888',
            goodsName: '*交通运输服务*客运服务费',
            amount: '40.18',
            taxAmount: '1.21',
            totalAmount: '41.39',
          },
        ],
        items: [
          {
            ...rec.draft.items[0]!,
            categoryId: '600000000000000000000002',
            amount: '41.39',
            purpose: '2026-11-16 客运服务费',
          },
        ],
      });

      const pv = runtime.service.createConfirmationPreview(actor, t.task.id);
      const cf = await runtime.service.confirmTask(
        actor,
        t.task.id,
        {
          token: pv.token,
          nonce: pv.nonce,
          expectedRevision: pv.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );

      expect(ocrSyncCalled).toBe(false);
      expect(cf.task.status).toBe('SUBMITTED');
      expect(cf.task.approvalStatus).toBe('NOT_SUBMITTED');
      const attStep = cf.steps.find((s) => s.stepType === 'UPLOAD_ATTACHMENT');
      expect(attStep?.externalStatus).toBe('MATCHED_WALLET_INVOICE');
      expect(attStep?.externalObjectId).toBe('FID-WALLET-MATCHED-01');
      expect(capturedCostBody).not.toBeNull();
      expect(capturedCostBody!.invoice_setting).toBe(1);
      expect(capturedCostBody!.invoice_info_list).toEqual(['FID-WALLET-MATCHED-01']);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('方案A 动态自定义费用归属: 首次建单提示自定义归属必填时自动拉取档案并精准匹配管理费用_差旅费与集团职能完成建单', async () => {
    const origFetch = globalThis.fetch;
    const now = new Date().toISOString();
    let createCostCalls = 0;
    let finalCostBody: Record<string, unknown> | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'TOK-ARC-1', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/available_list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            msg: '成功',
            data: {
              valid_invoice_list: [
                {
                  fb_inv_id: 'FID72741653645634027524342202817',
                  inv_no: '26327000002061439346',
                  inv_type: 10130,
                  total_price_plus_tax: 18.73,
                  total_amount: 18.18,
                  tax_amount: 0.55,
                  issued_date: '2026-11-24',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/archive/v1/list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              archives: [
                { id: '600000000000000000000011', name: '饲料费用科目', type: 1 },
                { id: '600000000000000000000013', name: '饲料-费用承担部门', type: 1 },
                { id: '600000000000000000000012', name: '子板块费用科目', type: 1 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/department/v1/list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              departments: [
                { id: 'ROOT', name: '示例食品集团有限公司' },
                { id: 'PARENT', name: '集团总部职能', parent_id: 'ROOT' },
                { id: '67f3436c7875587e7d9c611b', name: '集团信息', parent_id: 'PARENT' },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/archive_project/v1/list')) {
        const aid = String(body.archive_id ?? '');
        if (aid === '600000000000000000000011') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                projects: [
                  { id: '600000000000000000000101', code: '6601.003', name: '销售费用_差旅费' },
                  { id: '600000000000000000000102', code: '6602.014', name: '管理费用_差旅费' },
                ],
              },
            }),
            { status: 200 }
          );
        }
        if (aid === '600000000000000000000013') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                projects: [
                  { id: '690d5ead2a964e577448771f', name: '生产部' },
                  { id: '690d687d2a964e577448814a', name: '集团职能' },
                ],
              },
            }),
            { status: 200 }
          );
        }
        if (aid === '600000000000000000000012') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                projects: [
                  { id: '681b1e9f7875587e7da1c490', name: '管理费用_差旅费_后勤' },
                  { id: '681b1e9f7875587e7da1c492', name: '管理费用_差旅费_科室差旅' },
                ],
              },
            }),
            { status: 200 }
          );
        }
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
        createCostCalls += 1;
        if (createCostCalls === 1) {
          return new Response(
            JSON.stringify({
              code: 1,
              msg: '部分错误,详情参见data',
              data: {
                cost: {
                  error_msg:
                    '费用归属「饲料费用项目,费用产生部门,子板块费用项目」必填,请核对后重新提交',
                },
              },
            }),
            { status: 200 }
          );
        }
        finalCostBody = body.cost as Record<string, unknown>;
        return new Response(JSON.stringify({ code: 0, msg: '成功', data: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const { runtime } = await bootApp({
        appEnv: 'sandbox',
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'id-arc',
        fenbeitongAppKey: 'key-arc',
        fenbeitongExpenseOnlyMode: true,
      });
      runtime.repo.upsertOrganizations([
        {
          id: 'ORG-ARC',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: '67f3436c7875587e7d9c611b',
          organizationName: '示例食品集团有限公司',
          legalEntityId: 'LE-ARC',
          legalEntityName: '示例食品集团有限公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      runtime.repo.upsertEmployees('sandbox', [
        {
          employeeId: '22612468691004131',
          tenantId: DEFAULT_TENANT_ID,
          name: '秦辉',
          departmentId: '67f3436c7875587e7d9c611b',
          departmentName: '集团信息',
          organizationId: '67f3436c7875587e7d9c611b',
          legalEntityId: 'LE-ARC',
          legalEntityName: '示例食品集团有限公司',
          allowedCategoryIds: ['*'],
          isMock: false,
        },
      ]);
      runtime.repo.upsertCategories([
        {
          id: '600000000000000000000002',
          environment: 'sandbox',
          code: '10010',
          name: '交通费',
          description: '分组：饲料-差旅费用类',
          legalEntityIds: [],
          version: 'OPENAPI-V1',
          isMock: false,
          syncedAt: now,
        },
      ]);

      const actor: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: '22612468691004131',
        organizationId: '67f3436c7875587e7d9c611b',
        legalEntityId: 'LE-ARC',
        environment: 'sandbox',
      };
      const t = runtime.service.createTask(actor, '高德打车报销');
      runtime.service.uploadFile(actor, t.task.id, {
        originalName: 'gaode.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
      });
      const rec = await runtime.service.recognizeTask(actor, t.task.id);
      runtime.service.patchDraft(actor, t.task.id, {
        expectedRevision: rec.draft.revision,
        legalEntityId: 'LE-ARC',
        purpose: '高德打车报销',
        invoices: [
          {
            invoiceId: rec.invoices[0]!.id,
            invoiceNumber: '26327000002061439346',
            invoiceDate: '2026-11-24',
            buyerName: '示例食品集团有限公司',
            buyerTaxNumber: '914503001988888888',
            goodsName: '*交通运输服务*客运服务费',
            amount: '18.18',
            taxAmount: '0.55',
            totalAmount: '18.73',
          },
        ],
        items: [
          {
            ...rec.draft.items[0]!,
            categoryId: '600000000000000000000002',
            amount: '18.73',
            purpose: '高德打车报销',
          },
        ],
      });

      const pv = runtime.service.createConfirmationPreview(actor, t.task.id);
      const cf = await runtime.service.confirmTask(
        actor,
        t.task.id,
        {
          token: pv.token,
          nonce: pv.nonce,
          expectedRevision: pv.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );

      expect(createCostCalls).toBe(2);
      expect(cf.task.status).toBe('SUBMITTED');
      expect(cf.task.approvalStatus).toBe('NOT_SUBMITTED');
      expect(finalCostBody).not.toBeNull();
      const attrs = finalCostBody!.cost_attributions as Array<{
        type: number;
        archive_id?: string;
        details: Array<{ id?: string; weight?: number }>;
      }>;
      expect(attrs).toHaveLength(4);
      expect(attrs.find((a) => a.archive_id === '600000000000000000000011')?.details[0]?.id).toBe(
        '600000000000000000000102'
      );
      expect(attrs.find((a) => a.archive_id === '600000000000000000000013')?.details[0]?.id).toBe(
        '690d687d2a964e577448814a'
      );
      expect(attrs.find((a) => a.archive_id === '600000000000000000000012')?.details[0]?.id).toBe(
        '681b1e9f7875587e7da1c492'
      );
      const expStep = cf.steps.find((s) => s.stepType === 'CREATE_EXPENSE');
      expect(String(expStep?.reconciliationInfo?.note ?? '')).toContain('管理费用_差旅费');
      expect(String(expStep?.reconciliationInfo?.note ?? '')).toContain('集团职能');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('四步引导工作流: 拉取分贝通费用模板与自定义归属(集团职能优先于企管部)、上传佐证材料并挂入FYFJ__c推送', async () => {
    const origFetch = globalThis.fetch;
    const now = new Date().toISOString();
    let capturedCostBody: Record<string, unknown> | null = null;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'TOK-WIZ-1', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/common/custom_form/v1/form_detail')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              business_controls: [
                { id: 'expense_category_desc', name: '费用描述', title: '费用描述', required: 1 },
                { id: 'invoice_info', name: '发票', title: '发票', required: 1 },
                { id: 'cost_attribution_group_info', name: '费用归属', title: '费用归属', required: 1 },
              ],
              base_controls: [],
              global_controls: [
                { id: 'FYFJ__c', type: 'control_attachment', name: '费用附件', title: '费用附件', required: 0 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/archive/v1/list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              archives: [
                { id: 'ARC-SUBJ', name: '饲料费用科目', type: 1 },
                { id: 'ARC-DEPT', name: '饲料-费用承担部门', type: 1 },
                { id: 'ARC-JC', name: '子板块费用科目', type: 1 },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/department/v1/list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              departments: [
                { id: 'ROOT', name: '示例食品集团有限公司' },
                { id: 'PARENT', name: '集团总部职能', parent_id: 'ROOT' },
                { id: 'DEPT-INFO', name: '集团信息', parent_id: 'PARENT' },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/archive_project/v1/list')) {
        const aid = String(body.archive_id ?? '');
        if (aid === 'ARC-SUBJ') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { projects: [{ id: 'P-TRAVEL', code: '6602.014', name: '管理费用_差旅费' }] },
            }),
            { status: 200 }
          );
        }
        if (aid === 'ARC-DEPT') {
          // 刻意把“企管部”排在“集团职能”前面，验证优先级修复后依然准确推荐“集团职能”
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                projects: [
                  { id: 'P-QIGUAN', name: '企管部' },
                  { id: 'P-HQ', name: '集团职能' },
                ],
              },
            }),
            { status: 200 }
          );
        }
        if (aid === 'ARC-JC') {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { projects: [{ id: 'P-JC-TRAVEL', name: '管理费用_差旅费_科室差旅' }] },
            }),
            { status: 200 }
          );
        }
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/available_list')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              valid_invoice_list: [
                {
                  fb_inv_id: 'FID-WIZ-999',
                  inv_no: '26327000002061439346',
                  total_price_plus_tax: 18.73,
                  issued_date: '2026-11-24',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/custom_cost/v1/create')) {
        capturedCostBody = body.cost as Record<string, unknown>;
        return new Response(JSON.stringify({ code: 0, msg: '成功', data: {} }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const wizSessionSecret = 'sandbox-wizard-session-secret-02';
      const { runtime } = await bootApp({
        appEnv: 'sandbox',
        sessionSecret: wizSessionSecret,
        fenbeitongBaseUrl: 'https://openapi-fat2.fenbeijinfu.com',
        fenbeitongAppId: 'id-wiz',
        fenbeitongAppKey: 'key-wiz',
        fenbeitongExpenseOnlyMode: true,
        publicFileBaseUrl: 'https://reimb.example.com',
      });
      const wizEmpCookie = `ai_reimb_session=${signSessionToken(
        {
          authType: 'dingtalk',
          employeeId: '22612468691004131',
          dingtalkUserId: 'dt-22612468691004131',
          isAdmin: false,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        deriveSessionSecret([wizSessionSecret])
      )}`;
      runtime.repo.upsertOrganizations([
        {
          id: 'ORG-WIZ',
          tenantId: DEFAULT_TENANT_ID,
          environment: 'sandbox',
          organizationId: 'DEPT-INFO',
          organizationName: '示例食品集团有限公司',
          legalEntityId: 'LE-WIZ',
          legalEntityName: '示例食品集团有限公司',
          taxNumber: '914503001988888888',
          isMock: false,
        },
      ]);
      runtime.repo.upsertEmployees('sandbox', [
        {
          employeeId: '22612468691004131',
          tenantId: DEFAULT_TENANT_ID,
          name: '秦辉',
          departmentId: 'DEPT-INFO',
          departmentName: '集团信息',
          organizationId: 'DEPT-INFO',
          legalEntityId: 'LE-WIZ',
          legalEntityName: '示例食品集团有限公司',
          allowedCategoryIds: ['*'],
          isMock: false,
        },
      ]);
      runtime.repo.upsertCategories([
        {
          id: '600000000000000000000002',
          environment: 'sandbox',
          code: '10010',
          name: '交通费',
          description: '分组：饲料-差旅费用类',
          legalEntityIds: [],
          version: 'OPENAPI-V1',
          isMock: false,
          syncedAt: now,
        },
      ]);

      const actor: ActorContext = {
        tenantId: DEFAULT_TENANT_ID,
        employeeId: '22612468691004131',
        organizationId: 'DEPT-INFO',
        legalEntityId: 'LE-WIZ',
        environment: 'sandbox',
      };
      const t = runtime.service.createTask(actor, '');
      runtime.service.uploadFile(actor, t.task.id, {
        originalName: 'invoice.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
      });
      const rec = await runtime.service.recognizeTask(actor, t.task.id);
      runtime.service.patchDraft(actor, t.task.id, {
        expectedRevision: rec.draft.revision,
        legalEntityId: 'LE-WIZ',
        purpose: '市内打车',
        invoices: [
          {
            invoiceId: rec.invoices[0]!.id,
            invoiceNumber: '26327000002061439346',
            invoiceDate: '2026-11-24',
            buyerName: '示例食品集团有限公司',
            buyerTaxNumber: '914503001988888888',
            goodsName: '*交通运输服务*客运服务费',
            amount: '18.18',
            taxAmount: '0.55',
            totalAmount: '18.73',
          },
        ],
        items: [
          {
            ...rec.draft.items[0]!,
            categoryId: '600000000000000000000002',
            amount: '18.73',
            purpose: '市内打车',
          },
        ],
      });

      // 1. 拉取分贝通费用模板、自定义归属下拉与票夹状态（M1.5.1：需本人员工会话）
      const tplRes = await runtime.app.inject({
        method: 'GET',
        url: `/api/fenbeitong/expense-template?categoryId=600000000000000000000002&taskId=${t.task.id}`,
        headers: { cookie: wizEmpCookie },
      });
      expect(tplRes.statusCode).toBe(200);
      const tplBody = tplRes.json();
      expect(tplBody.template.attachmentControlId).toBe('FYFJ__c');
      expect(tplBody.walletMatches[0]?.matched).toBe(true);
      expect(tplBody.walletMatches[0]?.fbInvId).toBe('FID-WIZ-999');
      const deptSpec = tplBody.template.customAttributions.find(
        (a: { archiveId: string }) => a.archiveId === 'ARC-DEPT'
      );
      expect(deptSpec.recommendedProjectName).toBe('集团职能');

      // 2. 上传打车行程单佐证附件（不干扰发票校验）
      const supRes = runtime.service.uploadSupportingFile(actor, t.task.id, {
        originalName: 'trip-itinerary.pdf',
        mimeType: 'application/pdf',
        buffer: buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!),
        label: '网约车/打车行程单',
      });
      expect(supRes.detail.validation.canConfirm).toBe(true);

      // 3. 保存用户核对确认后的自定义归属并推送
      const afterSup = runtime.service.getTaskDetail(actor, t.task.id);
      runtime.service.patchDraft(actor, t.task.id, {
        expectedRevision: afterSup.draft.revision,
        items: [
          {
            ...afterSup.draft.items[0]!,
            fields: {
              ...afterSup.draft.items[0]!.fields,
              paymentDate: '2026-11-24',
              attachmentControlId: 'FYFJ__c',
              customAttributions: [
                { archiveId: 'ARC-SUBJ', projectId: 'P-TRAVEL', archiveName: '饲料费用科目', projectName: '管理费用_差旅费' },
                { archiveId: 'ARC-DEPT', projectId: 'P-HQ', archiveName: '饲料-费用承担部门', projectName: '集团职能' },
                { archiveId: 'ARC-JC', projectId: 'P-JC-TRAVEL', archiveName: '子板块费用科目', projectName: '管理费用_差旅费_科室差旅' },
              ],
            },
          },
        ],
      });

      const pv = runtime.service.createConfirmationPreview(actor, t.task.id);
      const cf = await runtime.service.confirmTask(
        actor,
        t.task.id,
        {
          token: pv.token,
          nonce: pv.nonce,
          expectedRevision: pv.summary.revision,
          confirmedByUser: true,
        },
        { waitForExecution: true }
      );
      expect(cf.task.status).toBe('SUBMITTED');
      expect(capturedCostBody).not.toBeNull();
      const attachments = capturedCostBody!.attachments as Array<{ id: string; url: string }>;
      expect(attachments).toHaveLength(1);
      expect(attachments[0]!.id).toBe('FYFJ__c');
      expect(attachments[0]!.url).toMatch(
        /^https:\/\/reimb\.example\.com\/api\/public\/temp-files\/[0-9a-f]{64}\/attachment\.pdf$/
      );
      const attrs = capturedCostBody!.cost_attributions as Array<{
        archive_id?: string;
        details: Array<{ id?: string }>;
      }>;
      expect(attrs.find((a) => a.archive_id === 'ARC-DEPT')?.details[0]?.id).toBe('P-HQ');
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('任务中文业务命名与单条删除/清空接口：自动生成易读中文标题，且删除仅清本人本地任务', async () => {
    const { runtime } = await bootApp();
    const t1 = runtime.service.createTask(EMP1, '');
    expect(t1.task.displayTitle).toMatch(/^新报销单/);
    expect(t1.task.statusLabel).toBe('待上传');

    // 上传样例并识别后，标题自动升级为「类别/品名 · ¥金额（日期）」
    runtime.service.loadMockSampleIntoTask(EMP1, t1.task.id, 'SAMPLE_TRAVEL_MEAL');
    const rec = await runtime.service.recognizeTask(EMP1, t1.task.id);
    expect(rec.task.displayTitle).toContain('¥');
    expect(rec.task.displayTitle).not.toContain('TSK-');
    expect(rec.task.invoiceCount).toBe(1);

    // 另一位员工建一个单，验证清空 EMP1 不会误伤 EMP2
    const emp2Task = runtime.service.createTask(EMP2, '上海分公司测试');

    // EMP1 再建一个空单，通过 HTTP DELETE 分别测试单条删除和批量清空
    const t2 = runtime.service.createTask(EMP1, '');
    const listBefore = await runtime.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(listBefore.statusCode).toBe(200);
    expect(listBefore.json().tasks).toHaveLength(2);

    const delOne = await runtime.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${t2.task.id}`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(delOne.statusCode).toBe(200);
    expect(delOne.json().deleted).toBe(true);

    const clearAll = await runtime.app.inject({
      method: 'DELETE',
      url: '/api/tasks',
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(clearAll.statusCode).toBe(200);
    expect(clearAll.json().deletedCount).toBe(1);

    const listAfter = await runtime.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { 'x-mock-employee-id': EMP1.employeeId },
    });
    expect(listAfter.json().tasks).toHaveLength(0);

    // EMP2 的任务安然无恙
    const emp2List = await runtime.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { 'x-mock-employee-id': EMP2.employeeId },
    });
    expect(emp2List.json().tasks).toHaveLength(1);
    expect(emp2List.json().tasks[0].id).toBe(emp2Task.task.id);
  });

  it('钉钉双模门禁与手机号免登：未登录401、普通浏览器校验htpasswd、钉钉免登锁本人防越权', async () => {
    const { writeFileSync } = await import('node:fs');
    const { createHash } = await import('node:crypto');
    const paths = createTempPaths();
    const htpasswdPath = join(paths.dir, '.htpasswd');
    const shaHash = (pw: string) =>
      `{SHA}${createHash('sha1').update(pw, 'utf8').digest('base64')}`;
    writeFileSync(
      htpasswdPath,
      `admin:${shaHash('AdminPass#1')}\nbiztest:${shaHash('BizPass#2')}\n`,
      'utf8'
    );

    // 模拟钉钉服务端：免登 code 换取 userid + 员工详情（含手机号）
    const mockDtFetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes('/gettoken')) {
        return new Response(
          JSON.stringify({ errcode: 0, errmsg: 'ok', access_token: 'DT-TOK-1', expires_in: 7200 }),
          { status: 200 }
        );
      }
      if (url.includes('/topapi/v2/user/getuserinfo')) {
        return new Response(
          JSON.stringify({ errcode: 0, errmsg: 'ok', result: { userid: 'EMP-MOCK-001', name: '张明' } }),
          { status: 200 }
        );
      }
      if (url.includes('/topapi/v2/user/get')) {
        return new Response(
          JSON.stringify({
            errcode: 0,
            errmsg: 'ok',
            result: { userid: 'EMP-MOCK-001', name: '张明', mobile: '13800138000' },
          }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ errcode: 0 }), { status: 200 });
    }) as typeof fetch;

    const runtime = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: paths.databaseUrl,
        fileStoragePath: paths.fileStoragePath,
        enableProductionWrites: false,
        ocrProvider: 'manual',
        llmProvider: 'disabled',
        authHtpasswdFile: htpasswdPath,
        modelSettingsAdminRequired: true,
        dingtalkCorpId: 'dingTESTCORP',
        dingtalkClientId: 'dingTESTCLIENT',
        dingtalkClientSecret: 'dt-secret-test',
        dingtalkStreamEnabled: false,
      },
      { enableLogger: false, dingtalkFetchImpl: mockDtFetch }
    );
    activeRuntimes.push(runtime);

    // 1. 未登录匿名访问业务 API 严格返回 401
    const unauthTasks = await runtime.app.inject({ method: 'GET', url: '/api/tasks' });
    expect(unauthTasks.statusCode).toBe(401);

    // 2. /api/auth/me 白名单可见且不泄露密钥
    const meAnon = await runtime.app.inject({ method: 'GET', url: '/api/auth/me' });
    expect(meAnon.statusCode).toBe(200);
    expect(meAnon.json().authRequired).toBe(true);
    expect(meAnon.json().authenticated).toBe(false);
    expect(meAnon.json().dingtalk.corpId).toBe('dingTESTCORP');
    expect(meAnon.body).not.toContain('dt-secret-test');

    // 3. 普通浏览器账号密码登录：错误密码 401，正确密码签发 HttpOnly Cookie
    const badLogin = await runtime.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'wrong' },
    });
    expect(badLogin.statusCode).toBe(401);

    const adminLogin = await runtime.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'AdminPass#1' },
    });
    expect(adminLogin.statusCode).toBe(200);
    const adminCookie = String(adminLogin.headers['set-cookie'] ?? '').split(';')[0]!;
    expect(adminCookie).toContain('ai_reimb_session=');

    const adminSettings = await runtime.app.inject({
      method: 'GET',
      url: '/api/settings/llm',
      headers: { cookie: adminCookie },
    });
    expect(adminSettings.statusCode).toBe(200);

    // 4. 钉钉免登：自动识别为 EMP-MOCK-001，跳过密码框直接进工作台，且严格锁定本人防越权
    const dtLogin = await runtime.app.inject({
      method: 'POST',
      url: '/api/auth/dingtalk/login',
      payload: { code: 'valid-dd-auth-code' },
    });
    expect(dtLogin.statusCode).toBe(200);
    expect(dtLogin.json().ok).toBe(true);
    expect(dtLogin.json().employee.employeeId).toBe('EMP-MOCK-001');
    const dtCookie = String(dtLogin.headers['set-cookie'] ?? '').split(';')[0]!;
    expect(dtCookie).toContain('ai_reimb_session=');

    // 钉钉普通员工尝试伪造 header 切到 EMP-MOCK-002 创建任务，服务端强制锁定仍归属 EMP-MOCK-001
    const dtCreate = await runtime.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: {
        cookie: dtCookie,
        'x-mock-employee-id': 'EMP-MOCK-002',
      },
      payload: { purpose: '钉钉本人报销测试' },
    });
    expect(dtCreate.statusCode).toBe(201);
    expect(dtCreate.json().task.employeeId).toBe('EMP-MOCK-001');

    // 钉钉普通员工禁止查看/修改管理员模型设置
    const dtSettings = await runtime.app.inject({
      method: 'GET',
      url: '/api/settings/llm',
      headers: { cookie: dtCookie },
    });
    expect(dtSettings.statusCode).toBe(403);
  });

  it('批量发票按「相同费用类别 + 供应商」自动汇总合并与手动拆分/重排', async () => {
    const { runtime } = await bootApp();
    const { service } = runtime;

    const makeInvoicePdf = (fields: {
      invoiceNumber: string;
      invoiceDate: string;
      sellerName: string;
      sellerTaxNumber: string;
      goodsName: string;
      amount: string;
      taxAmount: string;
      totalAmount: string;
    }) =>
      buildMockSamplePdfBuffer({
        sampleId: `CUSTOM_${fields.invoiceNumber}`,
        label: fields.goodsName,
        description: '',
        fileName: `${fields.invoiceNumber}.pdf`,
        defaultPurpose: '',
        fields: {
          invoiceType: '电子发票（普通发票）',
          invoiceNumber: fields.invoiceNumber,
          invoiceCode: null,
          invoiceDate: fields.invoiceDate,
          buyerName: '星辰科技集团有限公司（MOCK）',
          buyerTaxNumber: '91110108MA00MOCK01',
          sellerName: fields.sellerName,
          sellerTaxNumber: fields.sellerTaxNumber,
          goodsName: fields.goodsName,
          amount: fields.amount,
          taxAmount: fields.taxAmount,
          totalAmount: fields.totalAmount,
          currency: 'CNY',
        },
      });

    const created = service.createTask(EMP1, '网约车打车与酒店住宿报销');
    // 1) 高德打车票 #1（交通费，供应商：高德打车，20.50）
    service.uploadFile(EMP1, created.task.id, {
      originalName: 'gaode-1.pdf',
      mimeType: 'application/pdf',
      buffer: makeInvoicePdf({
        invoiceNumber: '26450000000000000001',
        invoiceDate: '2026-11-20',
        sellerName: '高德出行科技有限公司',
        sellerTaxNumber: '91110105MA01GAODE1',
        goodsName: '*运输服务*客运服务费',
        amount: '19.90',
        taxAmount: '0.60',
        totalAmount: '20.50',
      }),
    });
    // 2) 高德打车票 #2（同类别交通费 + 同供应商高德打车，35.25 -> 应与 #1 合并为 55.75）
    service.uploadFile(EMP1, created.task.id, {
      originalName: 'gaode-2.pdf',
      mimeType: 'application/pdf',
      buffer: makeInvoicePdf({
        invoiceNumber: '26450000000000000002',
        invoiceDate: '2026-11-22',
        sellerName: '高德出行科技有限公司',
        sellerTaxNumber: '91110105MA01GAODE1',
        goodsName: '*运输服务*客运服务费',
        amount: '34.22',
        taxAmount: '1.03',
        totalAmount: '35.25',
      }),
    });
    // 3) 滴滴打车票 #3（同类别交通费 + 不同供应商滴滴，18.00 -> 应独立为 1 笔）
    service.uploadFile(EMP1, created.task.id, {
      originalName: 'didi-1.pdf',
      mimeType: 'application/pdf',
      buffer: makeInvoicePdf({
        invoiceNumber: '26450000000000000003',
        invoiceDate: '2026-11-23',
        sellerName: '滴滴出行科技有限公司',
        sellerTaxNumber: '91120116MA06DIDI01',
        goodsName: '*运输服务*客运服务费',
        amount: '17.48',
        taxAmount: '0.52',
        totalAmount: '18.00',
      }),
    });
    // 4) 亚朵酒店住宿票 #4（不同类别住宿费，320.00 -> 应独立为 1 笔）
    service.uploadFile(EMP1, created.task.id, {
      originalName: 'hotel-1.pdf',
      mimeType: 'application/pdf',
      buffer: makeInvoicePdf({
        invoiceNumber: '26450000000000000004',
        invoiceDate: '2026-11-22',
        sellerName: '桂林亚朵酒店管理有限公司',
        sellerTaxNumber: '91450300MA5HOTEL01',
        goodsName: '*住宿服务*客房住宿费',
        amount: '301.89',
        taxAmount: '18.11',
        totalAmount: '320.00',
      }),
    });

    const recognized = await service.recognizeTask(EMP1, created.task.id);
    expect(recognized.invoices).toHaveLength(4);
    // 4 张发票自动按「相同费用类别 + 供应商」合并为 3 笔单据
    expect(recognized.draft.items).toHaveLength(3);
    expect(recognized.draft.totalAmount).toBe('393.75');

    const gaodeItem = recognized.draft.items.find(
      (it) => it.fields.supplierName === '高德出行科技有限公司'
    );
    expect(gaodeItem).toBeDefined();
    expect(gaodeItem!.invoiceIds).toHaveLength(2);
    expect(gaodeItem!.amount).toBe('55.75');
    expect(gaodeItem!.purpose).toContain('2张');

    // 测试拆分为逐张报销（4 笔）再一键重新按类别+供应商汇总（回 3 笔）
    const splitRes = await runtime.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/group-items`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: { mode: 'per_invoice' },
    });
    expect(splitRes.statusCode).toBe(200);
    expect(splitRes.json().draft.items).toHaveLength(4);

    const regroupRes = await runtime.app.inject({
      method: 'POST',
      url: `/api/tasks/${created.task.id}/group-items`,
      headers: { 'x-mock-employee-id': EMP1.employeeId },
      payload: { mode: 'category_supplier' },
    });
    expect(regroupRes.statusCode).toBe(200);
    expect(regroupRes.json().draft.items).toHaveLength(3);
    expect(regroupRes.json().draft.totalAmount).toBe('393.75');
  });
});
