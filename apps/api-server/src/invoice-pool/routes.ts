import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AppError, isValidMoney, type ActorContext } from '@ai-reimbursement/shared';
import type { InvoicePoolService } from './service.js';

const nullableText=z.string().trim().max(200).nullable();
const money=z.string().refine(isValidMoney,'请输入有效的非负金额').nullable();
const patchSchema=z.object({invoiceType:nullableText.optional(),invoiceNumber:nullableText.optional(),invoiceCode:nullableText.optional(),
  invoiceDate:z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),buyerName:nullableText.optional(),buyerTaxNumber:nullableText.optional(),
  sellerName:nullableText.optional(),sellerTaxNumber:nullableText.optional(),goodsName:nullableText.optional(),
  amount:money.optional(),taxAmount:money.optional(),totalAmount:money.optional()}).strict();
const mailboxProviderSchema = z
  .enum(['qq', 'netease', 'dingtalk', 'aliyun_enterprise', 'qq_exmail', 'netease_enterprise'])
  .optional();
const mailboxCredentialSchema = z
  .object({
    email: z.string().max(120),
    authorizationCode: z.string().min(6).max(64),
    provider: mailboxProviderSchema,
  })
  .strict();

export const bindingId=(a:ActorContext):string => Buffer.from(JSON.stringify([a.environment,a.tenantId,a.employeeId])).toString('base64url');

export async function registerInvoicePoolRoutes(
  app: FastifyInstance,
  pool: InvoicePoolService,
  actor: (req: FastifyRequest) => ActorContext,
  trustedHttpsProxy: boolean,
  allowHttpBinding = false,
  onAudit?: (req: FastifyRequest, action: string, result: 'ALLOWED' | 'DENIED', objectId?: string | null, reason?: string | null) => void
): Promise<void> {
  const secure=(req:FastifyRequest):boolean => req.protocol==='https'||
    (trustedHttpsProxy && ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.raw.socket.remoteAddress||'')&&
      req.headers['x-forwarded-proto']==='https');
  const canBind=(req:FastifyRequest)=>allowHttpBinding||secure(req);
  // These routes form their own scope: personal authentication and CSRF checks also apply to downloads.
  await app.register(async scoped=>{
    scoped.addHook('onRequest',async(req,reply)=>{
      actor(req); reply.header('Cache-Control','no-store');
      if(!['GET','HEAD'].includes(req.method)) {
        const origin=req.headers.origin;
        let crossOrigin=false;
        if(origin) {try{crossOrigin=new URL(origin).host!==req.headers.host;}catch{crossOrigin=true;}}
        if(crossOrigin||req.headers['sec-fetch-site']==='cross-site') throw new AppError('FORBIDDEN_ERROR','请在系统页面中执行此操作');
      }
    });
    scoped.get('/api/invoice-pool',async req=>({invoices:pool.list(actor(req))}));
    scoped.post('/api/invoice-pool/upload',async req=>{
      const a=actor(req);
      const files:Array<{originalName:string;mimeType:string;buffer:Buffer}>=[];
      for await (const part of req.parts()) {
        if(part.type!=='file') continue;
        files.push({originalName:part.filename,mimeType:part.mimetype,buffer:await part.toBuffer()});
      }
      if(!files.length) throw new AppError('VALIDATION_ERROR','请选择发票文件');
      const concurrency=Math.min(3,files.length);
      const batchResults=new Array<Array<{invoice:unknown;duplicate:boolean}>>(files.length);
      let cursor=0;
      await Promise.all(Array.from({length:concurrency},async()=>{
        while(true){
          const idx=cursor;cursor+=1;
          if(idx>=files.length) break;
          const expanded=await pool.importFileOrArchive(a,files[idx]!);
          batchResults[idx]=expanded.results;
        }
      }));
      const results=batchResults.flat();
      if(!results.length) throw new AppError('VALIDATION_ERROR','请选择发票文件');
      return {results};
    });
    scoped.get<{Params:{id:string}}>('/api/invoice-pool/:id/original',async(req,reply)=>{
      const {file,buffer}=pool.readOriginal(actor(req),req.params.id);
      reply.header('Content-Type','application/octet-stream');
      reply.header('X-Content-Type-Options','nosniff');
      reply.header('Content-Disposition',`attachment; filename="invoice"; filename*=UTF-8''${encodeURIComponent(file.originalName)}`);
      return reply.send(buffer);
    });
    scoped.patch<{Params:{id:string}}>('/api/invoice-pool/:id',async req=>({invoice:pool.patch(actor(req),req.params.id,patchSchema.parse(req.body))}));
    scoped.post<{Params:{id:string}}>('/api/invoice-pool/:id/recognize',async req=>({invoice:await pool.recognize(actor(req),req.params.id)}));
    scoped.delete<{Params:{id:string}}>('/api/invoice-pool/:id',async req=>{pool.remove(actor(req),req.params.id);return {deleted:true};});
    scoped.post('/api/invoice-pool/drafts',async req=>{
      const body=z.object({invoiceIds:z.array(z.string().max(64)).min(1).max(30),purpose:z.string().trim().max(500).default('')}).strict().parse(req.body);
      return pool.createDraft(actor(req),body.invoiceIds,body.purpose);
    });
    scoped.get('/api/mailbox',async req=>{const a=actor(req);return {...pool.mailboxStatus(a),canBind:canBind(req),bindingId:bindingId(a)};});
    scoped.put('/api/mailbox',async req=>{
      if(!canBind(req)) {
        onAudit?.(req,'mailbox:bind','DENIED',null,'当前连接非 HTTPS，拒绝绑定邮箱授权码');
        throw new AppError('FORBIDDEN_ERROR','当前连接未加密，请使用 HTTPS 入口自行绑定邮箱');
      }
      const body=mailboxCredentialSchema.parse(req.body);
      await pool.bindMailbox(actor(req),body.email,body.authorizationCode,body.provider);
      onAudit?.(req,'mailbox:bind','ALLOWED',body.email);
      return {...pool.mailboxStatus(actor(req)),canBind:true,bindingId:bindingId(actor(req))};
    });
    scoped.post('/api/mailbox/test',async req=>{
      if(!canBind(req)) {
        onAudit?.(req,'mailbox:test','DENIED',null,'当前连接非 HTTPS，拒绝测试邮箱授权码');
        throw new AppError('FORBIDDEN_ERROR','当前连接未加密，请使用 HTTPS 入口测试邮箱连接');
      }
      const body=mailboxCredentialSchema.parse(req.body);
      await pool.testMailbox(actor(req),body.email,body.authorizationCode,body.provider);
      onAudit?.(req,'mailbox:test','ALLOWED',body.email);
      return {ok:true,message:'邮箱连接成功，可以绑定；本次测试未保存授权码'};
    });
    scoped.delete('/api/mailbox',async req=>{
      await pool.unbindMailbox(actor(req));
      onAudit?.(req,'mailbox:unbind','ALLOWED',null);
      return {unbound:true};
    });
    scoped.post('/api/mailbox/sync',async(req,reply)=>{
      onAudit?.(req,'mailbox:sync','ALLOWED',null);
      void pool.syncMailbox(actor(req)).catch(()=>{});
      return reply.status(202).send({accepted:true,...pool.mailboxStatus(actor(req))});
    });
  });
}
