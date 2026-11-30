import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import type { ServerConfig } from '../apps/api-server/src/config.js';
import {
  deriveSessionSecret,
  generateSessionId,
  signSessionToken,
} from '../apps/api-server/src/auth.js';
import {
  INITIAL_SQLITE_SQL,
  INVOICE_POOL_SQL,
  SqliteReimbursementRepository,
} from '@ai-reimbursement/database';
import {
  DEFAULT_TENANT_ID,
  type ActorContext,
  type Role,
} from '@ai-reimbursement/shared';

const dirs: string[] = [];
const runtimes: AppRuntime[] = [];
const TEST_SESSION_SECRET = 'm151-security-test-high-entropy-secret-2026!';

function makeDir(prefix = 'ai-reimb-sec-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

function makeHtpasswd(dir: string, users: Record<string, string>): string {
  const filePath = join(dir, '.htpasswd');
  const lines = Object.entries(users).map(([u, pw]) => {
    const sha = `{SHA}${createHash('sha1').update(pw, 'utf8').digest('base64')}`;
    return `${u}:${sha}`;
  });
  writeFileSync(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

function issueDingTalkCookie(
  employeeId: string,
  options?: {
    expOffsetSeconds?: number;
    sessionId?: string;
    dingtalkUserId?: string;
    secret?: string;
  }
): { cookie: string; sessionId: string } {
  const sessionId = options?.sessionId ?? generateSessionId();
  const token = signSessionToken(
    {
      sessionId,
      authType: 'dingtalk',
      employeeId,
      dingtalkUserId: options?.dingtalkUserId ?? `dt-${employeeId}`,
      displayName: employeeId,
      isAdmin: false,
      exp: Math.floor(Date.now() / 1000) + (options?.expOffsetSeconds ?? 3600),
    },
    deriveSessionSecret([options?.secret ?? TEST_SESSION_SECRET])
  );
  return { cookie: `ai_reimb_session=${token}`, sessionId };
}

function issuePasswordCookie(
  username: string,
  isAdmin: boolean,
  options?: { sessionId?: string; expOffsetSeconds?: number }
): { cookie: string; sessionId: string } {
  const sessionId = options?.sessionId ?? generateSessionId();
  const token = signSessionToken(
    {
      sessionId,
      authType: 'password',
      username,
      displayName: username,
      isAdmin,
      exp: Math.floor(Date.now() / 1000) + (options?.expOffsetSeconds ?? 3600),
    },
    deriveSessionSecret([TEST_SESSION_SECRET])
  );
  return { cookie: `ai_reimb_session=${token}`, sessionId };
}

function seedProdEmployees(rt: AppRuntime, env: 'production' | 'sandbox' = 'production') {
  rt.repo.upsertOrganizations([
    {
      id: `ORG-${env}-HQ`,
      tenantId: DEFAULT_TENANT_ID,
      environment: env,
      organizationId: 'ORG-HQ',
      organizationName: '集团总部',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      taxNumber: '91110108MA00TEST01',
      isMock: false,
    },
    {
      id: `ORG-${env}-SUB`,
      tenantId: DEFAULT_TENANT_ID,
      environment: env,
      organizationId: 'ORG-SUB',
      organizationName: '华东子公司',
      legalEntityId: 'LE-SUB',
      legalEntityName: '测试华东子公司有限公司',
      taxNumber: '91310108MA00TEST02',
      isMock: false,
    },
  ]);
  rt.repo.upsertEmployees(env, [
    {
      employeeId: 'EMP-A',
      tenantId: DEFAULT_TENANT_ID,
      name: '员工甲',
      departmentId: 'DEPT-A',
      departmentName: '信息部',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
    {
      employeeId: 'EMP-B',
      tenantId: DEFAULT_TENANT_ID,
      name: '员工乙',
      departmentId: 'DEPT-B',
      departmentName: '市场部',
      organizationId: 'ORG-SUB',
      legalEntityId: 'LE-SUB',
      legalEntityName: '测试华东子公司有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
    {
      employeeId: 'EMP-FIN',
      tenantId: DEFAULT_TENANT_ID,
      name: '财务审核员',
      departmentId: 'DEPT-A',
      departmentName: '财务共享中心',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
    {
      employeeId: 'EMP-POL',
      tenantId: DEFAULT_TENANT_ID,
      name: '制度管理员',
      departmentId: 'DEPT-A',
      departmentName: '财务制度组',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
    {
      employeeId: 'EMP-SYS',
      tenantId: DEFAULT_TENANT_ID,
      name: '系统管理员',
      departmentId: 'DEPT-A',
      departmentName: '信息安全部',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
    {
      employeeId: 'EMP-DEV',
      tenantId: DEFAULT_TENANT_ID,
      name: '研发诊断员',
      departmentId: 'DEPT-A',
      departmentName: '平台研发部',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      legalEntityName: '测试集团总部有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    },
  ]);
}

function grantRole(
  rt: AppRuntime,
  env: 'production' | 'sandbox' | 'mock',
  employeeId: string,
  role: Role,
  scope?: { legalEntityIds?: string[]; departmentIds?: string[]; allEntities?: boolean }
) {
  const now = new Date().toISOString();
  rt.repo.upsertRoleGrant({
    id: `RG-${env}-${employeeId}-${role}`,
    tenantId: DEFAULT_TENANT_ID,
    environment: env,
    subjectType: 'employee',
    subjectId: employeeId,
    role,
    scope: {
      legalEntityIds: scope?.legalEntityIds ?? [],
      departmentIds: scope?.departmentIds ?? [],
      allEntities: scope?.allEntities ?? false,
    },
    grantedBy: 'test-bootstrap',
    revokedAt: null,
    createdAt: now,
    updatedAt: now,
  });
}

async function bootSecurityApp(
  overrides?: Partial<ServerConfig>,
  options?: Parameters<typeof createApp>[1]
) {
  const dir = makeDir();
  const rt = await createApp(
    {
      appEnv: 'production',
      databaseUrl: `file:${join(dir, 'sec.db')}`,
      fileStoragePath: join(dir, 'files'),
      sessionSecret: TEST_SESSION_SECRET,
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

describe('M1.5.1 安全加固权限矩阵与回归测试', () => {
  it('S01: 非 Mock 环境即使未配置 htpasswd 也强制认证门禁；未登录、过期会话、登出撤销会话均返回 401', async () => {
    const { rt } = await bootSecurityApp({ appEnv: 'production', authHtpasswdFile: '' });
    seedProdEmployees(rt, 'production');

    // 1. 未登录访问受保护业务接口全部 401
    for (const [method, url] of [
      ['GET', '/api/tasks'],
      ['GET', '/api/metadata/employees'],
      ['GET', '/api/logs'],
      ['GET', '/api/rules'],
      ['GET', '/api/memory'],
      ['GET', '/api/settings/llm'],
    ] as const) {
      const res = await rt.app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
    }

    // 2. 过期会话严格 401
    const expired = issueDingTalkCookie('EMP-A', { expOffsetSeconds: -60 });
    const expRes = await rt.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie: expired.cookie },
    });
    expect(expRes.statusCode).toBe(401);

    // 3. 正常会话访问成功，登出后重放原 Cookie 立即 401（会话撤销持久化生效）
    const active = issueDingTalkCookie('EMP-A');
    const okRes = await rt.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie: active.cookie },
    });
    expect(okRes.statusCode).toBe(200);

    const logoutRes = await rt.app.inject({
      method: 'POST',
      url: '/api/auth/logout',
      headers: { cookie: active.cookie },
    });
    expect(logoutRes.statusCode).toBe(200);

    const replayRes = await rt.app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers: { cookie: active.cookie },
    });
    expect(replayRes.statusCode).toBe(401);
  });

  it('S02: 非 Mock 环境禁止客户端伪造身份头/查询参数，员工映射缺失时拒绝并禁止回退首位员工', async () => {
    const { rt } = await bootSecurityApp({ appEnv: 'production' });
    seedProdEmployees(rt, 'production');

    // 无会话仅带伪造头/查询参数 -> 401
    const fakeHeader = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks?emp=EMP-A',
      headers: { 'x-mock-employee-id': 'EMP-A', 'x-employee-id': 'EMP-A' },
      payload: { purpose: '伪造身份测试' },
    });
    expect(fakeHeader.statusCode).toBe(401);

    // 有效签名会话但员工映射在本地不存在（已离职/禁用/未同步）-> 严禁回退 EMP-A，必须 403 且无任务落库
    const ghost = issueDingTalkCookie('EMP-DISABLED-999');
    const ghostRes = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: ghost.cookie, 'x-mock-employee-id': 'EMP-A' },
      payload: { purpose: '离职账号尝试回退' },
    });
    expect([401, 403]).toContain(ghostRes.statusCode);
    const empATasks = rt.repo.listTasks({
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-A',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-HQ',
      environment: 'production',
    });
    expect(empATasks).toHaveLength(0);
  });

  it('S03: 员工 A/B 交叉访问隔离；系统管理员亦不天然具备读取他人报销任务/原件权限', async () => {
    const { rt } = await bootSecurityApp({ appEnv: 'production' });
    seedProdEmployees(rt, 'production');
    grantRole(rt, 'production', 'EMP-SYS', 'SYSTEM_ADMIN', { allEntities: true });

    const empACookie = issueDingTalkCookie('EMP-A').cookie;
    const empBCookie = issueDingTalkCookie('EMP-B').cookie;
    const sysCookie = issueDingTalkCookie('EMP-SYS').cookie;

    const created = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: empACookie },
      payload: { purpose: '员工甲个人差旅' },
    });
    expect(created.statusCode).toBe(201);
    const taskId = created.json().task.id as string;

    // 员工 B 试图读取、修改草稿、删除、查看单任务日志、查看 Agent 会话均被 403 拒绝
    for (const [method, url, payload] of [
      ['GET', `/api/tasks/${taskId}`, undefined],
      ['PATCH', `/api/tasks/${taskId}/draft`, { expectedRevision: 1, purpose: '篡改' }],
      ['DELETE', `/api/tasks/${taskId}`, undefined],
      ['GET', `/api/tasks/${taskId}/logs`, undefined],
      ['GET', `/api/tasks/${taskId}/agent/session`, undefined],
    ] as const) {
      const res = await rt.app.inject({
        method,
        url,
        headers: { cookie: empBCookie, 'x-mock-employee-id': 'EMP-A' },
        payload,
      });
      expect(res.statusCode, `EMP-B ${method} ${url}`).toBe(403);
    }

    // SYSTEM_ADMIN 同样不能越权读取员工甲的私有任务
    const sysRead = await rt.app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}`,
      headers: { cookie: sysCookie },
    });
    expect(sysRead.statusCode).toBe(403);
  });

  it('S04: 四层记忆防非法 ID 跨所有者/跨层覆盖，且 L3 审批与 L4 制度维护严格受 RBAC 与部门范围约束', async () => {
    const { rt } = await bootSecurityApp({ appEnv: 'production' });
    seedProdEmployees(rt, 'production');
    grantRole(rt, 'production', 'EMP-FIN', 'FINANCE_REVIEWER', { departmentIds: ['DEPT-A'] });
    grantRole(rt, 'production', 'EMP-POL', 'POLICY_ADMIN', { allEntities: true });

    const empACookie = issueDingTalkCookie('EMP-A').cookie;
    const empBCookie = issueDingTalkCookie('EMP-B').cookie;
    const finCookie = issueDingTalkCookie('EMP-FIN').cookie;
    const polCookie = issueDingTalkCookie('EMP-POL').cookie;

    // 1. 员工 B 创建一条本人 L2 记忆
    const bMemRes = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/personal',
      headers: { cookie: empBCookie },
      payload: {
        title: '员工乙的报销习惯',
        summary: '原摘要不可被覆盖',
        tags: ['个人'],
        content: { secret: 'owner-b' },
      },
    });
    expect(bMemRes.statusCode).toBe(201);
    const bMemId = bMemRes.json().memory.id as string;

    // 2. 员工 A 试图传员工 B 的 L2 ID 覆盖 -> 必须 403，且员工 B 记忆完好
    const attackL2 = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/personal',
      headers: { cookie: empACookie },
      payload: {
        id: bMemId,
        title: '被甲篡改',
        summary: '恶意覆盖',
        tags: [],
        content: {},
      },
    });
    expect(attackL2.statusCode).toBe(403);
    expect(rt.repo.getAgentMemory(bMemId)?.ownerEmployeeId).toBe('EMP-B');
    expect(rt.repo.getAgentMemory(bMemId)?.title).toBe('员工乙的报销习惯');

    // 3. 获取现有 L4 制度 ID，员工 A 试图通过 personal 覆盖或 DELETE 删除 -> 必须 403
    const policies = rt.repo.listAgentMemories({
      tenantId: DEFAULT_TENANT_ID,
      environment: 'production',
      layer: 'L4_POLICY',
    });
    expect(policies.length).toBeGreaterThan(0);
    const policyId = policies[0]!.id;

    const attackL4Overwrite = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/personal',
      headers: { cookie: empACookie },
      payload: { id: policyId, title: '篡改制度', summary: '篡改', tags: [], content: {} },
    });
    expect(attackL4Overwrite.statusCode).toBe(403);
    expect(rt.repo.getAgentMemory(policyId)?.layer).toBe('L4_POLICY');

    const attackL4Delete = await rt.app.inject({
      method: 'DELETE',
      url: `/api/memory/${policyId}`,
      headers: { cookie: empACookie },
    });
    expect(attackL4Delete.statusCode).toBe(403);
    expect(rt.repo.getAgentMemory(policyId)).not.toBeNull();

    // 4. 普通员工与 FINANCE_REVIEWER 不能写 L4 制度，仅 POLICY_ADMIN 允许
    for (const cookie of [empACookie, finCookie]) {
      const denyPolicy = await rt.app.inject({
        method: 'POST',
        url: '/api/memory/policies',
        headers: { cookie },
        payload: {
          title: '未授权新制度',
          summary: '尝试写入',
          policyVersion: 'V9',
          tags: [],
          rules: ['规则1'],
        },
      });
      expect(denyPolicy.statusCode).toBe(403);
    }

    const allowPolicy = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/policies',
      headers: { cookie: polCookie },
      payload: {
        title: '集团差旅补充制度',
        summary: '经制度管理员发布',
        policyVersion: 'POLICY-2026.2',
        tags: ['差旅'],
        rules: ['差旅交通须附行程单'],
      },
    });
    expect(allowPolicy.statusCode).toBe(201);

    // 5. L3 案例审批：普通员工 403；FINANCE_REVIEWER(仅 DEPT-A) 跨部门审 DEPT-B 返回 403，审 DEPT-A 返回 200
    const caseDeptA = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/cases',
      headers: { cookie: empACookie },
      payload: {
        departmentId: 'DEPT-A',
        title: '信息部驻场交通案例',
        summary: '待审批',
        tags: ['交通'],
        content: {},
      },
    });
    expect(caseDeptA.statusCode).toBe(201);
    const caseDeptAId = caseDeptA.json().memory.id as string;

    const caseDeptB = await rt.app.inject({
      method: 'POST',
      url: '/api/memory/cases',
      headers: { cookie: empBCookie },
      payload: {
        departmentId: 'DEPT-B',
        title: '市场部招待案例',
        summary: '待审批',
        tags: ['招待'],
        content: {},
      },
    });
    expect(caseDeptB.statusCode).toBe(201);
    const caseDeptBId = caseDeptB.json().memory.id as string;

    // 普通员工审批和删除 L3 均 403
    expect(
      (
        await rt.app.inject({
          method: 'POST',
          url: `/api/memory/cases/${caseDeptAId}/review`,
          headers: { cookie: empACookie },
          payload: { approved: true },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await rt.app.inject({
          method: 'DELETE',
          url: `/api/memory/${caseDeptAId}`,
          headers: { cookie: empACookie },
        })
      ).statusCode
    ).toBe(403);

    // 财务审核员跨部门审 DEPT-B -> 403
    expect(
      (
        await rt.app.inject({
          method: 'POST',
          url: `/api/memory/cases/${caseDeptBId}/review`,
          headers: { cookie: finCookie },
          payload: { approved: true },
        })
      ).statusCode
    ).toBe(403);

    // 财务审核员审批授权范围内的 DEPT-A -> 200
    const okReview = await rt.app.inject({
      method: 'POST',
      url: `/api/memory/cases/${caseDeptAId}/review`,
      headers: { cookie: finCookie },
      payload: { approved: true },
    });
    expect(okReview.statusCode).toBe(200);
    expect(okReview.json().memory.approved).toBe(true);
  });

  it('S05: 角色互不默认继承——普通员工/财务审核员不得改规则/改模型密钥/读全局日志/查全量人员/代生成免登', async () => {
    const origFetch = globalThis.fetch;
    const secretJwt = 'eyJhbGciOiJIUzI1NiJ9.SENSITIVE_SSO_TOKEN_M151.SIG';
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'FBT-TOK', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/org/employee/v1/detail')) {
        return new Response(
          JSON.stringify({
            code: 0,
            data: {
              employees: [
                {
                  id: 'FBT-EMP-A',
                  third_id: 'EMP-A',
                  name: '员工甲',
                  phone: '13800138001',
                  code: 'E001',
                },
              ],
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/auth/web/v1/dispense')) {
        return new Response(JSON.stringify({ code: 0, data: secretJwt }), { status: 200 });
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const { rt } = await bootSecurityApp({
        appEnv: 'production',
        fenbeitongBaseUrl: 'https://openapi.fenbeitong.com',
        fenbeitongAppId: 'app-id',
        fenbeitongAppKey: 'app-key',
      });
      seedProdEmployees(rt, 'production');
      grantRole(rt, 'production', 'EMP-FIN', 'FINANCE_REVIEWER', { allEntities: true });
      grantRole(rt, 'production', 'EMP-POL', 'POLICY_ADMIN', { allEntities: true });
      grantRole(rt, 'production', 'EMP-SYS', 'SYSTEM_ADMIN', { allEntities: true });

      const empACookie = issueDingTalkCookie('EMP-A').cookie;
      const finCookie = issueDingTalkCookie('EMP-FIN').cookie;
      const polCookie = issueDingTalkCookie('EMP-POL').cookie;
      const sysCookie = issueDingTalkCookie('EMP-SYS').cookie;

      // 1. 普通员工与 FINANCE_REVIEWER 不能修改公共分类规则 -> 403
      for (const cookie of [empACookie, finCookie]) {
        const res = await rt.app.inject({
          method: 'POST',
          url: '/api/rules',
          headers: { cookie },
          payload: {
            categoryId: 'CAT-1',
            keywords: ['测试'],
            goodsPatterns: ['测试'],
            priority: 10,
            requiresPurposeDisambiguation: false,
            enabled: true,
          },
        });
        expect(res.statusCode).toBe(403);
      }

      // POLICY_ADMIN 允许写公共规则 -> 201
      const ruleCreated = await rt.app.inject({
        method: 'POST',
        url: '/api/rules',
        headers: { cookie: polCookie },
        payload: {
          categoryId: 'CAT-1',
          keywords: ['合规关键词'],
          goodsPatterns: ['合规品名'],
          priority: 20,
          requiresPurposeDisambiguation: false,
          enabled: true,
        },
      });
      expect(ruleCreated.statusCode).toBe(201);

      // 2. 财务审核员与制度管理员均不能修改模型设置/密钥 -> 403，仅 SYSTEM_ADMIN 允许
      for (const cookie of [empACookie, finCookie, polCookie]) {
        const denyLlm = await rt.app.inject({
          method: 'PUT',
          url: '/api/settings/llm',
          headers: { cookie },
          payload: { enabled: true, baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-test', model: 'gpt-4o-mini' },
        });
        expect(denyLlm.statusCode).toBe(403);
      }
      expect(
        (
          await rt.app.inject({
            method: 'GET',
            url: '/api/settings/llm',
            headers: { cookie: sysCookie },
          })
        ).statusCode
      ).toBe(200);

      // 3. 普通员工读全局日志 -> 403；查员工列表仅返回本人；触发同步与 lookup -> 403
      expect(
        (await rt.app.inject({ method: 'GET', url: '/api/logs', headers: { cookie: empACookie } }))
          .statusCode
      ).toBe(403);

      const empList = await rt.app.inject({
        method: 'GET',
        url: '/api/metadata/employees',
        headers: { cookie: empACookie },
      });
      expect(empList.statusCode).toBe(200);
      expect(empList.json().employees).toHaveLength(1);
      expect(empList.json().employees[0].employeeId).toBe('EMP-A');

      expect(
        (
          await rt.app.inject({
            method: 'POST',
            url: '/api/metadata/sync',
            headers: { cookie: empACookie },
          })
        ).statusCode
      ).toBe(403);

      expect(
        (
          await rt.app.inject({
            method: 'POST',
            url: '/api/fenbeitong/lookup-employee',
            headers: { cookie: empACookie },
            payload: { phone: '13800138000' },
          })
        ).statusCode
      ).toBe(403);

      // 4. 普通员工试图代他人生成免登链接 -> 403
      const delegateDeny = await rt.app.inject({
        method: 'POST',
        url: '/api/fenbeitong/login-link',
        headers: { cookie: empACookie },
        payload: { thirdUserId: 'EMP-B', phone: '13900001111' },
      });
      expect(delegateDeny.statusCode).toBe(403);

      // 普通员工为本人生成免登链接 -> 200，带 Cache-Control: no-store，且审计不含明文 JWT
      const selfSso = await rt.app.inject({
        method: 'POST',
        url: '/api/fenbeitong/login-link',
        headers: { cookie: empACookie },
        payload: {},
      });
      expect(selfSso.statusCode).toBe(200);
      expect(String(selfSso.headers['cache-control'] ?? '')).toContain('no-store');
      const audits = rt.repo.listAuditEvents({
        tenantId: DEFAULT_TENANT_ID,
        environment: 'production',
        limit: 50,
      });
      expect(audits.some((a) => a.action === 'fenbeitong:login_link' && a.result === 'ALLOWED')).toBe(
        true
      );
      expect(JSON.stringify(audits)).not.toContain(secretJwt);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('S06: 接口实验室权限隔离与生产环境写操作硬禁令', async () => {
    const { rt } = await bootSecurityApp({
      appEnv: 'production',
      enableProductionWrites: true, // 即使开启生产写开关，实验室写操作仍必须硬禁！
      fenbeitongBaseUrl: 'https://openapi.fenbeitong.com',
      fenbeitongAppId: 'app-id',
      fenbeitongAppKey: 'app-key',
    });
    seedProdEmployees(rt, 'production');
    grantRole(rt, 'production', 'EMP-DEV', 'DEV_OPERATOR', { allEntities: true });
    grantRole(rt, 'production', 'EMP-SYS', 'SYSTEM_ADMIN', { allEntities: true });

    const empACookie = issueDingTalkCookie('EMP-A').cookie;
    const devCookie = issueDingTalkCookie('EMP-DEV').cookie;
    const sysCookie = issueDingTalkCookie('EMP-SYS').cookie;

    // 普通员工访问实验室只读/写一律 403
    expect(
      (
        await rt.app.inject({
          method: 'GET',
          url: '/api/lab/operations',
          headers: { cookie: empACookie },
        })
      ).statusCode
    ).toBe(403);
    expect(
      (
        await rt.app.inject({
          method: 'POST',
          url: '/api/lab/capabilities',
          headers: { cookie: empACookie },
          payload: { confirmWrite: false, payload: {} },
        })
      ).statusCode
    ).toBe(403);

    // 授权 DEV_OPERATOR 可以执行只读诊断
    const devRead = await rt.app.inject({
      method: 'POST',
      url: '/api/lab/capabilities',
      headers: { cookie: devCookie },
      payload: { confirmWrite: false, payload: {} },
    });
    expect(devRead.statusCode).toBe(200);

    // 生产环境下即便是 DEV_OPERATOR / SYSTEM_ADMIN，所有实验室写操作一律硬拒绝 403
    for (const op of ['uploadAttachment', 'createExpense', 'createReimbursement', 'submitReimbursement']) {
      for (const cookie of [devCookie, sysCookie]) {
        const res = await rt.app.inject({
          method: 'POST',
          url: `/api/lab/${op}`,
          headers: { cookie },
          payload: { confirmWrite: true, payload: {} },
        });
        expect(res.statusCode, `prod lab write ${op}`).toBe(403);
      }
    }
  });

  it('S07: 生产环境默认禁止 HTTP 邮箱绑定、显式配置可保持现有 HTTP 入口；Cookie 按协议适配；CSRF 与登录限速生效', async () => {
    const dir = makeDir('ai-reimb-sec-http-');
    const htpasswdPath = makeHtpasswd(dir, { admin: 'StrongPass#2026' });

    // 场景 A：生产默认配置（未显式开启 MAILBOX_ALLOW_HTTP_BINDING）-> 明文 HTTP 提交邮箱授权码返回 403 且不泄露授权码
    const { rt: rtDefault } = await bootSecurityApp({
      appEnv: 'production',
      authHtpasswdFile: htpasswdPath,
      mailboxAllowHttpBinding: false,
      mailboxTrustedHttpsProxy: true,
      loginRateLimitMaxAttempts: 3,
      loginRateLimitWindowMs: 60_000,
    });
    seedProdEmployees(rtDefault, 'production');
    const empACookie = issueDingTalkCookie('EMP-A').cookie;

    const httpBindBlocked = await rtDefault.app.inject({
      method: 'PUT',
      url: '/api/mailbox',
      headers: { cookie: empACookie },
      payload: { email: '123456@qq.com', authorizationCode: 'topsecretcodexyz' },
    });
    expect(httpBindBlocked.statusCode).toBe(403);
    expect(httpBindBlocked.body).not.toContain('topsecretcodexyz');

    // 场景 B：显式保持现有 HTTP 入口（MAILBOX_ALLOW_HTTP_BINDING=true）-> 已登录钉钉本人可绑定，响应与审计不回显授权码，HTTP 登录 Cookie 不带 Secure 确保可用
    const { rt } = await bootSecurityApp(
      {
        appEnv: 'production',
        authHtpasswdFile: htpasswdPath,
        mailboxAllowHttpBinding: true,
        mailboxTrustedHttpsProxy: true,
        loginRateLimitMaxAttempts: 3,
        loginRateLimitWindowMs: 60_000,
      },
      {
        mailboxConnector: {
          verify: async () => {},
          scan: async function* () {},
        },
      }
    );
    seedProdEmployees(rt, 'production');

    const httpBindAllowed = await rt.app.inject({
      method: 'PUT',
      url: '/api/mailbox',
      headers: { cookie: empACookie },
      payload: { email: '123456@qq.com', authorizationCode: 'topsecretcodexyz' },
    });
    expect(httpBindAllowed.statusCode).toBe(200);
    expect(httpBindAllowed.body).not.toContain('topsecretcodexyz');
    const mailAudits = rt.repo.listAuditEvents({
      tenantId: DEFAULT_TENANT_ID,
      environment: 'production',
      action: 'mailbox:bind',
    });
    expect(mailAudits.length).toBeGreaterThan(0);
    expect(JSON.stringify(mailAudits)).not.toContain('topsecretcodexyz');

    // 2. 现有 HTTP 入口登录 Cookie 不带 Secure（确保 HTTP 浏览器正常保持会话），HTTPS 反代则自动附带 Secure
    const httpLogin = await rt.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'StrongPass#2026' },
    });
    expect(httpLogin.statusCode).toBe(200);
    const httpCookie = String(httpLogin.headers['set-cookie'] ?? '');
    expect(httpCookie).toContain('HttpOnly');
    expect(httpCookie).toContain('SameSite=Lax');
    expect(httpCookie).not.toContain('Secure');

    const httpsLogin = await rt.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      headers: { 'x-forwarded-proto': 'https' },
      payload: { username: 'admin', password: 'StrongPass#2026' },
    });
    expect(httpsLogin.statusCode).toBe(200);
    const httpsCookie = String(httpsLogin.headers['set-cookie'] ?? '');
    expect(httpsCookie).toContain('HttpOnly');
    expect(httpsCookie).toContain('SameSite=Lax');
    expect(httpsCookie).toContain('Secure');

    // 3. 跨站 CSRF 写入请求（伪造 Origin / Sec-Fetch-Site: cross-site）严格 403 且无副作用
    const csrfOrigin = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: empACookie, origin: 'https://attacker.example' },
      payload: { purpose: 'CSRF 恶意建单' },
    });
    expect(csrfOrigin.statusCode).toBe(403);

    const csrfFetchSite = await rt.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { cookie: empACookie, 'sec-fetch-site': 'cross-site' },
      payload: { purpose: 'CSRF 恶意建单2' },
    });
    expect(csrfFetchSite.statusCode).toBe(403);

    expect(
      rt.repo.listTasks({
        tenantId: DEFAULT_TENANT_ID,
        employeeId: 'EMP-A',
        organizationId: 'ORG-HQ',
        legalEntityId: 'LE-HQ',
        environment: 'production',
      })
    ).toHaveLength(0);

    // 4. 登录失败连续超过阈值 -> 返回 429 限流
    for (let i = 0; i < 3; i += 1) {
      const fail = await rt.app.inject({
        method: 'POST',
        url: '/api/auth/login',
        payload: { username: 'admin', password: `wrong-${i}` },
      });
      expect(fail.statusCode).toBe(401);
    }
    const throttled = await rt.app.inject({
      method: 'POST',
      url: '/api/auth/login',
      payload: { username: 'admin', password: 'StrongPass#2026' },
    });
    expect(throttled.statusCode).toBe(429);
  });

  it('S08: 模型管理 URL 出站 SSRF 防护——拦截云元数据、未白名单私网地址与公网明文 HTTP', async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () =>
      new Response(JSON.stringify({ data: [{ id: 'ok-model' }] }), { status: 200 })
    );
    const { rt } = await bootSecurityApp(
      {
        appEnv: 'production',
        llmAllowedIntranetHosts: ['10.20.30.40'],
      },
      { llmFetchImpl: fetchSpy }
    );
    seedProdEmployees(rt, 'production');
    grantRole(rt, 'production', 'EMP-SYS', 'SYSTEM_ADMIN', { allEntities: true });
    const sysCookie = issueDingTalkCookie('EMP-SYS').cookie;

    // 拦截云元数据、未白名单私网地址、非本机明文 HTTP
    for (const dangerousUrl of [
      'http://169.254.169.254/latest/meta-data',
      'https://169.254.169.254/v1',
      'http://10.0.0.5:8080/v1',
      'https://192.168.1.100/v1',
      'https://172.16.0.12/v1',
      'http://api.openai.com/v1',
    ]) {
      const res = await rt.app.inject({
        method: 'POST',
        url: '/api/settings/llm/models',
        headers: { cookie: sysCookie },
        payload: { baseUrl: dangerousUrl, apiKey: 'sk-test-ssrf' },
      });
      expect(res.statusCode, `SSRF block ${dangerousUrl}`).toBe(400);
      expect(res.body).not.toContain('sk-test-ssrf');
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // 显式白名单内网地址允许调用
    const allowedIntranet = await rt.app.inject({
      method: 'POST',
      url: '/api/settings/llm/models',
      headers: { cookie: sysCookie },
      payload: { baseUrl: 'http://10.20.30.40:8000/v1', apiKey: 'sk-intranet' },
    });
    expect(allowedIntranet.statusCode).toBe(200);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('S09: 已产生外部写入的任务删除改为软归档（保留 task_step 与审计凭证）且未声明 API 路由默认拒绝', async () => {
    const { rt } = await bootSecurityApp({ appEnv: 'mock', authHtpasswdFile: '' });
    const actor: ActorContext = {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'EMP-MOCK-001',
      organizationId: 'ORG-HQ',
      legalEntityId: 'LE-GROUP-HQ',
      environment: 'mock',
    };

    // 创建并完整提交一笔 Mock 报销任务（产生 4 个外部写入步骤）
    const created = rt.service.createTask(actor, '归档保护测试');
    rt.service.loadMockSampleIntoTask(actor, created.task.id, 'SAMPLE_CITY_TAXI');
    const rec = await rt.service.recognizeTask(actor, created.task.id);
    rt.service.patchDraft(actor, created.task.id, {
      expectedRevision: rec.draft.revision,
      items: [
        {
          ...rec.draft.items[0]!,
          categoryId: 'MOCK_CITY_TRANSPORT',
          fields: { route: '公司 -> 机场' },
        },
      ],
    });
    const pv = rt.service.createConfirmationPreview(actor, created.task.id);
    const cf = await rt.service.confirmTask(
      actor,
      created.task.id,
      {
        token: pv.token,
        nonce: pv.nonce,
        expectedRevision: pv.summary.revision,
        confirmedByUser: true,
      },
      { waitForExecution: true }
    );
    expect(cf.task.status).toBe('SUBMITTED');
    expect(cf.steps.length).toBeGreaterThan(0);

    // 重复提交同一确认令牌仍严格幂等，不产生重复写入
    const replay = await rt.service.confirmTask(
      actor,
      created.task.id,
      {
        token: pv.token,
        nonce: pv.nonce,
        expectedRevision: pv.summary.revision,
        confirmedByUser: true,
      },
      { waitForExecution: true }
    );
    expect(replay.idempotentReplay).toBe(true);
    expect(rt.service.getMockAdapterForTesting()!.getWriteCallCount()).toBe(4);

    // 员工删除已推送任务 -> 必须走软归档隐藏，绝不物理删除 task 与 task_step！
    const empCookie = issueDingTalkCookie('EMP-MOCK-001').cookie;
    const delRes = await rt.app.inject({
      method: 'DELETE',
      url: `/api/tasks/${created.task.id}`,
      headers: { cookie: empCookie },
    });
    expect(delRes.statusCode).toBe(200);
    expect(delRes.json().deleted).toBe(true);
    expect(delRes.json().archived).toBe(true);

    // 默认列表已隐藏，但底层数据库任务与全部外部核对步骤仍完好保留
    expect(rt.service.listTasks(actor).some((t) => t.id === created.task.id)).toBe(false);
    const archivedTask = rt.repo.getTask(created.task.id);
    expect(archivedTask).not.toBeNull();
    expect(archivedTask?.archivedAt).toBeTruthy();
    expect(archivedTask?.externalReimbursementId).toBe(cf.task.externalReimbursementId);
    expect(rt.repo.listTaskSteps(created.task.id)).toHaveLength(cf.steps.length);

    // 未声明的 API 路由默认拒绝（403）
    const undeclared = await rt.app.inject({
      method: 'GET',
      url: '/api/undeclared-debug-route',
      headers: { cookie: empCookie },
    });
    expect(undeclared.statusCode).toBe(403);
  });

  it('S10: 数据库 003 增量迁移对旧生产库（001+002）幂等无损升级，原有任务/金额/票池状态完好', () => {
    const dir = makeDir('ai-reimb-mig003-');
    const dbPath = join(dir, 'legacy-prod.db');

    // 1. 构造旧版本（仅 001 + 002）SQLite 数据库并写入存量业务数据
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec('PRAGMA foreign_keys = ON;');
    legacyDb.exec(INITIAL_SQLITE_SQL);
    legacyDb.exec(INVOICE_POOL_SQL);
    const now = '2026-11-29T10:00:00.000Z';
    legacyDb
      .prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)')
      .run('001_initial', now);
    legacyDb
      .prepare('INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)')
      .run('002_personal_invoice_pool', now);
    legacyDb
      .prepare(
        `INSERT INTO reimbursement_task (
          id, tenant_id, environment, employee_id, organization_id, legal_entity_id,
          status, approval_status, revision, external_reimbursement_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'TSK-LEGACY-01',
        DEFAULT_TENANT_ID,
        'production',
        'EMP-LEGACY',
        'ORG-1',
        'LE-1',
        'SUBMITTED',
        'NOT_SUBMITTED',
        3,
        'EXT-COST-999',
        now,
        now
      );
    legacyDb
      .prepare(
        `INSERT INTO reimbursement_draft (
          id, task_id, tenant_id, environment, employee_id, organization_id, legal_entity_id,
          revision, purpose, total_amount, currency, schema_version, policy_version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        'DRF-LEGACY-01',
        'TSK-LEGACY-01',
        DEFAULT_TENANT_ID,
        'production',
        'EMP-LEGACY',
        'ORG-1',
        'LE-1',
        3,
        '存量历史差旅报销',
        '188.50',
        'CNY',
        'V1',
        'P1',
        now
      );
    legacyDb.close();

    // 2. 使用新版 SqliteReimbursementRepository 连续两次执行 migrate()（验证幂等与零数据丢失）
    const repo = new SqliteReimbursementRepository(`file:${dbPath}`);
    repo.migrate();
    repo.migrate();

    const task = repo.getTask('TSK-LEGACY-01');
    expect(task).not.toBeNull();
    expect(task?.status).toBe('SUBMITTED');
    expect(task?.externalReimbursementId).toBe('EXT-COST-999');
    expect(task?.totalAmount).toBe('188.50');
    expect(task?.archivedAt).toBeNull();

    // 验证新表 role_grants / audit_events / revoked_sessions 均可用
    repo.revokeSession('SID-TEST-1', '2099-01-01T00:00:00.000Z', 'logout');
    expect(repo.isSessionRevoked('SID-TEST-1')).toBe(true);
    repo.close();
  });
});
