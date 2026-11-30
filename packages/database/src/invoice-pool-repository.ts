import type { DatabaseSync } from 'node:sqlite';
import type {
  ActorContext,
  MailboxProviderId,
  MailSyncSummary,
  PoolInvoiceData,
  PoolInvoiceView,
} from '@ai-reimbursement/shared';

export const INVOICE_POOL_SQL = `
CREATE TABLE IF NOT EXISTS invoice_pool_asset (
  id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, environment TEXT NOT NULL, employee_id TEXT NOT NULL,
  original_name TEXT NOT NULL, mime_type TEXT NOT NULL, size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL, storage_key TEXT NOT NULL, page_count INTEGER,
  status TEXT NOT NULL, error_message TEXT, source TEXT NOT NULL,
  mail_subject TEXT, mail_from TEXT, mail_received_at TEXT, mail_key TEXT,
  invoice_json TEXT, duplicate_of_id TEXT REFERENCES invoice_pool_asset(id) ON DELETE SET NULL,
  linked_task_id TEXT REFERENCES reimbursement_task(id) ON DELETE SET NULL,
  used_task_id TEXT, used_task_status TEXT, used_approval_status TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, employee_id, sha256)
);
CREATE INDEX IF NOT EXISTS idx_pool_owner ON invoice_pool_asset(tenant_id,environment,employee_id,created_at);
CREATE TABLE IF NOT EXISTS personal_mailbox (
  tenant_id TEXT NOT NULL, environment TEXT NOT NULL, employee_id TEXT NOT NULL,
  email TEXT NOT NULL, provider TEXT NOT NULL DEFAULT 'qq', encrypted_code TEXT NOT NULL, uid_validity TEXT, last_uid INTEGER NOT NULL DEFAULT 0,
  syncing INTEGER NOT NULL DEFAULT 0, last_sync_at TEXT, last_error TEXT, summary_json TEXT,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(tenant_id,environment,employee_id), UNIQUE(tenant_id,environment,email)
);
CREATE TRIGGER IF NOT EXISTS pool_preserve_submitted_usage BEFORE DELETE ON reimbursement_task
BEGIN
  UPDATE invoice_pool_asset SET used_task_id=OLD.id, used_task_status=OLD.status,
    used_approval_status=OLD.approval_status
  WHERE linked_task_id=OLD.id AND (
    OLD.external_reimbursement_id IS NOT NULL OR OLD.external_approval_instance_id IS NOT NULL
    OR OLD.status IN ('QUEUED','EXECUTING','SUBMITTED','RECONCILIATION_REQUIRED')
    OR EXISTS(SELECT 1 FROM expense_item WHERE task_id=OLD.id AND external_expense_id IS NOT NULL)
  );
END;
`;

export interface PoolAsset extends PoolInvoiceView {
  storageKey: string;
  sha256: string;
  pageCount: number | null;
}
export interface MailboxRecord {
  email: string;
  provider: MailboxProviderId;
  encryptedCode: string;
  uidValidity: string | null;
  lastUid: number;
  syncing: boolean;
  lastSyncAt: string | null;
  lastError: string | null;
  summary: MailSyncSummary | null;
}
const scope = (a: ActorContext) => [a.tenantId,a.environment,a.employeeId];
const select = `SELECT p.*, t.status AS task_status, t.approval_status AS approval_status
  FROM invoice_pool_asset p LEFT JOIN reimbursement_task t ON t.id=p.linked_task_id`;

export class InvoicePoolRepository {
  constructor(private readonly db: DatabaseSync) {}
  recover(): void {
    // 幂等补齐多邮箱 provider 字段（历史老数据默认为 qq）
    const cols = this.db.prepare('PRAGMA table_info(personal_mailbox)').all() as Array<{ name?: string }>;
    if (cols.length > 0 && !cols.some((c) => c.name === 'provider')) {
      this.db.exec(`ALTER TABLE personal_mailbox ADD COLUMN provider TEXT NOT NULL DEFAULT 'qq';`);
    }
    this.db.exec(`UPDATE invoice_pool_asset SET status='NEEDS_REVIEW',error_message='上次识别中断，请重试识别' WHERE status='RECOGNIZING';
      UPDATE personal_mailbox SET syncing=0,last_error='上次同步中断，请重新同步' WHERE syncing=1;`);
  }
  list(a: ActorContext): PoolAsset[] {
    return this.db.prepare(`${select} WHERE p.tenant_id=? AND p.environment=? AND p.employee_id=? ORDER BY p.created_at DESC,p.id DESC`)
      .all(...scope(a)).map(row => this.mapAsset(row));
  }
  get(a: ActorContext,id:string): PoolAsset | null {
    const row=this.db.prepare(`${select} WHERE p.tenant_id=? AND p.environment=? AND p.employee_id=? AND p.id=?`).get(...scope(a),id);
    return row ? this.mapAsset(row) : null;
  }
  findHash(a:ActorContext,hash:string):PoolAsset|null {
    const row=this.db.prepare(`${select} WHERE p.tenant_id=? AND p.environment=? AND p.employee_id=? AND p.sha256=?`).get(...scope(a),hash);
    return row ? this.mapAsset(row) : null;
  }
  findBusinessDuplicate(a:ActorContext,id:string,invoice:PoolInvoiceData): string|null {
    const number=invoice.invoiceNumber?.replace(/\s/g,''); if(!number || number.length<8) return null;
    const row=this.db.prepare(`SELECT id FROM invoice_pool_asset WHERE tenant_id=? AND environment=? AND employee_id=?
      AND id<>? AND REPLACE(json_extract(invoice_json,'$.invoiceNumber'),' ','')=?
      AND COALESCE(json_extract(invoice_json,'$.invoiceCode'),'')=? ORDER BY created_at LIMIT 1`)
      .get(...scope(a),id,number,invoice.invoiceCode?.trim()??'') as {id:string}|undefined;
    return row?.id??null;
  }
  insert(a:ActorContext,p:PoolAsset,mailKey:string|null):void {
    this.db.prepare(`INSERT INTO invoice_pool_asset (id,tenant_id,environment,employee_id,original_name,mime_type,size_bytes,
      sha256,storage_key,page_count,status,error_message,source,mail_subject,mail_from,mail_received_at,mail_key,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(p.id,...scope(a),p.originalName,p.mimeType,p.sizeBytes,p.sha256,p.storageKey,
        p.pageCount,p.status,p.errorMessage,p.source,p.mailSubject,p.mailFrom,p.mailReceivedAt,mailKey,p.createdAt,p.createdAt);
  }
  updateRecognition(a:ActorContext,id:string,status:PoolAsset['status'],invoice:PoolInvoiceData|null,error:string|null,duplicate:string|null):void {
    this.db.prepare(`UPDATE invoice_pool_asset SET status=?,invoice_json=?,error_message=?,duplicate_of_id=?,updated_at=?
      WHERE tenant_id=? AND environment=? AND employee_id=? AND id=?`)
      .run(status,invoice?JSON.stringify(invoice):null,error,duplicate,new Date().toISOString(),...scope(a),id);
    this.refreshDuplicates(a);
  }
  private refreshDuplicates(a:ActorContext):void {
    const rows=this.db.prepare(`SELECT id,invoice_json FROM invoice_pool_asset
      WHERE tenant_id=? AND environment=? AND employee_id=? AND invoice_json IS NOT NULL
      ORDER BY CASE WHEN linked_task_id IS NOT NULL OR used_task_id IS NOT NULL THEN 0 ELSE 1 END,created_at,id`).all(...scope(a));
    const first=new Map<string,string>();
    const update=this.db.prepare('UPDATE invoice_pool_asset SET duplicate_of_id=? WHERE id=?');
    for(const row of rows) {
      const invoice=JSON.parse(String(row.invoice_json)) as PoolInvoiceData;
      const number=invoice.invoiceNumber?.replace(/\s/g,'');const id=String(row.id);
      const key=number && number.length>=8?JSON.stringify([number,invoice.invoiceCode?.trim()||'']):null;
      const duplicate=key?first.get(key)??null:null;
      update.run(duplicate,id);if(key&&!duplicate)first.set(key,id);
    }
  }
  reserve(a:ActorContext,id:string,taskId:string):boolean {
    const res=this.db.prepare(`UPDATE invoice_pool_asset SET linked_task_id=?,updated_at=?
      WHERE tenant_id=? AND environment=? AND employee_id=? AND id=? AND linked_task_id IS NULL
      AND used_task_id IS NULL AND duplicate_of_id IS NULL AND status IN ('READY','NEEDS_REVIEW')`)
      .run(taskId,new Date().toISOString(),...scope(a),id);
    return Number(res.changes)===1;
  }
  remove(a:ActorContext,id:string):boolean {
    const deleted=Number(this.db.prepare(`DELETE FROM invoice_pool_asset WHERE tenant_id=? AND environment=? AND employee_id=?
      AND id=? AND linked_task_id IS NULL AND used_task_id IS NULL`).run(...scope(a),id).changes)===1;
    if(deleted)this.refreshDuplicates(a);return deleted;
  }
  getMailbox(a:ActorContext):MailboxRecord|null {
    const row=this.db.prepare('SELECT * FROM personal_mailbox WHERE tenant_id=? AND environment=? AND employee_id=?').get(...scope(a));
    if(!row) return null;
    return {email:String(row.email),provider:((row.provider as string|undefined) || 'qq') as MailboxProviderId,
      encryptedCode:String(row.encrypted_code),uidValidity:row.uid_validity as string|null,
      lastUid:Number(row.last_uid),syncing:Boolean(row.syncing),lastSyncAt:row.last_sync_at as string|null,
      lastError:row.last_error as string|null,summary:row.summary_json?JSON.parse(String(row.summary_json)):null};
  }
  saveMailbox(a:ActorContext,email:string,code:string,provider:MailboxProviderId='qq'):void {
    this.db.prepare(`INSERT INTO personal_mailbox (tenant_id,environment,employee_id,email,provider,encrypted_code,updated_at)
      VALUES (?,?,?,?,?,?,?) ON CONFLICT(tenant_id,environment,employee_id) DO UPDATE SET email=excluded.email,
      provider=excluded.provider,encrypted_code=excluded.encrypted_code,uid_validity=NULL,last_uid=0,syncing=0,
      last_sync_at=NULL,last_error=NULL,summary_json=NULL,updated_at=excluded.updated_at`).run(...scope(a),email,provider,code,new Date().toISOString());
  }
  deleteMailbox(a:ActorContext):void {
    this.db.prepare('DELETE FROM personal_mailbox WHERE tenant_id=? AND environment=? AND employee_id=?').run(...scope(a));
  }
  updateSync(a:ActorContext,p:{syncing:boolean;summary:MailSyncSummary;lastError?:string|null;finished?:boolean}):void {
    this.db.prepare(`UPDATE personal_mailbox SET syncing=?,summary_json=?,last_error=?,
      last_sync_at=CASE WHEN ?=1 THEN ? ELSE last_sync_at END,updated_at=?
      WHERE tenant_id=? AND environment=? AND employee_id=?`).run(p.syncing?1:0,JSON.stringify(p.summary),p.lastError??null,
        p.finished?1:0,new Date().toISOString(),new Date().toISOString(),...scope(a));
  }
  checkpoint(a:ActorContext,uidValidity:string,uid:number):void {
    this.db.prepare(`UPDATE personal_mailbox SET uid_validity=?,last_uid=? WHERE tenant_id=? AND environment=? AND employee_id=?`)
      .run(uidValidity,uid,...scope(a));
  }
  private mapAsset(r:Record<string,unknown>):PoolAsset {
    return {id:String(r.id),originalName:String(r.original_name),mimeType:String(r.mime_type),sizeBytes:Number(r.size_bytes),
      sha256:String(r.sha256),storageKey:String(r.storage_key),pageCount:r.page_count as number|null,
      status:r.status as PoolAsset['status'],errorMessage:r.error_message as string|null,source:r.source as PoolAsset['source'],
      mailSubject:r.mail_subject as string|null,mailFrom:r.mail_from as string|null,mailReceivedAt:r.mail_received_at as string|null,
      invoice:r.invoice_json?JSON.parse(String(r.invoice_json)):null,duplicateOfId:r.duplicate_of_id as string|null,
      linkedTaskId:r.linked_task_id as string|null,usedTaskId:r.used_task_id as string|null,
      taskStatus:(r.task_status??r.used_task_status??null) as PoolAsset['taskStatus'],
      approvalStatus:(r.approval_status??r.used_approval_status??null) as PoolAsset['approvalStatus'],createdAt:String(r.created_at)};
  }
}
