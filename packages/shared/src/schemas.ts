import { z } from 'zod';
import { isValidMoney } from './money.js';

export const environmentSchema = z.enum(['mock', 'sandbox', 'production']);

export const moneySchema = z
  .string()
  .refine((v) => isValidMoney(v), { message: '金额必须为合法十进制定点字符串（最多两位小数）' });

export const createTaskBodySchema = z.object({
  purpose: z.string().max(500).optional().default(''),
});

export const patchInvoiceSchema = z.object({
  invoiceId: z.string().min(1),
  invoiceType: z.string().nullable().optional(),
  invoiceNumber: z.string().max(64).nullable().optional(),
  invoiceCode: z.string().max(64).nullable().optional(),
  invoiceDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/, '日期格式需为 YYYY-MM-DD')
    .nullable()
    .optional(),
  buyerName: z.string().max(200).nullable().optional(),
  buyerTaxNumber: z.string().max(64).nullable().optional(),
  sellerName: z.string().max(200).nullable().optional(),
  sellerTaxNumber: z.string().max(64).nullable().optional(),
  goodsName: z.string().max(300).nullable().optional(),
  amount: moneySchema.nullable().optional(),
  taxAmount: moneySchema.nullable().optional(),
  totalAmount: moneySchema.nullable().optional(),
  currency: z.string().min(3).max(8).optional(),
});

export const patchDraftItemSchema = z.object({
  id: z.string().min(1),
  invoiceIds: z.array(z.string()).default([]),
  categoryId: z.string().nullable().optional(),
  purpose: z.string().max(500).optional(),
  amount: moneySchema.nullable().optional(),
  currency: z.string().min(3).max(8).optional(),
  fields: z.record(z.unknown()).optional(),
  categoryChangeReason: z.string().max(300).optional(),
});

export const patchDraftBodySchema = z.object({
  expectedRevision: z.number().int().positive(),
  purpose: z.string().max(500).optional(),
  legalEntityId: z.string().max(100).optional(),
  items: z.array(patchDraftItemSchema).optional(),
  invoices: z.array(patchInvoiceSchema).optional(),
});

export const confirmTaskBodySchema = z.object({
  token: z.string().min(1),
  nonce: z.string().min(1),
  expectedRevision: z.number().int().positive(),
  confirmedByUser: z.literal(true),
});

export const labOperationBodySchema = z.object({
  confirmWrite: z.boolean().optional().default(false),
  payload: z.record(z.unknown()).optional().default({}),
});

export const createRuleBodySchema = z.object({
  id: z.string().optional(),
  categoryId: z.string().min(1),
  keywords: z.array(z.string().min(1)).default([]),
  goodsPatterns: z.array(z.string().min(1)).default([]),
  priority: z.number().int().min(1).max(1000).default(100),
  requiresPurposeDisambiguation: z.boolean().default(false),
  disambiguationQuestion: z.string().nullable().default(null),
  enabled: z.boolean().default(true),
});

export const createAnalysisRunBodySchema = z.object({
  userNote: z.string().trim().max(1000).optional(),
  scenario: z.string().trim().max(64).optional(),
  forceRecompute: z.boolean().optional().default(false),
});

export const patchEventsBodySchema = z.object({
  expectedRevision: z.number().int().positive(),
  events: z
    .array(
      z.object({
        id: z.string().trim().max(64).optional(),
        title: z.string().trim().min(1).max(120),
        scenario: z.string().trim().max(64).nullable().optional(),
        invoiceIds: z.array(z.string().min(1)).min(1),
        travelApplicationId: z.string().trim().max(64).nullable().optional(),
      })
    )
    .min(1),
});

export const submitAnswersBodySchema = z.object({
  expectedRevision: z.number().int().positive(),
  scenario: z.string().trim().max(64).optional(),
  answers: z
    .array(
      z.object({
        field: z.string().trim().min(1).max(80),
        value: z.union([z.string().max(500), z.number(), z.boolean()]),
        scope: z.enum(['task', 'event', 'item']).optional().default('task'),
        targetIds: z.array(z.string().min(1)).optional(),
        eventId: z.string().trim().max(64).nullable().optional(),
      })
    )
    .min(1),
});

export const confirmMemoryCandidateBodySchema = z.object({
  action: z.enum(['confirm', 'disable']).default('confirm'),
});

export const reviewFeedbackBodySchema = z.object({
  outcomeStatus: z.enum(['FINANCE_CONFIRMED', 'FINANCE_REJECTED']),
  reasonCode: z.string().trim().max(64).optional(),
  note: z.string().trim().max(300).optional(),
});
