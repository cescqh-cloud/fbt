import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppRuntime } from '../apps/api-server/src/app.js';
import type { ServerConfig } from '../apps/api-server/src/config.js';
import type { MailboxConnector } from '../apps/api-server/src/invoice-pool/mailbox.js';
import { CredentialVault } from '../apps/api-server/src/invoice-pool/credentials.js';
import { deriveSessionSecret, signSessionToken } from '../apps/api-server/src/auth.js';
import { DEFAULT_TENANT_ID, resolveWhitelistImapHosts, type ActorContext } from '@ai-reimbursement/shared';
import { buildMockSamplePdfBuffer, MOCK_INVOICE_SAMPLES } from '@ai-reimbursement/invoice-engine';
import { deflateRawSync } from 'node:zlib';

function buildTestZip(entries: Array<{ name: string; content: Buffer; flags?: number }>): Buffer {
  const localParts: Buffer[] = [];
  const cdParts: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, 'utf8');
    const compressed = deflateRawSync(e.content);
    const flags = e.flags ?? 0x0800;
    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(flags, 6);
    lfh.writeUInt16LE(8, 8);
    lfh.writeUInt32LE(compressed.length, 18);
    lfh.writeUInt32LE(e.content.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    localParts.push(lfh, nameBuf, compressed);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(flags, 8);
    cdh.writeUInt16LE(8, 10);
    cdh.writeUInt32LE(compressed.length, 20);
    cdh.writeUInt32LE(e.content.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(offset, 42);
    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compressed.length;
  }
  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const dirs: string[] = [];
const apps: AppRuntime[] = [];
const actor = (id = 'EMP-MOCK-001'): ActorContext => ({ tenantId: DEFAULT_TENANT_ID, employeeId: id,
  organizationId: 'ORG-HQ', legalEntityId: 'LE-GROUP-HQ', environment: 'mock' });
const original = () => buildMockSamplePdfBuffer(MOCK_INVOICE_SAMPLES[0]!);
const input = () => ({ originalName: '电子发票.pdf', mimeType: 'application/pdf', buffer: original() });
const sessionSecret = 'invoice-pool-test-signing';
function cookie(id = 'EMP-MOCK-001') {
  return `ai_reimb_session=${signSessionToken({ authType: 'dingtalk', employeeId: id, dingtalkUserId: `dt-${id}`,
    isAdmin: false, exp: Math.floor(Date.now()/1000)+600 }, deriveSessionSecret([sessionSecret]))}`;
}
async function boot(connector?: MailboxConnector,overrides?:Partial<ServerConfig>) {
  const dir = mkdtempSync(join(tmpdir(), 'invoice-pool-')); dirs.push(dir);
  const rt = await createApp({ appEnv: 'mock', databaseUrl: `file:${join(dir,'app.db')}`,
    fileStoragePath: join(dir,'files'), ocrProvider: 'manual', llmProvider: 'disabled', sessionSecret,
    dingtalkClientSecret: '', fenbeitongAppKey: '', enableProductionWrites: false,...overrides },
    { enableLogger: false, mailboxConnector: connector });
  apps.push(rt); return { rt, dir };
}
afterEach(async () => { for (const rt of apps.splice(0)) await rt.app.close();
  for (const dir of dirs.splice(0)) rmSync(dir,{recursive:true,force:true}); });

describe('个人邮箱和独立发票池', () => {
  it('AES-GCM 密文持久化，绑定员工上下文并拒绝篡改', () => {
    const dir = mkdtempSync(join(tmpdir(),'mail-vault-')); dirs.push(dir);
    const path = join(dir,'vault.key'); const vault = new CredentialVault(path);
    const cipher = vault.encrypt('abcdsecretcodeef', 'employee-a|123@qq.com');
    expect(cipher).not.toContain('abcdsecretcodeef');
    expect(readFileSync(path)).toHaveLength(32);
    expect(new CredentialVault(path).decrypt(cipher,'employee-a|123@qq.com')).toBe('abcdsecretcodeef');
    expect(() => vault.decrypt(cipher,'employee-b|123@qq.com')).toThrow();
    expect(() => vault.decrypt(cipher.slice(0,-4)+'AAAA','employee-a|123@qq.com')).toThrow();
  });

  it('收票不创建报销单，同员工文件查重，跨员工原件访问被拒绝', async () => {
    const {rt} = await boot();
    const first = await rt.invoicePool.importFile(actor(), input());
    const second = await rt.invoicePool.importFile(actor(), input());
    expect(second.duplicate).toBe(true); expect(second.invoice.id).toBe(first.invoice.id);
    expect(rt.service.listTasks(actor())).toHaveLength(0);
    expect(rt.invoicePool.list(actor())).toHaveLength(1);
    expect(rt.invoicePool.list(actor('EMP-MOCK-002'))).toHaveLength(0);
    expect(() => rt.invoicePool.readOriginal(actor('EMP-MOCK-002'),first.invoice.id)).toThrow();
    const res = await rt.app.inject({ url:'/api/invoice-pool', headers:{cookie:cookie(), 'x-mock-employee-id':'EMP-MOCK-002'} });
    expect(res.statusCode).toBe(200); expect(res.json().invoices).toHaveLength(1);
    expect(res.body).not.toContain('storageKey');
  });

  it('选票创建草稿并占用，拒绝再次选用和越权，删除草稿释放', async () => {
    const {rt} = await boot(); const {invoice} = await rt.invoicePool.importFile(actor(),input());
    await expect(rt.invoicePool.createDraft(actor('EMP-MOCK-002'),[invoice.id],'测试')).rejects.toThrow();
    const detail = await rt.invoicePool.createDraft(actor(),[invoice.id],'交通报销');
    expect(detail.task.employeeId).toBe(actor().employeeId); expect(detail.files).toHaveLength(1);
    expect(rt.invoicePool.list(actor())[0]?.linkedTaskId).toBe(detail.task.id);
    await expect(rt.invoicePool.createDraft(actor(),[invoice.id],'重复')).rejects.toThrow();
    expect(rt.service.listTasks(actor())).toHaveLength(1);
    rt.service.deleteTask(actor(),detail.task.id);
    expect(rt.invoicePool.list(actor())[0]?.linkedTaskId).toBeNull();
    expect(rt.invoicePool.readOriginal(actor(),invoice.id).buffer).toEqual(original());
  });

  it('HTTP 及伪造转发协议头不能提交授权码', async () => {
    const {rt} = await boot();
    for(const headers of [{cookie:cookie()}, {cookie:cookie(),'x-forwarded-proto':'https'}]) {
      const res = await rt.app.inject({ method:'PUT',url:'/api/mailbox',headers,
        payload:{email:'123456@qq.com',authorizationCode:'abcdefghijklmnop'} });
      expect(res.statusCode).toBe(403); expect(res.body).not.toContain('abcdefghijklmnop');
      const test=await rt.app.inject({method:'POST',url:'/api/mailbox/test',headers,
        payload:{email:'123456@qq.com',authorizationCode:'abcdefghijklmnop'}});
      expect(test.statusCode).toBe(403);
    }
    expect((await rt.app.inject({url:'/api/mailbox',headers:{cookie:cookie()}})).json().canBind).toBe(false);
  });

  it('本人可以先测试连接，测试成功也不会自动绑定或改变现有邮箱', async () => {
    let attempts=0;const {rt}=await boot({verify:async()=>{attempts++;},scan:async function*(){}});
    await rt.invoicePool.testMailbox(actor(),'123456@qq.com','abcdefghijklmnop');
    expect(attempts).toBe(1);expect(rt.invoicePool.mailboxStatus(actor()).bound).toBe(false);
    await rt.invoicePool.bindMailbox(actor(),'123456@qq.com','abcdefghijklmnop');
    await rt.invoicePool.testMailbox(actor(),'654321@qq.com','abcdefghijklmnop');
    expect(rt.invoicePool.mailboxStatus(actor()).email).toBe('123456@qq.com');
  });

  it('启用可信 HTTPS 代理后可自助测试和绑定，邮箱归属仍锁定当前钉钉本人', async () => {
    const {rt}=await boot({verify:async()=>{},scan:async function*(){}},{mailboxTrustedHttpsProxy:true});
    const headers={cookie:cookie(),'x-forwarded-proto':'https','x-mock-employee-id':'EMP-MOCK-002'};
    const payload={email:'123456@qq.com',authorizationCode:'abcdefghijklmnop'};
    expect((await rt.app.inject({url:'/api/mailbox',headers})).json().canBind).toBe(true);
    expect((await rt.app.inject({method:'POST',url:'/api/mailbox/test',headers,payload})).statusCode).toBe(200);
    expect(rt.invoicePool.mailboxStatus(actor()).bound).toBe(false);
    expect((await rt.app.inject({method:'PUT',url:'/api/mailbox',headers,payload})).statusCode).toBe(200);
    expect(rt.invoicePool.mailboxStatus(actor()).email).toBe(payload.email);
    expect(rt.invoicePool.mailboxStatus(actor('EMP-MOCK-002')).bound).toBe(false);
    expect(rt.repo.invoicePool.getMailbox(actor())!.encryptedCode).not.toContain(payload.authorizationCode);
  });

  it('即使配置可信代理也不相信外部客户端直连伪造的 HTTPS 头', async () => {
    const {rt}=await boot(undefined,{mailboxTrustedHttpsProxy:true});
    const res=await rt.app.inject({method:'PUT',url:'/api/mailbox',remoteAddress:'198.51.100.10',
      headers:{cookie:cookie(),'x-forwarded-proto':'https'},payload:{email:'123456@qq.com',authorizationCode:'abcdefghijklmnop'}});
    expect(res.statusCode).toBe(403);
  });

  it('按用户明确配置开放 HTTP 后，本人可直接测试和绑定，依然不回显授权码', async () => {
    const {rt}=await boot({verify:async()=>{},scan:async function*(){}},{mailboxAllowHttpBinding:true});
    const headers={cookie:cookie()};const payload={email:'123456@qq.com',authorizationCode:'abcdefghijklmnop'};
    expect((await rt.app.inject({url:'/api/mailbox',headers})).json().canBind).toBe(true);
    const test=await rt.app.inject({method:'POST',url:'/api/mailbox/test',headers,payload});expect(test.statusCode).toBe(200);
    const bound=await rt.app.inject({method:'PUT',url:'/api/mailbox',headers,payload});expect(bound.statusCode).toBe(200);
    expect(bound.body).not.toContain(payload.authorizationCode);expect(bound.json().email).toBe(payload.email);
  });

  it('已推送任务删除后仍保留使用记录，不能重复选票', async () => {
    const {rt}=await boot();const {invoice}=await rt.invoicePool.importFile(actor(),input());
    const task=await rt.invoicePool.createDraft(actor(),[invoice.id],'测试');
    rt.repo.updateTaskStatus(task.task.id,'SUBMITTED');
    rt.service.deleteTask(actor(),task.task.id);
    expect(rt.invoicePool.list(actor())[0]?.usedTaskId).toBe(task.task.id);
    await expect(rt.invoicePool.createDraft(actor(),[invoice.id],'重复')).rejects.toThrow();
  });

  it('票号查重不会相互锁死，人工修正的金额被带入草稿', async () => {
    const {rt}=await boot();const one=await rt.invoicePool.importFile(actor(),input());
    const two=await rt.invoicePool.importFile(actor(),{...input(),buffer:Buffer.concat([original(),Buffer.from('\n% copy')])});
    const fields={invoiceNumber:'12345678901234567890',invoiceCode:null,totalAmount:'128.00'};
    rt.invoicePool.patch(actor(),one.invoice.id,fields);rt.invoicePool.patch(actor(),two.invoice.id,fields);
    expect(rt.invoicePool.list(actor()).filter(p=>!p.duplicateOfId)).toHaveLength(1);
    rt.invoicePool.patch(actor(),one.invoice.id,{totalAmount:'129.00'});
    expect(rt.invoicePool.list(actor()).filter(p=>!p.duplicateOfId)).toHaveLength(1);
    rt.invoicePool.patch(actor(),one.invoice.id,{invoiceNumber:'98765432109876543210'});
    expect(rt.invoicePool.list(actor()).filter(p=>!p.duplicateOfId)).toHaveLength(2);
    const detail=await rt.invoicePool.createDraft(actor(),[one.invoice.id],'修正金额');
    expect(detail.invoices[0]?.totalAmount).toBe('129.00');
  });

  it('密文损坏的同步失败后仍可解绑，不留下永久运行锁', async () => {
    const {rt,dir}=await boot({verify:async()=>{},scan:async function*(){}});
    await rt.invoicePool.bindMailbox(actor(),'123456@qq.com','abcdefghijklmnop');
    const vaultPath=join(dir,'mailbox-secrets','vault.key');rmSync(vaultPath);
    // 模拟密文损坏，同步错误必须清理运行锁。
    rt.repo.invoicePool.saveMailbox(actor(),'123456@qq.com','invalid-ciphertext');
    await expect(rt.invoicePool.syncMailbox(actor())).rejects.toThrow();
    await expect(rt.invoicePool.unbindMailbox(actor())).resolves.toBeUndefined();
  });

  it('生产个人接口要求钉钉本人会话，不接受伪造员工头或管理员冒领', async () => {
    const {rt}=await boot(undefined,{appEnv:'production'});
    const employee=rt.repo.getEmployee('mock',DEFAULT_TENANT_ID,'EMP-MOCK-001')!;
    rt.repo.upsertEmployees('production',[{...employee,isMock:false}]);
    const unauthorized=await rt.app.inject({url:'/api/invoice-pool',headers:{'x-mock-employee-id':employee.employeeId}});
    expect(unauthorized.statusCode).toBe(401);
    const admin=signSessionToken({authType:'password',username:'admin',isAdmin:true,exp:Math.floor(Date.now()/1000)+600},deriveSessionSecret([sessionSecret]));
    expect((await rt.app.inject({url:'/api/mailbox',headers:{cookie:`ai_reimb_session=${admin}`}})).statusCode).toBe(401);
    expect((await rt.app.inject({url:'/api/invoice-pool',headers:{cookie:cookie(),'x-mock-employee-id':'EMP-MOCK-002'}})).statusCode).toBe(200);
  });

  it('所有原件、修改、删除、重新识别接口均检查本人归属，跨站修改拒绝', async () => {
    const {rt}=await boot();const {invoice}=await rt.invoicePool.importFile(actor(),input());
    for(const [method,suffix,payload] of [
      ['GET','/original',undefined],['PATCH','',{totalAmount:'10.00'}],['DELETE','',undefined],['POST','/recognize',undefined],
    ] as const) {
      const res=await rt.app.inject({method,url:`/api/invoice-pool/${invoice.id}${suffix}?emp=EMP-MOCK-001`,headers:{cookie:cookie('EMP-MOCK-002')},payload});
      expect(res.statusCode).toBe(404);
    }
    const csrf=await rt.app.inject({method:'DELETE',url:`/api/invoice-pool/${invoice.id}`,headers:{cookie:cookie(),origin:'https://untrusted.example'}});
    expect(csrf.statusCode).toBe(403);
    expect(rt.invoicePool.list(actor())).toHaveLength(1);
  });

  it('并发同步共享同一任务，进行中不可更换或解绑邮箱', async () => {
    let scans=0;let resume!:()=>void;const barrier=new Promise<void>(resolve=>{resume=resolve;});
    const {rt}=await boot({verify:async()=>{},scan:async function*(){scans++;await barrier;}});
    await rt.invoicePool.bindMailbox(actor(),'123456@qq.com','abcdefghijklmnop');
    const first=rt.invoicePool.syncMailbox(actor());const second=rt.invoicePool.syncMailbox(actor());
    expect(first).toBe(second);
    await expect(rt.invoicePool.unbindMailbox(actor())).rejects.toThrow();
    await expect(rt.invoicePool.bindMailbox(actor(),'654321@qq.com','abcdefghijklmnop')).rejects.toThrow();
    resume();await first;expect(scans).toBe(1);
    await rt.invoicePool.unbindMailbox(actor());
  });

  it('不支持的格式保留原件并明确标记，不能选入报销草稿', async () => {
    const {rt}=await boot();const bytes=Buffer.from('PK\x03\x04not-a-pdf');
    const {invoice}=await rt.invoicePool.importFile(actor(),{originalName:'发票.ofd',mimeType:'application/ofd',buffer:bytes});
    expect(invoice.status).toBe('UNSUPPORTED');expect(rt.invoicePool.readOriginal(actor(),invoice.id).buffer).toEqual(bytes);
    await expect(rt.invoicePool.createDraft(actor(),[invoice.id],'')).rejects.toThrow();
  });

  it('验证后加密绑定、手动同步幂等、解绑保留发票，凭据不出现在接口', async () => {
    const connector = {
      verify: async () => {},
      scan: async function* () { yield { uid:1, uidValidity:'123', subject:'电子发票', from:'billing@example.com',
        receivedAt:'2026-11-01T00:00:00Z', attachments:[input()] }; },
    };
    const {rt} = await boot(connector);
    await rt.invoicePool.bindMailbox(actor(),'123456@qq.com','abcdefghijklmnop');
    const status = await rt.app.inject({url:'/api/mailbox',headers:{cookie:cookie()}});
    expect(status.body).toContain('123456@qq.com'); expect(status.body).not.toContain('abcdefghijklmnop');
    const first = await rt.invoicePool.syncMailbox(actor()); expect(first.imported).toBe(1);
    const next = await rt.invoicePool.syncMailbox(actor()); expect(next.duplicates).toBe(1);
    expect(rt.invoicePool.list(actor())).toHaveLength(1);
    await rt.invoicePool.unbindMailbox(actor());
    expect(rt.invoicePool.mailboxStatus(actor()).bound).toBe(false);
    expect(rt.invoicePool.list(actor())).toHaveLength(1);
  });

  it('无效邮箱凭据不能覆盖现有绑定，同步错误不泄露底层异常', async () => {
    let fail = false;
    const connector = { verify:async () => {if(fail) throw new Error('secretpassword must not appear');},
      scan:async function* () { throw new Error('secretpassword must not appear'); } };
    const {rt} = await boot(connector);
    await rt.invoicePool.bindMailbox(actor(),'123456@qq.com','abcdefghijklmnop'); fail = true;
    await expect(rt.invoicePool.bindMailbox(actor(),'654321@qq.com','qrstuvwxyzabcdef')).rejects.toThrow('授权');
    expect(rt.invoicePool.mailboxStatus(actor()).email).toBe('123456@qq.com');
    await expect(rt.invoicePool.syncMailbox(actor())).rejects.toThrow();
    expect(JSON.stringify(rt.invoicePool.mailboxStatus(actor()))).not.toContain('secretpassword');
  });

  it('支持网易（163/126）与钉钉邮箱（含企业自域名）官方白名单绑定与校验', async () => {
    expect(resolveWhitelistImapHosts('user@163.com')).toEqual({
      provider: 'netease',
      hosts: ['imap.163.com'],
    });
    expect(resolveWhitelistImapHosts('user@126.com')).toEqual({
      provider: 'netease',
      hosts: ['imap.126.com'],
    });
    expect(resolveWhitelistImapHosts('staff@dingtalk.com')).toEqual({
      provider: 'dingtalk',
      hosts: ['imap.em.dingtalk.com', 'imap.qiye.aliyun.com'],
    });
    expect(resolveWhitelistImapHosts('finance@liyuan-corp.com', 'dingtalk')).toEqual({
      provider: 'dingtalk',
      hosts: ['imap.em.dingtalk.com', 'imap.qiye.aliyun.com'],
    });
    expect(resolveWhitelistImapHosts('finance@liyuan-corp.com')).toBeNull();

    const verified: Array<{ email: string; provider?: string | null }> = [];
    const { rt } = await boot(
      {
        verify: async (conn) => {
          verified.push({ email: conn.email, provider: conn.provider });
        },
        scan: async function* () {},
      },
      { mailboxAllowHttpBinding: true }
    );

    const headers = { cookie: cookie() };
    const neteaseRes = await rt.app.inject({
      method: 'PUT',
      url: '/api/mailbox',
      headers,
      payload: { email: 'alice@163.com', authorizationCode: 'NETEASE1234ABCD9' },
    });
    expect(neteaseRes.statusCode).toBe(200);
    expect(neteaseRes.json().provider).toBe('netease');

    const dingtalkRes = await rt.app.inject({
      method: 'PUT',
      url: '/api/mailbox',
      headers,
      payload: {
        email: 'qinhui@liyuan-group.com',
        authorizationCode: 'DtSafe#2026!Pwd',
        provider: 'dingtalk',
      },
    });
    expect(dingtalkRes.statusCode).toBe(200);
    expect(dingtalkRes.json().provider).toBe('dingtalk');
    expect(verified).toEqual([
      { email: 'alice@163.com', provider: 'netease' },
      { email: 'qinhui@liyuan-group.com', provider: 'dingtalk' },
    ]);
  });

  it('邮箱同步收到 .zip 发票压缩包时自动安全解压 PDF 并跳过同包冗余 OFD/XML', async () => {
    const zipBuf = buildTestZip([
      { name: '电子发票_行程/滴滴电子发票.pdf', content: original() },
      { name: '电子发票_行程/滴滴电子发票.ofd', content: Buffer.from('PK\x03\x04ofd-bytes') },
      { name: '电子发票_行程/滴滴电子发票.xml', content: Buffer.from('<EInvoice/>') },
      { name: '../../etc/evil.pdf', content: original() },
    ]);
    const connector: MailboxConnector = {
      verify: async () => {},
      scan: async function* () {
        yield {
          uid: 99,
          uidValidity: '456',
          subject: '高德打车电子发票压缩包',
          from: 'invoice@amap.com',
          receivedAt: '2026-11-27T08:00:00Z',
          attachments: [{ originalName: '电子发票.zip', mimeType: 'application/zip', buffer: zipBuf }],
        };
      },
    };
    const { rt } = await boot(connector);
    await rt.invoicePool.bindMailbox(actor(), 'staff@dingtalk.com', 'DingTalkSafe#123', 'dingtalk');
    const summary = await rt.invoicePool.syncMailbox(actor());
    expect(summary.imported).toBe(1);
    const list = rt.invoicePool.list(actor());
    expect(list).toHaveLength(1);
    expect(list[0]?.originalName).toBe('滴滴电子发票.pdf');
    expect(list[0]?.source).toBe('mail');
    expect(['READY', 'NEEDS_REVIEW']).toContain(list[0]?.status);
  });

  it('加密 ZIP 压缩包不会报错崩溃，保留记录并明确提示先本地解压', async () => {
    const encryptedZip = buildTestZip([
      { name: '加密发票.pdf', content: original(), flags: 0x0801 },
    ]);
    const { rt } = await boot();
    const res = await rt.invoicePool.importFileOrArchive(actor(), {
      originalName: '加密包.zip',
      mimeType: 'application/zip',
      buffer: encryptedZip,
    });
    expect(res.results).toHaveLength(1);
    expect(res.results[0]?.invoice.status).toBe('UNSUPPORTED');
    expect(res.results[0]?.invoice.errorMessage).toContain('加密');
  });
});
