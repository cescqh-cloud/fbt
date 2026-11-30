import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ReimbursementAgentRuntime } from '@ai-reimbursement/agent-core';
import { AgentMemoryService } from '@ai-reimbursement/agent-memory';
import { SqliteReimbursementRepository } from '@ai-reimbursement/database';
import {
  AiReimbursementAnalyzer,
  ExpenseClassifier,
} from '@ai-reimbursement/expense-classifier';
import {
  MockFenbeitongAdapter,
  RealFenbeitongAdapter,
  type FenbeitongAdapter,
  type MockFaultConfig,
} from '@ai-reimbursement/fenbeitong-sdk';
import {
  InvoiceRecognitionPipeline,
  MOCK_INVOICE_SAMPLES,
} from '@ai-reimbursement/invoice-engine';
import {
  LAB_OPERATIONS,
  ReimbursementService,
} from '@ai-reimbursement/reimbursement-core';
import {
  AppError,
  confirmTaskBodySchema,
  createRuleBodySchema,
  createTaskBodySchema,
  DEFAULT_POLICY_VERSION,
  DEFAULT_TENANT_ID,
  getRegisteredCompanySectorEntries,
  isAppError,
  labOperationBodySchema,
  parseCompanySectorCsv,
  patchDraftBodySchema,
  registerLegalEntitySectorEntries,
  type ActorContext,
} from '@ai-reimbursement/shared';
import { LocalFileStorage } from '@ai-reimbursement/storage';
import { LocalTaskQueue } from '@ai-reimbursement/task-queue';
import { loadConfigFromEnv, type ServerConfig } from './config.js';
import {
  buildClearSessionCookieHeader,
  buildSetSessionCookieHeader,
  deriveSessionSecret,
  parseBasicAuthHeader,
  parseCookieHeader,
  SESSION_COOKIE_NAME,
  SESSION_TTL_SECONDS,
  signSessionToken,
  verifyHtpasswdCredentials,
  verifySessionToken,
  type AuthSession,
} from './auth.js';
import {
  DingTalkClient,
  DingTalkStreamBot,
  resolveEmployeeForDingTalkUser,
  type DingTalkConfig,
} from './dingtalk.js';
import { ModelSettingsStore, listCompatibleModels, modelSettingsPatchSchema, testCompatibleModel } from './model-settings.js';
import { CredentialVault } from './invoice-pool/credentials.js';
import { QqMailboxConnector, type MailboxConnector } from './invoice-pool/mailbox.js';
import { InvoicePoolService } from './invoice-pool/service.js';
import { registerInvoicePoolRoutes } from './invoice-pool/routes.js';

export interface AppRuntime {
  app: FastifyInstance;
  config: ServerConfig;
  repo: SqliteReimbursementRepository;
  service: ReimbursementService;
  memoryService: AgentMemoryService;
  agentRuntime: ReimbursementAgentRuntime;
  queue: LocalTaskQueue;
  adapter: FenbeitongAdapter;
  dingtalkClient: DingTalkClient;
  dingtalkBot: DingTalkStreamBot;
  invoicePool: InvoicePoolService;
}

const lookupEmployeeSchema = z.object({
  phone: z.string().max(32).optional(),
  code: z.string().max(64).optional(),
  employeeId: z.string().max(64).optional(),
});

const loginLinkSchema = z.object({
  phone: z.string().max(32).optional(),
  thirdUserId: z.string().max(64).optional(),
  userCode: z.string().max(64).optional(),
});

const chatBodySchema = z.object({
  message: z.string().min(1).max(2000),
});

const personalMemorySchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(500),
  tags: z.array(z.string()).default([]),
  content: z.record(z.unknown()).default({}),
});

const deptCaseSchema = z.object({
  departmentId: z.string().nullable().optional(),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(500),
  tags: z.array(z.string()).default([]),
  content: z.record(z.unknown()).default({}),
  policyVersion: z.string().max(64).optional(),
});

const reviewCaseSchema = z.object({
  approved: z.boolean(),
});

const policyBodySchema = z.object({
  id: z.string().optional(),
  title: z.string().min(1).max(120),
  summary: z.string().min(1).max(500),
  policyVersion: z.string().min(1).max(64),
  tags: z.array(z.string()).default([]),
  rules: z.array(z.string().min(1)).min(1),
});

const mockFaultBodySchema = z.object({
  mode: z.enum([
    'NONE',
    'UNKNOWN_WRITE_AFTER_SUCCESS',
    'UNKNOWN_WRITE_UNRECONCILABLE',
    'DEFINITE_WRITE_FAILURE',
    'RATE_LIMITED',
  ]),
  targetStep: z.enum([
    'UPLOAD_ATTACHMENT',
    'CREATE_EXPENSE',
    'CREATE_REIMBURSEMENT',
    'SUBMIT_REIMBURSEMENT',
  ]),
  once: z.boolean().default(true),
});

const loginPasswordSchema = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
});

const dingtalkLoginSchema = z.object({
  code: z.string().min(1).max(256),
});

const dingtalkBindPhoneSchema = z.object({
  bindToken: z.string().min(10).max(2048),
  phone: z.string().regex(/^1\d{10}$/, '请输入 11 位有效手机号'),
});

export async function createApp(
  overrides?: Partial<ServerConfig>,
  options?: {
    enableLogger?: boolean;
    llmFetchImpl?: typeof fetch;
    dingtalkFetchImpl?: typeof fetch;
    mailboxConnector?: MailboxConnector;
  }
): Promise<AppRuntime> {
  const config = loadConfigFromEnv(overrides);

  // 可选：从本地私有数据文件加载企业抬头→板块映射（不提交至公开仓库，生产部署放 data/company-sector-map.csv 即可）
  const sectorMapCandidates = [
    process.env.COMPANY_SECTOR_MAP_PATH?.trim(),
    resolve(dirname(config.databaseUrl.replace(/^file:/, '')), 'company-sector-map.csv'),
    resolve(process.cwd(), 'data/company-sector-map.csv'),
  ].filter((p): p is string => Boolean(p));
  for (const csvPath of sectorMapCandidates) {
    if (existsSync(csvPath)) {
      try {
        const entries = parseCompanySectorCsv(readFileSync(csvPath, 'utf8'));
        if (entries.length > 0) {
          registerLegalEntitySectorEntries(entries);
          break;
        }
      } catch {
        // 私有映射文件解析异常不阻塞服务启动
      }
    }
  }
  const modelSettings = new ModelSettingsStore({
    enabled: config.llmProvider === 'openai_compatible',
    baseUrl: config.llmBaseUrl,
    apiKey: config.llmApiKey,
    model: config.llmModel,
  }, config.modelSettingsPath);
  const initialModel = modelSettings.current();
  Object.assign(config, {
    llmProvider: initialModel.enabled ? 'openai_compatible' : 'disabled',
    llmBaseUrl: initialModel.baseUrl, llmApiKey: initialModel.apiKey, llmModel: initialModel.model,
  });

  const repo = new SqliteReimbursementRepository(config.databaseUrl);
  repo.migrate();
  repo.seedMockDefaults();

  const storage = new LocalFileStorage(config.fileStoragePath);
  const queue = new LocalTaskQueue();

  const invoicePipeline = new InvoiceRecognitionPipeline({
    provider: config.ocrProvider,
    localOcrUrl: config.localOcrUrl,
    llmBaseUrl: config.llmBaseUrl,
    llmApiKey: config.llmApiKey,
    llmModel: config.llmModel,
  });

  const llmEffectiveProvider =
    config.appEnv === 'mock' && config.llmProvider === 'disabled'
      ? 'disabled'
      : config.llmProvider;

  const classifier = new ExpenseClassifier({
    provider: llmEffectiveProvider,
    baseUrl: config.llmBaseUrl,
    apiKey: config.llmApiKey,
    model: config.llmModel,
  });

  const aiAnalyzer = new AiReimbursementAnalyzer(
    {
      provider: llmEffectiveProvider,
      baseUrl: config.llmBaseUrl,
      apiKey: config.llmApiKey,
      model: config.llmModel,
      fetchImpl: options?.llmFetchImpl,
    },
    classifier
  );

  const adapter: FenbeitongAdapter =
    config.appEnv === 'mock'
      ? new MockFenbeitongAdapter({
          getEmployee: (actor) =>
            repo.getEmployee('mock', actor.tenantId, actor.employeeId),
          listCategories: (legalEntityId) =>
            repo.listCategories('mock', legalEntityId),
          listFormSchemas: (categoryId) =>
            repo.listFormSchemas('mock', categoryId),
        })
      : new RealFenbeitongAdapter({
          environment: config.appEnv,
          baseUrl: config.fenbeitongBaseUrl,
          appId: config.fenbeitongAppId,
          appSecretOrKey: config.fenbeitongAppKey,
          enableProductionWrites: config.enableProductionWrites,
          expenseOnlyMode: config.fenbeitongExpenseOnlyMode,
          approvalFlowAuthorized: config.fenbeitongApprovalFlowAuthorized,
          defaultReimbursementFormId: config.fenbeitongReimbursementFormId,
        });

  const service = new ReimbursementService(
    repo,
    storage,
    invoicePipeline,
    classifier,
    adapter,
    queue,
    {
      environment: config.appEnv,
      enableProductionWrites: config.enableProductionWrites,
      fileLimits: {
        maxFileBytes: config.maxFileMb * 1024 * 1024,
        maxPdfPages: config.maxPdfPages,
      },
      maxFilesPerTask: config.maxFilesPerTask,
      confirmationTtlMs: config.confirmationTtlMs,
      publicFileBaseUrl: config.publicFileBaseUrl || undefined,
    },
    aiAnalyzer
  );

  const memoryService = new AgentMemoryService(repo);
  memoryService.ensureDefaultPolicies(DEFAULT_TENANT_ID, config.appEnv);

  let agentRuntime = new ReimbursementAgentRuntime(repo, service, memoryService, {
    provider: llmEffectiveProvider,
    baseUrl: config.llmBaseUrl,
    apiKey: config.llmApiKey,
    model: config.llmModel,
    fetchImpl: options?.llmFetchImpl,
  });

  // 启动崩溃恢复（T13）
  await service.recoverUnfinishedTasksOnStartup();

  const app = Fastify({
    logger:
      options?.enableLogger === false
        ? false
        : {
            level: 'info',
            redact: [
              'req.headers.authorization',
              'req.headers.cookie',
              'req.headers["access-token"]',
              'req.body.password',
              'req.body.authorizationCode',
              '*.encryptedCode',
              '*.appKey',
              '*.appSecret',
              '*.clientSecret',
              '*.dingtalkClientSecret',
              '*.apiKey',
              '*.llmApiKey',
              'req.body.apiKey',
              '*.token',
            ],
          },
    genReqId: () => `REQ-${randomUUID().slice(0, 10)}`,
  });

  await app.register(cors, {
    origin: [
      /^http:\/\/127\.0\.0\.1:\d+$/,
      /^http:\/\/localhost:\d+$/,
    ],
    credentials: true,
  });

  await app.register(multipart, {
    limits: {
      fileSize: (config.maxFileMb + 2) * 1024 * 1024,
      files: config.maxFilesPerTask,
    },
  });

  // 钉钉客户端与双模鉴权（钉钉内免登直达 + 外部浏览器账号密码登录）
  const dingtalkConfig: DingTalkConfig = {
    appId: config.dingtalkAppId,
    agentId: config.dingtalkAgentId,
    corpId: config.dingtalkCorpId,
    clientId: config.dingtalkClientId,
    clientSecret: config.dingtalkClientSecret,
    streamEnabled: config.dingtalkStreamEnabled,
    publicWebBaseUrl: config.publicFileBaseUrl || 'http://127.0.0.1:3000',
  };
  const dingtalkClient = new DingTalkClient(dingtalkConfig, options?.dingtalkFetchImpl);
  const dingtalkBot = new DingTalkStreamBot(
    dingtalkClient,
    dingtalkConfig,
    config.appEnv,
    repo,
    service,
    () => agentRuntime,
    {
      info: (msg) => console.log(msg),
      warn: (msg) => console.warn(msg),
      error: (msg) => console.error(msg),
    }
  );

  const authGateEnabled = Boolean(config.authHtpasswdFile);
  const sessionSecret = deriveSessionSecret([
    config.sessionSecret,
    config.dingtalkClientSecret,
    config.fenbeitongAppKey,
    config.authHtpasswdFile,
  ]);

  const requestSessionMap = new WeakMap<FastifyRequest, AuthSession>();

  function getRequestSession(req: FastifyRequest): AuthSession | null {
    const cached = requestSessionMap.get(req);
    if (cached) return cached;

    // 1. 优先校验 HMAC 签名 HttpOnly Session Cookie
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieSession = verifySessionToken(cookies[SESSION_COOKIE_NAME], sessionSecret);
    if (cookieSession) {
      requestSessionMap.set(req, cookieSession);
      return cookieSession;
    }

    // 2. 兼容标准 HTTP Basic Auth（供 curl / 运维脚本调用）
    if (authGateEnabled) {
      const basic = parseBasicAuthHeader(req.headers.authorization);
      if (
        basic &&
        verifyHtpasswdCredentials(config.authHtpasswdFile, basic.username, basic.password)
      ) {
        const basicSession: AuthSession = {
          authType: 'password',
          username: basic.username,
          displayName: basic.username,
          isAdmin: basic.username === 'admin',
          exp: Math.floor(Date.now() / 1000) + 300,
        };
        requestSessionMap.set(req, basicSession);
        return basicSession;
      }
    }
    return null;
  }

  function isPublicAuthWhitelistPath(urlPath: string): boolean {
    const pathname = urlPath.split('?')[0] || '/';
    if (pathname === '/api/health') return true;
    if (pathname.startsWith('/api/public/temp-files/')) return true;
    if (
      pathname === '/api/auth/me' ||
      pathname === '/api/auth/login' ||
      pathname === '/api/auth/dingtalk/login' ||
      pathname === '/api/auth/dingtalk/bind-phone' ||
      pathname === '/api/auth/logout'
    ) {
      return true;
    }
    return false;
  }

  // 双模统一访问门禁：启用 AUTH_HTPASSWD_FILE 后，所有非白名单 API 必须持有效钉钉免登会话或密码登录会话
  app.addHook('onRequest', async (req, reply) => {
    if (!authGateEnabled) return;
    if (!req.url.startsWith('/api/')) return;
    if (isPublicAuthWhitelistPath(req.url)) return;

    const session = getRequestSession(req);
    if (!session) {
      return reply.status(401).send({
        error: {
          code: 'AUTH_REQUIRED',
          message: '请先登录账号密码，或在钉钉工作台免登打开',
        },
      });
    }
  });

  // 统一把身份解析为服务端可信 ActorContext（钉钉免登态严格锁定本人，禁止前端伪造越权）
  function resolveActor(req: FastifyRequest): ActorContext {
    const session = getRequestSession(req);
    if (session?.authType === 'dingtalk' && session.employeeId) {
      const lockedEmp = repo.getEmployee(
        config.appEnv,
        DEFAULT_TENANT_ID,
        session.employeeId
      );
      if (lockedEmp) {
        return {
          tenantId: lockedEmp.tenantId,
          employeeId: lockedEmp.employeeId,
          organizationId: lockedEmp.organizationId,
          legalEntityId: lockedEmp.legalEntityId,
          environment: config.appEnv,
        };
      }
    }

    const queryEmp =
      req.method === 'GET' &&
      req.query &&
      typeof (req.query as Record<string, unknown>).emp === 'string'
        ? String((req.query as Record<string, unknown>).emp).trim()
        : '';
    const requestedEmployeeId =
      typeof req.headers['x-mock-employee-id'] === 'string' &&
      req.headers['x-mock-employee-id'].trim()
        ? req.headers['x-mock-employee-id'].trim()
        : queryEmp || 'EMP-MOCK-001';

    if (config.appEnv === 'mock') {
      const emp = repo.getEmployee('mock', DEFAULT_TENANT_ID, requestedEmployeeId);
      if (!emp) {
        throw new AppError(
          'FORBIDDEN_ERROR',
          `未授权的测试员工标识: ${requestedEmployeeId}`
        );
      }
      return {
        tenantId: emp.tenantId,
        employeeId: emp.employeeId,
        organizationId: emp.organizationId,
        legalEntityId: emp.legalEntityId,
        environment: 'mock',
      };
    }

    const syncedEmployees = repo.listEmployees(config.appEnv, DEFAULT_TENANT_ID);
    const matchedEmp =
      syncedEmployees.find((e) => e.employeeId === requestedEmployeeId) ??
      syncedEmployees[0];
    if (matchedEmp) {
      return {
        tenantId: matchedEmp.tenantId,
        employeeId: matchedEmp.employeeId,
        organizationId: matchedEmp.organizationId,
        legalEntityId: matchedEmp.legalEntityId,
        environment: config.appEnv,
      };
    }

    const syncedOrgs = repo.listOrganizations(config.appEnv, DEFAULT_TENANT_ID);
    const firstOrg = syncedOrgs[0];
    return {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: requestedEmployeeId,
      organizationId: firstOrg?.organizationId ?? 'ORG-REAL-LOCAL',
      legalEntityId: firstOrg?.legalEntityId ?? 'LE-REAL-LOCAL',
      environment: config.appEnv,
    };
  }

  app.setErrorHandler((err, _req, reply) => {
    if (isAppError(err)) {
      return reply.status(err.httpStatus).send({
        error: err.toJSON(),
      });
    }
    if (err instanceof z.ZodError) {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('；'),
          details: { issues: err.issues },
        },
      });
    }
    const fastifyCode =
      err && typeof err === 'object' && 'code' in err
        ? String((err as { code?: unknown }).code ?? '')
        : '';
    if (fastifyCode === 'FST_REQ_FILE_TOO_LARGE') {
      return reply.status(413).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: `文件体积超过单文件 ${config.maxFileMb}MB 限制，请检查是否误选了非发票文件`,
        },
      });
    }
    if (fastifyCode === 'FST_FILES_LIMIT') {
      return reply.status(400).send({
        error: {
          code: 'VALIDATION_ERROR',
          message: `单次最多上传 ${config.maxFilesPerTask} 份文件，请分批上传`,
        },
      });
    }
    app.log.error({ err }, '未捕获的服务端异常');
    return reply.status(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: '服务端内部错误，请查看本地日志',
      },
    });
  });

  // 0. 认证与钉钉免登接口
  app.get('/api/auth/me', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const session = getRequestSession(req);
    const authenticated = authGateEnabled ? Boolean(session) : true;
    const isDingTalk = session?.authType === 'dingtalk';
    return {
      authRequired: authGateEnabled,
      authenticated,
      authType: session?.authType ?? (authGateEnabled ? null : 'open'),
      username: session?.username ?? null,
      employeeId: session?.employeeId ?? null,
      displayName: session?.displayName ?? null,
      isAdmin: authGateEnabled
        ? Boolean(session?.isAdmin)
        : req.headers['x-settings-admin'] === 'admin' || !config.modelSettingsAdminRequired,
      canSwitchEmployee: !isDingTalk,
      dingtalk: {
        enabled: dingtalkClient.isConfigured,
        corpId: config.dingtalkCorpId || null,
        agentId: config.dingtalkAgentId || null,
      },
    };
  });

  app.post('/api/auth/login', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!authGateEnabled) {
      return { ok: true, authType: 'open' };
    }
    const { username, password } = loginPasswordSchema.parse(req.body ?? {});
    const ok = verifyHtpasswdCredentials(config.authHtpasswdFile, username, password);
    if (!ok) {
      throw new AppError('AUTH_ERROR', '账号或密码不正确');
    }
    const session: AuthSession = {
      authType: 'password',
      username: username.trim(),
      displayName: username.trim(),
      isAdmin: username.trim() === 'admin',
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    };
    const token = signSessionToken(session, sessionSecret);
    reply.header('Set-Cookie', buildSetSessionCookieHeader(token));
    return {
      ok: true,
      authType: 'password',
      username: session.username,
      isAdmin: session.isAdmin,
    };
  });

  app.post('/api/auth/dingtalk/login', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!dingtalkClient.isConfigured) {
      throw new AppError('NOT_CONFIGURED', '服务端尚未配置钉钉应用凭证', { httpStatus: 503 });
    }
    const { code } = dingtalkLoginSchema.parse(req.body ?? {});
    const { userid } = await dingtalkClient.getUserIdByAuthCode(code);
    const dtUser = await dingtalkClient.getUserDetail(userid);
    const matched = await resolveEmployeeForDingTalkUser({
      environment: config.appEnv,
      repo,
      service,
      dingtalkUser: dtUser,
    });

    if (matched.matched && matched.employee) {
      const session: AuthSession = {
        authType: 'dingtalk',
        employeeId: matched.employee.employeeId,
        dingtalkUserId: dtUser.userid,
        displayName: matched.employee.name || dtUser.name,
        isAdmin: false,
        exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
      };
      const token = signSessionToken(session, sessionSecret);
      reply.header('Set-Cookie', buildSetSessionCookieHeader(token));
      return {
        ok: true,
        needsPhoneBind: false,
        matchedBy: matched.matchedBy,
        employee: matched.employee,
      };
    }

    // 签发 5 分钟短期一次性绑定令牌，仅绑定当前已通过钉钉验真的 userid
    const bindToken = signSessionToken(
      {
        authType: 'dingtalk',
        dingtalkUserId: dtUser.userid,
        displayName: dtUser.name,
        isAdmin: false,
        exp: Math.floor(Date.now() / 1000) + 300,
      },
      sessionSecret
    );
    return {
      ok: false,
      needsPhoneBind: true,
      bindToken,
      dingtalkName: dtUser.name,
    };
  });

  app.post('/api/auth/dingtalk/bind-phone', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!dingtalkClient.isConfigured) {
      throw new AppError('NOT_CONFIGURED', '服务端尚未配置钉钉应用凭证', { httpStatus: 503 });
    }
    const { bindToken, phone } = dingtalkBindPhoneSchema.parse(req.body ?? {});
    const pending = verifySessionToken(bindToken, sessionSecret);
    if (!pending || pending.authType !== 'dingtalk' || !pending.dingtalkUserId) {
      throw new AppError('AUTH_ERROR', '绑定令牌已过期，请在钉钉中刷新重试');
    }

    // 严格校验该手机号在钉钉内对应的 userid 必须与当前免登本人一致，防止冒充他人手机号
    const ownerUserId = await dingtalkClient.getUserIdByMobile(phone);
    if (!ownerUserId || ownerUserId !== pending.dingtalkUserId) {
      throw new AppError(
        'FORBIDDEN_ERROR',
        '该手机号与当前钉钉本人账号不一致，请输入您在钉钉绑定的本人手机号'
      );
    }

    const bootstrapActor: ActorContext = {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: pending.dingtalkUserId,
      organizationId: 'ORG-BOOT',
      legalEntityId: 'LE-BOOT',
      environment: config.appEnv,
    };
    const looked = await service.lookupAndSyncEmployee(bootstrapActor, { phone });
    if (!looked.lookup.found || !looked.syncedEmployeeId) {
      throw new AppError(
        'NOT_FOUND',
        looked.lookup.blockReason || '分贝通中未找到该手机号对应的员工，请联系财务或管理员核对'
      );
    }

    repo.bindEmployeeDingTalkUserId(
      config.appEnv,
      DEFAULT_TENANT_ID,
      looked.syncedEmployeeId,
      pending.dingtalkUserId
    );
    const emp = repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, looked.syncedEmployeeId);
    if (!emp) {
      throw new AppError('NOT_FOUND', '员工信息同步失败，请稍后重试');
    }

    const session: AuthSession = {
      authType: 'dingtalk',
      employeeId: emp.employeeId,
      dingtalkUserId: pending.dingtalkUserId,
      displayName: emp.name,
      isAdmin: false,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    };
    const token = signSessionToken(session, sessionSecret);
    reply.header('Set-Cookie', buildSetSessionCookieHeader(token));
    return {
      ok: true,
      employee: emp,
    };
  });

  app.post('/api/auth/logout', async (_req, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Set-Cookie', buildClearSessionCookieHeader());
    return { ok: true };
  });

  // 1. 健康检查与系统状态
  app.get('/api/health', async (req) => {
    const actor = resolveActor(req);
    const capabilities = await service.getCapabilities(actor);
    return {
      ok: true,
      timestamp: new Date().toISOString(),
      ...service.getProviderHealth(),
      capabilities,
    };
  });

  app.get('/api/settings', async (req) => {
    const actor = resolveActor(req);
    const capabilities = await service.getCapabilities(actor);
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      host: config.host,
      port: config.port,
      enableProductionWrites: config.enableProductionWrites,
      fenbeitongConfigured: Boolean(
        config.fenbeitongBaseUrl && config.fenbeitongAppId && config.fenbeitongAppKey
      ),
      fenbeitongBaseUrl: config.fenbeitongBaseUrl || null,
      fenbeitongExpenseOnlyMode: config.fenbeitongExpenseOnlyMode,
      fenbeitongApprovalFlowAuthorized: config.fenbeitongApprovalFlowAuthorized,
      secretsStoredServerSideOnly: true,
      limits: {
        maxFileMb: config.maxFileMb,
        maxFilesPerTask: config.maxFilesPerTask,
        maxPdfPages: config.maxPdfPages,
      },
      providers: service.getProviderHealth(),
      agentRuntime: agentRuntime.getRuntimeInfo(),
      modelSettings: modelSettings.summary(),
      capabilities,
    };
  });

  function requireModelAdministrator(req: FastifyRequest) {
    if (!config.modelSettingsAdminRequired) return;
    const session = getRequestSession(req);
    if (session?.isAdmin) return;
    if (!authGateEnabled && req.headers['x-settings-admin'] === 'admin') return;
    throw new AppError('FORBIDDEN_ERROR', '仅管理员可以查看或修改模型接口设置');
  }

  app.get('/api/settings/llm', async (req, reply) => {
    requireModelAdministrator(req);
    reply.header('Cache-Control', 'no-store');
    return modelSettings.summary();
  });

  app.put('/api/settings/llm', async (req, reply) => {
    requireModelAdministrator(req);
    const summary = modelSettings.save(modelSettingsPatchSchema.parse(req.body));
    const selected = modelSettings.current();
    const modelConfig = {
      provider: selected.enabled ? 'openai_compatible' as const : 'disabled' as const,
      baseUrl: selected.baseUrl, apiKey: selected.apiKey, model: selected.model,
    };
    const nextClassifier = new ExpenseClassifier(modelConfig);
    const nextAnalyzer = new AiReimbursementAnalyzer({ ...modelConfig, fetchImpl: options?.llmFetchImpl }, nextClassifier);
    service.updateModelClients(nextClassifier, nextAnalyzer);
    invoicePipeline.updateLlmConfig({ llmBaseUrl: selected.baseUrl, llmApiKey: selected.apiKey, llmModel: selected.model });
    agentRuntime = new ReimbursementAgentRuntime(repo, service, memoryService, { ...modelConfig, fetchImpl: options?.llmFetchImpl });
    Object.assign(config, { llmProvider: modelConfig.provider, llmBaseUrl: selected.baseUrl, llmApiKey: selected.apiKey, llmModel: selected.model });
    reply.header('Cache-Control', 'no-store');
    return summary;
  });

  app.post('/api/settings/llm/models', async (req, reply) => {
    requireModelAdministrator(req);
    reply.header('Cache-Control', 'no-store');
    const selected = modelSettings.resolve(modelSettingsPatchSchema.parse(req.body ?? {}), 'models');
    return listCompatibleModels(selected, options?.llmFetchImpl);
  });

  app.post('/api/settings/llm/test', async (req, reply) => {
    requireModelAdministrator(req);
    reply.header('Cache-Control', 'no-store');
    const selected = modelSettings.resolve(modelSettingsPatchSchema.parse(req.body ?? {}), 'test');
    return testCompatibleModel(selected, options?.llmFetchImpl);
  });

  // 2. 元数据查询
  app.get('/api/metadata/employees', async () => {
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      employees: repo.listEmployees(config.appEnv, DEFAULT_TENANT_ID),
    };
  });

  app.get('/api/metadata/organizations', async () => {
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      organizations: repo.listOrganizations(config.appEnv, DEFAULT_TENANT_ID),
      sectorEntries: getRegisteredCompanySectorEntries(),
    };
  });

  app.get('/api/metadata/categories', async (req) => {
    const query = req.query as { legalEntityId?: string };
    const categories = repo.listCategories(config.appEnv, query.legalEntityId);
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      categories,
    };
  });

  app.get('/api/metadata/form-schema', async (req) => {
    const query = req.query as { categoryId?: string };
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      schemas: repo.listFormSchemas(config.appEnv, query.categoryId),
    };
  });

  app.get('/api/metadata/samples', async () => {
    return {
      environment: config.appEnv,
      available: config.appEnv === 'mock',
      samples: config.appEnv === 'mock' ? MOCK_INVOICE_SAMPLES : [],
    };
  });

  app.post('/api/metadata/sync', async (req) => {
    const actor = resolveActor(req);
    return service.syncMetadataFromFenbeitong(actor);
  });

  app.post('/api/fenbeitong/lookup-employee', async (req) => {
    const actor = resolveActor(req);
    const body = lookupEmployeeSchema.parse(req.body ?? {});
    return service.lookupAndSyncEmployee(actor, body);
  });

  app.post('/api/fenbeitong/login-link', async (req) => {
    const actor = resolveActor(req);
    const body = loginLinkSchema.parse(req.body ?? {});
    return service.generateFenbeitongLoginLink(actor, body);
  });

  app.get('/api/fenbeitong/expense-template', async (req) => {
    const actor = resolveActor(req);
    const query = req.query as { categoryId?: string; taskId?: string; itemId?: string };
    if (!query.categoryId?.trim()) {
      throw new AppError('VALIDATION_ERROR', '请提供 categoryId 参数');
    }
    return service.getFenbeitongExpenseTemplate(actor, {
      categoryId: query.categoryId.trim(),
      taskId: query.taskId?.trim() || undefined,
      itemId: query.itemId?.trim() || undefined,
    });
  });

  app.post('/api/tasks/:id/group-items', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = z
      .object({
        mode: z.enum(['category_supplier', 'per_invoice']).default('category_supplier'),
      })
      .parse(req.body ?? {});
    return service.regroupTaskItems(actor, id, body.mode);
  });

  app.post('/api/tasks/:id/delete-external-expense', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.deleteExternalExpensesForTask(actor, id);
  });

  // 一次性短时签名原件下载路由（仅在配置 PUBLIC_FILE_BASE_URL 后由分贝通 ocr_sync source_type=1 拉取，3 分钟过期、最多 2 次即销毁）
  const handleTempFileDownload = async (
    req: FastifyRequest,
    reply: { header: (k: string, v: string) => unknown; send: (b: Buffer) => unknown }
  ) => {
    const { token } = req.params as { token: string };
    const file = service.consumeEphemeralFile(token);
    reply.header('Content-Type', file.mimeType);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(file.fileName)}"`
    );
    return reply.send(file.buffer);
  };
  app.get('/api/public/temp-files/:token', handleTempFileDownload);
  app.get('/api/public/temp-files/:token/:fileName', handleTempFileDownload);

  // 3. 分类规则与反馈
  app.get('/api/rules', async () => {
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      rules: repo.listClassificationRules(config.appEnv),
    };
  });

  app.post('/api/rules', async (req) => {
    const body = createRuleBodySchema.parse(req.body);
    const cat = repo.getCategory(config.appEnv, body.categoryId);
    if (!cat) {
      throw new AppError('VALIDATION_ERROR', `费用类别不存在: ${body.categoryId}`);
    }
    const rule = {
      id: body.id || `RULE-${randomUUID().slice(0, 8).toUpperCase()}`,
      environment: config.appEnv,
      categoryId: body.categoryId,
      keywords: body.keywords,
      goodsPatterns: body.goodsPatterns,
      priority: body.priority,
      requiresPurposeDisambiguation: body.requiresPurposeDisambiguation,
      disambiguationQuestion: body.disambiguationQuestion,
      enabled: body.enabled,
      version: DEFAULT_POLICY_VERSION,
      updatedAt: new Date().toISOString(),
    };
    repo.upsertClassificationRule(rule);
    return { rule };
  });

  app.delete('/api/rules/:ruleId', async (req) => {
    const { ruleId } = req.params as { ruleId: string };
    const deleted = repo.deleteClassificationRule(config.appEnv, ruleId);
    if (!deleted) {
      throw new AppError('NOT_FOUND', `分类规则不存在: ${ruleId}`);
    }
    return { deleted: true };
  });

  app.get('/api/feedback', async () => {
    return {
      environment: config.appEnv,
      feedback: repo.listClassificationFeedback(config.appEnv, 100),
    };
  });

  // 4. 报销任务与草稿核心链路
  app.get('/api/tasks', async (req) => {
    const actor = resolveActor(req);
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      tasks: service.listTasks(actor),
    };
  });

  app.post('/api/tasks', async (req, reply) => {
    const actor = resolveActor(req);
    const body = createTaskBodySchema.parse(req.body ?? {});
    const detail = service.createTask(actor, body.purpose);
    return reply.status(201).send(detail);
  });

  app.get('/api/tasks/:id', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.getTaskDetail(actor, id);
  });

  app.delete('/api/tasks/:id', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.deleteTask(actor, id);
  });

  app.delete('/api/tasks', async (req) => {
    const actor = resolveActor(req);
    return service.clearAllTasks(actor);
  });

  app.post('/api/tasks/:id/files', async (req, reply) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };

    if (!req.isMultipart()) {
      throw new AppError('VALIDATION_ERROR', '请使用 multipart/form-data 上传发票原件');
    }

    const results: Array<{
      file: ReturnType<ReimbursementService['uploadFile']>['file'];
      duplicateWarning: string | null;
    }> = [];

    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const buffer = await part.toBuffer();
        const uploaded = service.uploadFile(actor, id, {
          originalName: part.filename || 'invoice.bin',
          mimeType: part.mimetype || 'application/octet-stream',
          buffer,
        });
        results.push(uploaded);
      }
    }

    if (results.length === 0) {
      throw new AppError('VALIDATION_ERROR', '未检测到上传文件字段');
    }

    return reply.status(201).send({
      uploaded: results,
      detail: service.getTaskDetail(actor, id),
    });
  });

  app.post('/api/tasks/:id/mock-samples/:sampleId', async (req, reply) => {
    const actor = resolveActor(req);
    const { id, sampleId } = req.params as { id: string; sampleId: string };
    const uploaded = service.loadMockSampleIntoTask(actor, id, sampleId);
    return reply.status(201).send({
      uploaded,
      detail: service.getTaskDetail(actor, id),
    });
  });

  app.get('/api/tasks/:id/files/:fileId/content', async (req, reply) => {
    const actor = resolveActor(req);
    const { id, fileId } = req.params as { id: string; fileId: string };
    const { file, buffer } = service.readTaskFileBuffer(actor, id, fileId);
    reply
      .header('Content-Type', file.detectedMimeType || 'application/octet-stream')
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header(
        'Content-Disposition',
        `inline; filename="${encodeURIComponent(file.originalName)}"`
      );
    return reply.send(buffer);
  });

  // 上传、删除与预览报销佐证附件（如打车行程单、加油里程照片、三方协议等，推单时挂入 FYFJ__c）
  app.post('/api/tasks/:id/supporting-files', async (req, reply) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const query = req.query as { itemId?: string; label?: string };

    if (!req.isMultipart()) {
      throw new AppError('VALIDATION_ERROR', '请使用 multipart/form-data 上传佐证附件');
    }

    const uploaded: Array<{
      id: string;
      originalName: string;
      detectedMimeType: string;
      sizeBytes: number;
      label: string;
      uploadedAt: string;
    }> = [];
    let latestDetail: ReturnType<ReimbursementService['getTaskDetail']> | null = null;

    for await (const part of req.parts()) {
      if (part.type === 'file') {
        const buffer = await part.toBuffer();
        const res = service.uploadSupportingFile(actor, id, {
          originalName: part.filename || 'supporting.pdf',
          mimeType: part.mimetype || 'application/octet-stream',
          buffer,
          itemId: query.itemId,
          label: query.label,
        });
        uploaded.push({
          id: res.supportingFile.id,
          originalName: res.supportingFile.originalName,
          detectedMimeType: res.supportingFile.detectedMimeType,
          sizeBytes: res.supportingFile.sizeBytes,
          label: res.supportingFile.label,
          uploadedAt: res.supportingFile.uploadedAt,
        });
        latestDetail = res.detail;
      }
    }

    if (uploaded.length === 0) {
      throw new AppError('VALIDATION_ERROR', '未检测到上传的佐证文件');
    }

    return reply.status(201).send({
      uploaded,
      detail: latestDetail ?? service.getTaskDetail(actor, id),
    });
  });

  app.delete('/api/tasks/:id/supporting-files/:fileId', async (req) => {
    const actor = resolveActor(req);
    const { id, fileId } = req.params as { id: string; fileId: string };
    const detail = service.removeSupportingFile(actor, id, fileId);
    return { deleted: true, detail };
  });

  app.get('/api/tasks/:id/supporting-files/:fileId/content', async (req, reply) => {
    const actor = resolveActor(req);
    const { id, fileId } = req.params as { id: string; fileId: string };
    const { fileName, mimeType, buffer } = service.readSupportingFileBuffer(
      actor,
      id,
      fileId
    );
    reply
      .header('Content-Type', mimeType)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'none'; sandbox")
      .header(
        'Content-Disposition',
        `inline; filename="${encodeURIComponent(fileName)}"`
      );
    return reply.send(buffer);
  });

  app.post('/api/tasks/:id/recognize', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.recognizeTask(actor, id);
  });

  app.patch('/api/tasks/:id/draft', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = patchDraftBodySchema.parse(req.body);
    return service.patchDraft(actor, id, body);
  });

  app.post('/api/tasks/:id/classify', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.classifyTask(actor, id);
  });

  app.post('/api/tasks/:id/analyze', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.runAiAnalysis(actor, id);
  });

  app.post('/api/tasks/:id/chat', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = chatBodySchema.parse(req.body);
    return service.analyzeDialogue(actor, id, body.message);
  });

  // M2：报账智能体（白名单工具 + 领域 Skills + 持久化会话）
  app.get('/api/agent/info', async () => {
    return agentRuntime.getRuntimeInfo();
  });

  app.post('/api/agent/test-connection', async () => {
    return agentRuntime.testLlmConnection();
  });

  app.get('/api/tasks/:id/agent/session', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return agentRuntime.getSession(actor, id);
  });

  app.post('/api/tasks/:id/agent/chat', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = chatBodySchema.parse(req.body);
    return agentRuntime.runTurn(actor, id, body.message);
  });

  // M2：四层业务记忆与集团制度管理
  app.get('/api/memory', async (req) => {
    const actor = resolveActor(req);
    return {
      environment: config.appEnv,
      ...memoryService.listMemoriesForUi(actor),
    };
  });

  app.post('/api/memory/personal', async (req, reply) => {
    const actor = resolveActor(req);
    const body = personalMemorySchema.parse(req.body);
    const memory = memoryService.savePersonalPreference(actor, body);
    return reply.status(201).send({ memory });
  });

  app.delete('/api/memory/personal', async (req) => {
    const actor = resolveActor(req);
    const clearedCount = memoryService.clearPersonalPreferences(actor);
    return { clearedCount };
  });

  app.post('/api/memory/cases', async (req, reply) => {
    const actor = resolveActor(req);
    const body = deptCaseSchema.parse(req.body);
    const memory = memoryService.submitDeptCaseCandidate(actor, body);
    return reply.status(201).send({ memory });
  });

  app.post('/api/memory/cases/:id/review', async (req) => {
    const { id } = req.params as { id: string };
    const body = reviewCaseSchema.parse(req.body);
    const memory = memoryService.reviewDeptCase(id, body.approved);
    return { memory };
  });

  app.post('/api/memory/policies', async (req, reply) => {
    const actor = resolveActor(req);
    const body = policyBodySchema.parse(req.body);
    const memory = memoryService.upsertGroupPolicy(actor, body);
    return reply.status(201).send({ memory });
  });

  app.delete('/api/memory/:id', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const deleted = memoryService.deleteMemoryForActor(actor, id);
    return { deleted };
  });

  app.post('/api/tasks/:id/validate', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.validateTask(actor, id);
  });

  app.post('/api/tasks/:id/preview', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.createConfirmationPreview(actor, id);
  });

  app.post('/api/tasks/:id/confirm', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = confirmTaskBodySchema.parse(req.body);
    const query = req.query as { sync?: string };
    return service.confirmTask(actor, id, body, {
      waitForExecution: query.sync !== 'false',
    });
  });

  app.post('/api/tasks/:id/reconcile', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.reconcileTask(actor, id);
  });

  app.post('/api/tasks/:id/retry', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.retryTask(actor, id, { waitForExecution: true });
  });

  app.get('/api/tasks/:id/logs', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    // 先鉴权归属
    service.getTaskDetail(actor, id);
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      logs: repo.listApiCallLogs({ environment: config.appEnv, taskId: id }),
    };
  });

  app.get('/api/logs', async () => {
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      logs: repo.listApiCallLogs({ environment: config.appEnv, limit: 150 }),
    };
  });

  // 5. 接口实验室（白名单操作，非任意 URL 代理）
  app.get('/api/lab/operations', async () => {
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      operations: Object.entries(LAB_OPERATIONS).map(([key, meta]) => ({
        operation: key,
        ...meta,
      })),
    };
  });

  app.post('/api/lab/:operation', async (req) => {
    const actor = resolveActor(req);
    const { operation } = req.params as { operation: string };
    const body = labOperationBodySchema.parse(req.body ?? {});
    return service.runLabOperation(actor, operation, body);
  });

  app.get('/api/lab/mock-fault', async () => {
    const mock = service.getMockAdapterForTesting();
    return {
      supported: Boolean(mock),
      faultConfig: mock ? mock.getFaultConfig() : null,
    };
  });

  app.post('/api/lab/mock-fault', async (req) => {
    const mock = service.getMockAdapterForTesting();
    if (!mock) {
      throw new AppError('FORBIDDEN_ERROR', '仅 MOCK 模式支持故障注入测试');
    }
    const body = mockFaultBodySchema.parse(req.body) as MockFaultConfig;
    mock.setFaultConfig(body);
    return { updated: true, faultConfig: mock.getFaultConfig() };
  });

  const invoicePool = new InvoicePoolService(repo, storage, invoicePipeline, service,
    new CredentialVault(config.mailboxEncryptionKeyPath),
    options?.mailboxConnector ?? new QqMailboxConnector(config.maxFileMb * 1024 * 1024),
    { maxFileBytes: config.maxFileMb * 1024 * 1024, maxPdfPages: config.maxPdfPages, maxFilesPerTask: config.maxFilesPerTask });
  await registerInvoicePoolRoutes(app, invoicePool, (req) => {
    const session = getRequestSession(req);
    if (session?.authType === 'dingtalk' && session.employeeId &&
        repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, session.employeeId)) return resolveActor(req);
    if (config.appEnv === 'mock' && !authGateEnabled) return resolveActor(req);
    throw new AppError('AUTH_ERROR', '请从钉钉工作台免登进入，完成本人身份关联后使用个人发票池');
  }, config.mailboxTrustedHttpsProxy ?? false, config.mailboxAllowHttpBinding ?? false);

  app.addHook('onClose', async () => {
    dingtalkBot.stop();
    await invoicePool.close();
    await queue.drain();
    repo.close();
  });

  return {
    app,
    config,
    repo,
    service,
    memoryService,
    get agentRuntime() {
      return agentRuntime;
    },
    queue,
    adapter,
    dingtalkClient,
    dingtalkBot,
    invoicePool,
  };
}

/**
 * 创建独立隔离的公网临时文件服务器：仅挂载 /api/public/temp-files/:token 唯一只读路由，
 * 绝不暴露主系统管理 API，可安全配合公网 IP + 端口映射供分贝通 ocr_sync 拉取发票原件。
 */
export function createIsolatedPublicFileServer(service: ReimbursementService): FastifyInstance {
  const fileApp = Fastify({ logger: false });
  fileApp.setErrorHandler((err, _req, reply) => {
    if (isAppError(err)) {
      return reply.status(err.httpStatus).send({ error: err.code });
    }
    return reply.status(404).send({ error: 'NOT_FOUND' });
  });
  const handler = async (
    req: FastifyRequest,
    reply: { header: (k: string, v: string) => unknown; send: (b: Buffer) => unknown }
  ) => {
    const { token } = req.params as { token: string };
    const file = service.consumeEphemeralFile(token);
    reply.header('Content-Type', file.mimeType);
    reply.header('Cache-Control', 'no-store');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(file.fileName)}"`
    );
    return reply.send(file.buffer);
  };
  fileApp.get('/api/public/temp-files/:token', handler);
  fileApp.get('/api/public/temp-files/:token/:fileName', handler);
  return fileApp;
}
