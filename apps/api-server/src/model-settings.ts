import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, basename, join } from 'node:path';
import { z } from 'zod';
import { AppError } from '@ai-reimbursement/shared';

export const modelSettingsPatchSchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().trim().max(2048).optional(),
  apiKey: z.string().trim().max(8192).refine((value) => !/[\r\n\x00]/.test(value), 'API Key 格式无效').optional(),
  clearApiKey: z.boolean().optional(),
  model: z.string().trim().max(200).refine((value) => !/[\s\x00-\x1f]/.test(value), '模型名称不能包含空格或控制字符').optional(),
}).strict();

export interface ModelConnectionConfig {
  enabled: boolean;
  baseUrl: string;
  apiKey: string;
  model: string;
}

export type ModelSettingsPatch = z.infer<typeof modelSettingsPatchSchema>;

const storedSchema = z.object({
  schemaVersion: z.literal(1),
  enabled: z.boolean(),
  baseUrl: z.string().max(2048),
  apiKey: z.string().max(8192),
  model: z.string().max(200),
  updatedAt: z.string().datetime(),
});

function invalid(message: string): never {
  throw new AppError('VALIDATION_ERROR', message);
}

export function normalizeModelBaseUrl(value: string): string {
  if (!value.trim()) return '';
  let url: URL;
  try { url = new URL(value.trim()); } catch { return invalid('请填写有效的 HTTP(S) 接口地址'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return invalid('接口地址只支持 HTTP(S)，不能包含账号、密码、查询参数或片段');
  }
  url.pathname = url.pathname.replace(/\/+$/, '').replace(/\/(chat\/completions|models)$/, '');
  if (!url.pathname || url.pathname === '/') url.pathname = '/v1';
  return url.toString().replace(/\/+$/, '');
}

function isLoopback(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
  } catch {
    return false;
  }
}

function stripBrackets(hostname: string): string {
  const lower = hostname.toLowerCase().trim();
  return lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
}

function isCloudMetadataHost(host: string): boolean {
  return (
    host === '169.254.169.254' ||
    host === '100.100.100.200' ||
    host === 'metadata.google.internal' ||
    host === 'metadata' ||
    host === 'fd00:ec2::254' ||
    host.startsWith('169.254.')
  );
}

function isPrivateOrIntranetHost(host: string): boolean {
  if (host === '0.0.0.0' || host === '::' || host.endsWith('.local') || host.endsWith('.internal')) {
    return true;
  }
  // IPv4 私网段检查
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return false; // loopback 由 isLoopback 单独放行
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT 100.64.0.0/10
    if (a === 169 && b === 254) return true; // link-local / metadata
    if (a === 0) return true;
  }
  // IPv6 私网/ULA/链路本地
  if (host.includes(':')) {
    if (
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe80:') ||
      host.startsWith('::ffff:10.') ||
      host.startsWith('::ffff:192.168.') ||
      host.startsWith('::ffff:169.254.')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * 模型管理 URL 出站 SSRF 防护策略：
 * - 始终阻断云元数据段（169.254.0.0/16、100.100.100.200、metadata.google.internal 等）；
 * - 允许本机 loopback（支持本地部署模型服务）；
 * - 私网/内网主机仅在 allowedIntranetHosts 显式白名单中放行；
 * - 非本机非白名单公网主机强制要求 HTTPS（防止明文外发 API Key）。
 */
export function validateOutboundModelBaseUrl(
  baseUrl: string,
  allowedIntranetHosts: readonly string[] = []
): void {
  if (!baseUrl) return;
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    invalid('请填写有效的 HTTP(S) 接口地址');
  }
  const host = stripBrackets(url.hostname);
  const allowSet = new Set(allowedIntranetHosts.map((h) => stripBrackets(h)).filter(Boolean));

  if (isCloudMetadataHost(host)) {
    invalid('禁止访问云元数据或链路本地保留地址');
  }

  if (isLoopback(baseUrl)) {
    return;
  }

  if (allowSet.has(host)) {
    return;
  }

  if (isPrivateOrIntranetHost(host)) {
    invalid(
      `接口地址主机「${host}」属于受限内网地址，须在服务端配置 LLM_ALLOWED_INTRANET_HOSTS 白名单后方可访问`
    );
  }

  if (url.protocol !== 'https:') {
    invalid('公网模型接口必须使用 HTTPS 协议，禁止明文 HTTP 传输 API Key');
  }
}

function validateConnection(
  config: ModelConnectionConfig,
  requireModel: boolean,
  allowedIntranetHosts: readonly string[] = []
) {
  if (!config.baseUrl) invalid('请填写接口地址 Base URL');
  validateOutboundModelBaseUrl(config.baseUrl, allowedIntranetHosts);
  if (requireModel && !config.model) invalid('请填写模型名称');
  if (!config.apiKey && !isLoopback(config.baseUrl)) invalid('非本机接口必须填写 API Key');
}

export class ModelSettingsStore {
  private selected: Readonly<ModelConnectionConfig>;
  private source: 'environment' | 'settings' = 'environment';
  private updatedAt: string | null = null;
  private loadError = false;
  private readonly allowedIntranetHosts: readonly string[];

  constructor(
    initial: ModelConnectionConfig,
    private readonly filePath?: string,
    allowedIntranetHosts: readonly string[] = []
  ) {
    this.allowedIntranetHosts = allowedIntranetHosts;
    this.selected = Object.freeze({ ...initial, baseUrl: normalizeModelBaseUrl(initial.baseUrl) });
    if (!filePath || !existsSync(filePath)) return;
    this.source = 'settings';
    try {
      const stored = storedSchema.parse(JSON.parse(readFileSync(filePath, 'utf8')));
      const patch = modelSettingsPatchSchema.parse({ enabled: stored.enabled, baseUrl: stored.baseUrl, apiKey: stored.apiKey, model: stored.model });
      const selected = { enabled: patch.enabled!, baseUrl: normalizeModelBaseUrl(patch.baseUrl!), apiKey: patch.apiKey!, model: patch.model! };
      if (selected.enabled) validateConnection(selected, true, this.allowedIntranetHosts);
      this.selected = Object.freeze(selected);
      this.updatedAt = stored.updatedAt;
    } catch {
      this.selected = Object.freeze({ enabled: false, baseUrl: '', apiKey: '', model: '' });
      this.loadError = true;
    }
  }

  current(): Readonly<ModelConnectionConfig> { return this.selected; }

  summary() {
    return {
      protocol: 'openai_compatible' as const,
      enabled: this.selected.enabled,
      baseUrl: this.selected.baseUrl,
      model: this.selected.model,
      apiKeyConfigured: Boolean(this.selected.apiKey),
      ready: this.selected.enabled && Boolean(this.selected.baseUrl && this.selected.model && (this.selected.apiKey || isLoopback(this.selected.baseUrl))),
      source: this.source,
      updatedAt: this.updatedAt,
      loadError: this.loadError,
    };
  }

  resolve(input: ModelSettingsPatch, action: 'save' | 'test' | 'models' = 'save'): Readonly<ModelConnectionConfig> {
    const patch = modelSettingsPatchSchema.parse(input);
    const baseUrl = patch.baseUrl === undefined ? this.selected.baseUrl : normalizeModelBaseUrl(patch.baseUrl);
    if (baseUrl) {
      validateOutboundModelBaseUrl(baseUrl, this.allowedIntranetHosts);
    }
    const suppliedKey = patch.apiKey?.trim() || '';
    if (patch.clearApiKey && suppliedKey) invalid('请在填写新密钥和清空密钥中选择一种操作');
    if (baseUrl !== this.selected.baseUrl && this.selected.apiKey && !suppliedKey && !patch.clearApiKey) {
      invalid('更换接口地址时请填写新 API Key，或明确勾选清空原密钥');
    }
    const selected = Object.freeze({
      enabled: patch.enabled ?? this.selected.enabled,
      baseUrl,
      model: patch.model ?? this.selected.model,
      apiKey: suppliedKey || (patch.clearApiKey ? '' : this.selected.apiKey),
    });
    if (selected.enabled || action !== 'save') validateConnection(selected, action !== 'models', this.allowedIntranetHosts);
    return selected;
  }

  save(input: ModelSettingsPatch) {
    const selected = this.resolve(input);
    const updatedAt = new Date().toISOString();
    if (this.filePath) {
      const directory = dirname(this.filePath);
      const temporary = join(directory, `.${basename(this.filePath)}.${randomUUID()}.tmp`);
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(temporary, JSON.stringify({ schemaVersion: 1, ...selected, updatedAt }), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        chmodSync(temporary, 0o600);
        renameSync(temporary, this.filePath);
      } catch {
        try { if (existsSync(temporary)) unlinkSync(temporary); } catch { /* Keep the original configuration. */ }
        throw new AppError('INTERNAL_ERROR', '模型配置保存失败，当前配置未变更，请检查服务器数据目录权限');
      }
    }
    this.selected = selected;
    this.source = 'settings';
    this.updatedAt = updatedAt;
    this.loadError = false;
    return this.summary();
  }
}

async function providerJson(config: Readonly<ModelConnectionConfig>, path: string, fetchImpl: typeof fetch, body?: unknown): Promise<unknown> {
  try {
    const response = await fetchImpl(`${config.baseUrl}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : {}), ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'error',
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new AppError('RETRYABLE_READ_ERROR', `模型接口返回 HTTP ${response.status}，请检查接口地址、API Key 和模型权限`);
    const text = await response.text();
    if (text.length > 2 * 1024 * 1024) throw new AppError('RETRYABLE_READ_ERROR', '模型接口返回内容过大');
    try { return JSON.parse(text); } catch { throw new AppError('RETRYABLE_READ_ERROR', '模型接口未返回有效的 JSON 数据'); }
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('RETRYABLE_READ_ERROR', '无法连接模型接口，请检查服务器网络和接口地址');
  }
}

export async function listCompatibleModels(config: Readonly<ModelConnectionConfig>, fetchImpl: typeof fetch = fetch) {
  const result = z.object({ data: z.array(z.object({ id: z.string().min(1).max(200) })).max(10_000) }).safeParse(await providerJson(config, '/models', fetchImpl));
  if (!result.success) throw new AppError('RETRYABLE_READ_ERROR', '接口未返回有效模型列表，可手动填写模型名称');
  const models = [...new Set(result.data.data.map((item) => item.id).filter((id) => !/[\r\n\x00]/.test(id) && (!config.apiKey || !id.includes(config.apiKey))))].sort();
  return { models: models.slice(0, 1000) };
}

export async function testCompatibleModel(config: Readonly<ModelConnectionConfig>, fetchImpl: typeof fetch = fetch) {
  const start = Date.now();
  try {
    const response = await providerJson(config, '/chat/completions', fetchImpl, {
      model: config.model,
      messages: [{ role: 'user', content: '请只回复 OK' }],
      stream: false,
    });
    const result = z.object({ choices: z.array(z.object({ message: z.object({ content: z.string().trim().min(1) }) })).min(1) }).safeParse(response);
    if (!result.success) throw new AppError('RETRYABLE_READ_ERROR', '接口返回格式无效，未收到有效的 Chat Completions 回复');
    const durationMs = Date.now() - start;
    return { ok: true, model: config.model, durationMs, message: `模型 ${config.model} 连通性测试通过（${durationMs} ms）` };
  } catch (error) {
    return { ok: false, model: config.model, durationMs: Date.now() - start, message: error instanceof AppError ? error.message : '模型连接测试失败' };
  }
}
