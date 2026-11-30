import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import { deriveSessionSecret, signSessionToken } from '../apps/api-server/src/auth.js';

const directories: string[] = [];
const runtimes: AppRuntime[] = [];

function paths() {
  const dir = mkdtempSync(join(tmpdir(), 'ai-reimb-model-settings-'));
  directories.push(dir);
  return {
    appEnv: 'mock' as const,
    databaseUrl: `file:${join(dir, 'app.db')}`,
    fileStoragePath: join(dir, 'files'),
    modelSettingsPath: join(dir, 'model-settings.json'),
    llmProvider: 'openai_compatible' as const,
    llmBaseUrl: 'https://original.example/v1',
    llmApiKey: 'original-private-key',
    llmModel: 'original-model',
  };
}

function mockProvider() {
  return vi.fn<typeof fetch>(async (url) => {
    if (String(url).endsWith('/models')) {
      return new Response(JSON.stringify({ data: [{ id: 'model-b' }, { id: 'model-a' }, { id: 'model-a' }] }));
    }
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OK' } }] }));
  });
}

async function boot(overrides = paths(), fetchImpl = mockProvider()) {
  const runtime = await createApp(overrides, { enableLogger: false, llmFetchImpl: fetchImpl });
  runtimes.push(runtime);
  return runtime;
}

afterEach(async () => {
  while (runtimes.length) await runtimes.pop()!.app.close();
  while (directories.length) rmSync(directories.pop()!, { recursive: true, force: true });
});

describe('OpenAI 兼容模型设置', () => {
  it('只返回密钥状态；保存后所有模型客户端立即切换，重启后恢复', async () => {
    const config = paths();
    const provider = mockProvider();
    const rt = await boot(config, provider);
    const originalRuntime = rt.agentRuntime;
    const before = await rt.app.inject({ method: 'GET', url: '/api/settings/llm' });
    expect(before.statusCode).toBe(200);
    expect(before.json()).toMatchObject({ model: 'original-model', apiKeyConfigured: true, source: 'environment' });
    expect(before.body).not.toContain(config.llmApiKey);

    const saved = await rt.app.inject({
      method: 'PUT', url: '/api/settings/llm',
      payload: { enabled: true, baseUrl: 'https://new.example/v1/chat/completions/', apiKey: 'new-private-key', model: 'new-model' },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ baseUrl: 'https://new.example/v1', model: 'new-model', apiKeyConfigured: true, source: 'settings' });
    expect(saved.body).not.toContain('new-private-key');
    expect(rt.agentRuntime).not.toBe(originalRuntime);
    const status = (await rt.app.inject('/api/settings')).json();
    expect(status.agentRuntime.model).toBe('new-model');
    expect(status.providers.aiAnalyzer.model).toBe('new-model');
    expect(status.providers.llm.model).toBe('new-model');
    expect(JSON.stringify(status)).not.toContain('new-private-key');
    await rt.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload: {} });
    expect(provider.mock.calls.at(-1)?.[0]).toBe('https://new.example/v1/chat/completions');
    expect(new Headers(provider.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer new-private-key');

    await rt.app.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    const restarted = await boot(config, provider);
    expect((await restarted.app.inject('/api/settings/llm')).json().model).toBe('new-model');
    await restarted.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload: {} });
    expect(new Headers(provider.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer new-private-key');
    expect(JSON.parse(readFileSync(config.modelSettingsPath, 'utf8')).apiKey).toBe('new-private-key');
  });

  it('测试和读取模型列表使用草稿配置，但不保存或切换当前模型', async () => {
    const config = paths();
    const provider = mockProvider();
    const rt = await boot(config, provider);
    const payload = { baseUrl: 'https://draft.example/v1', apiKey: 'draft-key', model: 'draft-model' };
    const models = await rt.app.inject({ method: 'POST', url: '/api/settings/llm/models', payload });
    expect(models.statusCode).toBe(200);
    expect(models.json().models).toEqual(['model-a', 'model-b']);
    const test = await rt.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload });
    expect(test.json().ok).toBe(true);
    expect(JSON.parse(String(provider.mock.calls.at(-1)?.[1]?.body)).messages).toEqual([{ role: 'user', content: '请只回复 OK' }]);
    expect(provider.mock.calls.at(-1)?.[1]?.redirect).toBe('error');
    expect(rt.agentRuntime.getRuntimeInfo().model).toBe('original-model');
    expect(existsSync(config.modelSettingsPath)).toBe(false);
  });

  it('同一接口可留空密钥保留；更换接口不能把旧密钥转发到新地址', async () => {
    const provider = mockProvider();
    const rt = await boot(paths(), provider);
    const changed = await rt.app.inject({ method: 'POST', url: '/api/settings/llm/models', payload: { baseUrl: 'https://different.example/v1', apiKey: '' } });
    expect(changed.statusCode).toBe(400);
    expect(changed.body).not.toContain('original-private-key');
    expect(provider).not.toHaveBeenCalled();
    const saved = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { model: 'same-provider-new-model', apiKey: '' } });
    expect(saved.statusCode).toBe(200);
    await rt.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload: {} });
    expect(new Headers(provider.mock.calls.at(-1)?.[1]?.headers).get('Authorization')).toBe('Bearer original-private-key');
  });

  it('禁用并明确清空后重启仍不回退使用 .env 的旧密钥；本地服务允许免密', async () => {
    const config = paths();
    let rt = await boot(config);
    const disabled = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { enabled: false, clearApiKey: true } });
    expect(disabled.statusCode).toBe(200);
    expect(disabled.json()).toMatchObject({ enabled: false, apiKeyConfigured: false });
    expect(rt.agentRuntime.isLlmReady()).toBe(false);
    await rt.app.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    rt = await boot(config);
    expect((await rt.app.inject('/api/settings/llm')).json()).toMatchObject({ enabled: false, apiKeyConfigured: false });
    const local = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { enabled: true, baseUrl: 'http://127.0.0.1:11434/v1', clearApiKey: true, model: 'local-model' } });
    expect(local.statusCode).toBe(200);
    expect(rt.agentRuntime.isLlmReady()).toBe(true);
    expect((await rt.app.inject('/api/settings')).json().providers.llm.ready).toBe(true);
  });

  it('切换配置时，正在执行的调用不会混用新旧接口和密钥', async () => {
    let releaseFirst!: () => void;
    const waiting = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const provider = vi.fn<typeof fetch>(async () => {
      if (provider.mock.calls.length === 1) await waiting;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
    });
    const rt = await boot(paths(), provider);
    const running = rt.agentRuntime.testLlmConnection();
    const changed = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { baseUrl: 'https://new.example/v1', apiKey: 'new-private-key', model: 'new-model' } });
    expect(changed.statusCode).toBe(200);
    await rt.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload: {} });
    releaseFirst();
    expect((await running).model).toBe('original-model');
    expect(provider.mock.calls[0]?.[0]).toBe('https://original.example/v1/chat/completions');
    expect(new Headers(provider.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe('Bearer original-private-key');
    expect(provider.mock.calls[1]?.[0]).toBe('https://new.example/v1/chat/completions');
    expect(new Headers(provider.mock.calls[1]?.[1]?.headers).get('Authorization')).toBe('Bearer new-private-key');
  });

  it('拒绝非 HTTP 地址、URL 内凭据和查询参数；拒绝非法模型设置', async () => {
    const rt = await boot();
    for (const baseUrl of ['file:///etc/passwd', 'ftp://remote.example', 'https://user:secret@remote.example/v1', 'https://remote.example/v1?api_key=secret', 'https://remote.example/v1#secret']) {
      const result = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { baseUrl, apiKey: 'new-key' } });
      expect(result.statusCode).toBe(400);
      expect(result.body).not.toContain('new-key');
    }
    expect((await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { model: 'bad\nmodel' } })).statusCode).toBe(400);
  });

  it('保存失败不替换当前运行配置；损坏配置不会悄悄恢复使用旧凭据', async () => {
    const config = paths();
    const rt = await boot(config);
    mkdirSync(config.modelSettingsPath);
    const failed = await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { model: 'not-saved' } });
    expect(failed.statusCode).toBe(500);
    expect(rt.agentRuntime.getRuntimeInfo().model).toBe('original-model');
    rmdirSync(config.modelSettingsPath);
    await rt.app.close();
    runtimes.splice(runtimes.indexOf(rt), 1);
    writeFileSync(config.modelSettingsPath, '{not-valid-json');
    const recovered = await boot(config);
    const summary = (await recovered.app.inject('/api/settings/llm')).json();
    expect(summary).toMatchObject({ enabled: false, apiKeyConfigured: false, loadError: true });
    expect(recovered.agentRuntime.isLlmReady()).toBe(false);
  });

  it('管理员保护开启时拒绝普通请求，允许可信代理标识的管理员', async () => {
    const rt = await createApp({ ...paths(), modelSettingsAdminRequired: true }, { enableLogger: false });
    runtimes.push(rt);
    expect((await rt.app.inject('/api/settings/llm')).statusCode).toBe(403);
    expect((await rt.app.inject({ method: 'PUT', url: '/api/settings/llm', payload: { model: 'changed' } })).statusCode).toBe(403);
    expect((await rt.app.inject({ method: 'GET', url: '/api/settings/llm', headers: { 'x-settings-admin': 'admin' } })).statusCode).toBe(200);
  });

  it('生产环境默认开启强制认证与模型设置管理员保护', async () => {
    vi.stubEnv('MODEL_SETTINGS_ADMIN_REQUIRED', '');
    try {
      const secret = 'prod-model-settings-test-secret-2026';
      const rt = await createApp(
        { ...paths(), appEnv: 'production', sessionSecret: secret },
        { enableLogger: false }
      );
      runtimes.push(rt);
      // M1.5.1：生产环境未登录先由认证门禁返回 401
      expect((await rt.app.inject('/api/settings/llm')).statusCode).toBe(401);
      // 普通员工登录后访问模型设置仍被 RBAC 严格返回 403
      const empToken = signSessionToken(
        {
          authType: 'dingtalk',
          employeeId: 'EMP-NORMAL-1',
          dingtalkUserId: 'dt-normal-1',
          isAdmin: false,
          exp: Math.floor(Date.now() / 1000) + 600,
        },
        deriveSessionSecret([secret])
      );
      expect(
        (
          await rt.app.inject({
            url: '/api/settings/llm',
            headers: { cookie: `ai_reimb_session=${empToken}` },
          })
        ).statusCode
      ).toBe(403);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('上游错误不泄露密钥，HTTP 200 的无效模型响应不冒充连通成功', async () => {
    const provider = vi.fn<typeof fetch>(async () => new Response('bad response original-private-key'));
    const rt = await boot(paths(), provider);
    const result = await rt.app.inject({ method: 'POST', url: '/api/settings/llm/test', payload: {} });
    expect(result.json().ok).toBe(false);
    expect(result.body).not.toContain('original-private-key');
    const models = await rt.app.inject({ method: 'POST', url: '/api/settings/llm/models', payload: {} });
    expect(models.statusCode).toBe(502);
    expect(models.body).not.toContain('original-private-key');
  });
});
