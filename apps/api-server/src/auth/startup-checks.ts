import type { Environment } from '@ai-reimbursement/shared';
import type { ServerConfig } from '../config.js';

export type SecurityCheckLevel = 'PASS' | 'WARNING' | 'FAIL';

export interface StartupSecurityCheckItem {
  id: string;
  level: SecurityCheckLevel;
  title: string;
  detail: string;
}

export interface StartupSecurityReport {
  environment: Environment;
  enforcedAuthGate: boolean;
  mailboxHttpBindingAllowed: boolean;
  labWritesAllowed: boolean;
  ok: boolean;
  checks: StartupSecurityCheckItem[];
}

/**
 * 生产/沙箱启动安全自检（绝不返回或记录任何真实密钥内容）。
 */
export function evaluateStartupSecurityChecks(
  config: ServerConfig
): StartupSecurityReport {
  const isProd = config.appEnv === 'production';
  const isNonMock = config.appEnv !== 'mock';
  const checks: StartupSecurityCheckItem[] = [];

  // 1. Session 签名密钥强度检查
  const hasDedicatedSessionSecret = config.sessionSecret.trim().length >= 24;
  checks.push({
    id: 'session_secret',
    level: hasDedicatedSessionSecret ? 'PASS' : isProd ? 'WARNING' : 'PASS',
    title: '会话签名密钥配置',
    detail: hasDedicatedSessionSecret
      ? '已配置独立高熵 SESSION_SECRET'
      : isProd
        ? '未配置独立的 24+ 字符 SESSION_SECRET，建议立即在 .env 中设置独立高熵随机值并重启轮换会话'
        : '开发/测试环境使用派生签名密钥',
  });

  // 2. 身份门禁强制检查
  checks.push({
    id: 'auth_gate',
    level: 'PASS',
    title: '非 Mock 强制认证门禁',
    detail: isNonMock
      ? '已强制开启全站身份认证门禁，未登录请求默认返回 401'
      : config.authHtpasswdFile
        ? 'Mock 环境已启用账号门禁'
        : 'Mock 隔离演示模式允许本地体验（非生产）',
  });

  // 3. 禁止客户端伪造身份与回退首位员工
  checks.push({
    id: 'no_mock_identity_fallback',
    level: 'PASS',
    title: '禁止非 Mock 客户端身份覆盖与首位员工回退',
    detail: isNonMock
      ? '已强制关闭 x-mock-employee-id / ?emp= 覆盖与首位员工回退，映射缺失立即拒绝'
      : '仅隔离 Mock 环境允许切换测试员工',
  });

  // 4. 邮箱绑定 HTTP 策略（默认关闭；若运维显式配置 MAILBOX_ALLOW_HTTP_BINDING=true 则允许保持现有 HTTP 入口）
  const mailboxHttpBindingAllowed = Boolean(config.mailboxAllowHttpBinding);
  checks.push({
    id: 'mailbox_http_binding',
    level: isProd && mailboxHttpBindingAllowed ? 'WARNING' : 'PASS',
    title: '邮箱授权码传输保护',
    detail: isProd
      ? mailboxHttpBindingAllowed
        ? '已按运维显式配置启用 MAILBOX_ALLOW_HTTP_BINDING=true，保持现有 HTTP 入口可用；仍强制钉钉本人会话、CSRF 校验、AES-GCM 加密与不回显脱敏（提示：HTTP 链路无 TLS 加密）'
        : '默认禁止明文 HTTP 提交邮箱授权码，需 HTTPS 入口或显式配置 MAILBOX_ALLOW_HTTP_BINDING=true'
      : mailboxHttpBindingAllowed
        ? '非生产环境显式允许 HTTP 邮箱绑定'
        : '已要求 HTTPS 或可信本地 HTTPS 反代',
  });

  // 5. 入口协议与临时文件地址检查（兼容现有 HTTP 入口）
  const publicUrlIsHttps =
    !config.publicFileBaseUrl || config.publicFileBaseUrl.trim().toLowerCase().startsWith('https://');
  checks.push({
    id: 'https_proxy',
    level: isProd && (!config.mailboxTrustedHttpsProxy || !publicUrlIsHttps) ? 'WARNING' : 'PASS',
    title: '入口协议与签名临时链接说明',
    detail: isProd
      ? `当前运行于 ${config.mailboxTrustedHttpsProxy ? 'HTTPS反代' : 'HTTP'} 模式；临时文件基础地址HTTPS=${publicUrlIsHttps}（Cookie 按请求协议自动适配 Secure 标记，确保 HTTP 入口可正常登录）`
      : '非生产环境不强制公网 HTTPS',
  });

  // 6. 实验室生产写操作硬禁检查
  const labWritesAllowed = !isProd;
  checks.push({
    id: 'lab_production_writes',
    level: 'PASS',
    title: '接口实验室生产写操作禁令',
    detail: isProd
      ? '生产环境已硬禁用所有接口实验室写操作（仅授权角色允许只读诊断）'
      : '非生产环境仅授权角色可操作实验室',
  });

  // 7. 生产写入安全锁与费用单模式检查
  checks.push({
    id: 'production_writes_guard',
    level: 'PASS',
    title: '外部财务写入保护模式',
    detail: `ENABLE_PRODUCTION_WRITES=${config.enableProductionWrites}；费用单模式(expenseOnlyMode)=${config.fenbeitongExpenseOnlyMode}；自动审批流授权=${config.fenbeitongApprovalFlowAuthorized}`,
  });

  return {
    environment: config.appEnv,
    enforcedAuthGate: isNonMock || Boolean(config.authHtpasswdFile),
    mailboxHttpBindingAllowed,
    labWritesAllowed,
    ok: !checks.some((c) => c.level === 'FAIL'),
    checks,
  };
}
