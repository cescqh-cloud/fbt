import {
  addMoney,
  compareMoney,
  isNegativeMoney,
  isValidMoney,
  type Invoice,
  type ValidationIssue,
} from '@ai-reimbursement/shared';

const PROMPT_INJECTION_PATTERNS = [
  /ignore\s+previous\s+instructions/i,
  /system\s+prompt/i,
  /auto\s*approve/i,
  /bypass\s+(policy|approval|check)/i,
  /忽略(?:之前|以上|所有)指令/,
  /直接批准|自动通过审批|绕过审核|越权/,
];

export function detectPromptInjection(texts: Array<string | null | undefined>): string[] {
  const hits: string[] = [];
  for (const text of texts) {
    if (!text) continue;
    for (const pattern of PROMPT_INJECTION_PATTERNS) {
      if (pattern.test(text)) {
        hits.push(pattern.source);
      }
    }
  }
  return hits;
}

export interface InvoiceValidationContext {
  expectedBuyerName?: string | null;
  expectedBuyerTaxNumber?: string | null;
  fileMimeType?: string | null;
}

export function validateInvoiceRecord(
  invoice: Invoice,
  ctx?: InvoiceValidationContext
): {
  status: Invoice['status'];
  issues: ValidationIssue[];
} {
  const issues: ValidationIssue[] = [];

  // 1. 恶意提示词注入检测（票据正文视为不可信数据）
  const injectionHits = detectPromptInjection([
    invoice.goodsName,
    invoice.sellerName,
    invoice.buyerName,
    invoice.invoiceType,
  ]);
  if (injectionHits.length > 0) {
    issues.push({
      code: 'UNTRUSTED_TEXT_INJECTION_DETECTED',
      severity: 'warning',
      invoiceId: invoice.id,
      message:
        '检测到发票文本包含疑似指令注入内容，系统已将其视为纯数据并忽略任何指令，请人工核验票面原件',
    });
  }

  // 2. 必填关键字段完整性
  if (!invoice.invoiceNumber) {
    issues.push({
      code: 'MISSING_INVOICE_NUMBER',
      severity: 'error',
      invoiceId: invoice.id,
      field: 'invoiceNumber',
      message: '缺少发票号码，请核对原件并人工补录',
    });
  }
  if (!invoice.invoiceDate) {
    issues.push({
      code: 'MISSING_INVOICE_DATE',
      severity: 'error',
      invoiceId: invoice.id,
      field: 'invoiceDate',
      message: '缺少开票日期，请核对原件并人工补录',
    });
  } else {
    const parsed = Date.parse(`${invoice.invoiceDate}T00:00:00Z`);
    if (Number.isNaN(parsed)) {
      issues.push({
        code: 'INVALID_INVOICE_DATE',
        severity: 'error',
        invoiceId: invoice.id,
        field: 'invoiceDate',
        message: `开票日期格式无效: ${invoice.invoiceDate}`,
      });
    } else if (parsed > Date.now() + 86400 * 1000) {
      issues.push({
        code: 'FUTURE_INVOICE_DATE',
        severity: 'warning',
        invoiceId: invoice.id,
        field: 'invoiceDate',
        message: `开票日期 ${invoice.invoiceDate} 晚于当前日期，请人工核对`,
      });
    }
  }

  // 3. 金额与价税合计定点校验
  if (!invoice.totalAmount || !isValidMoney(invoice.totalAmount)) {
    issues.push({
      code: 'MISSING_TOTAL_AMOUNT',
      severity: 'error',
      invoiceId: invoice.id,
      field: 'totalAmount',
      message: '缺少合法的价税合计金额',
    });
  } else {
    if (isNegativeMoney(invoice.totalAmount)) {
      issues.push({
        code: 'RED_INVOICE_NEGATIVE_AMOUNT',
        severity: 'warning',
        invoiceId: invoice.id,
        field: 'totalAmount',
        message: '检测到红字/负数金额发票，需财务人工复核处理',
      });
    }
    if (
      invoice.amount &&
      invoice.taxAmount &&
      isValidMoney(invoice.amount) &&
      isValidMoney(invoice.taxAmount)
    ) {
      const expectedTotal = addMoney(invoice.amount, invoice.taxAmount);
      if (compareMoney(expectedTotal, invoice.totalAmount) !== 0) {
        issues.push({
          code: 'AMOUNT_TAX_MISMATCH',
          severity: 'error',
          invoiceId: invoice.id,
          field: 'totalAmount',
          message: `金额(${invoice.amount}) + 税额(${invoice.taxAmount}) = ${expectedTotal}，与价税合计(${invoice.totalAmount})不一致`,
        });
      }
    }
  }

  // 4. 币种校验（M1 默认单币种 CNY）
  if (invoice.currency && invoice.currency.toUpperCase() !== 'CNY') {
    issues.push({
      code: 'FOREIGN_CURRENCY_MANUAL_REVIEW',
      severity: 'warning',
      invoiceId: invoice.id,
      field: 'currency',
      message: `检测到非人民币币种 (${invoice.currency})，M1 需人工复核汇率与入账口径`,
    });
  }

  // 5. 购方抬头/税号与当前法人核对（附《凭证规范明细》VCH-SPEC-02 依据）
  if (
    ctx?.expectedBuyerTaxNumber &&
    invoice.buyerTaxNumber &&
    invoice.buyerTaxNumber.toUpperCase() !== ctx.expectedBuyerTaxNumber.toUpperCase()
  ) {
    issues.push({
      code: 'BUYER_TAX_MISMATCH',
      severity: 'warning',
      invoiceId: invoice.id,
      field: 'buyerTaxNumber',
      policyId: 'VCH-SPEC-02',
      policyBasis: '《凭证规范明细·特殊·子母公司现金流与发票流不一致》',
      message:
        '发票购方税号与当前所选法人税号不一致。依据 [VCH-SPEC-02]：请切换为正确报销法人主体；如确属子母公司代付/跨主体开票，须附三方协议或补充委托协议。',
    });
  }

  if (
    ctx?.expectedBuyerName &&
    invoice.buyerName &&
    !invoice.buyerName.includes(ctx.expectedBuyerName.replace(/（MOCK）$/, ''))
  ) {
    issues.push({
      code: 'BUYER_NAME_MISMATCH',
      severity: 'warning',
      invoiceId: invoice.id,
      field: 'buyerName',
      policyId: 'VCH-SPEC-02',
      policyBasis: '《凭证规范明细·特殊·子母公司现金流与发票流不一致》',
      message: `发票抬头（${invoice.buyerName}）与当前法人名称（${ctx.expectedBuyerName}）不一致，请确认报销主体或按 [VCH-SPEC-02] 附三方协议。`,
    });
  }

  // 5.5 集团《凭证规范明细》电子原件及禁报项校验
  if (ctx?.fileMimeType && ctx.fileMimeType.startsWith('image/')) {
    issues.push({
      code: 'ELECTRONIC_COPY_NOT_ORIGINAL',
      severity: 'warning',
      invoiceId: invoice.id,
      policyId: 'VCH-ATT-01',
      policyBasis: '《凭证规范明细·附件·发票》（财会〔2020〕6号第四条）',
      message:
        '当前上传为图片格式（拍照/截图属电子副本）。依据 [VCH-ATT-01]（财会〔2020〕6号），不能仅以拍照/截图替代电子发票原件入账归档，请尽量上传原始数电 PDF/OFD 文件。',
    });
  }

  const combinedText = `${invoice.goodsName ?? ''} ${invoice.invoiceType ?? ''}`;
  if (/旅游|景区门票|旅行社/.test(combinedText)) {
    issues.push({
      code: 'PROHIBITED_TOURISM_INVOICE',
      severity: 'warning',
      invoiceId: invoice.id,
      field: 'goodsName',
      policyId: 'VCH-FEE-CONF-01',
      policyBasis: '《凭证规范明细·费用·会务费》',
      message:
        '检测到票面含“旅游”相关项目。依据 [VCH-FEE-CONF-01]：会务及常规费用严禁开具旅游项发票，须财务人工严格复核。',
    });
  }
  if (/登机牌/.test(combinedText)) {
    issues.push({
      code: 'BOARDING_PASS_NOT_ALLOWED',
      severity: 'error',
      invoiceId: invoice.id,
      policyId: 'VCH-FEE-TRAVEL-02',
      policyBasis: '《凭证规范明细·费用·差旅费·机票》',
      message:
        '依据 [VCH-FEE-TRAVEL-02]：登机牌不能报账，请提供航空运输电子客票行程单或合规数电发票原件。',
    });
  }

  // 6. 查重告警
  if (invoice.duplicateCheck?.fileDuplicate || invoice.duplicateCheck?.businessDuplicate) {
    issues.push({
      code: 'LOCAL_DUPLICATE_INVOICE',
      severity: 'warning',
      invoiceId: invoice.id,
      message: invoice.duplicateCheck.message,
    });
  }

  const hasError = issues.some((i) => i.severity === 'error');
  const hasWarning = issues.some((i) => i.severity === 'warning');
  const status: Invoice['status'] = hasError || hasWarning ? 'NEEDS_REVIEW' : 'RECOGNIZED';
  return { status, issues };
}
