import type { ApprovalStatus, Invoice, TaskStatus } from './types.js';

export type MailboxProviderId =
  | 'qq'
  | 'netease'
  | 'dingtalk'
  | 'aliyun_enterprise'
  | 'qq_exmail'
  | 'netease_enterprise';

export interface MailboxProviderSpec {
  id: MailboxProviderId;
  label: string;
  shortLabel: string;
  domains: string[];
  allowCustomDomain: boolean;
  imapHosts: string[];
  port: 993;
  codeLabel: string;
  codePlaceholder: string;
  emailPlaceholder: string;
  guideUrl: string;
  guideSteps: Array<{ title: string; detail: string }>;
}

export const MAILBOX_PROVIDERS: readonly MailboxProviderSpec[] = [
  {
    id: 'qq',
    label: 'QQ / Foxmail 个人邮箱',
    shortLabel: 'QQ 邮箱',
    domains: ['qq.com', 'foxmail.com'],
    allowCustomDomain: false,
    imapHosts: ['imap.qq.com'],
    port: 993,
    codeLabel: '16 位邮箱授权码（不是 QQ 登录密码）',
    codePlaceholder: '填写 16 位字母授权码',
    emailPlaceholder: '123456@qq.com',
    guideUrl: 'https://help.mail.qq.com/detail/106/985',
    guideSteps: [
      {
        title: '进入 QQ 邮箱安全设置',
        detail: '登录 QQ 邮箱网页版，打开「设置 → 账号与安全 → 安全设置」。',
      },
      {
        title: '开启 IMAP 并生成授权码',
        detail: '在「POP3/IMAP/SMTP」中开启 IMAP 服务，验证后生成新的 16 位授权码（可备注“发票助手”）。',
      },
      {
        title: '填写并测试绑定',
        detail: '在下方输入 QQ/Foxmail 邮箱和授权码，点击「测试连接」通过后即可绑定。',
      },
    ],
  },
  {
    id: 'netease',
    label: '网易个人邮箱（163 / 126 / yeah）',
    shortLabel: '网易邮箱',
    domains: ['163.com', '126.com', 'yeah.net'],
    allowCustomDomain: false,
    imapHosts: ['imap.163.com', 'imap.126.com', 'imap.yeah.net'],
    port: 993,
    codeLabel: '客户端授权密码（不是网页登录密码）',
    codePlaceholder: '填写网易邮箱客户端授权码',
    emailPlaceholder: 'name@163.com',
    guideUrl: 'https://help.mail.163.com/faqDetail.do?code=d7a5dc8471cd0c0e8b4b8f4f8e49998b374173cfe9171305fa1ce630d7f67ac2cda80145a1742516',
    guideSteps: [
      {
        title: '进入网易邮箱 IMAP 设置',
        detail: '登录网页版 163 / 126 / yeah 邮箱，点顶部「设置 → POP3/SMTP/IMAP」。',
      },
      {
        title: '开启 IMAP/SMTP 服务并获取授权码',
        detail: '开启「IMAP/SMTP服务」，完成手机验证后会弹出客户端授权密码（关闭弹窗后不可再查看，请立即复制）。',
      },
      {
        title: '填写并测试绑定',
        detail: '输入完整的 @163.com / @126.com / @yeah.net 邮箱与授权码，先测试连接再绑定。',
      },
    ],
  },
  {
    id: 'dingtalk',
    label: '钉钉邮箱（@dingtalk.com 或公司钉钉企业邮）',
    shortLabel: '钉钉邮箱',
    domains: ['dingtalk.com'],
    allowCustomDomain: true,
    imapHosts: ['imap.em.dingtalk.com', 'imap.qiye.aliyun.com'],
    port: 993,
    codeLabel: '三方客户端安全密码（不是钉钉登录密码）',
    codePlaceholder: '填写钉钉邮箱三方客户端安全密码',
    emailPlaceholder: 'name@dingtalk.com 或企业邮箱地址',
    guideUrl: 'https://help.aliyun.com/zh/mail/',
    guideSteps: [
      {
        title: '打开钉钉邮箱网页版或钉钉内「邮箱」设置',
        detail: '进入钉钉「邮箱」→ 右上角「设置 → 账号安全 / 三方客户端安全密码」。',
      },
      {
        title: '开启并生成「三方客户端安全密码」',
        detail: '确认已开启 IMAP/SMTP 收发权限，开启「三方客户端安全密码」并生成专用密码。',
      },
      {
        title: '填写并测试绑定',
        detail: '输入钉钉邮箱地址和刚生成的安全密码，系统自动通过官方 SSL 993 通道验证连接。',
      },
    ],
  },
  {
    id: 'aliyun_enterprise',
    label: '阿里邮箱 / 阿里企业邮箱',
    shortLabel: '阿里邮箱',
    domains: ['aliyun.com'],
    allowCustomDomain: true,
    imapHosts: ['imap.qiye.aliyun.com', 'imap.aliyun.com', 'imap.em.dingtalk.com'],
    port: 993,
    codeLabel: '三方客户端安全密码',
    codePlaceholder: '填写阿里邮箱客户端安全密码',
    emailPlaceholder: 'name@company.com 或 name@aliyun.com',
    guideUrl: 'https://help.aliyun.com/zh/mail/',
    guideSteps: [
      {
        title: '进入阿里邮箱设置',
        detail: '登录阿里邮箱网页版，进入「设置 → 账户与安全 → 账户安全」。',
      },
      {
        title: '开启三方客户端安全密码',
        detail: '开启「三方客户端安全密码」并生成专用密码，同时确保允许 IMAP 协议访问。',
      },
      {
        title: '填写并测试绑定',
        detail: '在下方填入邮箱和客户端安全密码，先测试连接再保存绑定。',
      },
    ],
  },
  {
    id: 'qq_exmail',
    label: '腾讯企业邮箱',
    shortLabel: '腾讯企业邮',
    domains: [],
    allowCustomDomain: true,
    imapHosts: ['imap.exmail.qq.com'],
    port: 993,
    codeLabel: '客户端专用密码',
    codePlaceholder: '填写腾讯企业邮箱客户端专用密码',
    emailPlaceholder: 'name@company.com',
    guideUrl: 'https://open.work.weixin.qq.com/help2/pc/19886',
    guideSteps: [
      {
        title: '登录腾讯企业邮箱 / 企业微信邮箱设置',
        detail: '在网页版邮箱进入「设置 → 邮箱绑定 / 安全登录 → 客户端专用密码」。',
      },
      {
        title: '开启 IMAP 并生成客户端专用密码',
        detail: '勾选开启 IMAP/SMTP 服务，点击「生成新密码」获取客户端专用密码。',
      },
      {
        title: '填写并测试绑定',
        detail: '选择「腾讯企业邮箱」，填入公司邮箱和客户端专用密码后测试绑定。',
      },
    ],
  },
  {
    id: 'netease_enterprise',
    label: '网易企业邮箱',
    shortLabel: '网易企业邮',
    domains: [],
    allowCustomDomain: true,
    imapHosts: ['imaphz.qiye.163.com', 'imap.qiye.163.com'],
    port: 993,
    codeLabel: '客户端授权密码',
    codePlaceholder: '填写网易企业邮箱客户端授权密码',
    emailPlaceholder: 'name@company.com',
    guideUrl: 'https://qiye.163.com/help/',
    guideSteps: [
      {
        title: '登录网易企业邮箱网页版',
        detail: '点击右上角「设置 → 邮箱设置 → 客户端设置」。',
      },
      {
        title: '开启 IMAP 并生成客户端授权密码',
        detail: '开启 IMAP/SMTP 服务并点击生成客户端授权密码。',
      },
      {
        title: '填写并测试绑定',
        detail: '选择「网易企业邮箱」，填入邮箱与授权密码后测试绑定。',
      },
    ],
  },
] as const;

export function detectMailboxProviderByEmail(email: string): MailboxProviderId | null {
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = clean.slice(at + 1);
  if (domain === 'qq.com' || domain === 'foxmail.com') return 'qq';
  if (domain === '163.com' || domain === '126.com' || domain === 'yeah.net') return 'netease';
  if (domain === 'dingtalk.com') return 'dingtalk';
  if (domain === 'aliyun.com') return 'aliyun_enterprise';
  return null;
}

export function getMailboxProviderSpec(provider: MailboxProviderId): MailboxProviderSpec {
  return (
    MAILBOX_PROVIDERS.find((p) => p.id === provider) ?? MAILBOX_PROVIDERS[0]!
  );
}

/**
 * 依据邮箱地址与服务商解析固定官方白名单 IMAP SSL 主机列表（绝不允许用户自填主机，防 SSRF）。
 */
export function resolveWhitelistImapHosts(
  email: string,
  provider?: MailboxProviderId | null
): { provider: MailboxProviderId; hosts: string[] } | null {
  const clean = email.trim().toLowerCase();
  const at = clean.lastIndexOf('@');
  if (at <= 0) return null;
  const domain = clean.slice(at + 1);
  const auto = detectMailboxProviderByEmail(clean);
  const chosen: MailboxProviderId | null = provider ?? auto;
  if (!chosen) return null;

  if (chosen === 'qq') {
    if (domain !== 'qq.com' && domain !== 'foxmail.com') return null;
    return { provider: 'qq', hosts: ['imap.qq.com'] };
  }
  if (chosen === 'netease') {
    if (domain === '163.com') return { provider: 'netease', hosts: ['imap.163.com'] };
    if (domain === '126.com') return { provider: 'netease', hosts: ['imap.126.com'] };
    if (domain === 'yeah.net') return { provider: 'netease', hosts: ['imap.yeah.net'] };
    return null;
  }
  if (chosen === 'dingtalk') {
    return { provider: 'dingtalk', hosts: ['imap.em.dingtalk.com', 'imap.qiye.aliyun.com'] };
  }
  if (chosen === 'aliyun_enterprise') {
    if (domain === 'aliyun.com') {
      return { provider: 'aliyun_enterprise', hosts: ['imap.aliyun.com', 'imap.qiye.aliyun.com'] };
    }
    return {
      provider: 'aliyun_enterprise',
      hosts: ['imap.qiye.aliyun.com', 'imap.em.dingtalk.com'],
    };
  }
  if (chosen === 'qq_exmail') {
    return { provider: 'qq_exmail', hosts: ['imap.exmail.qq.com'] };
  }
  if (chosen === 'netease_enterprise') {
    return {
      provider: 'netease_enterprise',
      hosts: ['imaphz.qiye.163.com', 'imap.qiye.163.com'],
    };
  }
  return null;
}

export type PoolRecognitionStatus = 'RECOGNIZING' | 'READY' | 'NEEDS_REVIEW' | 'FAILED' | 'UNSUPPORTED';
export type PoolInvoiceData = Omit<Invoice, 'taskId' | 'fileIds'>;
export interface PoolInvoiceView {
  id: string;
  originalName: string;
  mimeType: string;
  sizeBytes: number;
  status: PoolRecognitionStatus;
  errorMessage: string | null;
  source: 'upload' | 'qq_mail' | 'mail';
  mailSubject: string | null;
  mailFrom: string | null;
  mailReceivedAt: string | null;
  invoice: PoolInvoiceData | null;
  duplicateOfId: string | null;
  linkedTaskId: string | null;
  taskStatus: TaskStatus | null;
  approvalStatus: ApprovalStatus | null;
  usedTaskId: string | null;
  createdAt: string;
}
export interface MailSyncSummary {
  scanned: number;
  imported: number;
  duplicates: number;
  skipped: number;
  failed: number;
  hasMore: boolean;
}
export interface MailboxStatus {
  bound: boolean;
  email: string | null;
  provider: MailboxProviderId | null;
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  summary: MailSyncSummary | null;
}
export interface MailboxStatusResponse extends MailboxStatus {
  canBind: boolean;
  bindingId: string;
}
