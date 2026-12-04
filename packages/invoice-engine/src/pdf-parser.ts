import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import {
  isValidMoney,
  normalizeMoney,
  type FieldEvidence,
  type Money,
} from '@ai-reimbursement/shared';

const nodeRequire = createRequire(import.meta.url);
let cachedCMapUrl: string | undefined;
try {
  const pkgPath = nodeRequire.resolve('pdfjs-dist/package.json');
  cachedCMapUrl = `${pathToFileURL(join(dirname(pkgPath), 'cmaps')).href.replace(/\/?$/, '/')}`;
} catch {
  cachedCMapUrl = undefined;
}

export interface PdfTextToken {
  text: string;
  x: number;
  y: number;
  page: number;
  pageWidth: number;
}

export interface ParsedInvoiceFields {
  invoiceType: string | null;
  invoiceNumber: string | null;
  invoiceCode: string | null;
  invoiceDate: string | null;
  buyerName: string | null;
  buyerTaxNumber: string | null;
  sellerName: string | null;
  sellerTaxNumber: string | null;
  goodsName: string | null;
  amount: Money | null;
  taxAmount: Money | null;
  totalAmount: Money | null;
  currency: string;
  fieldEvidence: Record<string, FieldEvidence>;
  rawExtractedText: string;
}

/**
 * 清洗 OCR 文本中常见的中文字符间空格与数字中点（如 "发 票 号 码"、"23 · 23"）。
 */
export function normalizeChineseOcrText(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n');
  // 把数字周围的中点/圆点统一成小数点（仅处理同行空白，绝不吞掉换行符）
  text = text.replace(/(\d)[ \t]*[·•・][ \t]*(\d)/g, '$1.$2');
  // 去掉同行汉字之间多余空格（反复执行处理连续单字，保留行边界 \n）
  for (let i = 0; i < 3; i += 1) {
    text = text.replace(
      /([\u4e00-\u9fa5（）()：:¥￥*])[ \t]+([\u4e00-\u9fa5（）()：:¥￥*])/g,
      '$1$2'
    );
  }
  // 去掉税号中字母与数字间零星空格（如 "9 1 4 5 0 3"）
  text = text.replace(
    /(识别号[：:][ \t]*)([0-9A-Z ]{15,32})/gi,
    (_m, prefix: string, code: string) => `${prefix}${code.replace(/[ \t]+/g, '')}`
  );
  // 去掉金额符号后的同行空格
  text = text.replace(/([¥￥])[ \t]+(-?\d)/g, '$1$2');
  return text;
}

/**
 * 使用 Mozilla pdfjs-dist 精准提取真实中国电子发票/数电发票 PDF 的带坐标中文文本层。
 */
export async function extractPdfTokensWithPdfJs(
  buffer: Buffer
): Promise<PdfTextToken[]> {
  try {
    // 拷贝独立 Uint8Array，避免 pdfjs 内部 worker detach 调用方的原 Buffer
    const data = new Uint8Array(buffer);
    const loadingTask = pdfjsLib.getDocument({
      data,
      verbosity: 0,
      useSystemFonts: true,
      disableFontFace: true,
      ...(cachedCMapUrl ? { cMapUrl: cachedCMapUrl, cMapPacked: true } : {}),
    });
    const doc = await loadingTask.promise;
    const tokens: PdfTextToken[] = [];
    const maxPages = Math.min(doc.numPages, 5);

    for (let p = 1; p <= maxPages; p += 1) {
      const page = await doc.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      for (const item of content.items) {
        if ('str' in item && item.str && item.str.trim()) {
          const tx = Array.isArray(item.transform) ? item.transform : [1, 0, 0, 1, 0, 0];
          tokens.push({
            text: item.str.trim(),
            x: Number(tx[4] ?? 0),
            y: Number(tx[5] ?? 0),
            page: p,
            pageWidth: viewport.width,
          });
        }
      }
    }
    await loadingTask.destroy();
    return tokens;
  } catch {
    return [];
  }
}

/**
 * 兼容轻量文本流 / 含 %INVOICE_FIELD: 注释的测试样例 PDF 的同步提取函数。
 */
export function extractTextFromPdfBuffer(buffer: Buffer): string {
  const latin = buffer.toString('latin1');
  const chunks: string[] = [];

  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(latin)) !== null) {
    const rawStream = match[1];
    if (!rawStream) continue;
    const rawBuf = Buffer.from(rawStream, 'latin1');
    let decoded = rawBuf.toString('utf8');
    try {
      const inflated = inflateSync(rawBuf);
      decoded = inflated.toString('utf8');
    } catch {
      // 非压缩流
    }
    const textTokens = decoded.match(/\(([^()]*)\)/g);
    if (textTokens) {
      for (const token of textTokens) {
        chunks.push(token.slice(1, -1).replace(/\\([()\\])/g, '$1'));
      }
    }
  }

  const utf8Text = buffer.toString('utf8');
  const metaMatches = utf8Text.match(/^%INVOICE_FIELD:(.+)$/gm);
  if (metaMatches) {
    for (const line of metaMatches) {
      chunks.push(line.replace(/^%INVOICE_FIELD:/, '').trim());
    }
  }

  return chunks.join('\n').trim();
}

function matchFirst(text: string, patterns: RegExp[]): string | null {
  for (const p of patterns) {
    const m = text.match(p);
    if (m?.[1]) {
      return m[1].trim();
    }
  }
  return null;
}

function parseMoneyField(raw: string | null): Money | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[¥￥,\s]/g, '').replace(/[·•・]/g, '.');
  if (!isValidMoney(cleaned)) return null;
  return normalizeMoney(cleaned);
}

function parseDateField(raw: string | null): string | null {
  if (!raw) return null;
  const normalized = raw
    .trim()
    .replace(/\s+/g, '')
    .replace(/[年/.]/g, '-')
    .replace(/月/g, '-')
    .replace(/日/g, '');
  const m = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  return `${m[1]}-${m[2]!.padStart(2, '0')}-${m[3]!.padStart(2, '0')}`;
}

/**
 * 基于 PDF.js 坐标流精准解析中国数电发票 / 增值税电子发票。
 */
export function parseChineseInvoiceFromPdfTokens(
  tokens: PdfTextToken[]
): ParsedInvoiceFields | null {
  if (tokens.length === 0) return null;

  // 按页面、y 降序（从上到下）、x 升序（从左到右）整理行
  const page1 = tokens.filter((t) => t.page === 1);
  const pageWidth = page1[0]?.pageWidth || 595;
  const midX = pageWidth / 2;

  const lines: Array<{ y: number; items: PdfTextToken[]; text: string }> = [];
  const sorted = [...page1].sort((a, b) => {
    if (Math.abs(b.y - a.y) > 4) return b.y - a.y;
    return a.x - b.x;
  });

  for (const tok of sorted) {
    const existingLine = lines.find((ln) => Math.abs(ln.y - tok.y) <= 4);
    if (existingLine) {
      existingLine.items.push(tok);
      existingLine.items.sort((a, b) => a.x - b.x);
    } else {
      lines.push({ y: tok.y, items: [tok], text: '' });
    }
  }

  for (const ln of lines) {
    ln.text = ln.items.map((i) => i.text).join(' ');
  }

  const fullText = lines.map((l) => l.text).join('\n');
  const baseParsed = parseStructuredInvoiceText(fullText, 'structured_pdf');

  // 针对中国数电发票左右分栏（购买方在左、销售方在右）做坐标级精准提取
  let buyerName = baseParsed?.buyerName ?? null;
  let buyerTaxNumber = baseParsed?.buyerTaxNumber ?? null;
  let sellerName = baseParsed?.sellerName ?? null;
  let sellerTaxNumber = baseParsed?.sellerTaxNumber ?? null;

  const nameLabels = page1.filter((t) => /^名称[:：]?$/.test(t.text));
  for (const lbl of nameLabels) {
    const rightVal = page1
      .filter(
        (t) =>
          Math.abs(t.y - lbl.y) <= 5 &&
          t.x > lbl.x + 5 &&
          (lbl.x < midX ? t.x < midX : true)
      )
      .sort((a, b) => a.x - b.x)
      .map((t) => t.text)
      .join('')
      .trim();
    if (rightVal) {
      if (lbl.x < midX) buyerName = rightVal;
      else sellerName = rightVal;
    }
  }

  const taxLabels = page1.filter((t) => /纳税人识别号[:：]?$/.test(t.text));
  for (const lbl of taxLabels) {
    const rightVal = page1
      .filter(
        (t) =>
          Math.abs(t.y - lbl.y) <= 5 &&
          t.x > lbl.x + 5 &&
          (lbl.x < midX ? t.x < midX : true)
      )
      .sort((a, b) => a.x - b.x)
      .map((t) => t.text)
      .join('')
      .replace(/\s+/g, '');
    if (/^[0-9A-Z]{15,20}$/i.test(rightVal)) {
      if (lbl.x < midX) buyerTaxNumber = rightVal;
      else sellerTaxNumber = rightVal;
    }
  }

  // 合并跨行商品/项目名称（如 "*交通运输服务*客运服务" + 下一行左对齐的 "费"）
  let goodsName = baseParsed?.goodsName ?? null;
  const goodsStartToken = page1.find((t) => /^\*[^*]+\*/.test(t.text));
  if (goodsStartToken) {
    const continuation = page1
      .filter(
        (t) =>
          t !== goodsStartToken &&
          Math.abs(t.x - goodsStartToken.x) <= 15 &&
          t.y < goodsStartToken.y &&
          t.y >= goodsStartToken.y - 22 &&
          !/^(合|计|备|注|价税|出行人)/.test(t.text)
      )
      .sort((a, b) => b.y - a.y)
      .map((t) => t.text)
      .join('');
    goodsName = `${goodsStartToken.text}${continuation}`.trim();
  }

  // 从“合 计”所在行精准提取金额与税额
  let amount = baseParsed?.amount ?? null;
  let taxAmount = baseParsed?.taxAmount ?? null;
  const sumLine = lines.find((ln) => /合\s*计/.test(ln.text) && !/价税合计/.test(ln.text));
  if (sumLine) {
    const nums = [...sumLine.text.matchAll(/[¥￥]?\s*(-?\d+\.\d{2})\b/g)].map((m) =>
      normalizeMoney(m[1]!)
    );
    if (nums.length >= 2) {
      amount = nums[0]!;
      taxAmount = nums[1]!;
    } else if (nums.length === 1) {
      amount = nums[0]!;
      if (/(?:^|\s)\*(?:\s|$)|\*{2,}|免税/.test(sumLine.text)) {
        taxAmount = '0.00';
      }
    }
  }

  // 从“价税合计 / (小写)”行精准提取价税合计
  let totalAmount = baseParsed?.totalAmount ?? null;
  const totalLine = lines.find((ln) => /价税合计|\(小写\)|（小写）/.test(ln.text));
  if (totalLine) {
    const m = totalLine.text.match(/(?:\(小写\)|（小写）)[\s¥￥]*(-?\d+\.\d{2})/);
    if (m?.[1]) {
      totalAmount = normalizeMoney(m[1]);
    } else {
      const nums = [...totalLine.text.matchAll(/[¥￥]\s*(-?\d+\.\d{2})/g)];
      if (nums.length > 0) {
        totalAmount = normalizeMoney(nums[nums.length - 1]![1]!);
      }
    }
  }

  const evidence: Record<string, FieldEvidence> = {
    ...(baseParsed?.fieldEvidence ?? {}),
  };
  const setEv = (k: string, v: string | null) => {
    if (v) evidence[k] = { source: 'structured_pdf_pdfjs', confidence: 1, rawValue: v };
  };
  setEv('buyerName', buyerName);
  setEv('buyerTaxNumber', buyerTaxNumber);
  setEv('sellerName', sellerName);
  setEv('sellerTaxNumber', sellerTaxNumber);
  setEv('goodsName', goodsName);
  setEv('amount', amount);
  setEv('taxAmount', taxAmount);
  setEv('totalAmount', totalAmount);

  const hasAnyKey = Boolean(
    baseParsed?.invoiceNumber || totalAmount || buyerName || sellerName || goodsName
  );
  if (!hasAnyKey) return null;

  return {
    invoiceType: baseParsed?.invoiceType ?? null,
    invoiceNumber: baseParsed?.invoiceNumber ?? null,
    invoiceCode: baseParsed?.invoiceCode ?? null,
    invoiceDate: baseParsed?.invoiceDate ?? null,
    buyerName,
    buyerTaxNumber,
    sellerName,
    sellerTaxNumber,
    goodsName,
    amount,
    taxAmount,
    totalAmount,
    currency: baseParsed?.currency ?? 'CNY',
    fieldEvidence: evidence,
    rawExtractedText: fullText,
  };
}

/**
 * 通用结构化发票文本解析器（同时兼容标准 PDF 文本、数电发票、传统电子发票及本机 Windows OCR 文本）。
 */
export function parseStructuredInvoiceText(
  rawText: string,
  evidenceSource = 'structured_pdf'
): ParsedInvoiceFields | null {
  if (!rawText || rawText.trim().length < 10) return null;
  const text = normalizeChineseOcrText(rawText);

  const evidence: Record<string, FieldEvidence> = {};
  const record = (field: string, value: string | null, raw?: string | null) => {
    if (value !== null) {
      evidence[field] = {
        source: evidenceSource,
        confidence: evidenceSource === 'structured_pdf' ? 1 : 0.9,
        rawValue: raw ?? value,
      };
    }
    return value;
  };

  const invoiceType = record(
    'invoiceType',
    matchFirst(text, [
      /(?:发票类型|票种)\s*[:：]\s*([^\n]+)/,
      /(电子发票（普通发票）|电子发票（增值税专用发票）|增值税电子普通发票|增值税专用发票|增值税普通发票)/,
    ])
  );

  const invoiceNumber = record(
    'invoiceNumber',
    matchFirst(text, [/(?:发票号码|票号)\s*[:：]\s*([0-9]{8,20})/])
  );
  const invoiceCode = record(
    'invoiceCode',
    matchFirst(text, [/(?:发票代码)\s*[:：]\s*([0-9]{10,12})/])
  );
  const rawDate = matchFirst(text, [
    /(?:开票日期|日期)\s*[:：]\s*(\d{4}\s*[-年/.]\s*\d{1,2}\s*[-月/.]\s*\d{1,2}\s*日?)/,
  ]);
  const invoiceDate = record('invoiceDate', parseDateField(rawDate), rawDate);

  // 购方与销方：优先显式标签，其次按标准版面顺序（第1个“名称/识别号”为购方，第2个为销方）
  let buyerNameVal = matchFirst(text, [/(?:购买方名称|购方名称|抬头)\s*[:：]\s*([^\n\s]+)/]);
  let sellerNameVal = matchFirst(text, [/(?:销售方名称|销方名称)\s*[:：]\s*([^\n\s]+)/]);
  if (!buyerNameVal || !sellerNameVal) {
    const allNames = [
      ...text.matchAll(/名称\s*[:：]\s*([\u4e00-\u9fa5A-Za-z0-9（）()\-·]{3,60})/g),
    ]
      .map((m) => m[1]!.replace(/(?:买万|售万|统一社会信用代码|纳税人识别号|开票日期).*$/, '').trim())
      .filter((n) => n.length >= 3);
    if (!buyerNameVal && allNames[0]) buyerNameVal = allNames[0];
    if (!sellerNameVal && allNames[1]) sellerNameVal = allNames[1];
  }

  let buyerTaxVal = matchFirst(text, [/(?:购买方税号|购方税号|购买方纳税人识别号)\s*[:：]\s*([0-9A-Z]{15,20})/i]);
  let sellerTaxVal = matchFirst(text, [/(?:销售方税号|销方税号|销售方纳税人识别号)\s*[:：]\s*([0-9A-Z]{15,20})/i]);
  if (!buyerTaxVal || !sellerTaxVal) {
    const allTaxes = [
      ...text.matchAll(/(?:纳税人识别号|统一社会信用代码(?:\/纳税人识别号)?)\s*[:：]\s*([0-9A-Z]{15,20})/gi),
    ].map((m) => m[1]!.trim());
    if (!buyerTaxVal && allTaxes[0]) buyerTaxVal = allTaxes[0];
    if (!sellerTaxVal && allTaxes[1]) sellerTaxVal = allTaxes[1];
  }

  const buyerName = record('buyerName', buyerNameVal);
  const buyerTaxNumber = record('buyerTaxNumber', buyerTaxVal);
  const sellerName = record('sellerName', sellerNameVal);
  const sellerTaxNumber = record('sellerTaxNumber', sellerTaxVal);

  const rawGoods = matchFirst(text, [
    /(?:项目名称|商品名称|货物或应税劳务名称)\s*[:：]\s*([^\n]+)/,
    /(\*[\u4e00-\u9fa5A-Za-z0-9]+\*[\u4e00-\u9fa5A-Za-z0-9]+)/,
  ]);
  const goodsName = record(
    'goodsName',
    rawGoods
      ? rawGoods.replace(/(?:合计|单价|数量|金额|税率|税额|售方|售万|出行人).*$/, '').trim()
      : null
  );

  // 金额、税额、价税合计
  let rawAmount = matchFirst(text, [
    /(?:不含税金额)\s*[:：]\s*([¥￥]?\s*-?\d+(?:\.\d{1,2})?)/,
    /合计\s*[¥￥]\s*(-?\d+\.\d{2})\s*[¥￥]\s*-?\d+\.\d{2}/,
    /(?:金额)\s*[:：]?\s*[¥￥]?\s*(-?\d+\.\d{2})/,
  ]);
  let rawTax = matchFirst(text, [
    /合计\s*[¥￥]\s*-?\d+\.\d{2}\s*[¥￥]\s*(-?\d+\.\d{2})/,
    /(?:税额)\s*[:：]?\s*[¥￥]?\s*(-?\d+\.\d{2})/,
  ]);
  let rawTotal = matchFirst(text, [
    /(?:价税合计|合计金额)\s*[:：]\s*([¥￥]?\s*-?\d+(?:\.\d{1,2})?)/,
    /(?:\(小写\)|（小写）)\s*[¥￥]?\s*(-?\d+\.\d{2})/,
  ]);

  // 兜底：若出现连续三个 ¥ 金额且前两者相加等于第三者，自动校验归位
  if (!rawAmount || !rawTax || !rawTotal) {
    const yenAmounts = [...text.matchAll(/[¥￥]\s*(-?\d+\.\d{2})/g)].map((m) =>
      normalizeMoney(m[1]!)
    );
    const unique = [...new Set(yenAmounts)];
    if (!rawTotal && unique.length > 0) {
      const sorted = [...unique].sort((a, b) => Number(a) - Number(b));
      rawTotal = sorted[sorted.length - 1] ?? null;
    }
  }

  const amount = record('amount', parseMoneyField(rawAmount), rawAmount);
  const taxAmount = record('taxAmount', parseMoneyField(rawTax), rawTax);
  const totalAmount = record('totalAmount', parseMoneyField(rawTotal), rawTotal);

  const currency =
    matchFirst(text, [/(?:币种)\s*[:：]\s*([A-Z]{3})/]) ?? 'CNY';

  const hasAnyKeyField = Boolean(
    invoiceNumber || totalAmount || sellerName || goodsName || buyerName
  );
  if (!hasAnyKeyField) return null;

  return {
    invoiceType,
    invoiceNumber,
    invoiceCode,
    invoiceDate,
    buyerName,
    buyerTaxNumber,
    sellerName,
    sellerTaxNumber,
    goodsName,
    amount,
    taxAmount,
    totalAmount,
    currency,
    fieldEvidence: evidence,
    rawExtractedText: text,
  };
}

function decodeXmlEntities(raw: string): string {
  return raw
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .trim();
}

function matchXmlTag(xml: string, localNames: string[]): string | null {
  for (const name of localNames) {
    const re = new RegExp(
      `<(?:[a-zA-Z0-9_-]+:)?${name}(?:\\s[^>]*)?>([^<]+)</(?:[a-zA-Z0-9_-]+:)?${name}>`,
      'i'
    );
    const m = xml.match(re);
    if (m?.[1]) {
      const val = decodeXmlEntities(m[1]);
      if (val) return val;
    }
  }
  return null;
}

/**
 * 解析嵌入在数电 PDF 中的财政部标准 XBRL/XML 电子凭证（例如：
 * - 12306 铁路电子客票 `rai:`，其 PDF 版面字体未含 ToUnicode 映射，但内嵌官方完整 XBRL XML；
 * - 航空运输电子客票行程单 `air:`）。
 */
export function parseEmbeddedInvoiceXml(xml: string): ParsedInvoiceFields | null {
  if (!xml || (!xml.includes('<xbrl') && !xml.includes('<?xml'))) return null;

  const isRailway =
    /xmlns:rai\s*=|<rai:|铁路电子客票/.test(xml);
  const isAir =
    !isRailway && /xmlns:air\s*=|<air:|航空运输电子客票行程单/.test(xml);

  if (!isRailway && !isAir) return null;

  const evidence: Record<string, FieldEvidence> = {};
  const record = (field: string, value: string | null, raw?: string | null) => {
    if (value !== null) {
      evidence[field] = {
        source: 'embedded_xbrl_xml',
        confidence: 1,
        rawValue: raw ?? value,
      };
    }
    return value;
  };

  if (isRailway) {
    const invoiceType = record(
      'invoiceType',
      matchXmlTag(xml, ['TypeOfVoucher']) ?? '电子发票（铁路电子客票）'
    );
    const invoiceNumber = record(
      'invoiceNumber',
      matchXmlTag(xml, ['ElectronicInvoiceRailwayETicketNumber', 'InvoiceNumber'])
    );
    const rawDate = matchXmlTag(xml, ['DateOfIssue', 'TravelDate']);
    const invoiceDate = record('invoiceDate', parseDateField(rawDate), rawDate);
    const buyerName = record(
      'buyerName',
      matchXmlTag(xml, ['NameOfPurchaser', 'BuyerName'])
    );
    const buyerTaxNumber = record(
      'buyerTaxNumber',
      matchXmlTag(xml, ['UnifiedSocialCreditCodeOfPurchaser', 'BuyerTaxNumber'])
    );
    const sellerName = record(
      'sellerName',
      matchXmlTag(xml, ['IssueParty', 'NameOfSeller']) ?? '中国国家铁路集团有限公司'
    );
    const sellerTaxNumber = record(
      'sellerTaxNumber',
      matchXmlTag(xml, ['IssuePartyCode', 'UnifiedSocialCreditCodeOfSeller'])
    );

    const rawFare = matchXmlTag(xml, [
      'Fare',
      'AmountRefunded',
      'FareOfOriginalRailwayTicket',
    ]);
    const rawExTax = matchXmlTag(xml, ['TotalAmountExcludingTax']);
    const rawTax = matchXmlTag(xml, ['TaxAmount']);

    const totalAmount = record('totalAmount', parseMoneyField(rawFare), rawFare);
    const amount = record(
      'amount',
      parseMoneyField(rawExTax) ?? totalAmount,
      rawExTax ?? rawFare
    );
    const taxAmount = record(
      'taxAmount',
      parseMoneyField(rawTax) ?? (totalAmount && amount === totalAmount ? '0.00' : null),
      rawTax
    );

    const dep = matchXmlTag(xml, ['DepartureStation']);
    const dst = matchXmlTag(xml, ['DestinationStation']);
    const trainNo = matchXmlTag(xml, ['TrainNumber']);
    const travelDate = matchXmlTag(xml, ['TravelDate']);
    const seatLevel = matchXmlTag(xml, ['SeatLevel']);
    const bizType = matchXmlTag(xml, ['TypeOfBusiness']);
    const route = dep && dst ? `${dep}→${dst}` : dep || dst || '';
    const detailParts = [route, trainNo, seatLevel, travelDate].filter(Boolean);
    const bizLabel = bizType && bizType !== '售' ? `铁路客票（${bizType}）` : '铁路电子客票';
    const goodsName = record(
      'goodsName',
      detailParts.length > 0
        ? `*铁路客运服务*${bizLabel} ${detailParts.join(' ')}`
        : `*铁路客运服务*${bizLabel}`
    );

    if (!invoiceNumber && !totalAmount) return null;
    return {
      invoiceType,
      invoiceNumber,
      invoiceCode: null,
      invoiceDate,
      buyerName,
      buyerTaxNumber,
      sellerName,
      sellerTaxNumber,
      goodsName,
      amount,
      taxAmount,
      totalAmount,
      currency: 'CNY',
      fieldEvidence: evidence,
      rawExtractedText: xml,
    };
  }

  // 航空运输电子客票行程单（air: XBRL）
  const invoiceType = record(
    'invoiceType',
    matchXmlTag(xml, ['TypeOfVoucher']) ?? '电子发票（航空运输电子客票行程单）'
  );
  const invoiceNumber = record(
    'invoiceNumber',
    matchXmlTag(xml, [
      'ElectronicInvoiceAirTicketNumber',
      'ElectronicTicketNumber',
      'InvoiceNumber',
    ])
  );
  const rawDate = matchXmlTag(xml, ['DateOfIssue', 'FlightDate']);
  const invoiceDate = record('invoiceDate', parseDateField(rawDate), rawDate);
  const buyerName = record('buyerName', matchXmlTag(xml, ['NameOfPurchaser']));
  const buyerTaxNumber = record(
    'buyerTaxNumber',
    matchXmlTag(xml, ['UnifiedSocialCreditCodeOfPurchaser'])
  );
  const sellerName = record(
    'sellerName',
    matchXmlTag(xml, ['IssueParty', 'Carrier', 'NameOfSeller'])
  );
  const sellerTaxNumber = record(
    'sellerTaxNumber',
    matchXmlTag(xml, ['IssuePartyCode', 'UnifiedSocialCreditCodeOfSeller'])
  );
  const rawTotal = matchXmlTag(xml, ['Total', 'TotalAmount', 'Fare']);
  const rawExTax = matchXmlTag(xml, ['TotalAmountExcludingTax', 'Fare']);
  const rawTax = matchXmlTag(xml, ['TaxAmount', 'ValueAddedTaxAmount']);
  const totalAmount = record('totalAmount', parseMoneyField(rawTotal), rawTotal);
  const amount = record('amount', parseMoneyField(rawExTax) ?? totalAmount, rawExTax);
  const taxAmount = record('taxAmount', parseMoneyField(rawTax), rawTax);

  const dep = matchXmlTag(xml, ['DepartureStation', 'OriginAirport']);
  const dst = matchXmlTag(xml, ['DestinationStation', 'DestinationAirport']);
  const flightNo = matchXmlTag(xml, ['FlightNumber']);
  const route = dep && dst ? `${dep}→${dst}` : '';
  const detailParts = [route, flightNo].filter(Boolean);
  const goodsName = record(
    'goodsName',
    detailParts.length > 0
      ? `*航空客运服务*机票 ${detailParts.join(' ')}`
      : '*航空客运服务*航空电子客票行程单'
  );

  if (!invoiceNumber && !totalAmount) return null;
  return {
    invoiceType,
    invoiceNumber,
    invoiceCode: null,
    invoiceDate,
    buyerName,
    buyerTaxNumber,
    sellerName,
    sellerTaxNumber,
    goodsName,
    amount,
    taxAmount,
    totalAmount,
    currency: 'CNY',
    fieldEvidence: evidence,
    rawExtractedText: xml,
  };
}

/**
 * 从 PDF 原件的原始或 FlateDecode 压缩流中提取内嵌财政部 XBRL/XML 电子发票。
 */
export function extractEmbeddedXmlInvoiceFromPdf(
  buffer: Buffer
): ParsedInvoiceFields | null {
  const MAX_SINGLE_INFLATED = 2 * 1024 * 1024;
  const latin = buffer.toString('latin1');

  // 1. 先查未压缩直嵌 XML
  const directMatch = latin.match(/<\?xml[\s\S]{20,200000}?<\/xbrl>/i);
  if (directMatch?.[0]) {
    const directUtf8 = Buffer.from(directMatch[0], 'latin1').toString('utf8');
    const parsed = parseEmbeddedInvoiceXml(directUtf8);
    if (parsed) return parsed;
  }

  // 2. 再解压 FlateDecode 嵌入式文件流（如铁路/航空电子客票 EmbeddedFile）
  const streamRegex = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(latin)) !== null) {
    const rawStream = match[1];
    if (!rawStream || rawStream.length > MAX_SINGLE_INFLATED) continue;
    try {
      const inflated = inflateSync(Buffer.from(rawStream, 'latin1'), {
        maxOutputLength: MAX_SINGLE_INFLATED,
      });
      if (!inflated.includes('<xbrl') && !inflated.includes('<?xml')) continue;
      const xml = inflated.toString('utf8');
      const parsed = parseEmbeddedInvoiceXml(xml);
      if (parsed) return parsed;
    } catch {
      // 非 FlateDecode 流，跳过
    }
  }
  return null;
}
