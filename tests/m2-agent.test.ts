import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import { DEFAULT_TENANT_ID, type ActorContext } from '@ai-reimbursement/shared';

const tempDirs: string[] = [];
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

function makeTemp() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-reimb-m2-'));
  tempDirs.push(dir);
  return {
    databaseUrl: `file:${join(dir, 'm2.db')}`,
    fileStoragePath: join(dir, 'files'),
  };
}

afterEach(async () => {
  while (runtimes.length > 0) {
    await runtimes.pop()!.app.close();
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('M2 报账智能体：白名单工具、四层记忆与多步 Tool-Calling 集成测试', () => {
  it('M2-01: 四层记忆权限隔离（L2 本人隔离可清理、L3 未审核不可检、L4 制度最高优先）', async () => {
    const p = makeTemp();
    const rt = await createApp(
      { appEnv: 'mock', databaseUrl: p.databaseUrl, fileStoragePath: p.fileStoragePath },
      { enableLogger: false }
    );
    runtimes.push(rt);

    // L4 默认集团制度可检索
    const policies = rt.memoryService.searchPolicies(EMP1, '餐饮招待');
    expect(policies.length).toBeGreaterThan(0);
    expect(policies[0]?.layer).toBe('L4_POLICY');

    // L2 个人偏好：EMP1 保存后仅 EMP1 可见，EMP2 绝不可见
    rt.memoryService.savePersonalPreference(EMP1, {
      title: '上海出差习惯',
      summary: '上海驻场打车通常走市内交通',
      tags: ['上海', '打车'],
      content: { preferredCity: '上海' },
    });
    const emp1Cases = rt.memoryService.searchSimilarCases(EMP1, 'DEPT-FIN-TECH', '上海打车');
    const emp2Cases = rt.memoryService.searchSimilarCases(EMP2, 'DEPT-SH-SALES', '上海打车');
    expect(emp1Cases.personalPreferences).toHaveLength(1);
    expect(emp2Cases.personalPreferences).toHaveLength(0);

    // L3 部门案例：未财务审核时绝不可检索，审核通过后立刻可检索
    const candidate = rt.memoryService.submitDeptCaseCandidate(EMP1, {
      departmentId: 'DEPT-FIN-TECH',
      title: '外派驻场网约车案例',
      summary: '驻场往返网约车归入市内交通',
      tags: ['驻场', '网约车'],
      content: { categoryId: 'MOCK_CITY_TRANSPORT' },
    });
    expect(candidate.approved).toBe(false);
    const beforeApprove = rt.memoryService.searchSimilarCases(
      EMP1,
      'DEPT-FIN-TECH',
      '驻场网约车'
    );
    expect(beforeApprove.approvedDeptCases).toHaveLength(0);

    rt.memoryService.reviewDeptCase(candidate.id, true);
    const afterApprove = rt.memoryService.searchSimilarCases(
      EMP1,
      'DEPT-FIN-TECH',
      '驻场网约车'
    );
    expect(afterApprove.approvedDeptCases).toHaveLength(1);
    expect(afterApprove.precedenceNotice).toContain('L4');

    // EMP1 一键清理本人 L2 个人偏好
    const cleared = rt.memoryService.clearPersonalPreferences(EMP1);
    expect(cleared).toBe(1);
    expect(
      rt.memoryService.searchSimilarCases(EMP1, 'DEPT-FIN-TECH', '上海').personalPreferences
    ).toHaveLength(0);
  });

  it('M2-02: 白名单工具严格禁止暴露外部财务提交与高危工具，会话跨用户强隔离', async () => {
    const p = makeTemp();
    const rt = await createApp(
      { appEnv: 'mock', databaseUrl: p.databaseUrl, fileStoragePath: p.fileStoragePath },
      { enableLogger: false }
    );
    runtimes.push(rt);

    const info = rt.agentRuntime.getRuntimeInfo();
    expect(info.registeredTools).toHaveLength(11);
    expect(info.registeredTools).not.toContain('confirm_task');
    expect(info.registeredTools).not.toContain('submit_reimbursement');
    expect(info.registeredTools).not.toContain('bash');
    expect(info.skills).toHaveLength(6);

    const created = rt.service.createTask(EMP1, '打车');
    // EMP2 访问 EMP1 的 Agent 会话必须被拒绝
    expect(() => rt.agentRuntime.getSession(EMP2, created.task.id)).toThrow(/越权/);
  });

  it('M2-03: OpenAI 兼容多步 Tool-Calling 智能体闭环（查制度 -> 改草稿 -> 校验 -> 生成确认预览，绝不自动提交）', async () => {
    const p = makeTemp();
    let stepIdx = 0;

    const mockToolCallingFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string | null }>;
      };
      stepIdx += 1;

      if (stepIdx === 1) {
        // 第 1 步：模型决定同时查询票据、制度与非白名单危险工具（验证安全拦截）
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_1',
                      type: 'function',
                      function: { name: 'recognize_invoice', arguments: '{}' },
                    },
                    {
                      id: 'call_2',
                      type: 'function',
                      function: {
                        name: 'search_reimbursement_policy',
                        arguments: JSON.stringify({ query: '打车 市内交通' }),
                      },
                    },
                    {
                      id: 'call_evil',
                      type: 'function',
                      function: { name: 'submit_reimbursement', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (stepIdx === 2) {
        // 第 2 步：模型拿到当前草稿明细并调用 update_local_draft 补齐必填项 route
        const toolMsg = body.messages.find((m) => m.role === 'tool' && m.content?.includes('invoiceId'));
        expect(toolMsg).toBeDefined();
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_3',
                      type: 'function',
                      function: {
                        name: 'get_expense_categories',
                        arguments: JSON.stringify({ keyword: '交通' }),
                      },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      if (stepIdx === 3) {
        // 读取真实 itemId 并更新草稿 + 生成确认预览
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    {
                      id: 'call_4',
                      type: 'function',
                      function: {
                        name: 'update_local_draft',
                        arguments: JSON.stringify({
                          purpose: '拜访客户往返打车',
                          itemUpdates: [
                            {
                              itemId: '__REPLACE_ITEM_ID__',
                              categoryId: 'MOCK_CITY_TRANSPORT',
                              purpose: '拜访客户打车',
                              fields: { route: '公司 -> 客户现场' },
                            },
                          ],
                        }),
                      },
                    },
                    {
                      id: 'call_5',
                      type: 'function',
                      function: { name: 'request_confirmation', arguments: '{}' },
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }

      // 第 4 步：模型汇总最终中文回复
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  '已依据 L4 差旅交通制度为您补齐市内交通费明细与行程起止点，并生成了人工确认预览，请您本人核对后点击确认提交。',
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    let currentItemId = '';
    const wrappedFetch: typeof fetch = async (url, init) => {
      const res = await mockToolCallingFetch(url, init);
      const txt = await res.text();
      return new Response(txt.replace('__REPLACE_ITEM_ID__', currentItemId), {
        status: res.status,
        headers: res.headers,
      });
    };

    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: p.databaseUrl,
        fileStoragePath: p.fileStoragePath,
        llmProvider: 'openai_compatible',
        llmBaseUrl: 'http://127.0.0.1:11434/v1',
        llmModel: 'qwen2.5:14b',
      },
      { enableLogger: false, llmFetchImpl: wrappedFetch }
    );
    runtimes.push(rt);

    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const rec = await rt.service.recognizeTask(EMP1, created.task.id);
    currentItemId = rec.draft.items[0]!.id;

    const turn = await rt.agentRuntime.runTurn(
      EMP1,
      created.task.id,
      '这是从公司去客户现场拜访的打车票，按制度帮我补齐并生成确认预览'
    );

    expect(turn.engine).toBe('llm');
    expect(turn.model).toBe('qwen2.5:14b');
    expect(turn.toolTraces.length).toBe(6);

    // 验证非白名单危险工具 submit_reimbursement 被安全拒绝
    const blockedTrace = turn.toolTraces.find((t) => t.toolName === 'submit_reimbursement');
    expect(blockedTrace?.success).toBe(false);

    // 验证草稿已被更新且停留在 AWAITING_CONFIRMATION（绝不自动提交为 SUBMITTED）
    expect(turn.detail.draft.items[0]?.fields.route).toBe('公司 -> 客户现场');
    expect(turn.detail.task.status).toBe('AWAITING_CONFIRMATION');
    expect(turn.detail.task.status).not.toBe('SUBMITTED');

    // 验证会话已持久化到 SQLite
    const persisted = rt.agentRuntime.getSession(EMP1, created.task.id);
    expect(persisted.messages).toHaveLength(2);
  });

  it('M2-04: 无 LLM 配置时确定性工具编排兜底（制度检索 + 状态查询 + 真实 Tool Trace）', async () => {
    const p = makeTemp();
    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: p.databaseUrl,
        fileStoragePath: p.fileStoragePath,
        llmProvider: 'disabled',
      },
      { enableLogger: false }
    );
    runtimes.push(rt);

    const created = rt.service.createTask(EMP1, '打车');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    await rt.service.recognizeTask(EMP1, created.task.id);

    const res = await rt.agentRuntime.runTurn(
      EMP1,
      created.task.id,
      '请帮我查一下集团报销制度和查重状态'
    );
    expect(res.engine).toBe('rule_fallback');
    expect(res.toolTraces.some((t) => t.toolName === 'search_reimbursement_policy')).toBe(true);
    expect(res.toolTraces.some((t) => t.toolName === 'check_invoice_duplicate')).toBe(true);
    expect(res.reply).toContain('集团报销制度');
  });

  it('M2-05: 集团《凭证规范明细》(GROUP-VOUCHER-2026.1) 全量入库，每次发票识别、校验与 AI 分析均输出规范依据与必附清单', async () => {
    const p = makeTemp();
    const rt = await createApp(
      {
        appEnv: 'mock',
        databaseUrl: p.databaseUrl,
        fileStoragePath: p.fileStoragePath,
        llmProvider: 'disabled',
      },
      { enableLogger: false }
    );
    runtimes.push(rt);

    // 1. 验证全部 16 条《凭证规范明细》条款入库，涵盖会务费、汽车费、电子原件、固定资产等
    const allMemories = rt.memoryService.listMemoriesForUi(EMP1);
    expect(allMemories.policies.length).toBeGreaterThanOrEqual(16);
    const confPolicies = rt.memoryService.searchPolicies(EMP1, '会务费 旅游 签到表');
    expect(confPolicies.some((pol) => pol.title.includes('VCH-FEE-CONF-01'))).toBe(true);

    // 2. 识别打车票 -> 发票、推荐与校验结果均附带 VCH-FEE-TRAVEL-01（行程记录）与 VCH-ATT-01（财会[2020]6号）
    const created = rt.service.createTask(EMP1, '');
    rt.service.loadMockSampleIntoTask(EMP1, created.task.id, 'SAMPLE_CITY_TAXI');
    const rec = await rt.service.recognizeTask(EMP1, created.task.id);

    const invCitations = rec.invoices[0]?.policyCitations ?? [];
    expect(invCitations.some((c) => c.policyId === 'VCH-FEE-TRAVEL-01')).toBe(true);
    expect(invCitations.some((c) => c.policyId === 'VCH-ATT-01')).toBe(true);
    expect(rec.invoices[0]?.requiredAttachments).toContain('行程记录（报销路程内）');
    expect(
      rec.validation.policyCitations?.some((c) => c.policyId === 'VCH-SPEC-01')
    ).toBe(true);

    // 3. 替票行为检测：把网约车交通票强行改成办公用品费 -> 触发 VCH-SPEC-01 替票告警
    const subPatched = rt.service.patchDraft(EMP1, created.task.id, {
      expectedRevision: rec.draft.revision,
      items: [
        {
          ...rec.draft.items[0]!,
          categoryId: 'MOCK_OFFICE_SUPPLY',
          fields: { costCenter: 'CC-RD-01' },
        },
      ],
    });
    expect(
      subPatched.validation.issues.some(
        (i) => i.code === 'SUSPECTED_SUBSTITUTE_INVOICE' && i.policyId === 'VCH-SPEC-01'
      )
    ).toBe(true);

    // 4. 上传 PNG 截图 -> 触发 VCH-ATT-01 财会[2020]6号电子副本提醒
    const validPng = Buffer.from(
      '89504e470d0a1a0a0000000d49484452000000100000001008060000001ff3ff610000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
      'hex'
    );
    const tImg = rt.service.createTask(EMP1, '截图测试');
    rt.service.uploadFile(EMP1, tImg.task.id, {
      originalName: 'screenshot.png',
      mimeType: 'image/png',
      buffer: validPng,
    });
    const imgRec = await rt.service.recognizeTask(EMP1, tImg.task.id);
    expect(imgRec.invoices[0]?.policyCitations?.some((c) => c.policyId === 'VCH-ATT-01')).toBe(
      true
    );

    // 5. AI 分析报告与回复显式包含集团凭证规范依据编号与必附清单
    const aiRun = await rt.service.runAiAnalysis(EMP1, created.task.id);
    expect(aiRun.report.citations?.some((c) => c.policyId === 'VCH-FEE-TRAVEL-01')).toBe(true);
    expect(aiRun.reply).toContain('VCH-FEE-TRAVEL-01');
    expect(aiRun.reply).toContain('行程记录');
  });
});
