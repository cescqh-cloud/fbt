import { mkdtempSync, rmSync } from 'node:fs';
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
import {
  buildContextWindowMessages,
  truncateToolOutput,
} from '@ai-reimbursement/agent-core';
import {
  INITIAL_SQLITE_SQL,
  INVOICE_POOL_SQL,
  ORCHESTRATION_RUNS_SQL,
  SECURITY_RBAC_AUDIT_SQL,
  SqliteReimbursementRepository,
} from '@ai-reimbursement/database';
import { scoreExpenseItemCandidates } from '@ai-reimbursement/reimbursement-core';
import {
  DEFAULT_TENANT_ID,
  type ActorContext,
  type AgentSessionMessage,
  type ClassificationFeedback,
  type Role,
} from '@ai-reimbursement/shared';

const dirs: string[] = [];
const runtimes: AppRuntime[] = [];
const TEST_SESSION_SECRET = 'm153-learning-governance-secret-key-2026!';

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

function makeDir(prefix = 'ai-reimb-m153-'): string {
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

function grantRole(
  rt: AppRuntime,
  employeeId: string,
  role: Role,
  departmentIds: string[] = []
) {
  const now = new Date().toISOString();
  rt.repo.upsertRoleGrant({
    id: `RG-${employeeId}-${role}`,
    tenantId: DEFAULT_TENANT_ID,
    environment: rt.config.appEnv,
    subjectType: 'employee',
    subjectId: employeeId,
    role,
    scope: {
      legalEntityIds: [],
      departmentIds,
      allEntities: departmentIds.length === 0,
    },
    grantedBy: 'test-bootstrap',
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  });
}

function seedProdUsers(rt: AppRuntime) {
  const env = rt.config.appEnv;
  rt.repo.upsertOrganizations([
    {
      id: `ORG-${env}-HQ`,
      tenantId: DEFAULT_TENANT_ID,
      environment: env,
      organizationId: 'ORG-HQ',
      organizationName: '集团总部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      taxNumber: '91310000MA1TEST001',
      isMock: false,
    },
  ]);
  rt.repo.upsertEmployees(env, [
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
      employeeId: 'EMP-FIN',
      name: '财务审核员',
      organizationId: 'ORG-HQ',
      departmentId: 'DEPT-FIN',
      departmentName: '财务部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '某某集团股份有限公司',
      allowedCategoryIds: ['*'],
      fenbeitongEmployeeId: 'FBT-FIN',
      dingtalkUserId: 'dt-EMP-FIN',
    },
  ]);
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.app.close();
  }
  while (dirs.length > 0) {
    rmSync(dirs.pop()!, { recursive: true, force: true });
  }
});

describe('M1.5.3 AI 学习闭环、记忆治理、证据评分与 ModelGateway 治理测试 (L01 - L06)', () => {
  it('L01: 记忆检索严格先过滤后排序——同义词召回、部门空不扩权、无匹配返回空、制度变更触发旧 L3 待复核', async () => {
    const dir = makeDir();
    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: `file:${join(dir, 'l01.db')}`,
        fileStoragePath: join(dir, 'files'),
      },
      { enableLogger: false }
    );
    runtimes.push(rt);

    // 1. 中文同义词召回：「高德网约车」命中打车/网约车 L4 规范 VCH-FEE-TRAVEL-01
    const synHits = rt.memoryService.searchPolicies(EMP1, '高德网约车');
    expect(synHits.length).toBeGreaterThan(0);
    expect(synHits.some((p) => p.id.startsWith('VCH-FEE-TRAVEL-01'))).toBe(true);

    // 2. 无匹配明确返回空数组，绝不塞随机默认制度充数
    const noMatch = rt.memoryService.searchPolicies(EMP1, '星际量子飞船燃料采购');
    expect(noMatch).toEqual([]);

    // 3. 部门为空时不扩大到特定部门私有案例，仅命中通用（departmentId=null）案例
    const deptPrivate = rt.memoryService.submitDeptCaseCandidate(EMP1, {
      departmentId: 'DEPT-FIN-TECH',
      title: '技术部专属服务器测试流量报销',
      summary: '技术部专属云资源调试归研发费',
      tags: ['云资源', '调试'],
      content: { categoryId: 'MOCK_OFFICE' },
    });
    const companyWide = rt.memoryService.submitDeptCaseCandidate(EMP1, {
      departmentId: null,
      title: '全公司通用云资源调试指引',
      summary: '全公司通用云资源调试参考',
      tags: ['云资源', '调试'],
      content: { categoryId: 'MOCK_OFFICE' },
    });
    rt.memoryService.reviewDeptCase(deptPrivate.id, true);
    rt.memoryService.reviewDeptCase(companyWide.id, true);

    const nullDeptHits = rt.memoryService.searchSimilarCases(EMP1, null, '云资源调试');
    expect(nullDeptHits.approvedDeptCases.map((c) => c.id)).toEqual([companyWide.id]);

    const sameDeptHits = rt.memoryService.searchSimilarCases(EMP1, 'DEPT-FIN-TECH', '云资源调试');
    expect(sameDeptHits.approvedDeptCases.map((c) => c.id)).toContain(deptPrivate.id);

    // 4. 过期记忆不进入自动检索
    const expiredCase = rt.memoryService.submitDeptCaseCandidate(EMP1, {
      departmentId: 'DEPT-FIN-TECH',
      title: '已过期历史特殊补贴案例',
      summary: '2020年临时补贴规定',
      tags: ['临时补贴'],
      content: { categoryId: 'MOCK_OFFICE' },
      expiresAt: '2020-01-01T00:00:00.000Z',
    });
    rt.memoryService.reviewDeptCase(expiredCase.id, true);
    expect(
      rt.memoryService.searchSimilarCases(EMP1, 'DEPT-FIN-TECH', '临时补贴').approvedDeptCases
    ).toHaveLength(0);

    // 5. L4 新版本制度发布 -> 旧版本 L3 案例自动置为 NEEDS_REVERIFY 并移出自动检索
    const pol = rt.memoryService.upsertGroupPolicy(EMP1, {
      title: '2026.2 差旅与云资源补充规范',
      summary: '新版云资源调试与差旅标准',
      policyVersion: 'GROUP-VOUCHER-2026.2',
      tags: ['云资源', '差旅'],
      rules: ['新版规定必须附审批单'],
    });
    expect(pol.invalidatedL3Count).toBeGreaterThanOrEqual(2);

    const afterPolicyUpdate = rt.memoryService.searchSimilarCases(
      EMP1,
      'DEPT-FIN-TECH',
      '云资源调试'
    );
    expect(afterPolicyUpdate.approvedDeptCases).toHaveLength(0);
    expect(rt.repo.getAgentMemory(deptPrivate.id)?.status).toBe('NEEDS_REVERIFY');

    // 财务按新制度版本复核通过后重新恢复 ACTIVE
    const reVerified = rt.memoryService.reviewDeptCase(deptPrivate.id, true, {
      policyVersion: 'GROUP-VOUCHER-2026.2',
      reviewerId: 'FIN-01',
    });
    expect(reVerified.status).toBe('ACTIVE');
    expect(
      rt.memoryService
        .searchSimilarCases(EMP1, 'DEPT-FIN-TECH', '云资源调试')
        .approvedDeptCases.map((c) => c.id)
    ).toContain(deptPrivate.id);
  });

  it('L02: 反馈去重、L2 个人偏好候选阈值生成/确认/停用、矛盾降权、脱敏保护与跨员工确认 403', async () => {
    const dir = makeDir();
    const rt = await createApp(
      {
        appEnv: 'sandbox',
        sessionSecret: TEST_SESSION_SECRET,
        databaseUrl: `file:${join(dir, 'l02.db')}`,
        fileStoragePath: join(dir, 'files'),
      },
      { enableLogger: false }
    );
    runtimes.push(rt);
    seedProdUsers(rt);

    const actorA: ActorContext = {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-A',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      environment: 'sandbox',
    };

    const allowedSet = new Set(['CAT_CITY_TAXI', 'CAT_TRAVEL_TRANSPORT']);
    const nameMap = new Map([
      ['CAT_CITY_TAXI', '市内交通费'],
      ['CAT_TRAVEL_TRANSPORT', '差旅交通费'],
    ]);

    // 1. 同 dedupeKey 反馈去重：写入 2 次仅保留 1 条
    const dupFb: ClassificationFeedback = {
      id: 'FB-DEDUP-1',
      taskId: 'TSK-1',
      itemId: 'ITEM-1',
      environment: 'sandbox',
      employeeId: 'EMP-A',
      recommendedCategoryId: 'CAT_TRAVEL_TRANSPORT',
      selectedCategoryId: 'CAT_CITY_TAXI',
      reason: '客户拜访高德打车',
      scenario: '客户拜访高德打车',
      policyVersion: 'GROUP-VOUCHER-2026.1',
      outcomeStatus: 'EMPLOYEE_ADOPTED',
      revision: 1,
      dedupeKey: 'FB:TSK-1:ITEM-1:r1:none',
      createdAt: new Date().toISOString(),
    };
    rt.repo.insertClassificationFeedback(dupFb);
    rt.repo.insertClassificationFeedback({ ...dupFb, id: 'FB-DEDUP-2' });
    expect(rt.repo.listClassificationFeedback('sandbox', 50)).toHaveLength(1);

    // 2. 第 1、2 次未达阈值 3；第 3 次触发生成待确认的 L2 CANDIDATE（绝不自动生效、绝不晋升 L3）
    for (let i = 2; i <= 3; i += 1) {
      const fb: ClassificationFeedback = {
        id: `FB-TAXI-${i}`,
        taskId: `TSK-${i}`,
        itemId: `ITEM-${i}`,
        environment: 'sandbox',
        employeeId: 'EMP-A',
        recommendedCategoryId: 'CAT_TRAVEL_TRANSPORT',
        selectedCategoryId: 'CAT_CITY_TAXI',
        reason: '客户拜访高德打车',
        scenario: '客户拜访高德打车',
        policyVersion: 'GROUP-VOUCHER-2026.1',
        outcomeStatus: 'EMPLOYEE_ADOPTED',
        revision: 1,
        dedupeKey: `FB:TSK-${i}:ITEM-${i}:r1:none`,
        createdAt: new Date(Date.now() + i * 1000).toISOString(),
      };
      rt.repo.insertClassificationFeedback(fb);
      const res = rt.memoryService.recordFeedbackAndEvaluateCandidate(actorA, fb, {
        threshold: 3,
        allowedCategoryIds: allowedSet,
        categoryNameMap: nameMap,
      });
      if (i < 3) {
        expect(res.action).toBe('skipped');
      } else {
        expect(res.action).toBe('created');
        expect(res.candidate?.layer).toBe('L2_PERSONAL');
        expect(res.candidate?.status).toBe('CANDIDATE');
        expect(res.candidate?.approved).toBe(false);
        expect(res.candidate?.evidenceCount).toBe(3);
      }
    }

    // 绝不自动晋升为 L3 公共部门案例
    expect(
      rt.repo.listAgentMemories({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'sandbox',
        layer: 'L3_DEPT_CASE',
      })
    ).toHaveLength(0);

    // CANDIDATE 确认前不进入自动检索池
    expect(
      rt.memoryService.searchSimilarCases(actorA, 'DEPT-TECH', '客户拜访高德打车')
        .personalPreferences
    ).toHaveLength(0);

    const candidateId = rt.repo.listAgentMemories({
      tenantId: DEFAULT_TENANT_ID,
      environment: 'sandbox',
      layer: 'L2_PERSONAL',
      ownerEmployeeId: 'EMP-A',
    })[0]!.id;

    // 3. 员工 B 试图通过 API 确认员工 A 的偏好候选 -> 必须 403
    const cookieA = issueDingTalkCookie('EMP-A');
    const cookieB = issueDingTalkCookie('EMP-B');

    const crossConfirm = await rt.app.inject({
      method: 'POST',
      url: `/api/memory/candidates/${candidateId}/confirm`,
      headers: { cookie: cookieB },
      payload: { action: 'confirm' },
    });
    expect(crossConfirm.statusCode).toBe(403);

    // 4. 员工 A 本人确认启用 -> 状态转 ACTIVE 并进入本人检索
    const selfConfirm = await rt.app.inject({
      method: 'POST',
      url: `/api/memory/candidates/${candidateId}/confirm`,
      headers: { cookie: cookieA },
      payload: { action: 'confirm' },
    });
    expect(selfConfirm.statusCode).toBe(200);
    expect(selfConfirm.json().memory.status).toBe('ACTIVE');
    expect(
      rt.memoryService.searchSimilarCases(actorA, 'DEPT-TECH', '客户拜访高德打车')
        .personalPreferences
    ).toHaveLength(1);

    // 5. 员工 A 停用后立即移出检索，且后续反馈尊重停用意愿不自动重新激活
    const disableRes = await rt.app.inject({
      method: 'POST',
      url: `/api/memory/candidates/${candidateId}/confirm`,
      headers: { cookie: cookieA },
      payload: { action: 'disable' },
    });
    expect(disableRes.statusCode).toBe(200);
    expect(disableRes.json().memory.status).toBe('DISABLED');
    expect(
      rt.memoryService.searchSimilarCases(actorA, 'DEPT-TECH', '客户拜访高德打车')
        .personalPreferences
    ).toHaveLength(0);

    // 6. 矛盾反馈场景：同场景轮流选不同类别 -> 降权不误生成候选
    for (let i = 1; i <= 4; i += 1) {
      const cat = i % 2 === 0 ? 'CAT_CITY_TAXI' : 'CAT_TRAVEL_TRANSPORT';
      const conflictFb: ClassificationFeedback = {
        id: `FB-CONF-${i}`,
        taskId: `TSK-C-${i}`,
        itemId: `ITEM-C-${i}`,
        environment: 'sandbox',
        employeeId: 'EMP-A',
        recommendedCategoryId: null,
        selectedCategoryId: cat,
        reason: '机场接送用车',
        scenario: '机场接送用车',
        policyVersion: 'GROUP-VOUCHER-2026.1',
        outcomeStatus: 'EMPLOYEE_ADOPTED',
        revision: 1,
        dedupeKey: `FB:TSK-C-${i}:ITEM-C-${i}:r1:none`,
        createdAt: new Date(Date.now() + 20_000 + i * 1000).toISOString(),
      };
      rt.repo.insertClassificationFeedback(conflictFb);
      if (i === 4) {
        const res = rt.memoryService.recordFeedbackAndEvaluateCandidate(
          actorA,
          conflictFb,
          { threshold: 2, allowedCategoryIds: allowedSet }
        );
        expect(res.action).toBe('conflict_downweighted');
        expect(res.conflictDetected).toBe(true);
      }
    }

    // 7. 脱敏校验：写入含敏感键名的 L2 记忆，高敏字段被彻底剥离
    const saved = rt.memoryService.savePersonalPreference(actorA, {
      title: '脱敏检查',
      summary: '常用打车偏好',
      content: {
        preferredCity: '上海',
        invoiceNumber: '26312000000123456789',
        buyerTaxNumber: '91310000MA1TEST001',
        authCode: 'secretcodeabcdef',
      },
    });
    expect(saved.content.preferredCity).toBe('上海');
    expect(saved.content.invoiceNumber).toBeUndefined();
    expect(saved.content.buyerTaxNumber).toBeUndefined();
    expect(saved.content.authCode).toBeUndefined();
  });

  it('L03: 证据评分四维打分、模糊餐饮冲突拦停、财务负样本扣分与规则优先 0 Token 路由跳过 LLM', async () => {
    const dir = makeDir();
    let llmCallCount = 0;

    const mockFetch: typeof fetch = async () => {
      llmCallCount += 1;
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  summary: '需要补充餐饮场景',
                  draftPurpose: null,
                  itemUpdates: [],
                  riskAlerts: [],
                  followUpQuestions: ['请问本次餐饮是出差餐费、业务招待还是团建？'],
                  assistantReply: '请说明本次餐饮的具体业务场景。',
                }),
              },
            },
          ],
          usage: { prompt_tokens: 120, completion_tokens: 40 },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: `file:${join(dir, 'l03.db')}`,
        fileStoragePath: join(dir, 'files'),
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen-test',
      },
      { enableLogger: false, llmFetchImpl: mockFetch }
    );
    runtimes.push(rt);

    // 1. 单元测试：模糊餐饮强制 MANUAL_SELECT 且 hasCriticalConflict=true
    const categories = rt.repo.listCategories('mock');
    const rules = rt.repo.listClassificationRules('mock');
    const diningScore = scoreExpenseItemCandidates({
      item: {
        id: 'ITEM-D1',
        invoiceIds: ['INV-D1'],
        categoryId: null,
        purpose: '吃饭',
        amount: '280.00',
        currency: 'CNY',
        fields: {},
        externalExpenseId: null,
      },
      invoices: [
        {
          id: 'INV-D1',
          taskId: 'T-D1',
          fileId: 'F-D1',
          source: 'mock',
          invoiceType: '电子发票',
          invoiceNumber: '263199990001',
          invoiceCode: null,
          invoiceDate: '2026-11-20',
          buyerName: '某某集团股份有限公司',
          buyerTaxNumber: '91310000100000001A',
          sellerName: '外滩餐饮有限公司',
          sellerTaxNumber: '91310000999999999B',
          goodsName: '*餐饮服务*餐饮费',
          amount: '264.15',
          taxAmount: '15.85',
          totalAmount: '280.00',
          currency: 'CNY',
          status: 'VERIFIED',
          issues: [],
          rawText: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      taskPurpose: '吃饭',
      allowedCategories: categories,
      rules,
    });
    expect(diningScore.hasCriticalConflict).toBe(true);
    expect(diningScore.decision).toBe('MANUAL_SELECT');
    expect(diningScore.topCategoryId).toBeNull();
    expect(diningScore.scoreSemanticsNote).toContain('非统计概率');

    // 2. 财务负样本（FINANCE_REJECTED）显著降低错误推荐类别得分
    const taxiCat = categories.find((c) => /市内交通/.test(c.name))!;
    const scoreWithoutNeg = scoreExpenseItemCandidates({
      item: {
        id: 'ITEM-T1',
        invoiceIds: ['INV-T1'],
        categoryId: null,
        purpose: '市内打车拜访客户',
        amount: '45.00',
        currency: 'CNY',
        fields: {},
        externalExpenseId: null,
      },
      invoices: [
        {
          id: 'INV-T1',
          taskId: 'T-T1',
          fileId: 'F-T1',
          source: 'mock',
          invoiceType: '电子发票',
          invoiceNumber: '263199990002',
          invoiceCode: null,
          invoiceDate: '2026-11-20',
          buyerName: '某某集团股份有限公司',
          buyerTaxNumber: '91310000100000001A',
          sellerName: '滴滴出行科技有限公司',
          sellerTaxNumber: '91110000123456789C',
          goodsName: '*运输服务*客运服务费',
          amount: '43.69',
          taxAmount: '1.31',
          totalAmount: '45.00',
          currency: 'CNY',
          status: 'VERIFIED',
          issues: [],
          rawText: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      taskPurpose: '市内打车拜访客户',
      allowedCategories: categories,
      rules,
    });
    const taxiScoreBefore = scoreWithoutNeg.candidates.find(
      (c) => c.categoryId === taxiCat.id
    )!.score;

    const scoreWithNeg = scoreExpenseItemCandidates({
      item: {
        id: 'ITEM-T1',
        invoiceIds: ['INV-T1'],
        categoryId: null,
        purpose: '市内打车拜访客户',
        amount: '45.00',
        currency: 'CNY',
        fields: {},
        externalExpenseId: null,
      },
      invoices: [
        {
          id: 'INV-T1',
          taskId: 'T-T1',
          fileId: 'F-T1',
          source: 'mock',
          invoiceType: '电子发票',
          invoiceNumber: '263199990002',
          invoiceCode: null,
          invoiceDate: '2026-11-20',
          buyerName: '某某集团股份有限公司',
          buyerTaxNumber: '91310000100000001A',
          sellerName: '滴滴出行科技有限公司',
          sellerTaxNumber: '91110000123456789C',
          goodsName: '*运输服务*客运服务费',
          amount: '43.69',
          taxAmount: '1.31',
          totalAmount: '45.00',
          currency: 'CNY',
          status: 'VERIFIED',
          issues: [],
          rawText: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
      taskPurpose: '市内打车拜访客户',
      allowedCategories: categories,
      rules,
      feedbackHistory: [
        {
          id: 'FB-NEG-1',
          taskId: 'T-OLD',
          itemId: 'I-OLD',
          environment: 'mock',
          employeeId: EMP1.employeeId,
          recommendedCategoryId: taxiCat.id,
          selectedCategoryId: taxiCat.id,
          reason: '市内打车拜访客户误归类',
          scenario: '市内打车拜访客户',
          policyVersion: 'GROUP-VOUCHER-2026.1',
          outcomeStatus: 'FINANCE_REJECTED',
          createdAt: new Date().toISOString(),
        },
      ],
    });
    const taxiCandAfter = scoreWithNeg.candidates.find(
      (c) => c.categoryId === taxiCat.id
    )!;
    expect(taxiCandAfter.score).toBeLessThan(taxiScoreBefore);
    expect(taxiCandAfter.rejectedReasons.some((r) => r.includes('FINANCE_REJECTED'))).toBe(true);

    // 3. 端到端规则优先路由：为 EMP1 加一条已确认 L2 偏好，高置信打车发票跑 analyzeTask 直接 0 Token 跳过 LLM！
    rt.memoryService.savePersonalPreference(EMP1, {
      title: '市内打车习惯',
      summary: '市内打车客运服务费归市内交通费',
      tags: ['打车', '客运服务', '市内交通'],
      content: { preferredCategoryId: taxiCat.id },
    });

    const createdTaxi = rt.service.createTask(EMP1, '市内打车拜访客户');
    rt.service.loadMockSampleIntoTask(EMP1, createdTaxi.task.id, 'SAMPLE_CITY_TAXI');
    llmCallCount = 0;
    const taxiAnalyzed = await rt.service.analyzeTask(EMP1, createdTaxi.task.id);
    expect(taxiAnalyzed.run.status).toBe('COMPLETED');
    expect(taxiAnalyzed.run.sources).toContain('rule_first_zero_llm');
    expect(llmCallCount).toBe(0);

    // 4. 对比模糊餐饮任务：存在歧义，正常路由到 ModelGateway 调用 LLM
    const createdDining = rt.service.createTask(EMP1, '吃饭');
    rt.service.loadMockSampleIntoTask(EMP1, createdDining.task.id, 'SAMPLE_AMBIGUOUS_DINING');
    const diningAnalyzed = await rt.service.analyzeTask(EMP1, createdDining.task.id);
    expect(diningAnalyzed.run.status).toBe('COMPLETED');
    expect(llmCallCount).toBe(1);
    expect(diningAnalyzed.run.sources).not.toContain('rule_first_zero_llm');
  });

  it('L04: 共享 ModelGateway 记录 Token/成本来源、员工日配额超限降级、429/无效JSON降级与早期对话摘要', async () => {
    const dir = makeDir();
    let mode: 'ok_with_usage' | 'ok_no_usage' | 'rate_429' | 'bad_json' = 'ok_with_usage';
    let externalFetchHits = 0;

    const mockFetch: typeof fetch = async () => {
      externalFetchHits += 1;
      if (mode === 'rate_429') {
        return new Response('rate limited', { status: 429 });
      }
      if (mode === 'bad_json') {
        return new Response('not-valid-json{{{', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (mode === 'ok_no_usage') {
        return new Response(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: '测试回复无usage' } }],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(
        JSON.stringify({
          choices: [{ message: { role: 'assistant', content: '已完成核对' } }],
          usage: {
            prompt_tokens: 500,
            completion_tokens: 200,
            prompt_tokens_details: { cached_tokens: 100 },
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: `file:${join(dir, 'l04.db')}`,
        fileStoragePath: join(dir, 'files'),
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen-budget',
        llmDailyCallLimitPerEmployee: 2,
        llmInputCostPer1kCny: 0.01,
        llmOutputCostPer1kCny: 0.02,
      },
      { enableLogger: false, llmFetchImpl: mockFetch }
    );
    runtimes.push(rt);

    // 1. 第 1 次成功：解析供应商 usage + cached_tokens + 按配置单价计算成本
    const res1 = await rt.modelGateway.chatCompletion({
      actor: EMP1,
      taskId: 'TSK-G1',
      promptVersion: 'test-v1',
      messages: [{ role: 'user', content: '核对报销单' }],
    });
    expect(res1.ok).toBe(true);
    expect(res1.usage).toEqual({
      inputTokens: 500,
      outputTokens: 200,
      cachedTokens: 100,
      source: 'provider',
    });
    expect(res1.costEstimateSource).toBe('configured_rate');
    // 500/1000*0.01 + 200/1000*0.02 = 0.005 + 0.004 = 0.009
    expect(res1.costEstimateCny).toBeCloseTo(0.009, 6);

    // 2. 第 2 次成功（供应商未返回 usage -> 诚实标 estimated）
    mode = 'ok_no_usage';
    const res2 = await rt.modelGateway.chatCompletion({
      actor: EMP1,
      taskId: 'TSK-G1',
      promptVersion: 'test-v1',
      messages: [{ role: 'user', content: '继续核对' }],
    });
    expect(res2.ok).toBe(true);
    expect(res2.usage.source).toBe('estimated');
    expect(externalFetchHits).toBe(2);

    // 3. 第 3 次触发 EMP1 单日调用上限 2 次 -> 直接拒绝外呼，记录 BUDGET_EXCEEDED
    const res3 = await rt.modelGateway.chatCompletion({
      actor: EMP1,
      taskId: 'TSK-G1',
      promptVersion: 'test-v1',
      messages: [{ role: 'user', content: '再次调用' }],
    });
    expect(res3.ok).toBe(false);
    expect(res3.status).toBe('BUDGET_EXCEEDED');
    expect(externalFetchHits).toBe(2); // 未向外部模型发起调用

    // 4. EMP2 独立配额：测试 HTTP 429 与无效 JSON 平滑降级
    mode = 'rate_429';
    const res429 = await rt.modelGateway.chatCompletion({
      actor: EMP2,
      taskId: 'TSK-G2',
      promptVersion: 'test-v1',
      messages: [{ role: 'user', content: '429测试' }],
    });
    expect(res429.ok).toBe(false);
    expect(res429.status).toBe('FALLBACK');
    expect(res429.fallbackReason).toContain('429');

    mode = 'bad_json';
    const resBadJson = await rt.modelGateway.chatCompletion({
      actor: EMP2,
      taskId: 'TSK-G2',
      promptVersion: 'test-v1',
      messages: [{ role: 'user', content: '坏JSON测试' }],
    });
    expect(resBadJson.ok).toBe(false);
    expect(resBadJson.status).toBe('ERROR');
    expect(resBadJson.fallbackReason).toContain('JSON');

    // 验证 model_usage 全量落库
    const usages = rt.repo.listModelUsage({
      tenantId: DEFAULT_TENANT_ID,
      environment: 'mock',
      limit: 50,
    });
    expect(usages).toHaveLength(5);
    expect(usages.some((u) => u.status === 'BUDGET_EXCEEDED')).toBe(true);

    // 5. 验证早期对话结构化摘要与超长工具输出裁剪
    const longHistory: AgentSessionMessage[] = Array.from({ length: 10 }, (_, idx) => ({
      id: `M-${idx}`,
      role: idx % 2 === 0 ? 'user' : 'assistant',
      content:
        idx === 0
          ? '我去上海出差，出差单号 TRV-2026-0888，招待远大科技有限公司共4人，遵循 VCH-FEE-DINING-01'
          : `第 ${idx + 1} 轮普通补充说明`,
      createdAt: new Date(Date.now() + idx * 1000).toISOString(),
    }));
    const { summaryMessage, recentMessages } = buildContextWindowMessages(longHistory, 8);
    expect(recentMessages).toHaveLength(8);
    expect(summaryMessage?.content).toContain('TRV-2026-0888');
    expect(summaryMessage?.content).toContain('上海');
    expect(summaryMessage?.content).toContain('远大科技有限公司');
    expect(summaryMessage?.content).toContain('VCH-FEE-DINING-01');

    const truncated = truncateToolOutput({ data: 'x'.repeat(5000) }, 200);
    expect(truncated.length).toBeLessThan(300);
    expect(truncated).toContain('已安全裁剪');
  });

  it('L05: POST /api/feedback/:id/review 与 GET /api/admin/quality 权限隔离及采纳率 vs 财务正确率口径', async () => {
    const dir = makeDir();
    const rt = await createApp(
      {
        appEnv: 'sandbox',
        sessionSecret: TEST_SESSION_SECRET,
        databaseUrl: `file:${join(dir, 'l05.db')}`,
        fileStoragePath: join(dir, 'files'),
      },
      { enableLogger: false }
    );
    runtimes.push(rt);
    seedProdUsers(rt);
    grantRole(rt, 'EMP-FIN', 'FINANCE_REVIEWER');

    // 插入 2 条员工已确认反馈（1 条采纳、1 条修改），此时尚无任何财务标注
    rt.repo.insertClassificationFeedback({
      id: 'FB-Q-1',
      taskId: 'T-Q1',
      itemId: 'I-Q1',
      environment: 'sandbox',
      employeeId: 'EMP-A',
      recommendedCategoryId: 'CAT_A',
      selectedCategoryId: 'CAT_A',
      reason: '员工采纳',
      policyVersion: 'GROUP-VOUCHER-2026.1',
      outcomeStatus: 'EMPLOYEE_ADOPTED',
      createdAt: new Date().toISOString(),
    });
    rt.repo.insertClassificationFeedback({
      id: 'FB-Q-2',
      taskId: 'T-Q2',
      itemId: 'I-Q2',
      environment: 'sandbox',
      employeeId: 'EMP-A',
      recommendedCategoryId: 'CAT_A',
      selectedCategoryId: 'CAT_B',
      reason: '员工修正',
      policyVersion: 'GROUP-VOUCHER-2026.1',
      outcomeStatus: 'EMPLOYEE_ADOPTED',
      createdAt: new Date().toISOString(),
    });

    const empCookie = issueDingTalkCookie('EMP-A');
    const finCookie = issueDingTalkCookie('EMP-FIN');

    // 1. 普通员工访问管理质量接口与反馈财务标注接口均返回 403
    expect(
      (
        await rt.app.inject({
          method: 'GET',
          url: '/api/admin/quality',
          headers: { cookie: empCookie },
        })
      ).statusCode
    ).toBe(403);

    expect(
      (
        await rt.app.inject({
          method: 'POST',
          url: '/api/feedback/FB-Q-1/review',
          headers: { cookie: empCookie },
          payload: { outcomeStatus: 'FINANCE_CONFIRMED' },
        })
      ).statusCode
    ).toBe(403);

    // 2. 财务审核员查询质量报告：无财务标注时 financeAccuracyRate 严格为 null 且标明 N/A
    const beforeReview = await rt.app.inject({
      method: 'GET',
      url: '/api/admin/quality',
      headers: { cookie: finCookie },
    });
    expect(beforeReview.statusCode).toBe(200);
    const q1 = beforeReview.json();
    expect(q1.feedbackSummary.adoptionRate).toBe(0.5);
    expect(q1.feedbackSummary.financeAccuracyRate).toBeNull();
    expect(q1.feedbackSummary.financeAccuracyNote).toContain('N/A');
    expect(q1.modelGovernance.estimatedCostCny).toBeNull();

    // 3. 财务标注 1 条正确、1 条错误负样本
    const r1 = await rt.app.inject({
      method: 'POST',
      url: '/api/feedback/FB-Q-1/review',
      headers: { cookie: finCookie },
      payload: { outcomeStatus: 'FINANCE_CONFIRMED', reasonCode: 'POLICY_MATCH' },
    });
    expect(r1.statusCode).toBe(200);
    expect(r1.json().feedback.outcomeStatus).toBe('FINANCE_CONFIRMED');

    const r2 = await rt.app.inject({
      method: 'POST',
      url: '/api/feedback/FB-Q-2/review',
      headers: { cookie: finCookie },
      payload: { outcomeStatus: 'FINANCE_REJECTED', reasonCode: 'WRONG_CATEGORY' },
    });
    expect(r2.statusCode).toBe(200);
    expect(r2.json().feedback.outcomeStatus).toBe('FINANCE_REJECTED');

    // 4. 再次查询质量报告：准确计算财务标注正确率 0.5
    const afterReview = await rt.app.inject({
      method: 'GET',
      url: '/api/admin/quality',
      headers: { cookie: finCookie },
    });
    expect(afterReview.statusCode).toBe(200);
    const q2 = afterReview.json();
    expect(q2.feedbackSummary.financeConfirmedCount).toBe(1);
    expect(q2.feedbackSummary.financeRejectedCount).toBe(1);
    expect(q2.feedbackSummary.financeAccuracyRate).toBe(0.5);
  });

  it('L06: 数据库 005 增量迁移对旧库（001+002+003+004）幂等无损升级，存量记忆与反馈完整保留', () => {
    const dir = makeDir();
    const dbPath = join(dir, 'legacy-004.db');

    // 构造不含 005 变更的旧数据库
    const rawDb = new DatabaseSync(dbPath);
    try {
      rawDb.exec(INITIAL_SQLITE_SQL);
      rawDb.exec(INVOICE_POOL_SQL);
      rawDb.exec(SECURITY_RBAC_AUDIT_SQL);
      rawDb.exec(ORCHESTRATION_RUNS_SQL);

      const now = '2026-11-29T10:00:00.000Z';
      rawDb
        .prepare(
          `INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?), (?, ?), (?, ?), (?, ?)`
        )
        .run(
          '001_initial',
          now,
          '002_personal_invoice_pool',
          now,
          '003_security_rbac_audit',
          now,
          '004_m152_orchestration_runs',
          now
        );

      // 写入存量老结构记忆和反馈（001 老表无独立 title/summary/tags 列，包装于 content_json 内）
      rawDb
        .prepare(
          `INSERT INTO agent_memory
           (id, tenant_id, environment, layer, owner_employee_id, department_id, policy_version, content_json, approved, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'LEGACY-MEM-1',
          DEFAULT_TENANT_ID,
          'production',
          'L2_PERSONAL',
          'EMP-LEGACY',
          null,
          null,
          JSON.stringify({
            title: '老版本个人偏好',
            summary: '旧库保留记录',
            tags: ['打车'],
            data: { preferredCity: '杭州' },
          }),
          1,
          now,
          now
        );

      rawDb
        .prepare(
          `INSERT INTO classification_feedback
           (id, task_id, item_id, environment, employee_id, recommended_category_id, selected_category_id, reason, policy_version, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          'LEGACY-FB-1',
          'TSK-LEGACY',
          'ITEM-LEGACY',
          'production',
          'EMP-LEGACY',
          'CAT-1',
          'CAT-2',
          '老库历史修正',
          'GROUP-VOUCHER-2026.1',
          now
        );
    } finally {
      rawDb.close();
    }

    const now = '2026-11-29T10:00:00.000Z';

    // 连续两次打开并迁移仓库，验证 005 迁移幂等且不破坏存量数据
    const repo1 = new SqliteReimbursementRepository(dbPath);
    try {
      repo1.migrate();
      const mem1 = repo1.getAgentMemory('LEGACY-MEM-1');
      expect(mem1).not.toBeNull();
      expect(mem1?.title).toBe('老版本个人偏好');
      expect(mem1?.status).toBe('ACTIVE');
      expect(mem1?.approved).toBe(true);

      const fb1 = repo1.getClassificationFeedback('LEGACY-FB-1');
      expect(fb1).not.toBeNull();
      expect(fb1?.selectedCategoryId).toBe('CAT-2');
      expect(fb1?.outcomeStatus).toBe('UNKNOWN');

      // 验证新表 model_usage 可写可读
      repo1.insertModelUsage({
        id: 'USG-MIG-1',
        tenantId: DEFAULT_TENANT_ID,
        environment: 'production',
        employeeId: 'EMP-LEGACY',
        taskId: 'TSK-LEGACY',
        traceId: 'TR-1',
        model: 'qwen-test',
        provider: 'openai_compatible',
        promptVersion: 'v1.5.3',
        inputTokens: 100,
        outputTokens: 50,
        cachedTokens: 0,
        tokenUsageSource: 'provider',
        latencyMs: 120,
        status: 'SUCCESS',
        costEstimateCny: null,
        costEstimateSource: 'unknown',
        createdAt: now,
      });
    } finally {
      repo1.close();
    }

    // 第 2 次重开并再次 migrate()：幂等无报错且数据完整
    const repo2 = new SqliteReimbursementRepository(dbPath);
    try {
      repo2.migrate();
      expect(repo2.getAgentMemory('LEGACY-MEM-1')?.title).toBe('老版本个人偏好');
      expect(repo2.getClassificationFeedback('LEGACY-FB-1')?.reason).toBe('老库历史修正');
      expect(
        repo2.listModelUsage({ tenantId: DEFAULT_TENANT_ID, environment: 'production' })
      ).toHaveLength(1);
    } finally {
      repo2.close();
    }
  });
});
