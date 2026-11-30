import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import dotenv from 'dotenv';
import { environmentSchema, type Environment } from '@ai-reimbursement/shared';

export interface ServerConfig {
  appEnv: Environment;
  host: string;
  port: number;
  databaseUrl: string;
  fileStoragePath: string;
  enableProductionWrites: boolean;
  fenbeitongBaseUrl: string;
  fenbeitongAppId: string;
  fenbeitongAppKey: string;
  fenbeitongExpenseOnlyMode: boolean;
  fenbeitongApprovalFlowAuthorized: boolean;
  fenbeitongReimbursementFormId: string;
  /** 可选：对外公网 HTTPS/HTTP 基础地址（如 http://你的公网IP:端口 或 https://reimb.your-corp.com），配置后自动为分贝通 ocr_sync 签发一次性短时文件 URL */
  publicFileBaseUrl: string;
  /** 可选：独立隔离的临时文件服务监听端口（>0 时监听 0.0.0.0:<port>，仅暴露 /api/public/temp-files/:token 唯一路由，绝不暴露主 API） */
  publicFileListenPort: number;
  /** 钉钉企业内部应用配置（仅服务端使用，绝不向前端暴露 ClientSecret） */
  dingtalkAppId: string;
  dingtalkAgentId: string;
  dingtalkCorpId: string;
  dingtalkClientId: string;
  dingtalkClientSecret: string;
  dingtalkStreamEnabled: boolean;
  /** 可选：启用账号密码门禁的 .htpasswd 路径（非钉钉普通浏览器需登录，钉钉内走免登跳过密码框） */
  authHtpasswdFile: string;
  /** 可选：会话 Cookie HMAC 签名密钥 */
  sessionSecret: string;
  ocrProvider: 'manual' | 'mock' | 'windows_ocr' | 'local_http' | 'vision';
  localOcrUrl: string;
  llmProvider: 'disabled' | 'openai_compatible';
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  modelSettingsPath?: string;
  mailboxEncryptionKeyPath?: string;
  /** 仅在本机反向代理覆盖 X-Forwarded-Proto 后显式启用。 */
  mailboxTrustedHttpsProxy?: boolean;
  /** 默认关闭；仅当运维明确选择保持现有 HTTP 入口并显式配置 MAILBOX_ALLOW_HTTP_BINDING=true 时允许本人 HTTP 绑定邮箱。 */
  mailboxAllowHttpBinding?: boolean;
  /** 允许模型管理访问的额外内网主机白名单（逗号分隔，例如 "10.0.1.5,llm.corp.internal"） */
  llmAllowedIntranetHosts?: string[];
  /** 登录失败限速：窗口内最大失败次数 */
  loginRateLimitMaxAttempts?: number;
  /** 登录失败限速：时间窗口（毫秒） */
  loginRateLimitWindowMs?: number;
  /** 写接口每分钟请求限流上限 */
  writeRateLimitMaxPerMinute?: number;
  /** M1.5.2 功能开关：默认启用简洁工作台（关闭时回退旧专业模式，不影响 M1.5.1 安全保护） */
  simpleWorkbench?: boolean;
  /** M1.5.2 功能开关：默认启用统一确定性分析编排入口 */
  unifiedAnalysis?: boolean;
  /** M1.5.3 功能开关：默认启用反馈候选学习闭环（关闭后仅记录反馈，不生成 L2 候选） */
  memoryLearning?: boolean;
  /** M1.5.3：生成 L2 个人偏好候选的重复确认次数阈值（默认 3） */
  memoryCandidateThreshold?: number;
  /** M1.5.3：单员工自然日模型调用次数硬上限（<=0 或未配置不限制） */
  llmDailyCallLimitPerEmployee?: number;
  /** M1.5.3：单员工自然日模型 Token 硬上限（<=0 或未配置不限制） */
  llmDailyTokenLimitPerEmployee?: number;
  /** M1.5.3：可选配置的每千输入 Token 估算单价（人民币），未配置时诚实标 unknown */
  llmInputCostPer1kCny?: number | null;
  /** M1.5.3：可选配置的每千输出 Token 估算单价（人民币），未配置时诚实标 unknown */
  llmOutputCostPer1kCny?: number | null;
  /** M1.5.4 功能开关：默认启用持久化异步队列追踪（关闭时回退内存队列，不影响安全保护） */
  persistentQueue?: boolean;
  /** M1.5.4 队列分类全局并发起始配置（需按供应商配额与实际压测调整） */
  queueConcurrencyOcr?: number;
  queueConcurrencyAi?: number;
  queueConcurrencyMailbox?: number;
  queueConcurrencyFbtRead?: number;
  queueConcurrencyFbtWrite?: number;
  queueMaxJobsPerEmployee?: number;
  queueMaxLength?: number;
  modelSettingsAdminRequired: boolean;
  maxFileMb: number;
  maxFilesPerTask: number;
  maxPdfPages: number;
  confirmationTtlMs?: number;
}

export function findWorkspaceRoot(startDir = process.cwd()): string {
  let current = resolve(startDir);
  for (let i = 0; i < 6; i += 1) {
    if (existsSync(resolve(current, 'pnpm-workspace.yaml'))) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return resolve(startDir);
}

export function loadConfigFromEnv(
  overrides?: Partial<ServerConfig>
): ServerConfig {
  const workspaceRoot = findWorkspaceRoot();
  const envFile = resolve(workspaceRoot, '.env');
  if (existsSync(envFile)) {
    dotenv.config({ path: envFile });
  }

  const parsedEnv = environmentSchema.safeParse(process.env.APP_ENV || 'mock');
  const appEnv: Environment = overrides?.appEnv ?? (parsedEnv.success ? parsedEnv.data : 'mock');

  const rawDbUrl = overrides?.databaseUrl ?? process.env.DATABASE_URL ?? 'file:./data/app.db';
  const databaseUrl =
    rawDbUrl === ':memory:' || rawDbUrl === 'file::memory:'
      ? ':memory:'
      : rawDbUrl.startsWith('file:./') || rawDbUrl.startsWith('./')
        ? `file:${resolve(workspaceRoot, rawDbUrl.replace(/^file:/, ''))}`
        : rawDbUrl;

  const rawStoragePath =
    overrides?.fileStoragePath ?? process.env.FILE_STORAGE_PATH ?? './data/files';
  const fileStoragePath = rawStoragePath.startsWith('./')
    ? resolve(workspaceRoot, rawStoragePath)
    : resolve(rawStoragePath);

  const rawOcr = process.env.OCR_PROVIDER || 'manual';
  const ocrProvider = (
    ['manual', 'mock', 'windows_ocr', 'local_http', 'vision'].includes(rawOcr)
      ? rawOcr
      : 'manual'
  ) as ServerConfig['ocrProvider'];

  const rawLlm = process.env.LLM_PROVIDER || 'disabled';
  const llmProvider = (
    ['disabled', 'openai_compatible'].includes(rawLlm) ? rawLlm : 'disabled'
  ) as ServerConfig['llmProvider'];

  return {
    appEnv,
    host: overrides?.host ?? process.env.HOST ?? '127.0.0.1',
    port: overrides?.port ?? Number(process.env.PORT ?? 3000),
    databaseUrl,
    fileStoragePath,
    enableProductionWrites:
      overrides?.enableProductionWrites ??
      process.env.ENABLE_PRODUCTION_WRITES === 'true',
    fenbeitongBaseUrl:
      overrides?.fenbeitongBaseUrl ?? process.env.FENBEITONG_BASE_URL ?? '',
    fenbeitongAppId:
      overrides?.fenbeitongAppId ?? process.env.FENBEITONG_APP_ID ?? '',
    fenbeitongAppKey:
      overrides?.fenbeitongAppKey ??
      process.env.FENBEITONG_APP_KEY ??
      process.env.FENBEITONG_APP_SECRET ??
      '',
    fenbeitongExpenseOnlyMode:
      overrides?.fenbeitongExpenseOnlyMode ??
      process.env.FENBEITONG_EXPENSE_ONLY_MODE !== 'false',
    fenbeitongApprovalFlowAuthorized:
      overrides?.fenbeitongApprovalFlowAuthorized ??
      process.env.FENBEITONG_APPROVAL_FLOW_AUTHORIZED === 'true',
    fenbeitongReimbursementFormId:
      overrides?.fenbeitongReimbursementFormId ??
      process.env.FENBEITONG_REIMBURSEMENT_FORM_ID ??
      '',
    publicFileBaseUrl:
      overrides?.publicFileBaseUrl ??
      process.env.PUBLIC_FILE_BASE_URL ??
      '',
    publicFileListenPort:
      overrides?.publicFileListenPort ??
      Number(process.env.PUBLIC_FILE_LISTEN_PORT ?? 0),
    dingtalkAppId: overrides?.dingtalkAppId ?? process.env.DINGTALK_APP_ID ?? '',
    dingtalkAgentId: overrides?.dingtalkAgentId ?? process.env.DINGTALK_AGENT_ID ?? '',
    dingtalkCorpId: overrides?.dingtalkCorpId ?? process.env.DINGTALK_CORP_ID ?? '',
    dingtalkClientId: overrides?.dingtalkClientId ?? process.env.DINGTALK_CLIENT_ID ?? '',
    dingtalkClientSecret:
      overrides?.dingtalkClientSecret ?? process.env.DINGTALK_CLIENT_SECRET ?? '',
    dingtalkStreamEnabled:
      overrides?.dingtalkStreamEnabled ??
      process.env.DINGTALK_STREAM_ENABLED === 'true',
    authHtpasswdFile:
      overrides?.authHtpasswdFile ?? process.env.AUTH_HTPASSWD_FILE ?? '',
    sessionSecret:
      overrides?.sessionSecret ?? process.env.SESSION_SECRET ?? '',
    ocrProvider: overrides?.ocrProvider ?? ocrProvider,
    localOcrUrl: overrides?.localOcrUrl ?? process.env.LOCAL_OCR_URL ?? '',
    llmProvider: overrides?.llmProvider ?? llmProvider,
    llmBaseUrl: overrides?.llmBaseUrl ?? process.env.LLM_BASE_URL ?? '',
    llmApiKey: overrides?.llmApiKey ?? process.env.LLM_API_KEY ?? '',
    llmModel: overrides?.llmModel ?? process.env.LLM_MODEL ?? '',
    modelSettingsPath: overrides?.modelSettingsPath ?? process.env.MODEL_SETTINGS_PATH ??
      (databaseUrl === ':memory:' ? undefined : resolve(dirname(databaseUrl.replace(/^file:/, '')), 'model-settings.json')),
    mailboxEncryptionKeyPath: overrides?.mailboxEncryptionKeyPath ?? process.env.MAILBOX_ENCRYPTION_KEY_PATH ??
      (databaseUrl === ':memory:' ? undefined : resolve(dirname(databaseUrl.replace(/^file:/, '')), 'mailbox-secrets', 'vault.key')),
    mailboxTrustedHttpsProxy: overrides?.mailboxTrustedHttpsProxy ?? process.env.MAILBOX_TRUSTED_HTTPS_PROXY === 'true',
    mailboxAllowHttpBinding: overrides?.mailboxAllowHttpBinding ?? process.env.MAILBOX_ALLOW_HTTP_BINDING === 'true',
    llmAllowedIntranetHosts:
      overrides?.llmAllowedIntranetHosts ??
      (process.env.LLM_ALLOWED_INTRANET_HOSTS
        ? process.env.LLM_ALLOWED_INTRANET_HOSTS.split(',')
            .map((s) => s.trim())
            .filter(Boolean)
        : []),
    loginRateLimitMaxAttempts:
      overrides?.loginRateLimitMaxAttempts ??
      Number(process.env.LOGIN_RATE_LIMIT_MAX_ATTEMPTS ?? 10),
    loginRateLimitWindowMs:
      overrides?.loginRateLimitWindowMs ??
      Number(process.env.LOGIN_RATE_LIMIT_WINDOW_MS ?? 10 * 60 * 1000),
    writeRateLimitMaxPerMinute:
      overrides?.writeRateLimitMaxPerMinute ??
      Number(process.env.WRITE_RATE_LIMIT_MAX_PER_MINUTE ?? 120),
    simpleWorkbench:
      overrides?.simpleWorkbench ?? process.env.SIMPLE_WORKBENCH !== 'false',
    unifiedAnalysis:
      overrides?.unifiedAnalysis ?? process.env.UNIFIED_ANALYSIS !== 'false',
    memoryLearning:
      overrides?.memoryLearning ?? process.env.MEMORY_LEARNING !== 'false',
    memoryCandidateThreshold:
      overrides?.memoryCandidateThreshold ??
      Number(process.env.MEMORY_CANDIDATE_THRESHOLD ?? 3),
    llmDailyCallLimitPerEmployee:
      overrides?.llmDailyCallLimitPerEmployee ??
      Number(process.env.LLM_DAILY_CALL_LIMIT_PER_EMPLOYEE ?? 0),
    llmDailyTokenLimitPerEmployee:
      overrides?.llmDailyTokenLimitPerEmployee ??
      Number(process.env.LLM_DAILY_TOKEN_LIMIT_PER_EMPLOYEE ?? 0),
    llmInputCostPer1kCny:
      overrides?.llmInputCostPer1kCny !== undefined
        ? overrides.llmInputCostPer1kCny
        : process.env.LLM_INPUT_COST_PER_1K_CNY
          ? Number(process.env.LLM_INPUT_COST_PER_1K_CNY)
          : null,
    llmOutputCostPer1kCny:
      overrides?.llmOutputCostPer1kCny !== undefined
        ? overrides.llmOutputCostPer1kCny
        : process.env.LLM_OUTPUT_COST_PER_1K_CNY
          ? Number(process.env.LLM_OUTPUT_COST_PER_1K_CNY)
          : null,
    persistentQueue:
      overrides?.persistentQueue ?? process.env.PERSISTENT_QUEUE !== 'false',
    queueConcurrencyOcr:
      overrides?.queueConcurrencyOcr ?? Number(process.env.QUEUE_CONCURRENCY_OCR ?? 4),
    queueConcurrencyAi:
      overrides?.queueConcurrencyAi ?? Number(process.env.QUEUE_CONCURRENCY_AI ?? 6),
    queueConcurrencyMailbox:
      overrides?.queueConcurrencyMailbox ?? Number(process.env.QUEUE_CONCURRENCY_MAILBOX ?? 3),
    queueConcurrencyFbtRead:
      overrides?.queueConcurrencyFbtRead ?? Number(process.env.QUEUE_CONCURRENCY_FBT_READ ?? 4),
    queueConcurrencyFbtWrite:
      overrides?.queueConcurrencyFbtWrite ?? Number(process.env.QUEUE_CONCURRENCY_FBT_WRITE ?? 2),
    queueMaxJobsPerEmployee:
      overrides?.queueMaxJobsPerEmployee ?? Number(process.env.QUEUE_MAX_JOBS_PER_EMPLOYEE ?? 12),
    queueMaxLength:
      overrides?.queueMaxLength ?? Number(process.env.QUEUE_MAX_LENGTH ?? 200),
    modelSettingsAdminRequired: overrides?.modelSettingsAdminRequired ??
      (process.env.MODEL_SETTINGS_ADMIN_REQUIRED ? process.env.MODEL_SETTINGS_ADMIN_REQUIRED === 'true' : appEnv !== 'mock'),
    maxFileMb: overrides?.maxFileMb ?? Number(process.env.MAX_FILE_MB ?? 20),
    maxFilesPerTask:
      overrides?.maxFilesPerTask ?? Number(process.env.MAX_FILES_PER_TASK ?? 30),
    maxPdfPages: overrides?.maxPdfPages ?? Number(process.env.MAX_PDF_PAGES ?? 20),
    confirmationTtlMs: overrides?.confirmationTtlMs,
  };
}
