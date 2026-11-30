import { createHash, randomBytes } from 'node:crypto';
import {
  maskString,
  sumMoney,
  type ConfirmationSummary,
  type EmployeeProfile,
  type ExpenseCategory,
  type Invoice,
  type ReimbursementDraft,
} from '@ai-reimbursement/shared';

export function buildConfirmationSummary(input: {
  draft: ReimbursementDraft;
  employee: EmployeeProfile;
  legalEntityName: string;
  categories: ExpenseCategory[];
  invoices: Invoice[];
}): ConfirmationSummary {
  const catMap = new Map(input.categories.map((c) => [c.id, c.name]));
  const invMap = new Map(input.invoices.map((i) => [i.id, i]));
  const sources = new Set<string>();

  const items = input.draft.items.map((item) => {
    const linkedInvoices = item.invoiceIds
      .map((id) => invMap.get(id))
      .filter((x): x is Invoice => Boolean(x));
    for (const inv of linkedInvoices) {
      sources.add(inv.source);
    }
    return {
      itemId: item.id,
      categoryId: item.categoryId ?? '',
      categoryName: (item.categoryId ? catMap.get(item.categoryId) : undefined) ?? '未分类',
      purpose: item.purpose || input.draft.purpose,
      amount: item.amount ?? '0.00',
      invoiceCount: linkedInvoices.length,
      invoiceNumbersMasked: linkedInvoices.map((inv) =>
        inv.invoiceNumber ? maskString(inv.invoiceNumber) : '[待补录票号]'
      ),
      fields: item.fields,
    };
  });

  const totalAmount = sumMoney(items.map((i) => i.amount));
  const payloadForHash = {
    taskId: input.draft.taskId,
    revision: input.draft.revision,
    environment: input.draft.actor.environment,
    actor: input.draft.actor,
    purpose: input.draft.purpose,
    totalAmount,
    currency: input.draft.currency,
    schemaVersion: input.draft.schemaVersion,
    policyVersion: input.draft.policyVersion,
    items,
  };

  const summaryHash = createHash('sha256')
    .update(JSON.stringify(payloadForHash))
    .digest('hex');

  return {
    taskId: input.draft.taskId,
    revision: input.draft.revision,
    environment: input.draft.actor.environment,
    isMock: input.draft.actor.environment === 'mock',
    actor: input.draft.actor,
    employeeName: input.employee.name,
    legalEntityName: input.legalEntityName,
    purpose: input.draft.purpose,
    totalAmount,
    currency: input.draft.currency,
    schemaVersion: input.draft.schemaVersion,
    policyVersion: input.draft.policyVersion,
    items,
    dataSources: [...sources],
    summaryHash,
  };
}

export function generateConfirmationCredentials(ttlMs = 10 * 60 * 1000): {
  token: string;
  nonce: string;
  expiresAt: string;
} {
  return {
    token: `CFM-${randomBytes(20).toString('hex')}`,
    nonce: randomBytes(16).toString('hex'),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
  };
}
