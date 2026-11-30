import { ImapFlow, type MessageStructureObject } from 'imapflow';
import {
  resolveWhitelistImapHosts,
  type MailboxProviderId,
} from '@ai-reimbursement/shared';

export interface MailAttachment {
  originalName: string;
  mimeType: string;
  buffer: Buffer;
}
export interface MailInvoiceMessage {
  uid: number;
  uidValidity: string;
  subject: string;
  from: string;
  receivedAt: string | null;
  attachments: MailAttachment[];
  skipped?: number;
  hasMore?: boolean;
}
export interface MailConnection {
  email: string;
  provider?: MailboxProviderId | null;
  authorizationCode: string;
  uidValidity?: string | null;
  lastUid?: number;
  signal?: AbortSignal;
}
export interface MailboxConnector {
  verify(connection: MailConnection): Promise<void>;
  scan(connection: MailConnection): AsyncIterable<MailInvoiceMessage>;
}

// 覆盖常见电子发票、网约车、航旅、酒店、税局及压缩包邮件关键词
const INVOICE_WORDS =
  /发票|数电|电子票|电子普通|增值税|普票|专票|行程单|客票|火车票|机票|开票|报销|打车|滴滴|高德|曹操|携程|同程|美团|航旅|invoice|receipt|fapiao/i;
const ATTACHMENT_EXTENSIONS = /\.(pdf|jpe?g|png|ofd|xml|zip)$/i;
const ATTACHMENT_MIMES =
  /^(application\/pdf|image\/(jpeg|jpg|png)|application\/(zip|x-zip-compressed|octet-stream|ofd|xml)|text\/xml)$/i;

function extractAttachmentFileName(node: MessageStructureObject): string {
  return (
    node.dispositionParameters?.filename ||
    node.parameters?.name ||
    ''
  ).trim();
}

function attachmentNodes(node: MessageStructureObject | undefined): MessageStructureObject[] {
  if (!node) return [];
  if (node.childNodes?.length) return node.childNodes.flatMap(attachmentNodes);
  const name = extractAttachmentFileName(node);
  if (name && ATTACHMENT_EXTENSIONS.test(name)) return [node];
  // 兼容部分邮件网关仅标了 disposition=attachment 且 MIME 为 pdf/zip 但文件名未带扩展名的情况
  if (
    node.disposition?.toLowerCase() === 'attachment' &&
    node.type &&
    ATTACHMENT_MIMES.test(node.type) &&
    !/^(text\/plain|text\/html)$/i.test(node.type)
  ) {
    return [node];
  }
  return [];
}

/**
 * 固定官方白名单 IMAP SSL 连接器（QQ/Foxmail、网易 163/126/yeah、钉钉邮箱、阿里企业邮、腾讯企业邮、网易企业邮）：
 * - 严格按服务商白名单解析固定主机（禁止任意自定义主机，防 SSRF）；
 * - 强制 TLSv1.2+ 993 证书校验、EXAMINE 只读不改已读状态、内置 RFC 2971 clientInfo 兼容网易安全校验；
 * - 绝不提供 SMTP 发信或正文外链抓取。
 */
export class ImapMailboxConnector implements MailboxConnector {
  constructor(private readonly maxFileBytes: number) {}

  private resolveHostsOrThrow(connection: MailConnection): string[] {
    const resolved = resolveWhitelistImapHosts(connection.email, connection.provider);
    if (!resolved || resolved.hosts.length === 0) {
      throw new Error('Unsupported mailbox provider or domain');
    }
    return resolved.hosts;
  }

  private createClient(
    host: string,
    connection: MailConnection
  ): { client: ImapFlow; dispose: () => void } {
    const client = new ImapFlow({
      host,
      port: 993,
      secure: true,
      auth: { user: connection.email, pass: connection.authorizationCode },
      logger: false,
      disableAutoIdle: true,
      connectionTimeout: 15000,
      greetingTimeout: 15000,
      socketTimeout: 30000,
      tls: { rejectUnauthorized: true, minVersion: 'TLSv1.2' },
      // 网易 163/126/yeah 邮箱强制要求登录前发送符合 RFC 2971 的客户端 ID 信息
      clientInfo: {
        name: 'AIReimbursementInvoicePool',
        version: '1.1.0',
        vendor: 'GroupFinanceAssistant',
        'support-url': 'https://localhost',
      },
    });
    // Provider errors are translated by the service; never log authentication or protocol data.
    client.on('error', () => {});
    const abort = () => client.close();
    const timer = setTimeout(abort, 180000);
    timer.unref();
    connection.signal?.addEventListener('abort', abort, { once: true });
    return {
      client,
      dispose: () => {
        clearTimeout(timer);
        connection.signal?.removeEventListener('abort', abort);
        client.close();
      },
    };
  }

  private async connectWithFallback(
    connection: MailConnection
  ): Promise<{ client: ImapFlow; dispose: () => void }> {
    const hosts = this.resolveHostsOrThrow(connection);
    let lastError: unknown;
    for (const host of hosts) {
      const handle = this.createClient(host, connection);
      try {
        await handle.client.connect();
        return handle;
      } catch (err) {
        handle.dispose();
        lastError = err;
      }
    }
    throw lastError ?? new Error('IMAP connect failed');
  }

  async verify(connection: MailConnection): Promise<void> {
    const { client, dispose } = await this.connectWithFallback(connection);
    try {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      lock.release();
    } finally {
      dispose();
    }
  }

  async *scan(connection: MailConnection): AsyncGenerator<MailInvoiceMessage> {
    const { client, dispose } = await this.connectWithFallback(connection);
    try {
      connection.signal?.throwIfAborted();
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        if (!client.mailbox) throw new Error('Mailbox not open');
        const validity = String(client.mailbox.uidValidity);
        const lastUid = connection.uidValidity === validity ? connection.lastUid || 0 : 0;
        const since = new Date(Date.now() - 90 * 86400000);
        const search = await client.search({ since, uid: `${lastUid + 1}:*` }, { uid: true });
        const uids = (Array.isArray(search) ? search : [])
          .filter((uid) => uid > lastUid)
          .sort((a, b) => a - b);
        const page = uids.slice(0, 100);
        for (const uid of page) {
          connection.signal?.throwIfAborted();
          const message = await client.fetchOne(
            String(uid),
            { envelope: true, bodyStructure: true, internalDate: true },
            { uid: true }
          );
          const result: MailInvoiceMessage = {
            uid,
            uidValidity: validity,
            subject:
              message && message.envelope?.subject
                ? message.envelope.subject.slice(0, 300)
                : '',
            from:
              message && message.envelope?.from?.[0]?.address
                ? message.envelope.from[0].address.slice(0, 254)
                : '',
            receivedAt:
              message && message.internalDate
                ? new Date(message.internalDate).toISOString()
                : null,
            attachments: [],
            skipped: 0,
            hasMore: uids.length > 100,
          };
          if (!message) {
            yield result;
            continue;
          }
          const nodes = attachmentNodes(message.bodyStructure);
          const candidates = nodes.filter(
            (node) =>
              INVOICE_WORDS.test(result.subject) ||
              INVOICE_WORDS.test(extractAttachmentFileName(node)) ||
              /^(invoice|fapiao|dzfp|fp|billing|receipt)/i.test(result.from)
          );
          let totalBytes = 0;
          for (const node of candidates) {
            const rawName = extractAttachmentFileName(node);
            const fallbackExt =
              node.type?.toLowerCase().includes('zip')
                ? '.zip'
                : node.type?.toLowerCase().includes('pdf')
                  ? '.pdf'
                  : '';
            const name = rawName || `发票附件${fallbackExt}`;
            if (
              !node.part ||
              result.attachments.length >= 10 ||
              (node.size || 0) > this.maxFileBytes * 1.5 + 8192 ||
              totalBytes > 40 * 1024 * 1024
            ) {
              result.skipped! += 1;
              continue;
            }
            const download = await client.download(String(uid), node.part, {
              uid: true,
              maxBytes: this.maxFileBytes + 1,
            });
            if (!download.content) throw new Error('Attachment disappeared');
            const chunks: Buffer[] = [];
            let size = 0;
            for await (const chunk of download.content) {
              const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              size += buf.length;
              if (size > this.maxFileBytes) {
                download.content.destroy();
                break;
              }
              chunks.push(buf);
            }
            if (size > this.maxFileBytes || totalBytes + size > 40 * 1024 * 1024) {
              result.skipped! += 1;
              continue;
            }
            totalBytes += size;
            result.attachments.push({
              originalName: download.meta?.filename || name,
              mimeType: download.meta?.contentType || node.type || 'application/octet-stream',
              buffer: Buffer.concat(chunks),
            });
          }
          yield result;
        }
      } finally {
        lock.release();
      }
    } finally {
      dispose();
    }
  }
}

/** 保持向后兼容的别名导出 */
export { ImapMailboxConnector as QqMailboxConnector };
