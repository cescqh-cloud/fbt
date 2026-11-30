import type { ReimbursementAgentRuntime } from '@ai-reimbursement/agent-core';
import type { SqliteReimbursementRepository } from '@ai-reimbursement/database';
import type { ReimbursementService } from '@ai-reimbursement/reimbursement-core';
import {
  AppError,
  DEFAULT_TENANT_ID,
  type ActorContext,
  type EmployeeProfile,
  type Environment,
} from '@ai-reimbursement/shared';

export interface DingTalkConfig {
  appId: string;
  agentId: string;
  corpId: string;
  clientId: string;
  clientSecret: string;
  streamEnabled: boolean;
  publicWebBaseUrl: string;
}

export interface DingTalkUserInfo {
  userid: string;
  name: string;
  mobile: string | null;
  jobNumber: string | null;
  avatar: string | null;
  deptIdList: number[];
}

export interface DingTalkMatchResult {
  matched: boolean;
  employee: EmployeeProfile | null;
  matchedBy: 'mobile' | 'dingtalk_binding' | 'dingtalk_userid' | 'unique_name' | 'none';
  dingtalkUser: DingTalkUserInfo;
  needsPhoneBind: boolean;
}

export class DingTalkClient {
  private readonly fetchImpl: typeof fetch;
  private cachedOAuthToken: { token: string; expiresAtMs: number } | null = null;
  private cachedLegacyToken: { token: string; expiresAtMs: number } | null = null;

  constructor(
    private readonly config: DingTalkConfig,
    fetchImpl?: typeof fetch
  ) {
    this.fetchImpl = fetchImpl ?? globalThis.fetch;
  }

  get isConfigured(): boolean {
    return Boolean(this.config.clientId && this.config.clientSecret);
  }

  get corpId(): string {
    return this.config.corpId;
  }

  get clientId(): string {
    return this.config.clientId;
  }

  private assertConfigured(): void {
    if (!this.isConfigured) {
      throw new AppError('NOT_CONFIGURED', '服务端尚未配置钉钉 Client ID / Client Secret');
    }
  }

  async getOAuthAccessToken(): Promise<string> {
    this.assertConfigured();
    const now = Date.now();
    if (this.cachedOAuthToken && this.cachedOAuthToken.expiresAtMs > now + 120_000) {
      return this.cachedOAuthToken.token;
    }
    const res = await this.fetchImpl('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        appKey: this.config.clientId,
        appSecret: this.config.clientSecret,
      }),
    });
    const body = (await res.json()) as {
      accessToken?: string;
      expireIn?: number;
      code?: string;
      message?: string;
    };
    if (!res.ok || !body.accessToken) {
      throw new AppError(
        'RETRYABLE_READ_ERROR',
        `获取钉钉 OAuth Token 失败: ${body.message || body.code || res.status}`
      );
    }
    this.cachedOAuthToken = {
      token: body.accessToken,
      expiresAtMs: now + (body.expireIn ?? 7200) * 1000,
    };
    return body.accessToken;
  }

  async getLegacyAccessToken(): Promise<string> {
    this.assertConfigured();
    const now = Date.now();
    if (this.cachedLegacyToken && this.cachedLegacyToken.expiresAtMs > now + 120_000) {
      return this.cachedLegacyToken.token;
    }
    const url = `https://oapi.dingtalk.com/gettoken?appkey=${encodeURIComponent(
      this.config.clientId
    )}&appsecret=${encodeURIComponent(this.config.clientSecret)}`;
    const res = await this.fetchImpl(url, { method: 'GET' });
    const body = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      access_token?: string;
      expires_in?: number;
    };
    if (!res.ok || body.errcode !== 0 || !body.access_token) {
      throw new AppError(
        'RETRYABLE_READ_ERROR',
        `获取钉钉接口凭证失败: ${body.errmsg || body.errcode || res.status}`
      );
    }
    this.cachedLegacyToken = {
      token: body.access_token,
      expiresAtMs: now + (body.expires_in ?? 7200) * 1000,
    };
    return body.access_token;
  }

  /**
   * 钉钉 H5 / 微应用免登授权码换取 userid
   */
  async getUserIdByAuthCode(code: string): Promise<{ userid: string; name?: string }> {
    const token = await this.getLegacyAccessToken();
    const res = await this.fetchImpl(
      `https://oapi.dingtalk.com/topapi/v2/user/getuserinfo?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ code }),
      }
    );
    const body = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      result?: { userid?: string; name?: string };
    };
    if (!res.ok || body.errcode !== 0 || !body.result?.userid) {
      throw new AppError(
        'AUTH_ERROR',
        `钉钉免登校验失败：${body.errmsg || '授权码无效或已过期'}`
      );
    }
    return {
      userid: String(body.result.userid),
      name: body.result.name ? String(body.result.name) : undefined,
    };
  }

  /**
   * 根据钉钉 userid 查询员工详情（含姓名、手机号、工号、部门）
   */
  async getUserDetail(userid: string): Promise<DingTalkUserInfo> {
    const token = await this.getLegacyAccessToken();
    const res = await this.fetchImpl(
      `https://oapi.dingtalk.com/topapi/v2/user/get?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userid, language: 'zh_CN' }),
      }
    );
    const body = (await res.json()) as {
      errcode?: number;
      errmsg?: string;
      result?: {
        userid?: string;
        name?: string;
        mobile?: string;
        job_number?: string;
        avatar?: string;
        dept_id_list?: number[];
      };
    };
    if (!res.ok || body.errcode !== 0 || !body.result) {
      throw new AppError(
        'RETRYABLE_READ_ERROR',
        `查询钉钉成员信息失败: ${body.errmsg || body.errcode || res.status}`
      );
    }
    const r = body.result;
    return {
      userid: String(r.userid || userid),
      name: String(r.name || ''),
      mobile: r.mobile?.trim() || null,
      jobNumber: r.job_number?.trim() || null,
      avatar: r.avatar?.trim() || null,
      deptIdList: Array.isArray(r.dept_id_list) ? r.dept_id_list : [],
    };
  }

  /**
   * 按手机号反查钉钉 userid（用于安全核验本人手机号绑定）
   */
  async getUserIdByMobile(mobile: string): Promise<string | null> {
    const token = await this.getLegacyAccessToken();
    const res = await this.fetchImpl(
      `https://oapi.dingtalk.com/topapi/v2/user/getbymobile?access_token=${encodeURIComponent(token)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mobile: mobile.trim() }),
      }
    );
    const body = (await res.json()) as {
      errcode?: number;
      result?: { userid?: string };
    };
    if (body.errcode !== 0 || !body.result?.userid) return null;
    return String(body.result.userid);
  }

  /**
   * 通过机器人 downloadCode 下载单聊发来的发票文件 / 图片
   */
  async downloadRobotMessageFile(
    downloadCode: string,
    fallbackFileName = 'invoice.pdf'
  ): Promise<{ buffer: Buffer; mimeType: string; fileName: string }> {
    const token = await this.getOAuthAccessToken();
    const res = await this.fetchImpl(
      'https://api.dingtalk.com/v1.0/robot/messageFiles/download',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify({
          downloadCode,
          robotCode: this.config.clientId,
        }),
      }
    );
    const body = (await res.json()) as {
      downloadUrl?: string;
      code?: string;
      message?: string;
    };
    if (!res.ok || !body.downloadUrl) {
      throw new AppError(
        'RETRYABLE_READ_ERROR',
        `获取钉钉机器人文件下载地址失败: ${body.message || body.code || res.status}`
      );
    }

    const dlRes = await this.fetchImpl(body.downloadUrl, { method: 'GET' });
    if (!dlRes.ok) {
      throw new AppError('RETRYABLE_READ_ERROR', `下载钉钉附件失败 (HTTP ${dlRes.status})`);
    }
    const arrayBuf = await dlRes.arrayBuffer();
    const mimeType =
      dlRes.headers.get('content-type')?.split(';')[0]?.trim() || 'application/octet-stream';
    const fileName = fallbackFileName || (mimeType.includes('pdf') ? 'invoice.pdf' : 'invoice.jpg');
    return {
      buffer: Buffer.from(arrayBuf),
      mimeType,
      fileName,
    };
  }

  async replyViaSessionWebhook(
    sessionWebhook: string,
    title: string,
    markdownText: string
  ): Promise<void> {
    const res = await this.fetchImpl(sessionWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title, text: markdownText },
      }),
    });
    if (!res.ok) {
      throw new AppError('RETRYABLE_READ_ERROR', `钉钉回复消息失败 (HTTP ${res.status})`);
    }
  }

  async sendOToMarkdownMessage(
    userId: string,
    title: string,
    markdownText: string
  ): Promise<void> {
    const token = await this.getOAuthAccessToken();
    const res = await this.fetchImpl(
      'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-acs-dingtalk-access-token': token,
        },
        body: JSON.stringify({
          robotCode: this.config.clientId,
          userIds: [userId],
          msgKey: 'sampleMarkdown',
          msgParam: JSON.stringify({ title, text: markdownText }),
        }),
      }
    );
    if (!res.ok) {
      throw new AppError('RETRYABLE_READ_ERROR', `钉钉单聊推送失败 (HTTP ${res.status})`);
    }
  }

  async openStreamConnection(): Promise<{ endpoint: string; ticket: string }> {
    this.assertConfigured();
    const res = await this.fetchImpl(
      'https://api.dingtalk.com/v1.0/gateway/connections/open',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          clientId: this.config.clientId,
          clientSecret: this.config.clientSecret,
          subscriptions: [
            { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
            { type: 'EVENT', topic: '*' },
          ],
          ua: 'ai-reimbursement-stream/1.0',
        }),
      }
    );
    const body = (await res.json()) as {
      endpoint?: string;
      ticket?: string;
      code?: string;
      message?: string;
    };
    if (!res.ok || !body.endpoint || !body.ticket) {
      throw new AppError(
        'RETRYABLE_READ_ERROR',
        `建立钉钉 Stream 连接失败: ${body.message || body.code || res.status}`
      );
    }
    return { endpoint: body.endpoint, ticket: body.ticket };
  }
}

/**
 * 钉钉身份 ↔ 分贝通员工智能匹配器：
 * 优先级：1. 手机号精准匹配（调用分贝通实时核验） -> 2. 已绑定的 dingtalk_user_id -> 3. 钉钉 userid === 分贝通 third_id -> 4. 姓名唯一匹配 -> 5. 提示一次性手机号绑定
 */
export async function resolveEmployeeForDingTalkUser(params: {
  environment: Environment;
  repo: SqliteReimbursementRepository;
  service: ReimbursementService;
  dingtalkUser: DingTalkUserInfo;
}): Promise<DingTalkMatchResult> {
  const { environment, repo, service, dingtalkUser } = params;
  const bootstrapActor: ActorContext = {
    tenantId: DEFAULT_TENANT_ID,
    employeeId: dingtalkUser.userid,
    organizationId: 'ORG-BOOT',
    legalEntityId: 'LE-BOOT',
    environment,
  };

  // 1. 手机号优先匹配（若钉钉返回了明文手机号）
  if (dingtalkUser.mobile) {
    try {
      const looked = await service.lookupAndSyncEmployee(bootstrapActor, {
        phone: dingtalkUser.mobile,
      });
      if (looked.lookup.found && looked.syncedEmployeeId) {
        repo.bindEmployeeDingTalkUserId(
          environment,
          DEFAULT_TENANT_ID,
          looked.syncedEmployeeId,
          dingtalkUser.userid
        );
        const emp = repo.getEmployee(environment, DEFAULT_TENANT_ID, looked.syncedEmployeeId);
        if (emp) {
          return {
            matched: true,
            employee: emp,
            matchedBy: 'mobile',
            dingtalkUser,
            needsPhoneBind: false,
          };
        }
      }
    } catch {
      // 降级尝试本地绑定与 userid 匹配
    }
  }

  // 2. 已持久化的 dingtalk_user_id 绑定
  const bound = repo.getEmployeeByDingTalkUserId(
    environment,
    DEFAULT_TENANT_ID,
    dingtalkUser.userid
  );
  if (bound) {
    return {
      matched: true,
      employee: bound,
      matchedBy: 'dingtalk_binding',
      dingtalkUser,
      needsPhoneBind: false,
    };
  }

  // 3. 钉钉 userid === 分贝通 employee_id / third_id（优先查本地，未命中实时查分贝通）
  const direct = repo.getEmployee(environment, DEFAULT_TENANT_ID, dingtalkUser.userid);
  if (direct) {
    repo.bindEmployeeDingTalkUserId(
      environment,
      DEFAULT_TENANT_ID,
      direct.employeeId,
      dingtalkUser.userid
    );
    return {
      matched: true,
      employee: direct,
      matchedBy: 'dingtalk_userid',
      dingtalkUser,
      needsPhoneBind: false,
    };
  }

  if (environment !== 'mock') {
    try {
      const byUid = await service.lookupAndSyncEmployee(bootstrapActor, {
        employeeId: dingtalkUser.userid,
      });
      if (byUid.lookup.found && byUid.syncedEmployeeId) {
        repo.bindEmployeeDingTalkUserId(
          environment,
          DEFAULT_TENANT_ID,
          byUid.syncedEmployeeId,
          dingtalkUser.userid
        );
        const emp = repo.getEmployee(environment, DEFAULT_TENANT_ID, byUid.syncedEmployeeId);
        if (emp) {
          return {
            matched: true,
            employee: emp,
            matchedBy: 'dingtalk_userid',
            dingtalkUser,
            needsPhoneBind: false,
          };
        }
      }
    } catch {
      // ignore and fall back
    }
  }

  // 4. 姓名唯一匹配（仅在本地恰好只有 1 位同名员工时采用，防止同名串人）
  if (dingtalkUser.name) {
    const all = repo.listEmployees(environment, DEFAULT_TENANT_ID);
    const sameName = all.filter((e) => e.name.trim() === dingtalkUser.name.trim());
    if (sameName.length === 1) {
      const emp = sameName[0]!;
      repo.bindEmployeeDingTalkUserId(
        environment,
        DEFAULT_TENANT_ID,
        emp.employeeId,
        dingtalkUser.userid
      );
      return {
        matched: true,
        employee: emp,
        matchedBy: 'unique_name',
        dingtalkUser,
        needsPhoneBind: false,
      };
    }
  }

  return {
    matched: false,
    employee: null,
    matchedBy: 'none',
    dingtalkUser,
    needsPhoneBind: true,
  };
}

interface StreamFrame {
  specVersion?: string;
  type?: string;
  headers?: {
    topic?: string;
    messageId?: string;
    contentType?: string;
  };
  data?: string;
}

interface BotCallbackPayload {
  msgId?: string;
  msgtype?: string;
  senderStaffId?: string;
  senderNick?: string;
  sessionWebhook?: string;
  text?: { content?: string };
  content?: {
    downloadCode?: string;
    fileName?: string;
    richText?: Array<{
      text?: string;
      downloadCode?: string;
      type?: string;
    }>;
  };
}

/**
 * 钉钉企业内部机器人 Stream 长连接客户端（免公网回调域名、免 HTTPS 证书）
 */
export class DingTalkStreamBot {
  private ws: WebSocket | null = null;
  private stopped = false;
  private reconnectDelayMs = 3000;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly processedMsgIds = new Set<string>();

  constructor(
    private readonly client: DingTalkClient,
    private readonly config: DingTalkConfig,
    private readonly environment: Environment,
    private readonly repo: SqliteReimbursementRepository,
    private readonly service: ReimbursementService,
    private readonly getAgentRuntime: () => ReimbursementAgentRuntime,
    private readonly logger: { info: (msg: string) => void; warn: (msg: string) => void; error: (msg: string) => void }
  ) {}

  start(): void {
    if (!this.client.isConfigured || !this.config.streamEnabled) return;
    this.stopped = false;
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped) return;
    const wait = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      void this.connect();
    }, wait);
  }

  private async connect(): Promise<void> {
    if (this.stopped) return;
    try {
      const { endpoint, ticket } = await this.client.openStreamConnection();
      const sep = endpoint.includes('?') ? '&' : '?';
      const wsUrl = `${endpoint}${sep}ticket=${encodeURIComponent(ticket)}`;
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.addEventListener('open', () => {
        this.reconnectDelayMs = 3000;
        this.logger.info('[dingtalk-stream] 已建立钉钉机器人 Stream 长连接');
      });

      ws.addEventListener('message', (event) => {
        const raw = typeof event.data === 'string' ? event.data : String(event.data);
        this.handleRawFrame(ws, raw);
      });

      ws.addEventListener('close', () => {
        this.ws = null;
        if (!this.stopped) {
          this.logger.warn('[dingtalk-stream] 连接已断开，准备自动重连…');
          this.scheduleReconnect();
        }
      });

      ws.addEventListener('error', () => {
        this.logger.warn('[dingtalk-stream] WebSocket 通道异常');
      });
    } catch (err) {
      this.logger.error(
        `[dingtalk-stream] 建连失败，${this.reconnectDelayMs / 1000}s 后重试: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
      this.scheduleReconnect();
    }
  }

  private sendAck(ws: WebSocket, messageId: string | undefined, data = '{}'): void {
    if (!messageId || ws.readyState !== WebSocket.OPEN) return;
    ws.send(
      JSON.stringify({
        code: 200,
        headers: {
          contentType: 'application/json',
          messageId,
        },
        message: 'OK',
        data,
      })
    );
  }

  private handleRawFrame(ws: WebSocket, raw: string): void {
    let frame: StreamFrame;
    try {
      frame = JSON.parse(raw) as StreamFrame;
    } catch {
      return;
    }

    const msgId = frame.headers?.messageId;
    const topic = frame.headers?.topic;

    if (frame.type === 'SYSTEM') {
      if (topic === 'ping') {
        this.sendAck(ws, msgId, frame.data || '{}');
      } else if (topic === 'disconnect') {
        this.sendAck(ws, msgId, '{}');
        ws.close();
      }
      return;
    }

    if (frame.type === 'CALLBACK' && topic === '/v1.0/im/bot/messages/get') {
      // 立即 ACK，避免钉钉 3 秒重投
      this.sendAck(ws, msgId, JSON.stringify({ response: null }));
      if (!frame.data) return;
      try {
        const payload = JSON.parse(frame.data) as BotCallbackPayload;
        void this.handleBotMessage(payload);
      } catch {
        // ignore malformed payload
      }
    }
  }

  private buildWorkbenchUrl(taskId?: string): string {
    const base = (this.config.publicWebBaseUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    const qs = new URLSearchParams();
    if (this.config.corpId) qs.set('corpid', this.config.corpId);
    if (taskId) qs.set('taskId', taskId);
    return `${base}/?${qs.toString()}`;
  }

  private async reply(payload: BotCallbackPayload, title: string, md: string): Promise<void> {
    if (payload.sessionWebhook) {
      await this.client.replyViaSessionWebhook(payload.sessionWebhook, title, md);
    } else if (payload.senderStaffId) {
      await this.client.sendOToMarkdownMessage(payload.senderStaffId, title, md);
    }
  }

  private async handleBotMessage(payload: BotCallbackPayload): Promise<void> {
    const dedupeId = payload.msgId;
    if (dedupeId) {
      if (this.processedMsgIds.has(dedupeId)) return;
      this.processedMsgIds.add(dedupeId);
      if (this.processedMsgIds.size > 500) {
        const first = this.processedMsgIds.values().next().value;
        if (first) this.processedMsgIds.delete(first);
      }
    }

    const staffId = payload.senderStaffId;
    if (!staffId) return;

    try {
      // 1. 解析钉钉发信人并自动匹配分贝通员工身份
      const dtUser = await this.client.getUserDetail(staffId);
      const matched = await resolveEmployeeForDingTalkUser({
        environment: this.environment,
        repo: this.repo,
        service: this.service,
        dingtalkUser: dtUser,
      });

      if (!matched.matched || !matched.employee) {
        const url = this.buildWorkbenchUrl();
        await this.reply(
          payload,
          '请先完成身份绑定',
          `### 请先绑定您的分贝通账号\n\n您好 **${dtUser.name || payload.senderNick || '同事'}**，暂未自动匹配到您的分贝通员工信息。\n\n请点击下方链接进入工作台输入一次手机号完成绑定，以后即可直接发发票自动报销：\n\n[👉 点此进入报销工作台完成绑定](${url})`
        );
        return;
      }

      const emp = matched.employee;
      const actor: ActorContext = {
        tenantId: emp.tenantId,
        employeeId: emp.employeeId,
        organizationId: emp.organizationId,
        legalEntityId: emp.legalEntityId,
        environment: this.environment,
      };

      // 2. 提取单聊发来的发票文件或图片 downloadCode
      const downloadItems: Array<{ code: string; name: string }> = [];
      if (payload.msgtype === 'file' && payload.content?.downloadCode) {
        downloadItems.push({
          code: payload.content.downloadCode,
          name: payload.content.fileName || 'invoice.pdf',
        });
      } else if (payload.msgtype === 'picture' && payload.content?.downloadCode) {
        downloadItems.push({
          code: payload.content.downloadCode,
          name: 'invoice.jpg',
        });
      } else if (payload.msgtype === 'richText' && Array.isArray(payload.content?.richText)) {
        for (const seg of payload.content.richText) {
          if (seg.downloadCode) {
            downloadItems.push({ code: seg.downloadCode, name: 'invoice.jpg' });
          }
        }
      }

      if (downloadItems.length > 0) {
        await this.handleInvoiceAttachments(payload, actor, emp, downloadItems);
        return;
      }

      // 3. 纯文本对话：接入 M2 报账智能体（集团《凭证规范明细》知识库）
      const text = (payload.text?.content ?? '').trim();
      if (!text || /^(帮助|help|菜单|你好|hi|hello)$/i.test(text)) {
        const url = this.buildWorkbenchUrl();
        await this.reply(
          payload,
          'AI 智能报销助手使用说明',
          `### 您好，${emp.name} 👋\n\n您可以直接在这里：\n- **发送电子发票（PDF / 照片）**：自动识别票面、提醒需补传的材料并预填分贝通必填项\n- **直接发文字提问**：查询集团《凭证规范明细》（例如：「网约车发票要附什么材料？」「住宿费有什么要求？」）\n\n[👉 直接打开 AI 报销工作台](${url})`
        );
        return;
      }

      const tasks = this.service.listTasks(actor);
      const latestEditable = tasks.find(
        (t) => !['QUEUED', 'EXECUTING', 'SUBMITTED', 'CANCELLED'].includes(t.status)
      );
      const activeTask = latestEditable ?? this.service.createTask(actor, '').task;
      const chatRes = await this.getAgentRuntime().runTurn(actor, activeTask.id, text);
      const url = this.buildWorkbenchUrl(activeTask.id);
      await this.reply(
        payload,
        'AI 报销助手回复',
        `${chatRes.reply}\n\n---\n[👉 进入工作台查看/操作当前报销单](${url})`
      );
    } catch (err) {
      this.logger.error(
        `[dingtalk-stream] 处理机器人消息失败: ${err instanceof Error ? err.message : String(err)}`
      );
      try {
        await this.reply(
          payload,
          '处理遇到异常',
          `抱歉，刚才处理您的消息时遇到了一点问题：${
            err instanceof Error ? err.message : '服务繁忙'
          }\n\n您也可以直接打开工作台操作：[👉 打开报销工作台](${this.buildWorkbenchUrl()})`
        );
      } catch {
        // ignore reply failure
      }
    }
  }

  private async handleInvoiceAttachments(
    payload: BotCallbackPayload,
    actor: ActorContext,
    emp: EmployeeProfile,
    items: Array<{ code: string; name: string }>
  ): Promise<void> {
    const created = this.service.createTask(actor, '');
    const taskId = created.task.id;

    for (const item of items) {
      const downloaded = await this.client.downloadRobotMessageFile(item.code, item.name);
      this.service.uploadFile(actor, taskId, {
        originalName: downloaded.fileName,
        mimeType: downloaded.mimeType,
        buffer: downloaded.buffer,
      });
    }

    const recognized = await this.service.recognizeTask(actor, taskId);
    const inv = recognized.invoices[0];
    const primaryItem = recognized.draft.items[0];
    const catId = primaryItem?.categoryId;
    const catName =
      (catId
        ? this.repo.getCategory(this.environment, catId)?.name
        : null) ?? '待确认类别';

    let walletTip = '';
    let attributionLines = '';
    if (catId) {
      try {
        const tpl = await this.service.getFenbeitongExpenseTemplate(actor, {
          categoryId: catId,
          taskId,
        });
        const matchedCount = tpl.walletMatches.filter((w) => w.matched).length;
        walletTip =
          matchedCount > 0
            ? '✅ **分贝通票夹**：已自动匹配到您的发票'
            : '⚠️ **分贝通票夹**：暂未检测到（建议先导入分贝通发票夹）';
        if (tpl.template.customAttributions.length > 0) {
          const picked = tpl.template.customAttributions
            .map((a) => `${a.archiveName}：${a.recommendedProjectName || '待选'}`)
            .join('；');
          attributionLines = `- **预填费用归属**：${picked}\n`;
        }
      } catch {
        // ignore template fetch error in bot summary
      }
    }

    const extraMaterials = (recognized.validation.requiredAttachments ?? []).filter(
      (a) => !/电子发票原件/.test(a)
    );
    const materialTip =
      extraMaterials.length > 0
        ? `📎 **提醒需补充材料**：${extraMaterials.join('、')}`
        : '📎 **佐证材料**：暂无强制额外材料';

    const url = this.buildWorkbenchUrl(taskId);
    const title = `发票已识别：${recognized.task.displayTitle || catName}`;
    const md = [
      `### ✅ 发票已识别（${emp.name}）`,
      `- **报销单**：${recognized.task.displayTitle || catName}`,
      `- **金额**：¥ ${inv?.totalAmount ?? recognized.draft.totalAmount ?? '待核对'}`,
      `- **开票日期**：${inv?.invoiceDate ?? '待核对'}`,
      `- **推荐类别**：${catName}`,
      attributionLines.trim(),
      walletTip,
      materialTip,
      '',
      '为保障财务安全，AI 不会未经您确认直接提交分贝通。请点下方链接核对必填项、补传材料并一键推送：',
      `[👉 核对必填项并推送分贝通](${url})`,
    ]
      .filter((line) => line !== '')
      .join('\n\n');

    await this.reply(payload, title, md);
  }
}
