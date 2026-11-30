import { randomUUID } from 'node:crypto';
import type { SqliteReimbursementRepository, PoolAsset } from '@ai-reimbursement/database';
import { InvoiceRecognitionPipeline, validateInvoiceRecord } from '@ai-reimbursement/invoice-engine';
import { ReimbursementService, type TaskDetailResponse } from '@ai-reimbursement/reimbursement-core';
import {
  AppError,
  getMailboxProviderSpec,
  resolveWhitelistImapHosts,
  type ActorContext,
  type Invoice,
  type InvoiceFileRecord,
  type MailboxProviderId,
  type MailboxStatus,
  type MailSyncSummary,
  type PoolInvoiceData,
  type PoolInvoiceView,
} from '@ai-reimbursement/shared';
import { inspectUploadedFile, type FileStorage } from '@ai-reimbursement/storage';
import { extractInvoiceFilesFromZip, isZipBuffer } from './archive.js';
import { CredentialVault } from './credentials.js';
import { type MailAttachment, type MailboxConnector } from './mailbox.js';

type Source = {
  provider: MailboxProviderId;
  subject: string;
  from: string;
  receivedAt: string | null;
  key: string;
};
const ownerKey = (a: ActorContext) => JSON.stringify([a.tenantId, a.environment, a.employeeId]);
const context = (a: ActorContext, email: string) =>
  JSON.stringify([a.tenantId, a.environment, a.employeeId, email]);
const emptySummary = (): MailSyncSummary => ({
  scanned: 0,
  imported: 0,
  duplicates: 0,
  skipped: 0,
  failed: 0,
  hasMore: false,
});

function mailboxInput(
  email: string,
  authorizationCode: string,
  provider?: MailboxProviderId | null
): { email: string; provider: MailboxProviderId; authorizationCode: string } {
  const cleanEmail = email.trim().toLowerCase();
  if (!/^[a-z0-9._+-]{1,64}@[a-z0-9.-]{2,120}\.[a-z]{2,24}$/.test(cleanEmail)) {
    throw new AppError('VALIDATION_ERROR', '请输入有效的个人或企业邮箱地址');
  }
  const resolved = resolveWhitelistImapHosts(cleanEmail, provider);
  if (!resolved) {
    throw new AppError(
      'VALIDATION_ERROR',
      '暂不支持该邮箱域名自动识别；如为企业自域名邮箱，请选择对应的服务商（钉钉邮箱 / 阿里企业邮 / 腾讯企业邮 / 网易企业邮）'
    );
  }
  const cleanCode = authorizationCode.trim().replace(/\s+/g, '');
  if (resolved.provider === 'qq') {
    if (!/^[a-zA-Z]{16}$/.test(cleanCode)) {
      throw new AppError('VALIDATION_ERROR', '请填写 QQ / Foxmail 邮箱生成的 16 位字母授权码');
    }
  } else if (
    cleanCode.length < 6 ||
    cleanCode.length > 64 ||
    /[\r\n\0]/.test(cleanCode) ||
    !/^[\x21-\x7e]+$/.test(cleanCode)
  ) {
    const spec = getMailboxProviderSpec(resolved.provider);
    throw new AppError('VALIDATION_ERROR', `请填写有效的${spec.shortLabel}${spec.codeLabel}`);
  }
  return { email: cleanEmail, provider: resolved.provider, authorizationCode: cleanCode };
}

export function poolView(p: PoolAsset): PoolInvoiceView {
  const { storageKey: _storage, sha256: _hash, pageCount: _pages, ...view } = p;
  return view;
}

export class InvoicePoolService {
  private readonly busy = new Set<string>();
  private readonly recognition = new Map<string, Promise<PoolInvoiceView>>();
  private readonly syncJobs = new Map<
    string,
    { promise: Promise<MailSyncSummary>; abort: AbortController }
  >();
  private closing = false;
  constructor(
    private readonly repo: SqliteReimbursementRepository,
    private readonly storage: FileStorage,
    private readonly pipeline: InvoiceRecognitionPipeline,
    private readonly reimbursement: ReimbursementService,
    private readonly vault: CredentialVault,
    private readonly connector: MailboxConnector,
    private readonly limits: { maxFileBytes: number; maxPdfPages: number; maxFilesPerTask: number }
  ) {
    repo.invoicePool.recover();
  }
  list(a: ActorContext): PoolInvoiceView[] {
    return this.repo.invoicePool.list(a).map(poolView);
  }
  private get(a: ActorContext, id: string): PoolAsset {
    const p = this.repo.invoicePool.get(a, id);
    if (!p) throw new AppError('NOT_FOUND', '发票不存在或无权访问');
    return p;
  }

  /**
   * 导入单个附件；若为 .zip 压缩包则自动安全解压其中的 PDF / JPG / PNG 发票原件并逐一入池识别。
   */
  async importFileOrArchive(
    a: ActorContext,
    input: MailAttachment,
    source?: Source
  ): Promise<{
    results: Array<{ invoice: PoolInvoiceView; duplicate: boolean }>;
    skippedCount: number;
  }> {
    if (this.closing) throw new AppError('CONFLICT_ERROR', '服务正在重启，请稍后重试');

    if (isZipBuffer(input.originalName, input.mimeType, input.buffer)) {
      let extracted;
      try {
        extracted = extractInvoiceFilesFromZip(input.buffer, {
          maxEntries: 20,
          maxFileBytes: this.limits.maxFileBytes,
          maxTotalBytes: 40 * 1024 * 1024,
        });
      } catch {
        // 压缩包损坏无法解压时保留原件并明确标记原因，不无声丢失
        const single = await this.importFile(a, input, source);
        return { results: [single], skippedCount: 0 };
      }

      if (extracted.files.length === 0) {
        const reason =
          extracted.encryptedCount > 0
            ? '压缩包已加密，无法自动解压，请先在本地解压后上传 PDF 或图片发票'
            : '压缩包内未找到可识别的 PDF / JPG / PNG 发票文件';
        const single = await this.importFile(a, input, source, reason);
        return { results: [single], skippedCount: extracted.skippedCount };
      }

      const results: Array<{ invoice: PoolInvoiceView; duplicate: boolean }> = [];
      let skipped = extracted.skippedCount;
      // 压缩包内多张发票采用并发度 3 并行入池与识别，缩短批量上传/同步耗时
      const concurrency = Math.min(3, extracted.files.length);
      let cursor = 0;
      const ordered = new Array<{ invoice: PoolInvoiceView; duplicate: boolean } | null>(
        extracted.files.length
      ).fill(null);
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          while (true) {
            const idx = cursor;
            cursor += 1;
            if (idx >= extracted.files.length) break;
            const child = extracted.files[idx]!;
            try {
              ordered[idx] = await this.importFile(a, child, source);
            } catch (err) {
              if (err instanceof AppError && err.code === 'VALIDATION_ERROR') {
                skipped += 1;
                continue;
              }
              throw err;
            }
          }
        })
      );
      for (const item of ordered) {
        if (item) results.push(item);
      }
      return { results, skippedCount: skipped };
    }

    const single = await this.importFile(a, input, source);
    return { results: [single], skippedCount: 0 };
  }

  async importFile(
    a: ActorContext,
    input: MailAttachment,
    source?: Source,
    unsupportedReasonOverride?: string
  ): Promise<{ invoice: PoolInvoiceView; duplicate: boolean }> {
    if (this.closing) throw new AppError('CONFLICT_ERROR', '服务正在重启，请稍后重试');
    const checked = inspectUploadedFile(input.buffer, input.originalName, input.mimeType, this.limits);
    const previous = this.repo.invoicePool.findHash(a, checked.sha256);
    if (previous) return { invoice: poolView(previous), duplicate: true };
    if (checked.status === 'INVALID') {
      throw new AppError('VALIDATION_ERROR', checked.errorMessage || '无效的发票文件');
    }
    const storageKey = this.storage.saveOriginal(
      input.buffer,
      checked.status === 'VALID' ? checked.extension : '.bin'
    );
    const id = `POOL-${randomUUID()}`;
    const mailSource: PoolAsset['source'] = source
      ? source.provider === 'qq'
        ? 'qq_mail'
        : 'mail'
      : 'upload';
    const asset: PoolAsset = {
      id,
      originalName: checked.safeOriginalName,
      mimeType: checked.detectedMimeType,
      sizeBytes: checked.sizeBytes,
      sha256: checked.sha256,
      storageKey,
      pageCount: checked.pageCount,
      status: checked.status === 'VALID' ? 'RECOGNIZING' : 'UNSUPPORTED',
      errorMessage: unsupportedReasonOverride ?? checked.errorMessage ?? null,
      source: mailSource,
      mailSubject: source?.subject ?? null,
      mailFrom: source?.from ?? null,
      mailReceivedAt: source?.receivedAt ?? null,
      invoice: null,
      duplicateOfId: null,
      linkedTaskId: null,
      usedTaskId: null,
      taskStatus: null,
      approvalStatus: null,
      createdAt: new Date().toISOString(),
    };
    try {
      this.repo.invoicePool.insert(a, asset, source?.key ?? null);
    } catch (err) {
      this.storage.deleteFile?.(storageKey);
      throw err;
    }
    return {
      invoice: asset.status === 'UNSUPPORTED' ? poolView(asset) : await this.recognize(a, id),
      duplicate: false,
    };
  }

  recognize(a: ActorContext, id: string): Promise<PoolInvoiceView> {
    const p = this.get(a, id);
    this.assertAvailable(p);
    if (p.status === 'UNSUPPORTED') {
      throw new AppError('UNSUPPORTED', '该格式暂不支持自动识别，请上传 PDF 或图片版本');
    }
    const job = this.recognition.get(id);
    if (job) return job;
    this.repo.invoicePool.updateRecognition(a, id, 'RECOGNIZING', p.invoice, null, p.duplicateOfId);
    const promise = this.recognizeFile(a, p).finally(() => this.recognition.delete(id));
    this.recognition.set(id, promise);
    return promise;
  }

  private async recognizeFile(a: ActorContext, p: PoolAsset): Promise<PoolInvoiceView> {
    try {
      const file = this.asFile(a, p, p.id);
      const inv = await this.pipeline.recognizeFile({
        taskId: p.id,
        file,
        buffer: this.storage.readFile(p.storageKey),
        allowMockSampleLookup: false,
      });
      const { taskId: _task, fileIds: _files, ...data } = inv;
      this.repo.invoicePool.updateRecognition(
        a,
        p.id,
        inv.status === 'RECOGNIZED' ? 'READY' : inv.status === 'FAILED' ? 'FAILED' : 'NEEDS_REVIEW',
        data,
        null,
        this.repo.invoicePool.findBusinessDuplicate(a, p.id, data)
      );
    } catch {
      this.repo.invoicePool.updateRecognition(
        a,
        p.id,
        'FAILED',
        p.invoice,
        '识别失败，原件已保存，可稍后重试',
        p.duplicateOfId
      );
    }
    return poolView(this.get(a, p.id));
  }

  private assertAvailable(p: PoolAsset): void {
    if (p.linkedTaskId || p.usedTaskId) throw new AppError('CONFLICT_ERROR', '该发票已被报销任务使用');
  }
  readOriginal(a: ActorContext, id: string): { file: PoolInvoiceView; buffer: Buffer } {
    const p = this.get(a, id);
    return { file: poolView(p), buffer: this.storage.readFile(p.storageKey) };
  }
  remove(a: ActorContext, id: string): void {
    const p = this.get(a, id);
    this.assertAvailable(p);
    if (this.recognition.has(id)) throw new AppError('CONFLICT_ERROR', '发票正在识别，请稍后删除');
    if (!this.repo.invoicePool.remove(a, id)) throw new AppError('CONFLICT_ERROR', '发票正在被使用');
    this.storage.deleteFile?.(p.storageKey);
  }
  patch(a: ActorContext, id: string, fields: Partial<PoolInvoiceData>): PoolInvoiceView {
    const p = this.get(a, id);
    this.assertAvailable(p);
    if (this.recognition.has(id) || p.status === 'UNSUPPORTED' || !p.invoice) {
      throw new AppError('CONFLICT_ERROR', '请先完成可支持文件的识别');
    }
    const candidate: Invoice = {
      ...p.invoice,
      ...fields,
      id: p.invoice.id,
      taskId: p.id,
      fileIds: [p.id],
      updatedAt: new Date().toISOString(),
    };
    const checked = validateInvoiceRecord(candidate, { fileMimeType: p.mimeType });
    const { taskId: _t, fileIds: _f, ...data } = {
      ...candidate,
      status: checked.status,
      issues: checked.issues,
    };
    this.repo.invoicePool.updateRecognition(
      a,
      id,
      checked.status === 'RECOGNIZED' ? 'READY' : 'NEEDS_REVIEW',
      data,
      null,
      this.repo.invoicePool.findBusinessDuplicate(a, id, data)
    );
    return poolView(this.get(a, id));
  }
  async createDraft(a: ActorContext, ids: string[], purpose: string): Promise<TaskDetailResponse> {
    if (!ids.length || ids.length > this.limits.maxFilesPerTask || new Set(ids).size !== ids.length) {
      throw new AppError('VALIDATION_ERROR', `请选择 1 至 ${this.limits.maxFilesPerTask} 张不同发票`);
    }
    const pool = ids.map((id) => this.get(a, id));
    for (const p of pool) {
      this.assertAvailable(p);
      if (p.duplicateOfId) throw new AppError('CONFLICT_ERROR', '选中的发票有票号重复，请核对后处理');
      if (!p.invoice || !['READY', 'NEEDS_REVIEW'].includes(p.status)) {
        throw new AppError('CONFLICT_ERROR', '请先完成发票识别');
      }
    }
    const copiedKeys: string[] = [];
    let taskId: string;
    try {
      taskId = this.repo.withTransaction(() => {
        const detail = this.reimbursement.createTask(a, purpose);
        for (const p of pool) {
          if (!this.repo.invoicePool.reserve(a, p.id, detail.task.id)) {
            throw new AppError('CONFLICT_ERROR', '发票已被其他操作使用，请刷新');
          }
          const { file } = this.reimbursement.uploadFile(a, detail.task.id, {
            originalName: p.originalName,
            mimeType: p.mimeType,
            buffer: this.storage.readFile(p.storageKey),
          });
          copiedKeys.push(file.storageKey);
          this.repo.upsertInvoiceRecord({
            ...p.invoice!,
            id: `INV-${randomUUID()}`,
            taskId: detail.task.id,
            fileIds: [file.id],
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          });
        }
        return detail.task.id;
      });
    } catch (err) {
      for (const key of copiedKeys) this.storage.deleteFile?.(key);
      throw err;
    }
    try {
      return await this.reimbursement.recognizeTask(a, taskId, { reuseRecognized: true });
    } catch {
      this.repo.updateTaskStatus(taskId, 'NEEDS_INPUT');
      return this.reimbursement.getTaskDetail(a, taskId);
    }
  }
  private asFile(a: ActorContext, p: PoolAsset, taskId: string): InvoiceFileRecord {
    return {
      id: p.id,
      taskId,
      environment: a.environment,
      originalName: p.originalName,
      mimeType: p.mimeType,
      detectedMimeType: p.mimeType,
      sizeBytes: p.sizeBytes,
      sha256: p.sha256,
      storageKey: p.storageKey,
      derivedStorageKey: null,
      pageCount: p.pageCount,
      status: 'STORED',
      errorMessage: null,
      isMockSample: false,
      createdAt: p.createdAt,
    };
  }
  mailboxStatus(a: ActorContext): MailboxStatus {
    const m = this.repo.invoicePool.getMailbox(a);
    return {
      bound: !!m,
      email: m?.email ?? null,
      provider: m?.provider ?? null,
      syncing: m?.syncing ?? false,
      lastSyncAt: m?.lastSyncAt ?? null,
      lastError: m?.lastError ?? null,
      summary: m?.summary ?? null,
    };
  }
  async bindMailbox(
    a: ActorContext,
    email: string,
    authorizationCode: string,
    provider?: MailboxProviderId | null
  ): Promise<MailboxStatus> {
    const parsed = mailboxInput(email, authorizationCode, provider);
    const key = ownerKey(a);
    if (this.busy.has(key) || this.syncJobs.has(key)) {
      throw new AppError('CONFLICT_ERROR', '邮箱正在连接或同步，请稍后重试');
    }
    this.busy.add(key);
    try {
      try {
        await this.connector.verify({
          email: parsed.email,
          provider: parsed.provider,
          authorizationCode: parsed.authorizationCode,
        });
      } catch {
        throw new AppError('AUTH_ERROR', '邮箱连接失败，请检查 IMAP 是否开启、授权码/安全密码是否有效及服务器网络');
      }
      const encrypted = this.vault.encrypt(parsed.authorizationCode, context(a, parsed.email));
      try {
        this.repo.invoicePool.saveMailbox(a, parsed.email, encrypted, parsed.provider);
      } catch {
        throw new AppError('CONFLICT_ERROR', '该邮箱已被绑定或暂时无法保存，请联系管理员');
      }
      return this.mailboxStatus(a);
    } finally {
      this.busy.delete(key);
    }
  }
  async testMailbox(
    a: ActorContext,
    email: string,
    authorizationCode: string,
    provider?: MailboxProviderId | null
  ): Promise<void> {
    const parsed = mailboxInput(email, authorizationCode, provider);
    const key = ownerKey(a);
    if (this.busy.has(key) || this.syncJobs.has(key)) {
      throw new AppError('CONFLICT_ERROR', '邮箱正在连接或同步，请稍后重试');
    }
    this.busy.add(key);
    try {
      await this.connector.verify({
        email: parsed.email,
        provider: parsed.provider,
        authorizationCode: parsed.authorizationCode,
      });
    } catch {
      throw new AppError('AUTH_ERROR', '邮箱连接失败，请检查 IMAP 是否开启、授权码/安全密码是否有效及服务器网络');
    } finally {
      this.busy.delete(key);
    }
  }
  async unbindMailbox(a: ActorContext): Promise<void> {
    const key = ownerKey(a);
    if (this.busy.has(key) || this.syncJobs.has(key)) {
      throw new AppError('CONFLICT_ERROR', '邮箱正在同步，请完成后再解绑');
    }
    this.repo.invoicePool.deleteMailbox(a);
  }
  syncMailbox(a: ActorContext): Promise<MailSyncSummary> {
    const key = ownerKey(a);
    const running = this.syncJobs.get(key);
    if (running) return running.promise;
    if (this.busy.has(key) || this.closing) {
      throw new AppError('CONFLICT_ERROR', '邮箱暂时不可操作，请稍后再试');
    }
    const mailbox = this.repo.invoicePool.getMailbox(a);
    if (!mailbox) throw new AppError('NOT_CONFIGURED', '请先绑定个人邮箱');
    const abort = new AbortController();
    const summary = emptySummary();
    this.repo.invoicePool.updateSync(a, { syncing: true, summary });
    const promise = Promise.resolve().then(async () => {
      try {
        const authorizationCode = this.vault.decrypt(
          mailbox.encryptedCode,
          context(a, mailbox.email)
        );
        for await (const message of this.connector.scan({
          email: mailbox.email,
          provider: mailbox.provider,
          authorizationCode,
          uidValidity: mailbox.uidValidity,
          lastUid: mailbox.lastUid,
          signal: abort.signal,
        })) {
          abort.signal.throwIfAborted();
          summary.scanned += 1;
          summary.skipped += message.skipped ?? 0;
          summary.hasMore = message.hasMore ?? false;
          for (const attachment of message.attachments) {
            try {
              const expanded = await this.importFileOrArchive(a, attachment, {
                provider: mailbox.provider,
                subject: message.subject.slice(0, 300),
                from: message.from.slice(0, 254),
                receivedAt: message.receivedAt,
                key: `${mailbox.email}:INBOX:${message.uidValidity}:${message.uid}`,
              });
              summary.skipped += expanded.skippedCount;
              for (const res of expanded.results) {
                if (res.duplicate) summary.duplicates += 1;
                else summary.imported += 1;
                if (res.invoice.status === 'FAILED') summary.failed += 1;
              }
            } catch (error) {
              if (error instanceof AppError && error.code === 'VALIDATION_ERROR') {
                summary.skipped += 1;
                continue;
              }
              throw error;
            }
          }
          this.repo.invoicePool.checkpoint(a, message.uidValidity, message.uid);
          this.repo.invoicePool.updateSync(a, { syncing: true, summary });
        }
        this.repo.invoicePool.updateSync(a, { syncing: false, summary, finished: true });
        return summary;
      } catch {
        const message = '同步未完成，请检查邮箱授权和网络后重试，已导入的发票会保留';
        this.repo.invoicePool.updateSync(a, { syncing: false, summary, lastError: message });
        throw new AppError('RETRYABLE_READ_ERROR', message);
      } finally {
        this.syncJobs.delete(key);
      }
    });
    this.syncJobs.set(key, { promise, abort });
    return promise;
  }
  async close(): Promise<void> {
    this.closing = true;
    for (const job of this.syncJobs.values()) job.abort.abort();
    await Promise.allSettled([
      ...Array.from(this.syncJobs.values(), (j) => j.promise),
      ...this.recognition.values(),
    ]);
  }
}
