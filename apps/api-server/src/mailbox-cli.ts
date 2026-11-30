import { createInterface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import { SqliteReimbursementRepository } from '@ai-reimbursement/database';
import { DEFAULT_TENANT_ID, type ActorContext } from '@ai-reimbursement/shared';
import { loadConfigFromEnv } from './config.js';
import { CredentialVault } from './invoice-pool/credentials.js';
import { QqMailboxConnector } from './invoice-pool/mailbox.js';

function hiddenQuestion(prompt:string):Promise<string> {
  if(!stdin.isTTY) throw new Error('请在 SSH 交互终端运行绑定工具');
  stdout.write(prompt);
  return new Promise((resolve,reject)=>{
    let value='';stdin.setRawMode(true);stdin.resume();
    const finish=()=>{stdin.setRawMode(false);stdin.off('data',read);stdin.pause();stdout.write('\n');};
    const read=(chunk:Buffer)=>{
      for(const char of chunk.toString('utf8')) {
        if(char==='\u0003') {finish();reject(new Error('已取消'));return;}
        if(char==='\r'||char==='\n') {finish();resolve(value);return;}
        if(char==='\u007f'||char==='\b') value=value.slice(0,-1);
        else if(/[a-zA-Z]/.test(char)&&value.length<64) value+=char;
      }
    };
    stdin.on('data',read);
  });
}
async function main():Promise<void> {
  if(process.argv.includes('--help')) {
    console.log('通过 SSH 绑定个人邮箱：在应用目录以服务账号执行 node apps/api-server/dist/mailbox-cli.js。\n依次填写“我的发票”页面中的绑定标识、邮箱和授权码；授权码输入不回显。');return;
  }
  if(!stdin.isTTY) throw new Error('请使用 ssh -t 交互终端，禁止把授权码放在命令行参数中');
  const config=loadConfigFromEnv();
  const rl=createInterface({input:stdin,output:stdout});
  const id=(await rl.question('页面中的邮箱绑定标识：')).trim();
  const email=(await rl.question('个人 QQ / Foxmail 邮箱：')).trim().toLowerCase();
  rl.close();
  let parts:unknown;try{parts=JSON.parse(Buffer.from(id,'base64url').toString('utf8'));}catch{throw new Error('绑定标识格式无效');}
  if(!Array.isArray(parts)||parts.length!==3||parts.some(p=>typeof p!=='string')||parts[0]!==config.appEnv||parts[1]!==DEFAULT_TENANT_ID)
    throw new Error('绑定标识与当前服务环境不一致');
  const repo=new SqliteReimbursementRepository(config.databaseUrl);
  try {
    repo.migrate();
    const employee=repo.getEmployee(config.appEnv,DEFAULT_TENANT_ID,String(parts[2]));
    if(!employee)throw new Error('绑定员工不存在，请先完成钉钉本人关联');
    const actor:ActorContext={environment:config.appEnv,tenantId:employee.tenantId,employeeId:employee.employeeId,
      organizationId:employee.organizationId,legalEntityId:employee.legalEntityId};
    if(repo.invoicePool.getMailbox(actor)?.syncing)throw new Error('邮箱正在同步，请完成后再配置');
    if(!/^[a-z0-9._-]{3,64}@(qq\.com|foxmail\.com)$/.test(email))throw new Error('请输入个人 QQ / Foxmail 邮箱');
    console.log(`将绑定给：${employee.name}（${employee.employeeId}），邮箱 ${email}`);
    const authorizationCode=await hiddenQuestion('16 位邮箱授权码（输入隐藏）：');
    if(!/^[a-zA-Z]{16}$/.test(authorizationCode))throw new Error('授权码须为 16 位字母');
    console.log('正在通过 TLS 验证邮箱连接……');
    try{await new QqMailboxConnector(config.maxFileMb*1024*1024).verify({email,authorizationCode});}
    catch{throw new Error('邮箱验证失败，请检查 IMAP、授权码及网络；原绑定未修改');}
    if(repo.invoicePool.getMailbox(actor)?.syncing)throw new Error('邮箱正在同步，请完成后再配置');
    const cipher=new CredentialVault(config.mailboxEncryptionKeyPath).encrypt(authorizationCode,
      JSON.stringify([actor.tenantId,actor.environment,actor.employeeId,email]));
    try{repo.invoicePool.saveMailbox(actor,email,cipher);}catch{throw new Error('无法保存，请确认该邮箱未绑定其他员工');}
    console.log('绑定成功。可返回“我的发票”页面点击同步，授权码不会回显。');
  } finally {repo.close();}
}
main().catch(error=>{console.error(error instanceof Error?error.message:'绑定未完成');process.exitCode=1;});
