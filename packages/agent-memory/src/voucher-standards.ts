import type {
  AgentMemoryRecord,
  Environment,
  Invoice,
  PolicyCitation,
} from '@ai-reimbursement/shared';

export const GROUP_VOUCHER_POLICY_VERSION = 'GROUP-VOUCHER-2026.1';

export interface VoucherStandardEntry {
  policyId: string;
  section: string;
  title: string;
  summary: string;
  tags: string[];
  rules: string[];
  requiredAttachments: string[];
  legalBasis?: string;
}

/**
 * 依据《归纳整理.pdf》（集团后端《凭证规范明细》）结构化编目的全部 L4 集团财务制度条款。
 * 优先级高于所有历史案例与个人习惯，Agent 与对话绝不可改写本规范。
 */
export const GROUP_VOUCHER_STANDARDS: VoucherStandardEntry[] = [
  {
    policyId: 'VCH-ATT-01',
    section: '附件 > 发票 > 电子原件规范',
    title: '电子会计凭证原件归档规范（禁止截图替代）',
    summary:
      '所附发票必须为税控盘或数电票导出的原始电子文件（PDF/OFD）或其原件打印件，禁止使用手机拍照、网页截图等电子副本替代入账归档。',
    tags: ['发票', '原件', '截图', '拍照', 'PDF', 'OFD', '电子会计凭证', '归档'],
    rules: [
      '所附发票必须为原件打印或原始电子凭证（税控盘、数电票导出 PDF/OFD 等），不能使用照片、截图、扫描件等电子副本替代。',
      '单位以电子会计凭证纸质打印件作为报销入账归档依据的，必须同时保存该电子会计凭证原件。',
    ],
    requiredAttachments: ['电子发票原件（税控盘/数电票导出 PDF 或 OFD）'],
    legalBasis: '《财政部 国家档案局关于规范电子会计凭证报销入账归档的通知》（财会〔2020〕6号）第四条',
  },
  {
    policyId: 'VCH-ATT-02',
    section: '附件 > 面单、发票遗失与粘贴大小',
    title: '请款面单、发票遗失补救与纸质粘贴规范',
    summary:
      '所有请款支付均需填写面单；纸质发票遗失须附对方记账联复印件加盖发票章；纸质粘贴按 A5 大小平铺，禁止订书机。',
    tags: ['面单', '遗失', '记账联', '发票章', 'A5', '粘贴', '订书机', '撕边'],
    rules: [
      '所有需要请款支付的业务都需要填写规范报销面单。',
      '纸质发票遗失的，须提供开票方记账联复印件并加盖开票方发票专用章。',
      '纸质单据以 A5 纸大小为规范（A4 对折为 A5，左下角需内折），多份小张定额发票须均匀平铺粘贴，不可使用订书机，入库单须撕边。',
    ],
    requiredAttachments: ['规范报销/请款面单'],
    legalBasis: '国家税务总局公告2020年第1号',
  },
  {
    policyId: 'VCH-ATT-03',
    section: '附件 > 发票备注',
    title: '发票备注与摘要禁敏感字眼规范',
    summary: '发票备注、原材料入库单据备注与摘要均不得出现敏感字眼。',
    tags: ['备注', '摘要', '敏感字', '敏感词', '合规'],
    rules: [
      '发票备注栏、报销摘要以及外购入库单/账外运费暂估明细表中不得出现任何违规或敏感字眼。',
    ],
    requiredAttachments: [],
  },
  {
    policyId: 'VCH-SPEC-01',
    section: '特殊 > 四流一致与不得替票',
    title: '四流一致与严禁替票红线',
    summary:
      '必须坚持发票流、货物流、现金流、合同流“四流一致”；严禁替票，报销面单业务须与所附发票项目完全一致。',
    tags: ['四流一致', '替票', '发票流', '货物流', '现金流', '合同流', '项目一致'],
    rules: [
      '所有报销与付款业务必须保证“四流一致”：发票流、货物流、现金流、合同流相互印证一致。',
      '严禁出现替票行为，报销面单填写的业务内容与费用类别必须与所附发票实际开具项目一致。',
    ],
    requiredAttachments: ['与报销业务完全一致的原始发票'],
  },
  {
    policyId: 'VCH-SPEC-02',
    section: '特殊 > 子母公司现金流与发票流不一致',
    title: '子母公司/跨法人抬头与付款不一致三方协议规范',
    summary:
      '如集团签订付款合同而实付及发票付款方为子公司（现金流与发票流主体不一致），必须补充签订三方协议或补充委托协议。',
    tags: ['子母公司', '法人', '抬头', '税号', '不一致', '三方协议', '委托协议'],
    rules: [
      '报销所选法人主体税号原则上应与发票购买方税号完全一致。',
      '如确因集团统一签约、子公司实付/受票导致子母公司现金流与发票流不一致的，必须附三方协议或补充委托协议。',
    ],
    requiredAttachments: ['三方协议 / 补充委托协议（跨子母公司主体时必附）'],
  },
  {
    policyId: 'VCH-SPEC-03',
    section: '特殊 > 公转私与印章合法性',
    title: '单次公转私附件要求与禁止私刻公章规范',
    summary:
      '单次业务往来公转私须附私人营业执照、委托书、法人身份证复印件；私刻公章属违法行为不可用，须重刻备案章。',
    tags: ['公转私', '对公户', '委托书', '营业执照', '身份证', '私刻公章', '印章'],
    rules: [
      '针对长期合作公司一律要求办理对公账户；单次特殊业务往来确需公转私的，必须附私人营业执照、委托书及法人身份证复印件。',
      '私刻公章的凭证一律不可入账，须沟通对方重刻公安备案章。',
    ],
    requiredAttachments: ['私人营业执照、委托书、法人身份证复印件（单次公转私时必附）'],
    legalBasis: '《中华人民共和国治安管理处罚法》第五十二条',
  },
  {
    policyId: 'VCH-FEE-TRAVEL-01',
    section: '费用 > 差旅费 > 打滴费/网约车',
    title: '打车与网约车报销凭证规范',
    summary: '打滴/网约车/客运交通报销必须同时附电子发票原件和报销路程内的行程记录。',
    tags: ['差旅费', '打滴费', '打车', '网约车', '客运', '交通运输', '交通费', '行程单', '行程记录'],
    rules: [
      '因公外出或出差产生的打滴/网约车交通费用，后端入账必须同时附：电子发票原件 + 行程记录（须在报销路程内）。',
      '统一组织考察调研的交通费可计入会务费，个人参会往返交通费按差旅费报销。',
    ],
    requiredAttachments: ['电子发票原件(PDF/OFD)', '行程记录（报销路程内）'],
  },
  {
    policyId: 'VCH-FEE-TRAVEL-02',
    section: '费用 > 差旅费 > 机票与差旅补贴',
    title: '机票报账禁登机牌及差旅补贴派遣单规范',
    summary: '登机牌不能作为机票报账凭证；仅报差旅补贴（跟车、自驾、长期在外支援人员等）须附出差派遣单。',
    tags: ['机票', '航空', '登机牌', '差旅补贴', '出差派遣单', '自驾', '跟车', '支援', '出差', '住宿'],
    rules: [
      '机票报销严禁以登机牌作为报账凭证，必须提供合规航空运输电子客票行程单或数电航空发票。',
      '跟车、自驾、长时间在外支援人员等仅报差旅补贴的，必须附《出差派遣单》。',
    ],
    requiredAttachments: ['航空电子客票行程单/电子发票（禁登机牌）', '出差派遣单（仅报差旅补贴时必附）'],
  },
  {
    policyId: 'VCH-FEE-AUTO-01',
    section: '费用 > 汽车费',
    title: '加油费、ETC 通行费与预付卡充值凭证规范',
    summary:
      '私车公用报油费须附行驶里程表起止记录照片；ETC 公路通行须附按月收费汇总明细表；预付卡充值须附分配清单。',
    tags: ['汽车费', '加油费', '油费', '成品油', '汽油', '柴油', '私车公用', '里程表', 'ETC', '通行费', '过路费', '停车费', '预付卡'],
    rules: [
      '加油费须附发票原件；私车公用报销油费时，必须附行驶里程表起止记录照片。',
      'ETC 公路收费通行费须附发票原件及按月收费汇总明细表。',
      '加油/交通等预付卡充值须附发票原件及费用分配清单。',
    ],
    requiredAttachments: [
      '发票原件',
      '行驶里程表起止记录照片（私车公用油费必附）',
      '按月收费汇总明细表（ETC 通行费必附）',
      '分配清单（预付卡充值必附）',
    ],
  },
  {
    policyId: 'VCH-FEE-CONF-01',
    section: '费用 > 会务费',
    title: '会务费四件套与严禁旅游项发票规范',
    summary:
      '会务费须附发票、会议室开会照片（不可为聚餐/旅游合照）、手写签到表、会议章程，严禁开具旅游项发票。',
    tags: ['会务费', '会议', '会展', '签到表', '会议章程', '旅游', '开会照片', '场地租金'],
    rules: [
      '会务费发票范围可包含会务费、住宿费、餐费、会议场地租金、文件印刷费、医疗费及统一组织考察调研交通费，严禁开具“旅游”类项目发票。',
      '参会人员个人往返交通费应按差旅费报销，不得混入会务费。',
      '会务费必须配齐佐证材料：会议室开会照片（严禁使用聚餐、旅游合照）、手写签到表、会议章程。',
    ],
    requiredAttachments: [
      '发票原件（严禁旅游项）',
      '会议室开会照片（非聚餐/旅游合照）',
      '手写签到表',
      '会议章程',
    ],
  },
  {
    policyId: 'VCH-FEE-ADV-01',
    section: '费用 > 宣传/广告费',
    title: '宣传与广告制作费凭证规范',
    summary:
      '宣传/广告费须附发票、请购单、本公司标志性 logo 照片；批量制作附明细表；多品项报价单需区分安全标识/警示牌等印刷品。',
    tags: ['宣传', '广告', '制作费', '印刷', '请购单', 'logo', '标识', '警示牌'],
    rules: [
      '宣传/广告费报销必须附：发票原件 + 请购单 + 印有本公司标志性 logo 的实物照片。',
      '批量制作宣传物料时必须附明细表；广告制作报价单含多种物品（如安全标识、警示牌等印刷）时须区分归类。',
    ],
    requiredAttachments: [
      '发票原件',
      '请购单',
      '本公司标志性 logo 照片',
      '批量制作明细表（批量时必附）',
    ],
  },
  {
    policyId: 'VCH-FEE-TEL-01',
    section: '费用 > 通讯费',
    title: '通讯费一人一号及公司抬头规范',
    summary: '通讯费每人仅限报销一个手机号，按月开具发票，且发票抬头必须为公司名称。',
    tags: ['通讯费', '话费', '手机号', '电信', '移动', '联通', '宽带', '网络电话'],
    rules: [
      '通讯费报销严格执行一人只能报销一个手机号，必须按月开具发票。',
      '通讯费发票购买方抬头必须为本公司名称（不可为个人抬头）。',
    ],
    requiredAttachments: ['按月开具且抬头为公司名称的通讯发票原件'],
  },
  {
    policyId: 'VCH-FEE-UTIL-01',
    section: '费用 > 水电费',
    title: '水电费清单及共用表计分割规范',
    summary: '水费附发票；电费附发票及用电清单（注意预充值剩余金额）；与其他公司共用表计须附公章发票复印件及分割单。',
    tags: ['水电费', '水费', '电费', '用电清单', '分割单', '预充值'],
    rules: [
      '水费须附发票原件；电费须附发票原件及用电清单，并注意核对预充值剩余金额。',
      '与其他公司共用电表、水表发生费用分割时，必须附：① 加盖对方公章的发票复印件 + ② 水电费用分割单。',
    ],
    requiredAttachments: ['发票原件', '用电清单（电费必附）', '公章发票复印件 + 分割单（共用表计必附）'],
  },
  {
    policyId: 'VCH-FEE-RENT-01',
    section: '费用 > 租赁费与研发费',
    title: '租赁费合同与研发费领用分配凭证规范',
    summary: '租赁费须附租赁合同与发票；研发费须附试验场领料单及原料/备品/电费研发领用分配明细表。',
    tags: ['租赁费', '租金', '租赁合同', '研发费', '试验场', '领料单', '分配明细表'],
    rules: [
      '租赁费报销/付款必须附租赁合同及合规发票原件。',
      '研发费试验场领料须附领料单，涉及原料、备品材料、电费等须附研发领用/分配明细表。',
    ],
    requiredAttachments: ['发票原件', '租赁合同（租赁费必附）', '领料单/研发领用分配明细表（研发费必附）'],
  },
  {
    policyId: 'VCH-FEE-DINING-01',
    section: '费用 > 餐饮与业务招待规范',
    title: '餐饮类发票场景区分与招待必填规范',
    summary: '餐饮发票严禁仅凭票面名称自动定类，须区分差旅餐、业务招待费（注明客户单位与人数）、会务餐或团建费。',
    tags: ['餐饮', '餐费', '招待', '业务招待', '客户', '团建', '宴请'],
    rules: [
      '餐饮发票必须结合实际业务场景区分归类：出差个人餐归差旅费、招待外部客户归业务招待费、合规会议用餐归会务费、经批准聚餐归团建/福利。',
      '事由不明确时不得武断定类；业务招待费须明确被招待外部客户单位及招待人数。',
    ],
    requiredAttachments: ['电子发票原件', '业务事由说明（招待须注明客户单位及人数）'],
  },
  {
    policyId: 'VCH-FIN-ALL-01',
    section: '资产、负债、职工、收入、养户与期货凭证总则',
    title: '非日常费用类后端财务入账凭证规范索引',
    summary:
      '涵盖原材料/固定资产验收与处置、税费完税入库时间、工资/福利/辞退补偿个税与签字领表、食堂/废品/客户退款审批、养户签字按手印存取单及期货月对账单。',
    tags: [
      '资产', '原材料', '备品', '固定资产', '验收单', 'K3', '折旧', '摊销', '无形资产',
      '负债', '税费', '完税证明', '股利', '票据', '借款',
      '职工', '社保', '公积金', '工资', '福利费', '辞退补偿金', '工会费', '集资款',
      '收入', '食堂', '废品', '过磅单', '客户', '退货款', '定金', '养户', '手印', '期货',
    ],
    rules: [
      '资产：原材料购入附增值税发票+外购入库单（禁敏感字），运费结算附物流双章对账单；固定资产新增须存放地负责人/项目经理签字纸质验收单+照片+合同+发票并手动新增 K3 卡片，处置附钉钉《资产处置申请》及处置照片；无形/长期待摊附月度自制摊销明细表（含原值/期限/期数/剩余价值）。',
      '负债与职工：个税完税证明须显示入库时间（当天打印无入库时间）；分红附盖章分红决议；工资附签字工资表/审批表/回单/批量代付明细；员工福利与辞退补偿金须附手签领表或解除协议并报个税；社保缴款附个人明细表。',
      '收入、养户与期货：食堂饭卡收支表须与实际出账一致；废品附我方过磅单+签字收据+汇总表+发票；客户退订金附钉钉《退货款审批单》；养户存款/取款单与代扣代付协议须签名并按手印；期货附手续费发票与每月对账单。',
    ],
    requiredAttachments: ['详见对应业务模块的财务共享中心后端附件清单'],
  },
];

export function buildGroupVoucherPolicyMemories(
  tenantId: string,
  environment: Environment,
  now: string
): AgentMemoryRecord[] {
  return GROUP_VOUCHER_STANDARDS.map((entry) => ({
    id: `${entry.policyId}-${environment.toUpperCase()}`,
    tenantId,
    environment,
    layer: 'L4_POLICY',
    ownerEmployeeId: null,
    departmentId: null,
    policyVersion: GROUP_VOUCHER_POLICY_VERSION,
    title: `[${entry.policyId}] ${entry.title}`,
    summary: entry.summary,
    tags: entry.tags,
    content: {
      policyId: entry.policyId,
      section: entry.section,
      rules: entry.rules,
      requiredAttachments: entry.requiredAttachments,
      legalBasis: entry.legalBasis ?? null,
      authority: '集团后端《凭证规范明细》（L4 最高优先级，不可被历史案例覆盖）',
    },
    approved: true,
    createdAt: now,
    updatedAt: now,
  }));
}

function toCitation(entry: VoucherStandardEntry): PolicyCitation {
  return {
    policyId: entry.policyId,
    policyVersion: GROUP_VOUCHER_POLICY_VERSION,
    section: entry.section,
    title: entry.title,
    ruleExcerpt: entry.summary,
    requiredAttachments: entry.requiredAttachments,
    legalBasis: entry.legalBasis,
  };
}

/**
 * 确定性匹配：依据发票原件类型、票面品目、费用类别、事由及法人匹配状态，
 * 自动输出可追溯的集团后端凭证规范依据列表与必附佐证材料清单。
 */
export function matchVoucherCitations(input: {
  invoice?: Partial<Invoice> | null;
  fileMimeType?: string | null;
  categoryName?: string | null;
  purpose?: string | null;
  hasLegalEntityMismatch?: boolean;
}): {
  citations: PolicyCitation[];
  requiredAttachments: string[];
} {
  const byId = new Map(GROUP_VOUCHER_STANDARDS.map((e) => [e.policyId, e]));
  const pickedIds: string[] = [];
  const add = (id: string) => {
    if (!pickedIds.includes(id) && byId.has(id)) {
      pickedIds.push(id);
    }
  };

  const combined = [
    input.invoice?.invoiceType ?? '',
    input.invoice?.goodsName ?? '',
    input.invoice?.sellerName ?? '',
    input.categoryName ?? '',
    input.purpose ?? '',
  ].join(' ');

  // 1. 电子原件规范（财会[2020]6号）：所有发票报销入账归档均适用，图片截图重点提示
  if (input.fileMimeType || input.invoice) {
    add('VCH-ATT-01');
  }

  // 2. 四流一致与不得替票
  add('VCH-SPEC-01');

  // 3. 跨法人/子母公司抬头不一致
  if (input.hasLegalEntityMismatch) {
    add('VCH-SPEC-02');
  }

  // 4. 按费用类别/票面品目精准匹配对应后端凭证规范
  if (/交通运输|客运|打车|网约车|出租车|打滴|交通费|滴滴|及时雨|曹操|高德/.test(combined)) {
    add('VCH-FEE-TRAVEL-01');
  }
  if (/航空|机票|登机牌|差旅补贴|派遣单|出差/.test(combined)) {
    add('VCH-FEE-TRAVEL-02');
  }
  if (/加油|成品油|汽油|柴油|ETC|通行费|过路|停车|预付卡|汽车费/.test(combined)) {
    add('VCH-FEE-AUTO-01');
  }
  if (/会务|会议|会展|场地租金|旅游/.test(combined)) {
    add('VCH-FEE-CONF-01');
  }
  if (/宣传|广告|制作费|印刷|标志|标识|警示牌/.test(combined)) {
    add('VCH-FEE-ADV-01');
  }
  if (/通讯|话费|电信|联通|移动|宽带|网络电话/.test(combined)) {
    add('VCH-FEE-TEL-01');
  }
  if (/水费|电费|水电|供电|自来水/.test(combined)) {
    add('VCH-FEE-UTIL-01');
  }
  if (/租赁|房租|租金|研发|试验场|领料/.test(combined)) {
    add('VCH-FEE-RENT-01');
  }
  if (/餐饮|餐费|餐厅|饮食|招待|宴请|团建/.test(combined)) {
    add('VCH-FEE-DINING-01');
  }

  const citations = pickedIds.map((id) => toCitation(byId.get(id)!));
  const attachments = new Set<string>();
  for (const c of citations) {
    for (const att of c.requiredAttachments ?? []) {
      attachments.add(att);
    }
  }

  return {
    citations,
    requiredAttachments: [...attachments],
  };
}
