import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import cors from '@fastify/cors';
import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  ModelGateway,
  ReimbursementAgentRuntime,
} from '@ai-reimbursement/agent-core';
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
  ALL_ROLES,
  AppError,
  confirmMemoryCandidateBodySchema,
  confirmTaskBodySchema,
  createAnalysisRunBodySchema,
  createRuleBodySchema,
  createTaskBodySchema,
  DEFAULT_POLICY_VERSION,
  DEFAULT_TENANT_ID,
  getRegisteredCompanySectorEntries,
  isAppError,
  labOperationBodySchema,
  parseCompanySectorCsv,
  patchDraftBodySchema,
  patchEventsBodySchema,
  registerLegalEntitySectorEntries,
  reviewFeedbackBodySchema,
  submitAnswersBodySchema,
  type ActorContext,
  type AuthPrincipal,
  type PrincipalScope,
  type Role,
  type RoleGrantSubjectType,
} from '@ai-reimbursement/shared';
import { LocalFileStorage } from '@ai-reimbursement/storage';
import { LocalTaskQueue, PersistentJobQueue } from '@ai-reimbursement/task-queue';
import { loadConfigFromEnv, type ServerConfig } from './config.js';
import {
  buildClearSessionCookieHeader,
  buildSetSessionCookieHeader,
  deriveSessionSecret,
  generateSessionId,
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
  assertSameOriginCsrf,
  canPerformAction,
  evaluateStartupSecurityChecks,
  isAuthExemptApiPath,
  isHttpsRequest,
  isRegisteredApiRoute,
  listAllowedActionsForPrincipal,
  mergeScopes,
  normalizeRoles,
  recordAuditEvent,
  SlidingWindowRateLimiter,
  type SecurityAction,
} from './auth/index.js';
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
import { registerJobRoutes } from './routes/jobs.js';

export interface AppRuntime {
  app: FastifyInstance;
  config: ServerConfig;
  repo: SqliteReimbursementRepository;
  service: ReimbursementService;
  memoryService: AgentMemoryService;
  agentRuntime: ReimbursementAgentRuntime;
  modelGateway: ModelGateway;
  queue: LocalTaskQueue;
  persistentQueue: PersistentJobQueue;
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
  const modelSettings = new ModelSettingsStore(
    {
      enabled: config.llmProvider === 'openai_compatible',
      baseUrl: config.llmBaseUrl,
      apiKey: config.llmApiKey,
      model: config.llmModel,
    },
    config.modelSettingsPath,
    config.llmAllowedIntranetHosts ?? []
  );
  const initialModel = modelSettings.current();
  Object.assign(config, {
    llmProvider: initialModel.enabled ? 'openai_compatible' : 'disabled',
    llmBaseUrl: initialModel.baseUrl, llmApiKey: initialModel.apiKey, llmModel: initialModel.model,
  });

  const repo = new SqliteReimbursementRepository(config.databaseUrl);
  repo.migrate();
  repo.seedMockDefaults();

  const storage = new LocalFileStorage(config.fileStoragePath);
  const queueConcurrency = {
    OCR: config.queueConcurrencyOcr ?? 4,
    AI: config.queueConcurrencyAi ?? 6,
    MAILBOX: config.queueConcurrencyMailbox ?? 3,
    FBT_READ: config.queueConcurrencyFbtRead ?? 4,
    FBT_WRITE: config.queueConcurrencyFbtWrite ?? 2,
    maxJobsPerEmployee: config.queueMaxJobsPerEmployee ?? 12,
    maxQueueLength: config.queueMaxLength ?? 200,
  };
  const queue = new LocalTaskQueue(queueConcurrency);
  const persistentQueue = new PersistentJobQueue(repo, queue, {
    environment: config.appEnv,
    enabled: config.persistentQueue !== false,
    concurrency: queueConcurrency,
  });
  // M1.5.4 启动时回收所有过期 running 租约（FBT_WRITE 转 reconcile_required 禁止盲重推）
  persistentQueue.recoverOnStartup();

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

  const modelGateway = new ModelGateway(repo, () => ({
    provider:
      config.appEnv === 'mock' && config.llmProvider === 'disabled'
        ? 'disabled'
        : config.llmProvider,
    baseUrl: config.llmBaseUrl,
    apiKey: config.llmApiKey,
    model: config.llmModel,
    fetchImpl: options?.llmFetchImpl,
    dailyCallLimitPerEmployee: config.llmDailyCallLimitPerEmployee,
    dailyTokenLimitPerEmployee: config.llmDailyTokenLimitPerEmployee,
    inputCostPer1kCny: config.llmInputCostPer1kCny,
    outputCostPer1kCny: config.llmOutputCostPer1kCny,
  }));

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
    classifier,
    modelGateway
  );

  const memoryService = new AgentMemoryService(repo);
  memoryService.ensureDefaultPolicies(DEFAULT_TENANT_ID, config.appEnv);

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
      memoryLearning: config.memoryLearning !== false,
      memoryCandidateThreshold: config.memoryCandidateThreshold ?? 3,
    },
    aiAnalyzer,
    memoryService
  );

  let agentRuntime = new ReimbursementAgentRuntime(
    repo,
    service,
    memoryService,
    {
      provider: llmEffectiveProvider,
      baseUrl: config.llmBaseUrl,
      apiKey: config.llmApiKey,
      model: config.llmModel,
      fetchImpl: options?.llmFetchImpl,
    },
    undefined,
    modelGateway
  );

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

  // 对公网原件预览路由提前处理 OPTIONS 预检，避免被全局 @fastify/cors 抢先拒成 400
  app.addHook('onRequest', async (req, reply) => {
    const pathname = req.url.split('?')[0] ?? req.url;
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/public/temp-files/')) {
      reply.header('Access-Control-Allow-Origin', '*');
      reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      reply.header('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
      reply.header(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Content-Disposition, Accept-Ranges'
      );
      reply.header('Cross-Origin-Resource-Policy', 'cross-origin');
      reply.header('Access-Control-Max-Age', '86400');
      return reply.status(204).send();
    }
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

  const startupSecurity = evaluateStartupSecurityChecks(config);
  const authGateEnabled = startupSecurity.enforcedAuthGate;
  const sessionSecret = config.sessionSecret.trim()
    ? deriveSessionSecret([config.sessionSecret.trim()])
    : deriveSessionSecret([
        config.dingtalkClientSecret,
        config.fenbeitongAppKey,
        config.authHtpasswdFile,
      ]);

  const loginRateLimiter = new SlidingWindowRateLimiter(
    Math.max(1, config.loginRateLimitMaxAttempts ?? 10),
    Math.max(1000, config.loginRateLimitWindowMs ?? 10 * 60 * 1000)
  );
  const writeRateLimiter = new SlidingWindowRateLimiter(
    Math.max(10, config.writeRateLimitMaxPerMinute ?? 120),
    60 * 1000
  );

  const requestSessionMap = new WeakMap<FastifyRequest, AuthSession>();
  const requestPrincipalMap = new WeakMap<FastifyRequest, AuthPrincipal>();

  function getRequestSession(req: FastifyRequest): AuthSession | null {
    const cached = requestSessionMap.get(req);
    if (cached) return cached;

    // 1. 优先校验 HMAC 签名 HttpOnly Session Cookie（同时校验会话撤销表）
    const cookies = parseCookieHeader(req.headers.cookie);
    const cookieSession = verifySessionToken(cookies[SESSION_COOKIE_NAME], sessionSecret);
    if (cookieSession) {
      if (cookieSession.sessionId && repo.isSessionRevoked(cookieSession.sessionId)) {
        return null;
      }
      requestSessionMap.set(req, cookieSession);
      return cookieSession;
    }

    // 2. 兼容标准 HTTP Basic Auth（仅当配置 htpasswd 时供运维脚本调用）
    if (config.authHtpasswdFile) {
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

  function resolvePrincipal(req: FastifyRequest): AuthPrincipal {
    const cached = requestPrincipalMap.get(req);
    if (cached) return cached;

    const session = getRequestSession(req);

    // 1. 钉钉免登会话：默认仅授予 EMPLOYEE，高权角色严格来自经审计的 role_grants 表
    if (session?.authType === 'dingtalk') {
      const emp = session.employeeId
        ? repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, session.employeeId)
        : null;
      const grants = [
        ...(session.employeeId
          ? repo.listRoleGrants({
              tenantId: DEFAULT_TENANT_ID,
              environment: config.appEnv,
              subjectType: 'employee',
              subjectId: session.employeeId,
            })
          : []),
        ...(session.dingtalkUserId
          ? repo.listRoleGrants({
              tenantId: DEFAULT_TENANT_ID,
              environment: config.appEnv,
              subjectType: 'dingtalk_user',
              subjectId: session.dingtalkUserId,
            })
          : []),
      ];
      const roles = normalizeRoles(['EMPLOYEE', ...grants.map((g) => g.role)]);
      const scope: PrincipalScope =
        grants.length > 0
          ? mergeScopes(grants.map((g) => g.scope))
          : {
              legalEntityIds: emp ? [emp.legalEntityId] : [],
              departmentIds: emp ? [emp.departmentId] : [],
              allEntities: false,
            };

      const principal: AuthPrincipal = {
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        employeeId: session.employeeId ?? null,
        username: null,
        dingtalkUserId: session.dingtalkUserId ?? null,
        displayName: emp?.name ?? session.displayName ?? session.employeeId ?? null,
        roles,
        scope,
        sessionId: session.sessionId ?? null,
        authType: 'dingtalk',
      };
      requestPrincipalMap.set(req, principal);
      return principal;
    }

    // 2. 账号密码会话：admin 兼容原有后台管理角色；普通密码账号仅获得 role_grants 显式授权
    if (session?.authType === 'password') {
      const username = session.username?.trim() || 'unknown';
      const grants = repo.listRoleGrants({
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        subjectType: 'username',
        subjectId: username,
      });
      const defaultAdminRoles: Role[] = session.isAdmin
        ? ['SYSTEM_ADMIN', 'POLICY_ADMIN', 'FINANCE_REVIEWER', 'DEV_OPERATOR']
        : [];
      const roles = normalizeRoles([...defaultAdminRoles, ...grants.map((g) => g.role)]);
      const scope: PrincipalScope = session.isAdmin
        ? { legalEntityIds: [], departmentIds: [], allEntities: true }
        : mergeScopes(grants.map((g) => g.scope));

      const principal: AuthPrincipal = {
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        employeeId: null,
        username,
        dingtalkUserId: null,
        displayName: session.displayName ?? username,
        roles,
        scope,
        sessionId: session.sessionId ?? null,
        authType: 'password',
      };
      requestPrincipalMap.set(req, principal);
      return principal;
    }

    // 3. 仅隔离 Mock 环境且未启用 htpasswd 门禁时，允许本地演示/单元测试开放体验身份
    if (config.appEnv === 'mock' && !authGateEnabled) {
      const queryEmp =
        req.method === 'GET' &&
        req.query &&
        typeof (req.query as Record<string, unknown>).emp === 'string'
          ? String((req.query as Record<string, unknown>).emp).trim()
          : '';
      const headerEmp =
        typeof req.headers['x-mock-employee-id'] === 'string' &&
        req.headers['x-mock-employee-id'].trim()
          ? req.headers['x-mock-employee-id'].trim()
          : typeof req.headers['x-employee-id'] === 'string' &&
              req.headers['x-employee-id'].trim()
            ? req.headers['x-employee-id'].trim()
            : '';
      const mockEmpId = headerEmp || queryEmp || 'EMP-MOCK-001';
      const emp = repo.getEmployee('mock', DEFAULT_TENANT_ID, mockEmpId);
      const allowSystemAdmin =
        !config.modelSettingsAdminRequired || req.headers['x-settings-admin'] === 'admin';
      const roles: Role[] = allowSystemAdmin
        ? [...ALL_ROLES]
        : ['EMPLOYEE', 'FINANCE_REVIEWER', 'POLICY_ADMIN', 'DEV_OPERATOR'];
      const principal: AuthPrincipal = {
        tenantId: DEFAULT_TENANT_ID,
        environment: 'mock',
        employeeId: emp?.employeeId ?? mockEmpId,
        username: null,
        dingtalkUserId: null,
        displayName: emp?.name ?? mockEmpId,
        roles,
        scope: {
          legalEntityIds: emp ? [emp.legalEntityId] : [],
          departmentIds: emp ? [emp.departmentId] : [],
          allEntities: true,
        },
        sessionId: null,
        authType: 'mock_open',
      };
      requestPrincipalMap.set(req, principal);
      return principal;
    }

    throw new AppError('AUTH_ERROR', '请先登录账号密码，或在钉钉工作台免登打开', {
      httpStatus: 401,
    });
  }

  function auditAction(
    req: FastifyRequest,
    principal: AuthPrincipal,
    params: {
      action: string;
      objectType: string;
      objectId?: string | null;
      objectVersion?: string | null;
      result: 'ALLOWED' | 'DENIED' | 'ERROR';
      reason?: string | null;
      metadata?: Record<string, unknown> | null;
    }
  ): void {
    recordAuditEvent(repo, {
      traceId: req.id,
      principal,
      ...params,
    });
  }

  function requireAction(
    req: FastifyRequest,
    action: SecurityAction,
    objectInfo?: { objectType: string; objectId?: string | null }
  ): AuthPrincipal {
    const principal = resolvePrincipal(req);
    if (!canPerformAction(principal, action)) {
      auditAction(req, principal, {
        action,
        objectType: objectInfo?.objectType ?? 'api',
        objectId: objectInfo?.objectId ?? null,
        result: 'DENIED',
        reason: `当前角色 [${principal.roles.join(',') || 'NONE'}] 无权执行 ${action}`,
      });
      throw new AppError('FORBIDDEN_ERROR', `权限不足：当前身份无权执行操作 (${action})`);
    }
    return principal;
  }

  // 全站统一安全守卫：未声明路由默认拒绝 + CSRF 同源防护 + 写接口限流 + 非 Mock 强认证门禁
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    const pathname = req.url.split('?')[0] || '/';

    if (!isRegisteredApiRoute(req.method, pathname)) {
      return reply.status(403).send({
        error: {
          code: 'FORBIDDEN_ERROR',
          message: '拒绝访问未注册或未授权的 API 路由',
        },
      });
    }

    assertSameOriginCsrf(req, {
      trustedHttpsProxy: Boolean(config.mailboxTrustedHttpsProxy),
    });

    const isWriteMethod = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
    if (isWriteMethod && pathname !== '/api/auth/login') {
      const rateKey = `${req.ip || 'local'}:${req.method}`;
      const limit = writeRateLimiter.check(rateKey);
      if (!limit.allowed) {
        reply.header('Retry-After', String(limit.retryAfterSeconds));
        return reply.status(429).send({
          error: {
            code: 'RATE_LIMITED',
            message: '操作过于频繁，请稍后重试',
          },
        });
      }
      writeRateLimiter.record(rateKey);
    }

    if (isAuthExemptApiPath(req.method, pathname)) return;
    if (!authGateEnabled) return;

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

  // 统一将 AuthPrincipal 派生为强绑定个人业务 ActorContext：
  // 非 Mock 环境严禁读取客户端伪造头（x-mock-employee-id/?emp=）与回退首位员工，映射缺失立即拒绝。
  function resolveActor(req: FastifyRequest): ActorContext {
    const principal = resolvePrincipal(req);

    if (config.appEnv !== 'mock') {
      if (!principal.employeeId) {
        throw new AppError(
          'FORBIDDEN_ERROR',
          '当前登录账号未关联本人员工映射，请从钉钉免登进入个人报销工作台'
        );
      }
      const emp = repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, principal.employeeId);
      if (!emp) {
        throw new AppError(
          'FORBIDDEN_ERROR',
          '当前员工尚未在系统建立有效映射或已停用，禁止回退默认身份'
        );
      }
      return {
        tenantId: emp.tenantId,
        employeeId: emp.employeeId,
        organizationId: emp.organizationId,
        legalEntityId: emp.legalEntityId,
        environment: config.appEnv,
      };
    }

    if (principal.authType === 'dingtalk') {
      if (!principal.employeeId) {
        throw new AppError('FORBIDDEN_ERROR', '钉钉会话缺少员工映射');
      }
      const lockedEmp = repo.getEmployee('mock', DEFAULT_TENANT_ID, principal.employeeId);
      if (!lockedEmp) {
        throw new AppError('FORBIDDEN_ERROR', `员工映射不存在: ${principal.employeeId}`);
      }
      return {
        tenantId: lockedEmp.tenantId,
        employeeId: lockedEmp.employeeId,
        organizationId: lockedEmp.organizationId,
        legalEntityId: lockedEmp.legalEntityId,
        environment: 'mock',
      };
    }

    const queryEmp =
      req.method === 'GET' &&
      req.query &&
      typeof (req.query as Record<string, unknown>).emp === 'string'
        ? String((req.query as Record<string, unknown>).emp).trim()
        : '';
    const headerEmp =
      typeof req.headers['x-mock-employee-id'] === 'string' &&
      req.headers['x-mock-employee-id'].trim()
        ? req.headers['x-mock-employee-id'].trim()
        : typeof req.headers['x-employee-id'] === 'string' &&
            req.headers['x-employee-id'].trim()
          ? req.headers['x-employee-id'].trim()
          : '';
    const requestedEmployeeId = headerEmp || queryEmp || principal.employeeId || 'EMP-MOCK-001';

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

  function resolveAdminActor(principal: AuthPrincipal): ActorContext {
    if (principal.employeeId) {
      const emp = repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, principal.employeeId);
      if (emp) {
        return {
          tenantId: emp.tenantId,
          employeeId: emp.employeeId,
          organizationId: emp.organizationId,
          legalEntityId: emp.legalEntityId,
          environment: config.appEnv,
        };
      }
    }
    const firstOrg = repo.listOrganizations(config.appEnv, DEFAULT_TENANT_ID)[0];
    return {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: principal.employeeId ?? principal.username ?? 'SYSTEM_ADMIN',
      organizationId: firstOrg?.organizationId ?? 'ORG-SYSTEM',
      legalEntityId: firstOrg?.legalEntityId ?? 'LE-SYSTEM',
      environment: config.appEnv,
    };
  }

  function buildSystemReadonlyActor(): ActorContext {
    return {
      tenantId: DEFAULT_TENANT_ID,
      employeeId: 'SYSTEM_READONLY',
      organizationId: 'ORG-SYSTEM',
      legalEntityId: 'LE-SYSTEM',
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
    let principal: AuthPrincipal | null = null;
    try {
      if (authenticated) {
        principal = resolvePrincipal(req);
      }
    } catch {
      principal = null;
    }
    const roles: Role[] = principal?.roles ?? [];
    const permissions = principal ? listAllowedActionsForPrincipal(principal) : [];
    return {
      authRequired: authGateEnabled,
      authenticated,
      authType: principal?.authType ?? session?.authType ?? (authGateEnabled ? null : 'mock_open'),
      username: principal?.username ?? session?.username ?? null,
      employeeId: principal?.employeeId ?? session?.employeeId ?? null,
      displayName: principal?.displayName ?? session?.displayName ?? null,
      roles,
      permissions,
      scope: principal?.scope ?? null,
      isAdmin: roles.includes('SYSTEM_ADMIN'),
      canSwitchEmployee: config.appEnv === 'mock' && !isDingTalk,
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
    if (!config.authHtpasswdFile) {
      throw new AppError('AUTH_ERROR', '当前环境未启用账号密码登录，请使用钉钉工作台免登');
    }
    const { username, password } = loginPasswordSchema.parse(req.body ?? {});
    const userTrim = username.trim();
    const rateKey = `login:${req.ip || 'local'}:${userTrim.toLowerCase()}`;
    const rateCheck = loginRateLimiter.check(rateKey);
    if (!rateCheck.allowed) {
      reply.header('Retry-After', String(rateCheck.retryAfterSeconds));
      recordAuditEvent(repo, {
        traceId: req.id,
        principal: {
          tenantId: DEFAULT_TENANT_ID,
          environment: config.appEnv,
          employeeId: null,
          username: userTrim,
          dingtalkUserId: null,
          roles: [],
          scope: { legalEntityIds: [], departmentIds: [] },
        },
        action: 'auth:login_password',
        objectType: 'session',
        objectId: userTrim,
        result: 'DENIED',
        reason: '登录失败次数过多已触发限速',
      });
      throw new AppError('RATE_LIMITED', '登录失败次数过多，请稍后再试', { httpStatus: 429 });
    }

    const ok = verifyHtpasswdCredentials(config.authHtpasswdFile, userTrim, password);
    if (!ok) {
      loginRateLimiter.record(rateKey);
      recordAuditEvent(repo, {
        traceId: req.id,
        principal: {
          tenantId: DEFAULT_TENANT_ID,
          environment: config.appEnv,
          employeeId: null,
          username: userTrim,
          dingtalkUserId: null,
          roles: [],
          scope: { legalEntityIds: [], departmentIds: [] },
        },
        action: 'auth:login_password',
        objectType: 'session',
        objectId: userTrim,
        result: 'DENIED',
        reason: '账号或密码不正确',
      });
      throw new AppError('AUTH_ERROR', '账号或密码不正确');
    }

    loginRateLimiter.reset(rateKey);
    const sessionId = generateSessionId();
    const session: AuthSession = {
      sessionId,
      authType: 'password',
      username: userTrim,
      displayName: userTrim,
      isAdmin: userTrim === 'admin',
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    };
    const token = signSessionToken(session, sessionSecret);
    const secureCookie = isHttpsRequest(req, Boolean(config.mailboxTrustedHttpsProxy));
    reply.header('Set-Cookie', buildSetSessionCookieHeader(token, SESSION_TTL_SECONDS, { secure: secureCookie }));
    recordAuditEvent(repo, {
      traceId: req.id,
      principal: {
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        employeeId: null,
        username: userTrim,
        dingtalkUserId: null,
        roles: session.isAdmin ? ['SYSTEM_ADMIN', 'POLICY_ADMIN', 'FINANCE_REVIEWER', 'DEV_OPERATOR'] : [],
        scope: { legalEntityIds: [], departmentIds: [], allEntities: session.isAdmin },
      },
      action: 'auth:login_password',
      objectType: 'session',
      objectId: sessionId,
      result: 'ALLOWED',
    });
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
      const sessionId = generateSessionId();
      const session: AuthSession = {
        sessionId,
        authType: 'dingtalk',
        employeeId: matched.employee.employeeId,
        dingtalkUserId: dtUser.userid,
        displayName: matched.employee.name || dtUser.name,
        isAdmin: false,
        exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
      };
      const token = signSessionToken(session, sessionSecret);
      const secureCookie = isHttpsRequest(req, Boolean(config.mailboxTrustedHttpsProxy));
      reply.header('Set-Cookie', buildSetSessionCookieHeader(token, SESSION_TTL_SECONDS, { secure: secureCookie }));
      recordAuditEvent(repo, {
        traceId: req.id,
        principal: {
          tenantId: DEFAULT_TENANT_ID,
          environment: config.appEnv,
          employeeId: matched.employee.employeeId,
          username: null,
          dingtalkUserId: dtUser.userid,
          roles: ['EMPLOYEE'],
          scope: {
            legalEntityIds: [matched.employee.legalEntityId],
            departmentIds: [matched.employee.departmentId],
          },
        },
        action: 'auth:login_dingtalk',
        objectType: 'session',
        objectId: sessionId,
        result: 'ALLOWED',
        metadata: { matchedBy: matched.matchedBy },
      });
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
        sessionId: generateSessionId(),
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
    if (
      !pending ||
      pending.authType !== 'dingtalk' ||
      !pending.dingtalkUserId ||
      (pending.sessionId && repo.isSessionRevoked(pending.sessionId))
    ) {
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

    // 一次性绑定令牌用完立即撤销，防止重放
    if (pending.sessionId) {
      repo.revokeSession(
        pending.sessionId,
        new Date(pending.exp * 1000).toISOString(),
        'bind_token_consumed'
      );
    }

    const sessionId = generateSessionId();
    const session: AuthSession = {
      sessionId,
      authType: 'dingtalk',
      employeeId: emp.employeeId,
      dingtalkUserId: pending.dingtalkUserId,
      displayName: emp.name,
      isAdmin: false,
      exp: Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS,
    };
    const token = signSessionToken(session, sessionSecret);
    const secureCookie = isHttpsRequest(req, Boolean(config.mailboxTrustedHttpsProxy));
    reply.header('Set-Cookie', buildSetSessionCookieHeader(token, SESSION_TTL_SECONDS, { secure: secureCookie }));
    recordAuditEvent(repo, {
      traceId: req.id,
      principal: {
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        employeeId: emp.employeeId,
        username: null,
        dingtalkUserId: pending.dingtalkUserId,
        roles: ['EMPLOYEE'],
        scope: { legalEntityIds: [emp.legalEntityId], departmentIds: [emp.departmentId] },
      },
      action: 'auth:dingtalk_bind_phone',
      objectType: 'employee',
      objectId: emp.employeeId,
      result: 'ALLOWED',
    });
    return {
      ok: true,
      employee: emp,
    };
  });

  app.post('/api/auth/logout', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const session = getRequestSession(req);
    if (session?.sessionId) {
      repo.revokeSession(
        session.sessionId,
        new Date(session.exp * 1000).toISOString(),
        'user_logout'
      );
      repo.purgeExpiredRevokedSessions();
      recordAuditEvent(repo, {
        traceId: req.id,
        principal: {
          tenantId: DEFAULT_TENANT_ID,
          environment: config.appEnv,
          employeeId: session.employeeId ?? null,
          username: session.username ?? null,
          dingtalkUserId: session.dingtalkUserId ?? null,
          roles: [],
          scope: { legalEntityIds: [], departmentIds: [] },
        },
        action: 'auth:logout',
        objectType: 'session',
        objectId: session.sessionId,
        result: 'ALLOWED',
      });
    }
    const secureCookie = isHttpsRequest(req, Boolean(config.mailboxTrustedHttpsProxy));
    reply.header('Set-Cookie', buildClearSessionCookieHeader({ secure: secureCookie }));
    return { ok: true };
  });

  // 1. 健康检查与系统状态
  app.get('/api/health', async () => {
    const capabilities = await service.getCapabilities(buildSystemReadonlyActor());
    return {
      ok: true,
      timestamp: new Date().toISOString(),
      ...service.getProviderHealth(),
      capabilities,
    };
  });

  app.get('/api/settings', async (req) => {
    const principal = resolvePrincipal(req);
    const capabilities = await service.getCapabilities(resolveAdminActor(principal));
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
      securityChecks: startupSecurity,
      featureFlags: {
        simpleWorkbench: config.simpleWorkbench !== false,
        unifiedAnalysis: config.unifiedAnalysis !== false,
        memoryLearning: config.memoryLearning !== false,
        persistentQueue: config.persistentQueue !== false,
      },
      capabilities,
    };
  });

  function requireModelAdministrator(req: FastifyRequest): AuthPrincipal {
    return requireAction(req, 'settings:llm', { objectType: 'model_settings' });
  }

  app.get('/api/settings/llm', async (req, reply) => {
    requireModelAdministrator(req);
    reply.header('Cache-Control', 'no-store');
    return modelSettings.summary();
  });

  app.put('/api/settings/llm', async (req, reply) => {
    const principal = requireModelAdministrator(req);
    const summary = modelSettings.save(modelSettingsPatchSchema.parse(req.body));
    const selected = modelSettings.current();
    const modelConfig = {
      provider: selected.enabled ? 'openai_compatible' as const : 'disabled' as const,
      baseUrl: selected.baseUrl, apiKey: selected.apiKey, model: selected.model,
    };
    Object.assign(config, { llmProvider: modelConfig.provider, llmBaseUrl: selected.baseUrl, llmApiKey: selected.apiKey, llmModel: selected.model });
    const nextClassifier = new ExpenseClassifier(modelConfig);
    const nextAnalyzer = new AiReimbursementAnalyzer({ ...modelConfig, fetchImpl: options?.llmFetchImpl }, nextClassifier, modelGateway);
    service.updateModelClients(nextClassifier, nextAnalyzer);
    invoicePipeline.updateLlmConfig({ llmBaseUrl: selected.baseUrl, llmApiKey: selected.apiKey, llmModel: selected.model });
    agentRuntime = new ReimbursementAgentRuntime(repo, service, memoryService, { ...modelConfig, fetchImpl: options?.llmFetchImpl }, undefined, modelGateway);
    auditAction(req, principal, {
      action: 'settings:llm_update',
      objectType: 'model_settings',
      objectId: selected.model || 'disabled',
      result: 'ALLOWED',
      metadata: { enabled: selected.enabled, baseUrl: selected.baseUrl, model: selected.model },
    });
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
  app.get('/api/metadata/employees', async (req) => {
    const principal = resolvePrincipal(req);
    const allEmployees = repo.listEmployees(config.appEnv, DEFAULT_TENANT_ID);
    const employees = canPerformAction(principal, 'metadata:list_all_employees')
      ? allEmployees
      : allEmployees.filter((e) => e.employeeId === principal.employeeId);
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      employees,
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
    const principal = requireAction(req, 'metadata:sync', { objectType: 'metadata' });
    const actor = resolveAdminActor(principal);
    const res = await service.syncMetadataFromFenbeitong(actor);
    auditAction(req, principal, {
      action: 'metadata:sync',
      objectType: 'metadata',
      result: 'ALLOWED',
    });
    return res;
  });

  app.post('/api/fenbeitong/lookup-employee', async (req) => {
    const principal = requireAction(req, 'fenbeitong:lookup_employee', {
      objectType: 'employee_mapping',
    });
    const actor = resolveAdminActor(principal);
    const body = lookupEmployeeSchema.parse(req.body ?? {});
    const res = await service.lookupAndSyncEmployee(actor, body);
    auditAction(req, principal, {
      action: 'fenbeitong:lookup_employee',
      objectType: 'employee_mapping',
      objectId: res.syncedEmployeeId ?? null,
      result: 'ALLOWED',
      metadata: { found: res.lookup.found },
    });
    return res;
  });

  app.post('/api/fenbeitong/login-link', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    reply.header('Pragma', 'no-cache');
    const principal = resolvePrincipal(req);
    const body = loginLinkSchema.parse(req.body ?? {});
    const requestedDelegate = Boolean(
      body.phone?.trim() || body.thirdUserId?.trim() || body.userCode?.trim()
    );

    if (requestedDelegate) {
      const isSelfThirdId =
        Boolean(body.thirdUserId?.trim()) &&
        body.thirdUserId?.trim() === principal.employeeId &&
        !body.phone?.trim() &&
        !body.userCode?.trim();
      if (!isSelfThirdId && !canPerformAction(principal, 'fenbeitong:login_link_delegate')) {
        auditAction(req, principal, {
          action: 'fenbeitong:login_link',
          objectType: 'sso_link',
          objectId: body.thirdUserId?.trim() || 'other',
          result: 'DENIED',
          reason: '普通员工禁止指定他人身份参数代生成分贝通免登链接',
        });
        throw new AppError(
          'FORBIDDEN_ERROR',
          '禁止代他人生成分贝通免登链接，普通员工仅可为本人签发免登跳转'
        );
      }
    }

    const actor = requestedDelegate ? resolveAdminActor(principal) : resolveActor(req);
    const link = await service.generateFenbeitongLoginLink(
      actor,
      requestedDelegate ? body : {}
    );
    auditAction(req, principal, {
      action: 'fenbeitong:login_link',
      objectType: 'sso_link',
      objectId: actor.employeeId,
      result: 'ALLOWED',
      metadata: {
        delegated: requestedDelegate,
        isMock: link.isMock,
      },
    });
    return link;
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

  // 持久化公网原件访问路由（供分贝通 ocr_sync 异步归档及财务审批人在分贝通内跨域预览 PDF/图片）
  const applyPublicFileCorsHeaders = (reply: {
    header: (k: string, v: string) => unknown;
    removeHeader?: (k: string) => unknown;
  }) => {
    reply.removeHeader?.('access-control-allow-credentials');
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    reply.header(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Content-Disposition, Accept-Ranges'
    );
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin');
    reply.header('Accept-Ranges', 'bytes');
  };

  const handleTempFileDownload = async (
    req: FastifyRequest,
    reply: {
      header: (k: string, v: string) => unknown;
      removeHeader?: (k: string) => unknown;
      send: (b?: Buffer) => unknown;
    }
  ) => {
    const { token } = req.params as { token: string };
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw new AppError('NOT_FOUND', '临时签名文件不存在或已过期');
    }
    const file = service.consumeEphemeralFile(token);
    applyPublicFileCorsHeaders(reply);
    reply.header('Content-Type', file.mimeType);
    reply.header('Content-Length', String(file.buffer.length));
    reply.header('Cache-Control', 'private, max-age=300');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(file.fileName)}"`
    );
    if (req.method === 'HEAD') {
      return reply.send();
    }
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

  app.post('/api/rules', async (req, reply) => {
    const principal = requireAction(req, 'rules:write', { objectType: 'classification_rule' });
    const body = createRuleBodySchema.parse(req.body);
    const cat = repo.getCategory(config.appEnv, body.categoryId);
    if (!cat && config.appEnv === 'mock') {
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
    auditAction(req, principal, {
      action: 'rules:upsert',
      objectType: 'classification_rule',
      objectId: rule.id,
      objectVersion: rule.version,
      result: 'ALLOWED',
      metadata: { categoryId: rule.categoryId, enabled: rule.enabled },
    });
    return reply.status(201).send({ rule });
  });

  app.delete('/api/rules/:ruleId', async (req) => {
    const { ruleId } = req.params as { ruleId: string };
    const principal = requireAction(req, 'rules:write', {
      objectType: 'classification_rule',
      objectId: ruleId,
    });
    const deleted = repo.deleteClassificationRule(config.appEnv, ruleId);
    if (!deleted) {
      throw new AppError('NOT_FOUND', `分类规则不存在: ${ruleId}`);
    }
    auditAction(req, principal, {
      action: 'rules:delete',
      objectType: 'classification_rule',
      objectId: ruleId,
      result: 'ALLOWED',
    });
    return { deleted: true };
  });

  app.get('/api/feedback', async (req) => {
    const principal = resolvePrincipal(req);
    const all = repo.listClassificationFeedback(config.appEnv, 100);
    const feedback = canPerformAction(principal, 'feedback:read_all')
      ? all
      : all.filter((f) => f.employeeId === principal.employeeId);
    return {
      environment: config.appEnv,
      feedback,
    };
  });

  // M1.5.3：财务审核员人工标注分类反馈正确/错误（负样本）
  app.post('/api/feedback/:id/review', async (req) => {
    const { id } = req.params as { id: string };
    const principal = requireAction(req, 'feedback:review', {
      objectType: 'classification_feedback',
      objectId: id,
    });
    const body = reviewFeedbackBodySchema.parse(req.body);
    const existing = repo.getClassificationFeedback(id);
    if (!existing || existing.environment !== config.appEnv) {
      throw new AppError('NOT_FOUND', `未找到分类反馈记录: ${id}`);
    }
    const reviewerId =
      principal.employeeId ?? principal.username ?? principal.dingtalkUserId ?? 'reviewer';
    const updated = repo.reviewClassificationFeedback(id, {
      outcomeStatus: body.outcomeStatus,
      reasonCode: body.reasonCode ?? null,
      reviewedBy: reviewerId,
      reviewedAt: new Date().toISOString(),
    });
    auditAction(req, principal, {
      action: 'feedback:review',
      objectType: 'classification_feedback',
      objectId: id,
      result: 'ALLOWED',
      metadata: {
        outcomeStatus: body.outcomeStatus,
        reasonCode: body.reasonCode ?? null,
      },
    });
    return { feedback: updated };
  });

  // M1.5.3：管理质量与模型治理聚合指标（严格区分员工采纳率与财务标注正确率）
  app.get('/api/admin/quality', async (req, reply) => {
    const principal = requireAction(req, 'admin:quality_read', {
      objectType: 'admin_quality_report',
    });
    reply.header('Cache-Control', 'no-store');
    return service.getAdminQualityReport(principal.tenantId);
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
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const res = service.deleteTask(actor, id);
    auditAction(req, principal, {
      action: res.archived ? 'task:archive' : 'task:delete',
      objectType: 'reimbursement_task',
      objectId: id,
      result: 'ALLOWED',
      metadata: { archived: res.archived },
    });
    return res;
  });

  app.delete('/api/tasks', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const res = service.clearAllTasks(actor);
    auditAction(req, principal, {
      action: 'task:clear_all',
      objectType: 'reimbursement_task',
      result: 'ALLOWED',
      metadata: res,
    });
    return res;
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

  // M1.5.2 + M1.5.4：统一确定性分析编排（接入持久化队列追踪与 AI 资源信号量隔离）
  app.post('/api/tasks/:id/analysis-runs', async (req, reply) => {
    if (config.unifiedAnalysis === false) {
      throw new AppError('CONFLICT_ERROR', '当前环境已通过 UNIFIED_ANALYSIS=false 关闭统一分析入口');
    }
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = createAnalysisRunBodySchema.parse(req.body ?? {});
    const { value: result, job } = await persistentQueue.trackAndExecute(
      {
        tenantId: actor.tenantId,
        environment: config.appEnv,
        actorId: actor.employeeId,
        taskId: id,
        type: 'AI',
        payloadRef: {
          hasUserNote: Boolean(body.userNote?.trim()),
          scenario: body.scenario ?? null,
        },
      },
      () => service.analyzeTask(actor, id, body),
      {
        partitionKey: `analyze:${id}`,
        summarizeResult: (r) => ({
          runId: r.run.id,
          status: r.run.status,
          deduplicated: r.run.deduplicated,
        }),
      }
    );
    return reply.status(202).send({
      runId: result.run.id,
      jobId: job?.id ?? null,
      ...result,
    });
  });

  app.get('/api/tasks/:id/analysis-runs/:runId', async (req) => {
    const actor = resolveActor(req);
    const { id, runId } = req.params as { id: string; runId: string };
    return {
      run: service.getAnalysisRun(actor, id, runId),
    };
  });

  app.get('/api/tasks/:id/review', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    return service.getUnifiedReview(actor, id);
  });

  app.patch('/api/tasks/:id/events', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = patchEventsBodySchema.parse(req.body ?? {});
    const result = service.patchTaskEvents(actor, id, body);
    auditAction(req, principal, {
      action: 'task:patch_events',
      objectType: 'reimbursement_task',
      objectId: id,
      objectVersion: String(result.detail.draft.revision),
      result: 'ALLOWED',
      metadata: { eventCount: result.review.events.length },
    });
    return result;
  });

  app.post('/api/tasks/:id/answers', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = submitAnswersBodySchema.parse(req.body ?? {});
    const result = service.submitReviewAnswers(actor, id, body);
    auditAction(req, principal, {
      action: 'task:submit_answers',
      objectType: 'reimbursement_task',
      objectId: id,
      objectVersion: String(result.detail.draft.revision),
      result: 'ALLOWED',
      metadata: { fields: body.answers.map((a) => a.field) },
    });
    return result;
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

  app.post('/api/agent/test-connection', async (req) => {
    requireAction(req, 'agent:test_connection', { objectType: 'agent_runtime' });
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

  // M2：四层业务记忆与集团制度管理（M1.5.1 RBAC + 不可变归属 + 审计）
  app.get('/api/memory', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = principal.employeeId ? resolveActor(req) : resolveAdminActor(principal);
    const emp = principal.employeeId
      ? repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, principal.employeeId)
      : null;
    const canViewPendingL3 = canPerformAction(principal, 'memory:review_l3');
    return {
      environment: config.appEnv,
      ...memoryService.listMemoriesForUi(actor, {
        canViewPendingL3,
        departmentId: emp?.departmentId ?? null,
      }),
    };
  });

  app.post('/api/memory/personal', async (req, reply) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const body = personalMemorySchema.parse(req.body);
    const memory = memoryService.savePersonalPreference(actor, body);
    auditAction(req, principal, {
      action: 'memory:upsert_l2',
      objectType: 'agent_memory',
      objectId: memory.id,
      result: 'ALLOWED',
    });
    return reply.status(201).send({ memory });
  });

  app.delete('/api/memory/personal', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const clearedCount = memoryService.clearPersonalPreferences(actor);
    auditAction(req, principal, {
      action: 'memory:clear_l2',
      objectType: 'agent_memory',
      result: 'ALLOWED',
      metadata: { clearedCount },
    });
    return { clearedCount };
  });

  // M1.5.3：员工本人确认启用或停用 L2 个人偏好候选（严格防跨人越权）
  app.post('/api/memory/candidates/:id/confirm', async (req) => {
    const { id } = req.params as { id: string };
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const body = confirmMemoryCandidateBodySchema.parse(req.body);
    try {
      const memory = memoryService.confirmPersonalCandidate(actor, id, body.action);
      auditAction(req, principal, {
        action:
          body.action === 'confirm'
            ? 'memory:confirm_l2_candidate'
            : 'memory:disable_l2_candidate',
        objectType: 'agent_memory',
        objectId: id,
        result: 'ALLOWED',
        metadata: { status: memory.status },
      });
      return { memory };
    } catch (err) {
      auditAction(req, principal, {
        action: 'memory:confirm_l2_candidate',
        objectType: 'agent_memory',
        objectId: id,
        result: 'DENIED',
        reason: err instanceof Error ? err.message : '候选操作被拒',
      });
      throw err;
    }
  });

  app.post('/api/memory/cases', async (req, reply) => {
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const body = deptCaseSchema.parse(req.body);
    const memory = memoryService.submitDeptCaseCandidate(actor, body);
    auditAction(req, principal, {
      action: 'memory:submit_l3_candidate',
      objectType: 'agent_memory',
      objectId: memory.id,
      result: 'ALLOWED',
      metadata: { departmentId: memory.departmentId },
    });
    return reply.status(201).send({ memory });
  });

  app.post('/api/memory/cases/:id/review', async (req) => {
    const { id } = req.params as { id: string };
    const principal = requireAction(req, 'memory:review_l3', {
      objectType: 'agent_memory',
      objectId: id,
    });
    const body = reviewCaseSchema.parse(req.body);
    const allowedDepartmentIds = principal.scope.allEntities
      ? []
      : principal.scope.departmentIds;
    try {
      const memory = memoryService.reviewDeptCase(id, body.approved, {
        tenantId: principal.tenantId,
        environment: principal.environment,
        allowedDepartmentIds,
        reviewerId:
          principal.employeeId ?? principal.username ?? principal.dingtalkUserId ?? undefined,
      });
      auditAction(req, principal, {
        action: 'memory:review_l3',
        objectType: 'agent_memory',
        objectId: id,
        objectVersion: memory.policyVersion,
        result: 'ALLOWED',
        metadata: { approved: body.approved, departmentId: memory.departmentId },
      });
      return { memory };
    } catch (err) {
      auditAction(req, principal, {
        action: 'memory:review_l3',
        objectType: 'agent_memory',
        objectId: id,
        result: 'DENIED',
        reason: err instanceof Error ? err.message : '审核被拒',
      });
      throw err;
    }
  });

  app.post('/api/memory/policies', async (req, reply) => {
    const principal = requireAction(req, 'memory:write_l4', {
      objectType: 'agent_memory',
    });
    const actor = resolveAdminActor(principal);
    const body = policyBodySchema.parse(req.body);
    const memory = memoryService.upsertGroupPolicy(actor, body);
    auditAction(req, principal, {
      action: 'memory:upsert_l4_policy',
      objectType: 'agent_memory',
      objectId: memory.id,
      objectVersion: memory.policyVersion,
      result: 'ALLOWED',
    });
    return reply.status(201).send({ memory });
  });

  app.delete('/api/memory/:id', async (req) => {
    const principal = resolvePrincipal(req);
    const actor = principal.employeeId ? resolveActor(req) : resolveAdminActor(principal);
    const { id } = req.params as { id: string };
    const allowedDepartmentIds = principal.scope.allEntities
      ? []
      : principal.scope.departmentIds;
    try {
      const deleted = memoryService.deleteMemoryForActor(actor, id, {
        canDeleteL3: canPerformAction(principal, 'memory:delete_l3'),
        canDeleteL4: canPerformAction(principal, 'memory:delete_l4'),
        allowedDepartmentIds,
      });
      auditAction(req, principal, {
        action: 'memory:delete',
        objectType: 'agent_memory',
        objectId: id,
        result: 'ALLOWED',
      });
      return { deleted };
    } catch (err) {
      auditAction(req, principal, {
        action: 'memory:delete',
        objectType: 'agent_memory',
        objectId: id,
        result: 'DENIED',
        reason: err instanceof Error ? err.message : '删除记忆被拒',
      });
      throw err;
    }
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
    const principal = resolvePrincipal(req);
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    const body = confirmTaskBodySchema.parse(req.body);
    const query = req.query as { sync?: string };
    const result = await service.confirmTask(actor, id, body, {
      waitForExecution: query.sync !== 'false',
    });
    auditAction(req, principal, {
      action: 'task:confirm_push',
      objectType: 'reimbursement_task',
      objectId: id,
      objectVersion: String(result.task.revision),
      result: 'ALLOWED',
      metadata: {
        status: result.task.status,
        idempotentReplay: result.idempotentReplay,
      },
    });
    return result;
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

  app.get('/api/logs', async (req) => {
    requireAction(req, 'logs:read_global', { objectType: 'api_call_log' });
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      logs: repo.listApiCallLogs({ environment: config.appEnv, limit: 150 }),
    };
  });

  // 5. 接口实验室（白名单操作，非任意 URL 代理；生产环境硬禁用所有写操作）
  app.get('/api/lab/operations', async (req) => {
    requireAction(req, 'lab:read', { objectType: 'lab' });
    return {
      environment: config.appEnv,
      isMock: config.appEnv === 'mock',
      labWritesAllowed: startupSecurity.labWritesAllowed,
      operations: Object.entries(LAB_OPERATIONS).map(([key, meta]) => ({
        operation: key,
        ...meta,
        disabledInProduction: config.appEnv === 'production' && meta.isWrite,
      })),
    };
  });

  app.post('/api/lab/:operation', async (req) => {
    const { operation } = req.params as { operation: string };
    const meta = LAB_OPERATIONS[operation];
    if (!meta) {
      const principal = requireAction(req, 'lab:read', { objectType: 'lab', objectId: operation });
      auditAction(req, principal, {
        action: 'lab:unknown_operation',
        objectType: 'lab',
        objectId: operation,
        result: 'DENIED',
      });
      throw new AppError('VALIDATION_ERROR', `非法的接口实验室操作（不在白名单中）: ${operation}`);
    }

    const principal = requireAction(req, meta.isWrite ? 'lab:write' : 'lab:read', {
      objectType: 'lab',
      objectId: operation,
    });

    if (config.appEnv === 'production' && meta.isWrite) {
      auditAction(req, principal, {
        action: `lab:${operation}`,
        objectType: 'lab',
        objectId: operation,
        result: 'DENIED',
        reason: '生产环境硬禁用所有接口实验室写操作',
      });
      throw new AppError(
        'FORBIDDEN_ERROR',
        `生产环境已硬禁用接口实验室写操作 [${meta.label}]`
      );
    }

    const actor = resolveAdminActor(principal);
    const body = labOperationBodySchema.parse(req.body ?? {});
    const res = await service.runLabOperation(actor, operation, body);
    auditAction(req, principal, {
      action: `lab:${operation}`,
      objectType: 'lab',
      objectId: operation,
      result: res.success ? 'ALLOWED' : 'ERROR',
      metadata: { isWrite: meta.isWrite, durationMs: res.durationMs },
    });
    return res;
  });

  app.get('/api/lab/mock-fault', async (req) => {
    requireAction(req, 'lab:read', { objectType: 'lab_mock_fault' });
    const mock = service.getMockAdapterForTesting();
    return {
      supported: Boolean(mock),
      faultConfig: mock ? mock.getFaultConfig() : null,
    };
  });

  app.post('/api/lab/mock-fault', async (req) => {
    const principal = requireAction(req, 'lab:write', { objectType: 'lab_mock_fault' });
    const mock = service.getMockAdapterForTesting();
    if (!mock) {
      throw new AppError('FORBIDDEN_ERROR', '仅 MOCK 模式支持故障注入测试');
    }
    const body = mockFaultBodySchema.parse(req.body) as MockFaultConfig;
    mock.setFaultConfig(body);
    auditAction(req, principal, {
      action: 'lab:mock_fault',
      objectType: 'lab_mock_fault',
      result: 'ALLOWED',
      metadata: { mode: body.mode, targetStep: body.targetStep },
    });
    return { updated: true, faultConfig: mock.getFaultConfig() };
  });

  // 6. M1.5.1 RBAC 角色授权与不可删审计查询接口
  const roleGrantBodySchema = z.object({
    subjectType: z.enum(['employee', 'username', 'dingtalk_user']),
    subjectId: z.string().trim().min(1).max(128),
    role: z.enum(['EMPLOYEE', 'FINANCE_REVIEWER', 'POLICY_ADMIN', 'SYSTEM_ADMIN', 'DEV_OPERATOR']),
    scope: z
      .object({
        legalEntityIds: z.array(z.string().trim().min(1)).default([]),
        departmentIds: z.array(z.string().trim().min(1)).default([]),
        allEntities: z.boolean().default(false),
      })
      .default({ legalEntityIds: [], departmentIds: [], allEntities: false }),
  });

  app.get('/api/security/audit-events', async (req) => {
    requireAction(req, 'audit:read', { objectType: 'audit_events' });
    const query = req.query as { actorId?: string; action?: string; limit?: string };
    const limit = query.limit ? Number(query.limit) : 100;
    return {
      environment: config.appEnv,
      events: repo.listAuditEvents({
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        actorId: query.actorId?.trim() || undefined,
        action: query.action?.trim() || undefined,
        limit: Number.isFinite(limit) ? limit : 100,
      }),
    };
  });

  app.get('/api/security/role-grants', async (req) => {
    requireAction(req, 'roles:manage', { objectType: 'role_grants' });
    const query = req.query as { includeRevoked?: string };
    return {
      environment: config.appEnv,
      grants: repo.listRoleGrants({
        tenantId: DEFAULT_TENANT_ID,
        environment: config.appEnv,
        includeRevoked: query.includeRevoked === 'true',
      }),
    };
  });

  app.post('/api/security/role-grants', async (req, reply) => {
    const principal = requireAction(req, 'roles:manage', { objectType: 'role_grants' });
    const body = roleGrantBodySchema.parse(req.body ?? {});
    const now = new Date().toISOString();
    const grant = repo.upsertRoleGrant({
      id: `RG-${randomUUID().slice(0, 10).toUpperCase()}`,
      tenantId: DEFAULT_TENANT_ID,
      environment: config.appEnv,
      subjectType: body.subjectType as RoleGrantSubjectType,
      subjectId: body.subjectId,
      role: body.role as Role,
      scope: body.scope,
      grantedBy: principal.employeeId ?? principal.username ?? 'SYSTEM_ADMIN',
      revokedAt: null,
      createdAt: now,
      updatedAt: now,
    });
    auditAction(req, principal, {
      action: 'roles:grant',
      objectType: 'role_grant',
      objectId: grant.id,
      result: 'ALLOWED',
      metadata: {
        subjectType: grant.subjectType,
        subjectId: grant.subjectId,
        role: grant.role,
      },
    });
    return reply.status(201).send({ grant });
  });

  app.delete('/api/security/role-grants/:id', async (req) => {
    const { id } = req.params as { id: string };
    const principal = requireAction(req, 'roles:manage', {
      objectType: 'role_grant',
      objectId: id,
    });
    const revoked = repo.revokeRoleGrant(id);
    if (!revoked) {
      throw new AppError('NOT_FOUND', `角色授权记录不存在: ${id}`);
    }
    auditAction(req, principal, {
      action: 'roles:revoke',
      objectType: 'role_grant',
      objectId: id,
      result: 'ALLOWED',
    });
    return { revoked: true };
  });

  registerJobRoutes(app, {
    environment: config.appEnv,
    repo,
    service,
    queue,
    persistentQueue,
    resolvePrincipal,
    resolveActor,
    requireAction,
  });

  const invoicePool = new InvoicePoolService(repo, storage, invoicePipeline, service,
    new CredentialVault(config.mailboxEncryptionKeyPath),
    options?.mailboxConnector ?? new QqMailboxConnector(config.maxFileMb * 1024 * 1024),
    { maxFileBytes: config.maxFileMb * 1024 * 1024, maxPdfPages: config.maxPdfPages, maxFilesPerTask: config.maxFilesPerTask });
  await registerInvoicePoolRoutes(
    app,
    invoicePool,
    (req) => {
      const session = getRequestSession(req);
      if (
        session?.authType === 'dingtalk' &&
        session.employeeId &&
        repo.getEmployee(config.appEnv, DEFAULT_TENANT_ID, session.employeeId)
      ) {
        return resolveActor(req);
      }
      if (config.appEnv === 'mock' && !authGateEnabled) return resolveActor(req);
      throw new AppError(
        'AUTH_ERROR',
        '请从钉钉工作台免登进入，完成本人身份关联后使用个人发票池',
        { httpStatus: 401 }
      );
    },
    config.mailboxTrustedHttpsProxy ?? false,
    startupSecurity.mailboxHttpBindingAllowed,
    (req, action, result, objectId, reason) => {
      try {
        const principal = resolvePrincipal(req);
        auditAction(req, principal, {
          action,
          objectType: 'personal_mailbox',
          objectId: objectId ?? null,
          result,
          reason: reason ?? null,
        });
      } catch {
        // 忽略未认证场景
      }
    }
  );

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
    modelGateway,
    queue,
    persistentQueue,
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
  const applyCors = (reply: { header: (k: string, v: string) => unknown }) => {
    reply.header('Access-Control-Allow-Origin', '*');
    reply.header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
    reply.header('Access-Control-Allow-Headers', 'Range, Content-Type, Accept');
    reply.header(
      'Access-Control-Expose-Headers',
      'Content-Length, Content-Range, Content-Disposition, Accept-Ranges'
    );
    reply.header('Cross-Origin-Resource-Policy', 'cross-origin');
    reply.header('Accept-Ranges', 'bytes');
  };
  const handler = async (
    req: FastifyRequest,
    reply: { header: (k: string, v: string) => unknown; send: (b?: Buffer) => unknown }
  ) => {
    const { token } = req.params as { token: string };
    if (!/^[0-9a-f]{64}$/.test(token)) {
      throw new AppError('NOT_FOUND', '临时签名文件不存在或已过期');
    }
    const file = service.consumeEphemeralFile(token);
    applyCors(reply);
    reply.header('Content-Type', file.mimeType);
    reply.header('Content-Length', String(file.buffer.length));
    reply.header('Cache-Control', 'private, max-age=300');
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Robots-Tag', 'noindex, nofollow');
    reply.header(
      'Content-Disposition',
      `inline; filename="${encodeURIComponent(file.fileName)}"`
    );
    if (req.method === 'HEAD') {
      return reply.send();
    }
    return reply.send(file.buffer);
  };
  const optionsHandler = async (
    _req: FastifyRequest,
    reply: {
      header: (k: string, v: string) => unknown;
      status: (c: number) => { send: () => unknown };
    }
  ) => {
    applyCors(reply);
    reply.header('Access-Control-Max-Age', '86400');
    return reply.status(204).send();
  };
  fileApp.get('/api/public/temp-files/:token', handler);
  fileApp.options('/api/public/temp-files/:token', optionsHandler);
  fileApp.get('/api/public/temp-files/:token/:fileName', handler);
  fileApp.options('/api/public/temp-files/:token/:fileName', optionsHandler);
  return fileApp;
}
