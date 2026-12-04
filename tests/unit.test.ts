import { describe, expect, it } from 'vitest';
import { pickBestArchiveProject, RealFenbeitongAdapter } from '@ai-reimbursement/fenbeitong-sdk';
import {
  addMoney,
  compareMoney,
  filterCategoriesByLegalEntityProfile,
  maskString,
  normalizeMoney,
  redactSensitiveData,
  resolveLegalEntitySectorProfile,
  sumMoney,
  type ExpenseCategory,
} from '@ai-reimbursement/shared';
import {
  inspectPdfBuffer,
  inspectUploadedFile,
  LocalFileStorage,
} from '@ai-reimbursement/storage';
import {
  buildMockSamplePdfBuffer,
  detectPromptInjection,
  extractEmbeddedXmlInvoiceFromPdf,
  extractTextFromPdfBuffer,
  MOCK_INVOICE_SAMPLES,
  parseStructuredInvoiceText,
} from '@ai-reimbursement/invoice-engine';
import {
  ExpenseClassifier,
  extractStructuredHintsFromDialogue,
} from '@ai-reimbursement/expense-classifier';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { deflateSync } from 'node:zlib';
import { join } from 'node:path';

describe('共享基础工具与安全校验（单元测试）', () => {
  it('定点金额运算不产生 JS 浮点数精度误差 (T05)', () => {
    expect(addMoney('0.1', '0.2')).toBe('0.30');
    expect(sumMoney(['188.00', '65.50', '0.01', '99.99'])).toBe('353.50');
    expect(normalizeMoney('123.4')).toBe('123.40');
    expect(compareMoney('100.00', '99.99')).toBe(1);
    expect(compareMoney('50.00', '50.00')).toBe(0);
  });

  it('敏感字段与密钥自动脱敏', () => {
    expect(maskString('2631000099018801')).toBe('26********8801');
    const redacted = redactSensitiveData({
      appKey: 'super-secret-key',
      apiKey: 'sk-123456',
      invoiceNumber: '2631000099018801',
      buyerTaxNumber: '91110108MA00MOCK01',
      nested: { token: 'abc', safe: 'ok' },
    });
    expect(redacted.appKey).toBe('[REDACTED]');
    expect(redacted.apiKey).toBe('[REDACTED]');
    expect(redacted.invoiceNumber).not.toContain('9901');
    expect(redacted.buyerTaxNumber).not.toContain('0108MA');
    expect(redacted.nested.token).toBe('[REDACTED]');
    expect(redacted.nested.safe).toBe('ok');
  });

  it('附件安全检查：拦截损坏文件、OFD/XML 明确提示不支持、拦截恶意 PDF 脚本 (T03, T16)', () => {
    const limits = { maxFileBytes: 20 * 1024 * 1024, maxPdfPages: 20 };

    const ofdRes = inspectUploadedFile(
      Buffer.from('PK\x03\x04fake-ofd'),
      'invoice.ofd',
      'application/ofd',
      limits
    );
    expect(ofdRes.status).toBe('UNSUPPORTED');
    expect(ofdRes.errorMessage).toContain('暂未启用');

    const corruptedJpg = inspectUploadedFile(
      Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x01]),
      'broken.jpg',
      'image/jpeg',
      limits
    );
    expect(corruptedJpg.status).toBe('INVALID');

    const maliciousPdf = inspectUploadedFile(
      Buffer.from(
        '%PDF-1.4\n1 0 obj << /Type /Page /OpenAction << /S /JavaScript /JS (app.alert(1)) >> >> endobj\n%%EOF'
      ),
      'evil.pdf',
      'application/pdf',
      limits
    );
    expect(maliciousPdf.status).toBe('INVALID');
    expect(maliciousPdf.errorMessage).toContain('危险脚本');

    const disguisedExe = inspectUploadedFile(
      Buffer.from('MZ\x90\x00not-a-pdf'),
      'fake.pdf',
      'application/pdf',
      limits
    );
    expect(disguisedExe.status).toBe('UNSUPPORTED');
  });

  it('本地文件存储拒绝路径穿越键 (T16)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'reimb-storage-'));
    try {
      const storage = new LocalFileStorage(dir);
      expect(() => storage.readFile('../../etc/passwd')).toThrow();
      expect(() => storage.readFile('originals/../secret.txt')).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('结构化 PDF 样例解析与恶意提示词注入检测 (T02, T16)', () => {
    const sample = MOCK_INVOICE_SAMPLES.find(
      (s) => s.sampleId === 'SAMPLE_INJECTION_ATTACK'
    )!;
    const pdfBuf = buildMockSamplePdfBuffer(sample);
    const extracted = extractTextFromPdfBuffer(pdfBuf);
    const parsed = parseStructuredInvoiceText(extracted);
    expect(parsed).not.toBeNull();
    expect(parsed?.invoiceNumber).toBe('2611000099099901');
    expect(parsed?.totalAmount).toBe('130.00');
    expect(detectPromptInjection([parsed?.goodsName])).not.toHaveLength(0);
  });

  it('结合用户自然语言对话提取结构化报销字段', () => {
    const { extractedFields } = extractStructuredHintsFromDialogue(
      '这是去上海出差的工作餐，关联出差申请单 TRV-2026-0088，入住2晚'
    );
    expect(extractedFields.travelApplicationId).toBe('TRV-2026-0088');
    expect(extractedFields.city).toBe('上海');
    expect(extractedFields.nights).toBe(2);
  });

  it('中国数电发票与 Windows OCR 字间空格/中点文本清洗解析', () => {
    const ocrLike =
      '电 子 发 票 （ 普 通 发 票 ） 发 票 号 码 ： 26000000000012345678 开 票 日 期 ： 2026 年 11 月 20 日 名 称 ： 测 试 购 买 方 集 团 有 限 公 司 统 一 社 会 信 用 代 码 / 纳 税 人 识 别 号 ： 9 1 1 1 0 1 0 8 M A 0 0 0 0 0 0 1 A 名 称 ： 测 试 出 行 科 技 有 限 公 司 统 一 社 会 信 用 代 码 / 纳 税 人 识 别 号 ： 9 1 3 7 0 0 0 0 M A 0 0 0 0 0 0 2 B * 交 通 运 输 服 务 * 客 运 服 务 费 合 计 ¥ 22 · 55 ¥ 0 · 68 （ 小 写 ） ¥ 23 · 23';
    const parsed = parseStructuredInvoiceText(ocrLike, 'windows_local_ocr');
    expect(parsed).not.toBeNull();
    expect(parsed?.invoiceType).toBe('电子发票（普通发票）');
    expect(parsed?.invoiceNumber).toBe('26000000000012345678');
    expect(parsed?.invoiceDate).toBe('2026-11-20');
    expect(parsed?.buyerName).toBe('测试购买方集团有限公司');
    expect(parsed?.sellerName).toBe('测试出行科技有限公司');
    expect(parsed?.goodsName).toBe('*交通运输服务*客运服务费');
    expect(parsed?.amount).toBe('22.55');
    expect(parsed?.taxAmount).toBe('0.68');
    expect(parsed?.totalAmount).toBe('23.23');
  });

  it('基于集团公司抬头映射表精准锁定允许板块并过滤跨板块费用类别', () => {
    // 1. 示例物流有限公司（桂北片区 -> 饲料 / 集团，优先饲料）
    const logistics = resolveLegalEntitySectorProfile({
      legalEntityName: '示例物流有限公司',
      taxNumber: '91000000MA00DEMO01',
    });
    expect(logistics?.matched).toBe(true);
    expect(logistics?.region).toBe('桂北片区');
    expect(logistics?.businessLine).toBe('饲料');
    expect(logistics?.preferredSector).toBe('饲料');
    expect(logistics?.allowedSectors).toEqual(['饲料', '集团']);

    // 2. 养殖主体（示例畜牧有限公司 -> 养殖 / 集团）
    const farming = resolveLegalEntitySectorProfile({
      legalEntityName: '示例畜牧有限公司',
    });
    expect(farming?.businessLine).toBe('养殖');
    expect(farming?.preferredSector).toBe('养殖');
    expect(farming?.allowedSectors).toEqual(['养殖', '集团']);

    // 3. 食品主体 & 分公司前缀兜底（示例餐饮管理有限公司南宁分公司 -> 食品 / 食配）
    const branchFood = resolveLegalEntitySectorProfile({
      legalEntityName: '示例餐饮管理有限公司南宁分公司',
    });
    expect(branchFood?.matched).toBe(true);
    expect(branchFood?.matchSource).toBe('branch_prefix');
    expect(branchFood?.businessLine).toBe('食品');
    expect(branchFood?.preferredSector).toBe('食配');

    // 4. 类别过滤：饲料主体严禁出现养殖/屠宰/超市类别，且饲料优先排在集团前面
    const sampleCats: ExpenseCategory[] = [
      { id: 'c1', environment: 'production', code: '1', name: '养殖-出差补贴', description: '分组：养殖-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'c2', environment: 'production', code: '2', name: '屠宰-交通费', description: '分组：屠宰-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'c3', environment: 'production', code: '3', name: '集团-交通费', description: '分组：集团-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'c4', environment: 'production', code: '4', name: '交通费', description: '分组：饲料-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'c5', environment: 'production', code: '5', name: '超市-交通费', description: '分组：超市-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
    ];
    const filtered = filterCategoriesByLegalEntityProfile(sampleCats, logistics);
    expect(filtered.map((c) => c.id)).toEqual(['c4', 'c3']);
  });

  it('同板块存在「交通费/其他交通费」及「办公用品/后勤办公维修」时确定性秒判主类且不阻塞调用 LLM', async () => {
    const classifier = new ExpenseClassifier({
      provider: 'openai_compatible',
      baseUrl: 'http://127.0.0.1:1/unreachable-should-not-be-called',
      apiKey: 'dummy',
      model: 'test-model',
    });
    const categories: ExpenseCategory[] = [
      { id: 'cat_grp_trf', environment: 'production', code: '1', name: '集团-交通费', description: '分组：集团-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'cat_grp_trf_other', environment: 'production', code: '2', name: '集团-其他交通费', description: '分组：集团-差旅费用类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'cat_feed_office', environment: 'production', code: '3', name: '办公用品费用', description: '分组：饲料-办公通讯类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
      { id: 'cat_feed_repair', environment: 'production', code: '4', name: '后勤办公维修', description: '分组：饲料-其他日常支出类', legalEntityIds: [], version: '1', isMock: false, syncedAt: '' },
    ];
    const emp = {
      employeeId: 'E1',
      tenantId: 'T1',
      name: '测试员',
      departmentId: 'D1',
      departmentName: '集团财务共享',
      organizationId: 'O1',
      legalEntityId: 'L1',
      legalEntityName: '示例食品集团有限公司',
      allowedCategoryIds: ['*'],
      isMock: false,
    };

    const t0 = Date.now();
    const recTraffic = await classifier.classifyItem({
      item: { id: 'ITM-1', invoiceIds: ['INV-1'], categoryId: null, purpose: '', amount: '20.40', currency: 'CNY', fields: {}, externalExpenseId: null },
      invoices: [{
        id: 'INV-1', taskId: 'T1', fileIds: ['F1'], invoiceType: '电子发票（普通发票）', invoiceNumber: '1234', invoiceCode: null,
        invoiceDate: '2026-11-27', buyerName: '示例食品集团有限公司', buyerTaxNumber: null,
        sellerName: '示例网约车科技有限公司', sellerTaxNumber: null, goodsName: '*运输服务*客运服务费',
        amount: '19.81', taxAmount: '0.59', totalAmount: '20.40', currency: 'CNY', source: 'structured',
        status: 'RECOGNIZED', issues: [], fieldEvidence: {}, verificationStatus: 'UNVERIFIED', createdAt: '', updatedAt: '',
      }],
      taskPurpose: '',
      employee: emp,
      legalEntityId: 'L1',
      legalEntityName: '示例食品集团有限公司',
      categories,
      formSchemas: [],
      rules: [],
    });
    expect(recTraffic.recommendedCategoryId).toBe('cat_grp_trf');
    expect(recTraffic.source).toBe('rule');

    const recOffice = await classifier.classifyItem({
      item: { id: 'ITM-2', invoiceIds: ['INV-2'], categoryId: null, purpose: '', amount: '85.00', currency: 'CNY', fields: {}, externalExpenseId: null },
      invoices: [{
        id: 'INV-2', taskId: 'T1', fileIds: ['F2'], invoiceType: '电子发票（普通发票）', invoiceNumber: '5678', invoiceCode: null,
        invoiceDate: '2026-11-27', buyerName: '示例物流有限公司', buyerTaxNumber: '91000000MA00DEMO01',
        sellerName: '晨光文具专卖店', sellerTaxNumber: null, goodsName: '*纸制品*A4打印纸',
        amount: '80.00', taxAmount: '5.00', totalAmount: '85.00', currency: 'CNY', source: 'structured',
        status: 'RECOGNIZED', issues: [], fieldEvidence: {}, verificationStatus: 'UNVERIFIED', createdAt: '', updatedAt: '',
      }],
      taskPurpose: '',
      employee: emp,
      legalEntityId: 'L2',
      legalEntityName: '示例物流有限公司',
      legalEntityTaxNumber: '91000000MA00DEMO01',
      categories,
      formSchemas: [],
      rules: [
        { id: 'R1', environment: 'production', categoryId: 'cat_feed_office', keywords: ['办公'], goodsPatterns: ['办公用品', '纸制品'], priority: 10, requiresPurposeDisambiguation: false, disambiguationQuestion: null, enabled: true, version: 'v1', updatedAt: '' },
        { id: 'R2', environment: 'production', categoryId: 'cat_feed_repair', keywords: ['办公'], goodsPatterns: ['办公用品', '纸制品'], priority: 20, requiresPurposeDisambiguation: false, disambiguationQuestion: null, enabled: true, version: 'v1', updatedAt: '' },
      ],
    });
    expect(recOffice.recommendedCategoryId).toBe('cat_feed_office');
    expect(recOffice.source).toBe('rule');
    expect(Date.now() - t0).toBeLessThan(1000);
  });

  it('饲料公司报销费用产生部门规范：集团职能选综合管理、各线条选运营、集团有限公司主体归属集团', () => {
    const feedDeptProjects = [
      { id: 'P-QIGUAN', name: '企管部' },
      { id: 'P-FIN', name: '财务部' },
      { id: 'P-RD', name: '研发部' },
      { id: 'P-PROD', name: '生产部' },
      { id: 'P-ZONGHE', name: '综合部' },
      { id: 'P-ZGM', name: '综合管理' },
      { id: 'P-OPS', name: '运营' },
    ];

    const pick = (deptPath: string, projects = feedDeptProjects) =>
      pickBestArchiveProject({
        archiveName: '饲料-费用承担部门',
        requiredLabel: '费用产生部门',
        projects,
        categoryName: '交通费',
        purpose: '出差交通',
        deptPath,
        preferredSubject: '',
        preferredDept: '',
      })?.name;

    // 1. 集团总部职能各部门（含集团财务/集团研发/集团信息等）一律选「综合管理」
    expect(pick('示例粮油食品集团有限公司 > 集团总部职能 > 集团信息')).toBe('综合管理');
    expect(pick('示例粮油食品集团有限公司 > 集团总部职能 > 集团财务 > 集团财务共享')).toBe('综合管理');
    expect(pick('示例粮油食品集团有限公司 > 集团总部职能 > 集团研发 > 集团研发综合')).toBe('综合管理');
    expect(pick('示例粮油食品集团有限公司')).toBe('综合管理');

    // 2. 各事业线 / 线条人员一律选「运营」
    expect(pick('示例粮油食品集团有限公司 > 饲料事业线 > 饲料营销 > 华南大区')).toBe('运营');
    expect(pick('示例粮油食品集团有限公司 > 饲料事业线 > 饲料营销 > 职能中心')).toBe('运营');
    expect(pick('示例粮油食品集团有限公司 > 饲料事业线 > 饲料内务')).toBe('运营');
    expect(pick('示例粮油食品集团有限公司 > 养殖事业线 > 养殖总部职能')).toBe('运营');
    expect(pick('示例粮油食品集团有限公司 > 食品事业线 > 食品总部职能')).toBe('运营');
    expect(pick('示例粮油食品集团有限公司 > 生物事业线 > 生物研发中心')).toBe('运营');

    // 2.5 历史偏好旧名称平滑兼容（集团职能 -> 综合管理，集团线条 -> 运营）
    expect(
      pickBestArchiveProject({
        archiveName: '饲料-费用承担部门',
        requiredLabel: '费用产生部门',
        projects: feedDeptProjects,
        categoryName: '交通费',
        purpose: '出差交通',
        deptPath: '示例粮油食品集团有限公司 > 某部门',
        preferredSubject: '',
        preferredDept: '集团职能',
      })?.name
    ).toBe('综合管理');
    expect(
      pickBestArchiveProject({
        archiveName: '饲料-费用承担部门',
        requiredLabel: '费用产生部门',
        projects: feedDeptProjects,
        categoryName: '交通费',
        purpose: '出差交通',
        deptPath: '示例粮油食品集团有限公司 > 某部门',
        preferredSubject: '',
        preferredDept: '集团线条',
      })?.name
    ).toBe('运营');

    // 3. 具体饲料厂科室仍按厂级部门精确匹配
    expect(pick('示例粮油食品集团有限公司 > 饲料事业线 > 某饲料公司 > 生产部')).toBe('生产部');
    expect(pick('示例粮油食品集团有限公司 > 饲料事业线 > 某饲料公司 > 财务部')).toBe('财务部');

    // 4. 仅含「集团职能」的集团级档案保持向后兼容
    expect(
      pick('示例粮油食品集团有限公司 > 集团总部职能 > 集团信息', [
        { id: 'G-1', name: '集团职能' },
      ])
    ).toBe('集团职能');

    // 5. 含「粮油食品集团有限公司」的主体抬头兜底优先识别为「集团」而非「食配」
    const groupProfile = resolveLegalEntitySectorProfile({
      legalEntityName: '测试粮油食品集团有限公司',
    });
    expect(groupProfile?.businessLine).toBe('集团');
    expect(groupProfile?.preferredSector).toBe('集团');
  });

  it('PDF 1.6 对象流（/ObjStm）合规校验放行与防隐藏脚本 + 铁路电子客票内嵌 XBRL XML 精准解析', () => {
    // 1. 合法 PDF 1.6（/Type /Page 被压缩在 /ObjStm 流中，明文中无 /Type /Page）
    const objStmPayload = deflateSync(
      Buffer.from('2 0 3 25 <</Type /Pages /Count 1 /Kids [3 0 R]>> <</Type /Page /Parent 2 0 R>>', 'latin1')
    );
    const validObjStmPdf = Buffer.concat([
      Buffer.from('%PDF-1.6\n1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n4 0 obj\n<</Type /ObjStm /Filter /FlateDecode /N 2>>\nstream\n', 'latin1'),
      objStmPayload,
      Buffer.from('\nendstream\nendobj\nstartxref\n100\n%%EOF\n', 'latin1'),
    ]);
    const okRes = inspectPdfBuffer(validObjStmPdf);
    expect(okRes.valid).toBe(true);
    expect(okRes.pageCount).toBe(1);

    // 2. 恶意脚本隐藏在 /ObjStm 压缩流中仍须安全拦截
    const maliciousPayload = deflateSync(
      Buffer.from('<</Type /Page /AA <</O <</S /JavaScript /JS (alert(1))>>>>>>', 'latin1')
    );
    const maliciousObjStmPdf = Buffer.concat([
      Buffer.from('%PDF-1.6\n1 0 obj\n<</Type /Catalog>>\nendobj\n2 0 obj\n<</Type /ObjStm /Filter /FlateDecode>>\nstream\n', 'latin1'),
      maliciousPayload,
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const badRes = inspectPdfBuffer(maliciousObjStmPdf);
    expect(badRes.valid).toBe(false);
    expect(badRes.errorMessage).toContain('JavaScript');

    // 3. 12306 铁路电子客票内嵌 XBRL XML（FlateDecode 压缩）精准解析
    const sampleRailXml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<xbrl xmlns:rai="http://xbrl.mof.gov.cn/taxonomy/2021-11-30/rai">' +
      '<rai:TypeOfVoucher>电子发票（铁路电子客票）</rai:TypeOfVoucher>' +
      '<rai:ElectronicInvoiceRailwayETicketNumber>26999136152000608888</rai:ElectronicInvoiceRailwayETicketNumber>' +
      '<rai:DateOfIssue>2026-12-03</rai:DateOfIssue>' +
      '<rai:DepartureStation>甲城北</rai:DepartureStation>' +
      '<rai:DestinationStation>乙城东</rai:DestinationStation>' +
      '<rai:TrainNumber>D3967</rai:TrainNumber>' +
      '<rai:TravelDate>2026-11-07</rai:TravelDate>' +
      '<rai:SeatLevel>二等座</rai:SeatLevel>' +
      '<rai:Fare unitRef="CNY">144.50</rai:Fare>' +
      '<rai:TotalAmountExcludingTax unitRef="CNY">132.57</rai:TotalAmountExcludingTax>' +
      '<rai:TaxAmount unitRef="CNY">11.93</rai:TaxAmount>' +
      '<rai:NameOfPurchaser>示例饲料有限公司</rai:NameOfPurchaser>' +
      '<rai:UnifiedSocialCreditCodeOfPurchaser>91450000000000000A</rai:UnifiedSocialCreditCodeOfPurchaser>' +
      '</xbrl>';
    const railPdf = Buffer.concat([
      Buffer.from('%PDF-1.7\n1 0 obj\n<</Type /Catalog /Pages 2 0 R>>\nendobj\n42 0 obj\n<</Filter /FlateDecode /Type /EmbeddedFile>>\nstream\n', 'latin1'),
      deflateSync(Buffer.from(sampleRailXml, 'utf8')),
      Buffer.from('\nendstream\nendobj\n%%EOF\n', 'latin1'),
    ]);
    const railParsed = extractEmbeddedXmlInvoiceFromPdf(railPdf);
    expect(railParsed).not.toBeNull();
    expect(railParsed?.invoiceType).toBe('电子发票（铁路电子客票）');
    expect(railParsed?.invoiceNumber).toBe('26999136152000608888');
    expect(railParsed?.invoiceDate).toBe('2026-12-03');
    expect(railParsed?.buyerName).toBe('示例饲料有限公司');
    expect(railParsed?.buyerTaxNumber).toBe('91450000000000000A');
    expect(railParsed?.sellerName).toBe('中国国家铁路集团有限公司');
    expect(railParsed?.amount).toBe('132.57');
    expect(railParsed?.taxAmount).toBe('11.93');
    expect(railParsed?.totalAmount).toBe('144.50');
    expect(railParsed?.goodsName).toContain('甲城北→乙城东');
    expect(railParsed?.goodsName).toContain('D3967');
  });

  it('明文 HTTP 公网地址下中小体积发票优先 source_type=2 Base64 直传落分贝通云盘，遇 413 自动回退 source_type=1', async () => {
    const origFetch = globalThis.fetch;
    const seenSourceTypes: number[] = [];
    let failBase64With413 = false;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith('/openapi/auth/getToken')) {
        return new Response(
          JSON.stringify({ code: 0, data: { access_token: 'TOK-B64', expires_in: 7200 } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/openapi/reimbursement/invoice/v1/ocr_sync')) {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          attachments?: Array<{ source_type?: number }>;
        };
        const st = Number(body.attachments?.[0]?.source_type ?? 0);
        seenSourceTypes.push(st);
        if (st === 2 && failBase64With413) {
          return new Response(
            JSON.stringify({ code: 413, msg: 'Request Entity Too Large' }),
            { status: 413 }
          );
        }
        return new Response(
          JSON.stringify({ code: 0, data: { success_list: [{ fb_inv_id: `FID-ST-${st}` }] } }),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ code: 0, data: {} }), { status: 200 });
    }) as typeof fetch;

    try {
      const adapter = new RealFenbeitongAdapter({
        environment: 'sandbox',
        baseUrl: 'https://openapi.example.com',
        appId: 'app-1',
        appSecretOrKey: 'key-1',
        enableProductionWrites: true,
        expenseOnlyMode: true,
      });
      const ctx = {
        tenantId: 'TENANT-TEST',
        employeeId: 'EMP-1',
        organizationId: 'ORG-1',
        legalEntityId: 'LE-1',
        environment: 'sandbox' as const,
      };

      // 场景 1：明文 http:// + 50KB PDF -> 优先 source_type=2 直传成功
      const ref1 = await adapter.uploadAttachment(
        ctx,
        {
          fileId: 'FIL-1',
          fileName: 'telecom.pdf',
          mimeType: 'application/pdf',
          content: Buffer.alloc(50 * 1024, 0x25),
          publicUrl: 'http://example.invalid:5001/api/public/temp-files/abc/invoice.pdf',
        },
        'op:test:1'
      );
      expect(ref1.externalAttachmentId).toBe('FID-ST-2');
      expect(seenSourceTypes).toEqual([2]);

      // 场景 2：source_type=2 返回 413 -> 自动无缝回退 source_type=1 成功
      seenSourceTypes.length = 0;
      failBase64With413 = true;
      const ref2 = await adapter.uploadAttachment(
        ctx,
        {
          fileId: 'FIL-2',
          fileName: 'telecom2.pdf',
          mimeType: 'application/pdf',
          content: Buffer.alloc(50 * 1024, 0x25),
          publicUrl: 'http://example.invalid:5001/api/public/temp-files/def/invoice.pdf',
        },
        'op:test:2'
      );
      expect(ref2.externalAttachmentId).toBe('FID-ST-1');
      expect(seenSourceTypes).toEqual([2, 1]);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});
