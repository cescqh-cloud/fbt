import { createHash, randomUUID } from 'node:crypto';
import {
  AppError,
  isValidMoney,
  sumMoney,
  type EventEvidenceLevel,
  type ExpenseCategory,
  type Invoice,
  type ReimbursementDraft,
  type ReimbursementEventGroup,
} from '@ai-reimbursement/shared';

function stableEventId(invoiceIds: string[]): string {
  const key = [...invoiceIds].sort().join('|');
  return `EVT-${createHash('sha256').update(key).digest('hex').slice(0, 8).toUpperCase()}`;
}

function daysBetween(dateA: string | null, dateB: string | null): number | null {
  if (!dateA || !dateB) return null;
  const tA = Date.parse(`${dateA.slice(0, 10)}T00:00:00Z`);
  const tB = Date.parse(`${dateB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(tA) || !Number.isFinite(tB)) return null;
  return Math.abs(Math.round((tA - tB) / (24 * 3600 * 1000)));
}

function classifyInvoiceDomain(inv: Invoice, categoryName?: string): string {
  const text = `${inv.goodsName ?? ''} ${inv.sellerName ?? ''} ${categoryName ?? ''}`;
  if (/住宿|酒店|宾馆|客栈|民宿/.test(text)) return 'hotel';
  if (/机票|航空|铁路|火车|高铁|客运|网约车|出租车|滴滴|高德|交通|打车|通行/.test(text)) {
    return 'transport';
  }
  if (/餐饮|餐费|餐厅|酒楼|饭店|食品|咖啡|茶/.test(text)) return 'dining';
  if (/加油|燃油|汽油|柴油|充电|停车/.test(text)) return 'vehicle';
  if (/办公|文具|打印|耗材|快递/.test(text)) return 'office';
  return 'general';
}

function isTravelComplementary(a: string, b: string): boolean {
  const travelDomains = new Set(['hotel', 'transport']);
  return travelDomains.has(a) && travelDomains.has(b) && a !== b;
}

function normalizeSellerKey(sellerName: string | null): string {
  if (!sellerName) return '';
  return sellerName.trim().toLowerCase().replace(/\s+/g, '');
}

function computeDateRange(invoices: Invoice[]): { start: string | null; end: string | null } {
  const dates = invoices
    .map((inv) => inv.invoiceDate?.slice(0, 10) ?? null)
    .filter((d): d is string => Boolean(d))
    .sort();
  if (dates.length === 0) return { start: null, end: null };
  return { start: dates[0]!, end: dates[dates.length - 1]! };
}

function computeEventTotal(invoices: Invoice[]): string {
  const validAmounts = invoices
    .map((inv) => inv.totalAmount)
    .filter((amt): amt is string => Boolean(amt && isValidMoney(amt)));
  return sumMoney(validAmounts);
}

function buildEventTitle(params: {
  invoices: Invoice[];
  scenario?: string | null;
  travelApplicationId?: string | null;
  categoryNameByInvoiceId: Map<string, string>;
}): string {
  const { invoices, scenario, travelApplicationId, categoryNameByInvoiceId } = params;
  const range = computeDateRange(invoices);
  const datePart = range.start ? range.start.slice(5) : '';
  if (travelApplicationId) {
    return datePart
      ? `差旅报销（${travelApplicationId} · ${datePart}）`
      : `差旅报销（${travelApplicationId}）`;
  }
  if (scenario === 'business_travel') {
    return datePart ? `出差报销事件（${datePart}）` : '出差报销事件';
  }
  if (scenario === 'client_entertainment') {
    return datePart ? `客户招待事件（${datePart}）` : '客户招待事件';
  }
  if (scenario === 'city_commute') {
    return datePart ? `市内公务出行（${datePart}）` : '市内公务出行';
  }
  const first = invoices[0];
  const catName = first ? categoryNameByInvoiceId.get(first.id) : undefined;
  const seller = first?.sellerName?.trim();
  const baseLabel =
    catName ||
    first?.goodsName?.replace(/\*[^*]+\*/g, '').trim() ||
    seller ||
    '待整理报销事件';
  if (invoices.length === 1) {
    return datePart ? `${baseLabel}（${datePart}）` : baseLabel;
  }
  return datePart
    ? `${baseLabel}等 ${invoices.length} 张（${datePart}）`
    : `${baseLabel}等 ${invoices.length} 张`;
}

/**
 * 构建报销业务事件建议层（M1.5.2 3.3）：
 * - 若员工已手动确认/锁定事件归组且覆盖当前全部有效票据，则尊重员工选择仅同步金额与明细映射；
 * - 硬约束：不自动跨不兼容购方税号/法人、不跨币种、不跨不同出差申请单合并；
 * - 缺失关键日期/供应商信息保留独立组，绝不把所有同日不相关发票强行合并；
 * - 校验每张有效发票恰好出现一次且合计金额精确守恒。
 */
export function buildEventGroupCandidates(params: {
  draft: ReimbursementDraft;
  invoices: Invoice[];
  categories: ExpenseCategory[];
  userNote?: string | null;
  scenario?: string | null;
}): ReimbursementEventGroup[] {
  const { draft, invoices, categories, userNote, scenario } = params;
  const validInvoices = invoices.filter((inv) => inv.status !== 'FAILED');
  if (validInvoices.length === 0) return [];

  const invById = new Map(validInvoices.map((inv) => [inv.id, inv]));
  const catById = new Map(categories.map((c) => [c.id, c.name]));
  const itemIdsByInvoiceId = new Map<string, string[]>();
  const travelAppByInvoiceId = new Map<string, string>();
  const categoryNameByInvoiceId = new Map<string, string>();

  for (const item of draft.items) {
    const travelApp =
      typeof item.fields.travelApplicationId === 'string' &&
      item.fields.travelApplicationId.trim()
        ? item.fields.travelApplicationId.trim()
        : null;
    const catName = item.categoryId ? catById.get(item.categoryId) : undefined;
    for (const invId of item.invoiceIds) {
      const list = itemIdsByInvoiceId.get(invId) ?? [];
      list.push(item.id);
      itemIdsByInvoiceId.set(invId, list);
      if (travelApp) travelAppByInvoiceId.set(invId, travelApp);
      if (catName) categoryNameByInvoiceId.set(invId, catName);
    }
  }

  // 若员工已手动锁定事件分组，且仍覆盖当前全部有效发票，保留手动分组并刷新派生字段
  if (draft.events && draft.events.some((ev) => ev.userLocked)) {
    const covered = new Set<string>();
    const preserved: ReimbursementEventGroup[] = [];
    for (const ev of draft.events) {
      const keptIds = ev.invoiceIds.filter((id) => invById.has(id) && !covered.has(id));
      if (keptIds.length === 0) continue;
      for (const id of keptIds) covered.add(id);
      const groupInvs = keptIds.map((id) => invById.get(id)!);
      const itemIds = [
        ...new Set(keptIds.flatMap((id) => itemIdsByInvoiceId.get(id) ?? [])),
      ];
      preserved.push({
        ...ev,
        invoiceIds: keptIds,
        itemIds,
        totalAmount: computeEventTotal(groupInvs),
        invoiceCount: keptIds.length,
        currency: groupInvs[0]?.currency || draft.currency || 'CNY',
        legalEntityId: draft.actor.legalEntityId,
        dateRange: computeDateRange(groupInvs),
      });
    }
    // 新增但尚未落入旧手动分组的发票各自保持独立组，不擅自并入员工已锁定分组
    for (const inv of validInvoices) {
      if (!covered.has(inv.id)) {
        preserved.push({
          id: `EVT-${randomUUID().slice(0, 8).toUpperCase()}`,
          title: buildEventTitle({
            invoices: [inv],
            scenario: scenario ?? null,
            travelApplicationId: travelAppByInvoiceId.get(inv.id) ?? null,
            categoryNameByInvoiceId,
          }),
          scenario: scenario ?? null,
          invoiceIds: [inv.id],
          itemIds: itemIdsByInvoiceId.get(inv.id) ?? [],
          totalAmount: computeEventTotal([inv]),
          invoiceCount: 1,
          currency: inv.currency || draft.currency || 'CNY',
          legalEntityId: draft.actor.legalEntityId,
          travelApplicationId: travelAppByInvoiceId.get(inv.id) ?? null,
          dateRange: computeDateRange([inv]),
          evidenceLevel: 'single',
          evidence: ['新增发票保持独立事件组，待您确认归并'],
          userLocked: false,
        });
      }
    }
    return preserved;
  }

  const combinedNote = `${draft.purpose ?? ''} ${userNote ?? ''}`.trim();
  const explicitSameTripNote = /同一?趟|本次出差|这次出差|一起报|同一次/.test(combinedNote);

  interface Bucket {
    invoices: Invoice[];
    buyerTaxKey: string;
    currency: string;
    travelApplicationId: string | null;
    evidenceLevel: EventEvidenceLevel;
    evidence: Set<string>;
  }

  const buckets: Bucket[] = [];

  for (const inv of validInvoices) {
    const buyerTaxKey = (inv.buyerTaxNumber ?? '').trim().toUpperCase();
    const currency = (inv.currency || draft.currency || 'CNY').toUpperCase();
    const travelApp = travelAppByInvoiceId.get(inv.id) ?? null;
    const sellerKey = normalizeSellerKey(inv.sellerName);
    const domain = classifyInvoiceDomain(inv, categoryNameByInvoiceId.get(inv.id));

    let matchedBucket: Bucket | null = null;
    let matchedLevel: EventEvidenceLevel = 'single';
    let matchedReason = '';

    for (const bucket of buckets) {
      // 硬约束 1：币种不同绝不合并
      if (bucket.currency !== currency) continue;
      // 硬约束 2：两票都有明确购方税号且不一致（不同法人主体）绝不合并
      if (bucket.buyerTaxKey && buyerTaxKey && bucket.buyerTaxKey !== buyerTaxKey) {
        continue;
      }
      // 硬约束 3：明确属于不同出差申请单绝不合并
      if (
        bucket.travelApplicationId &&
        travelApp &&
        bucket.travelApplicationId !== travelApp
      ) {
        continue;
      }

      // 强证据 1：相同已确认出差申请单号
      if (travelApp && bucket.travelApplicationId === travelApp) {
        matchedBucket = bucket;
        matchedLevel = 'strong';
        matchedReason = `关联同一出差申请单 ${travelApp}`;
        break;
      }

      // 若缺少日期和供应商信息，保持独立组，不猜测合并
      if (!inv.invoiceDate && !sellerKey) continue;

      const refInv = bucket.invoices[0]!;
      const gapDays = daysBetween(refInv.invoiceDate, inv.invoiceDate);
      const refSellerKey = normalizeSellerKey(refInv.sellerName);
      const refDomain = classifyInvoiceDomain(
        refInv,
        categoryNameByInvoiceId.get(refInv.id)
      );

      // 弱证据 1：同一供应商且开票日期接近（≤3 天，如多次网约车）
      if (sellerKey && sellerKey === refSellerKey && gapDays !== null && gapDays <= 3) {
        matchedBucket = bucket;
        matchedLevel = 'weak';
        matchedReason = `相同供应商「${inv.sellerName}」且开票日期相近（间隔 ${gapDays} 天）`;
        break;
      }

      // 强/弱证据 2：差旅互补费用（交通 + 住宿），日期接近（≤2 天）且存在明确出差语境或场景
      if (
        isTravelComplementary(refDomain, domain) &&
        gapDays !== null &&
        gapDays <= 2 &&
        (scenario === 'business_travel' || explicitSameTripNote || /出差|差旅/.test(combinedNote))
      ) {
        matchedBucket = bucket;
        matchedLevel = explicitSameTripNote || scenario === 'business_travel' ? 'strong' : 'weak';
        matchedReason = `同趟差旅互补费用（交通与住宿，日期间隔 ${gapDays} 天）`;
        break;
      }
    }

    if (matchedBucket) {
      matchedBucket.invoices.push(inv);
      if (!matchedBucket.buyerTaxKey && buyerTaxKey) {
        matchedBucket.buyerTaxKey = buyerTaxKey;
      }
      if (!matchedBucket.travelApplicationId && travelApp) {
        matchedBucket.travelApplicationId = travelApp;
      }
      if (matchedLevel === 'strong') {
        matchedBucket.evidenceLevel = 'strong';
      } else if (matchedBucket.evidenceLevel === 'single') {
        matchedBucket.evidenceLevel = matchedLevel;
      }
      if (matchedReason) matchedBucket.evidence.add(matchedReason);
    } else {
      buckets.push({
        invoices: [inv],
        buyerTaxKey,
        currency,
        travelApplicationId: travelApp,
        evidenceLevel: travelApp ? 'strong' : 'single',
        evidence: new Set(
          travelApp
            ? [`关联出差申请单 ${travelApp}`]
            : ['单票独立归组（不自动合并无关同日发票）']
        ),
      });
    }
  }

  return buckets.map((bucket) => {
    const ids = bucket.invoices.map((i) => i.id);
    const itemIds = [...new Set(ids.flatMap((id) => itemIdsByInvoiceId.get(id) ?? []))];
    return {
      id: stableEventId(ids),
      title: buildEventTitle({
        invoices: bucket.invoices,
        scenario: scenario ?? null,
        travelApplicationId: bucket.travelApplicationId,
        categoryNameByInvoiceId,
      }),
      scenario: scenario ?? null,
      invoiceIds: ids,
      itemIds,
      totalAmount: computeEventTotal(bucket.invoices),
      invoiceCount: ids.length,
      currency: bucket.currency,
      legalEntityId: draft.actor.legalEntityId,
      travelApplicationId: bucket.travelApplicationId,
      dateRange: computeDateRange(bucket.invoices),
      evidenceLevel: bucket.evidenceLevel,
      evidence: [...bucket.evidence],
      userLocked: false,
    };
  });
}

/**
 * 校验并规范化员工手工调整后的报销事件分组（合并/拆分/改名）：
 * 1. 所有有效发票必须恰好出现一次（无遗漏、无重复）；
 * 2. 禁止引用失败发票或跨任务非法发票 ID；
 * 3. 禁止跨不同币种合并同一事件；
 * 4. 校验所有事件金额累加与有效发票总额守恒。
 */
export function validateAndNormalizeUserEvents(params: {
  draft: ReimbursementDraft;
  invoices: Invoice[];
  requestedEvents: Array<{
    id?: string;
    title: string;
    scenario?: string | null;
    invoiceIds: string[];
    travelApplicationId?: string | null;
  }>;
}): ReimbursementEventGroup[] {
  const { draft, invoices, requestedEvents } = params;
  const validInvoices = invoices.filter((inv) => inv.status !== 'FAILED');
  if (validInvoices.length === 0) {
    throw new AppError('VALIDATION_ERROR', '当前任务没有可归组的有效发票');
  }

  const validById = new Map(validInvoices.map((inv) => [inv.id, inv]));
  const itemIdsByInvoiceId = new Map<string, string[]>();
  for (const item of draft.items) {
    for (const invId of item.invoiceIds) {
      const list = itemIdsByInvoiceId.get(invId) ?? [];
      list.push(item.id);
      itemIdsByInvoiceId.set(invId, list);
    }
  }

  const seen = new Set<string>();
  const normalized: ReimbursementEventGroup[] = [];

  for (const ev of requestedEvents) {
    const groupInvs: Invoice[] = [];
    const currencies = new Set<string>();
    const buyerTaxes = new Set<string>();

    for (const invId of ev.invoiceIds) {
      const inv = validById.get(invId);
      if (!inv) {
        throw new AppError(
          'VALIDATION_ERROR',
          `事件「${ev.title}」包含不存在、不属于本任务或识别失败的发票 ${invId}`
        );
      }
      if (seen.has(invId)) {
        throw new AppError(
          'VALIDATION_ERROR',
          `发票 ${invId} 重复出现在多个报销事件中，每张发票只能归属一个事件`
        );
      }
      seen.add(invId);
      groupInvs.push(inv);
      currencies.add((inv.currency || draft.currency || 'CNY').toUpperCase());
      if (inv.buyerTaxNumber?.trim()) {
        buyerTaxes.add(inv.buyerTaxNumber.trim().toUpperCase());
      }
    }

    if (currencies.size > 1) {
      throw new AppError(
        'VALIDATION_ERROR',
        `事件「${ev.title}」包含不同币种发票，禁止跨币种合并`
      );
    }
    if (buyerTaxes.size > 1) {
      throw new AppError(
        'VALIDATION_ERROR',
        `事件「${ev.title}」包含不同购方税号（法人主体）的发票，禁止跨法人合并`
      );
    }

    const itemIds = [
      ...new Set(ev.invoiceIds.flatMap((id) => itemIdsByInvoiceId.get(id) ?? [])),
    ];
    normalized.push({
      id: ev.id?.trim() || `EVT-${randomUUID().slice(0, 8).toUpperCase()}`,
      title: ev.title.trim(),
      scenario: ev.scenario ?? null,
      invoiceIds: [...ev.invoiceIds],
      itemIds,
      totalAmount: computeEventTotal(groupInvs),
      invoiceCount: groupInvs.length,
      currency: [...currencies][0] ?? draft.currency ?? 'CNY',
      legalEntityId: draft.actor.legalEntityId,
      travelApplicationId: ev.travelApplicationId?.trim() || null,
      dateRange: computeDateRange(groupInvs),
      evidenceLevel: 'manual',
      evidence: ['员工手动确认的事件归组'],
      userLocked: true,
    });
  }

  // 硬校验：绝不允许漏掉任何一张有效发票
  const missing = validInvoices.filter((inv) => !seen.has(inv.id));
  if (missing.length > 0) {
    throw new AppError(
      'VALIDATION_ERROR',
      `以下有效发票未归入任何事件（禁止遗漏）：${missing.map((m) => m.id).join(', ')}`
    );
  }

  // 硬校验：总金额守恒
  const expectedTotal = computeEventTotal(validInvoices);
  const groupedTotal = sumMoney(normalized.map((e) => e.totalAmount));
  if (expectedTotal !== groupedTotal) {
    throw new AppError(
      'VALIDATION_ERROR',
      `事件归组合计金额 (${groupedTotal}) 与有效发票总额 (${expectedTotal}) 不守恒`
    );
  }

  return normalized;
}
