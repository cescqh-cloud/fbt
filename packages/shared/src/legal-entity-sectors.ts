import type { ExpenseCategory } from './types.js';

export type FenbeitongSector =
  | '饲料'
  | '集团'
  | '养殖'
  | '食配'
  | '超市'
  | '屠宰'
  | '猪屠宰';

export type GroupBusinessLine = '饲料' | '养殖' | '食品' | '集团';

export interface LegalEntitySectorProfile {
  matched: boolean;
  matchSource: 'tax' | 'exact_name' | 'branch_prefix' | 'keyword_fallback';
  region: string;
  businessLine: GroupBusinessLine;
  allowedSectors: FenbeitongSector[];
  preferredSector: FenbeitongSector;
  displayLabel: string;
}

export interface CompanySectorEntry {
  /** 现用公司全称 */
  n: string;
  /** 可选曾用名 */
  a?: string;
  /** 纳税人识别号（统一社会信用代码） */
  t?: string;
  /** 所属片区/业务板块 */
  r: string;
}

// 开源仓库仅内置脱敏示例主体；生产环境请在本地被 .gitignore 忽略的 data/company-sector-map.csv
// （或通过环境变量 COMPANY_SECTOR_MAP_PATH 指定路径）提供企业真实主数据，服务端启动时自动加载并下发前端。
const DEFAULT_COMPANY_SECTOR_ENTRIES: readonly CompanySectorEntry[] = [
  { n: '示例物流有限公司', r: '桂北片区', t: '91000000MA00DEMO01' },
  { n: '示例畜牧有限公司', r: '种猪养殖', t: '91000000MA00DEMO02' },
  { n: '示例餐饮管理有限公司', r: '食品超市', t: '91000000MA00DEMO03' },
  { n: '示例连锁超市有限公司', r: '食品超市', t: '91000000MA00DEMO04' },
  { n: '示例食品集团有限公司', r: '总部', t: '91000000MA00DEMO05' },
];

function normalizeCompanyName(name: string | null | undefined): string {
  if (!name) return '';
  return name
    .trim()
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .replace(/\s+/g, '')
    .toLowerCase();
}

function normalizeTaxNo(tax: string | null | undefined): string {
  if (!tax) return '';
  return tax.replace(/\s+/g, '').toUpperCase();
}

const ENTRY_BY_TAX = new Map<string, CompanySectorEntry>();
const ENTRY_BY_NAME = new Map<string, CompanySectorEntry>();
const BASE_ENTRIES_SORTED_DESC: Array<{ normName: string; entry: CompanySectorEntry }> = [];
let REGISTERED_ENTRIES: CompanySectorEntry[] = [];

function rebuildSectorIndex(entries: readonly CompanySectorEntry[]): void {
  ENTRY_BY_TAX.clear();
  ENTRY_BY_NAME.clear();
  BASE_ENTRIES_SORTED_DESC.length = 0;

  for (const entry of entries) {
    const cleanTax = normalizeTaxNo(entry.t);
    const normalizedEntry: CompanySectorEntry = {
      n: entry.n.trim(),
      ...(entry.a?.trim() ? { a: entry.a.trim() } : {}),
      ...(cleanTax ? { t: cleanTax } : {}),
      r: entry.r.trim(),
    };
    if (!normalizedEntry.n || !normalizedEntry.r) continue;

    if (cleanTax && !ENTRY_BY_TAX.has(cleanTax)) {
      ENTRY_BY_TAX.set(cleanTax, normalizedEntry);
    }
    const n1 = normalizeCompanyName(normalizedEntry.n);
    if (n1 && !ENTRY_BY_NAME.has(n1)) {
      ENTRY_BY_NAME.set(n1, normalizedEntry);
      BASE_ENTRIES_SORTED_DESC.push({ normName: n1, entry: normalizedEntry });
    }
    if (normalizedEntry.a) {
      const n2 = normalizeCompanyName(normalizedEntry.a);
      if (n2 && !ENTRY_BY_NAME.has(n2)) {
        ENTRY_BY_NAME.set(n2, normalizedEntry);
        BASE_ENTRIES_SORTED_DESC.push({ normName: n2, entry: normalizedEntry });
      }
    }
  }
  BASE_ENTRIES_SORTED_DESC.sort((a, b) => b.normName.length - a.normName.length);
  REGISTERED_ENTRIES = [...entries];
}

rebuildSectorIndex(DEFAULT_COMPANY_SECTOR_ENTRIES);

/**
 * 解析外置企业公司抬头→板块映射 CSV（支持 UTF-8 BOM、表头：公司名称,原名称,片区,纳税人识别号）。
 */
export function parseCompanySectorCsv(csvText: string): CompanySectorEntry[] {
  const lines = csvText
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return [];

  const splitRow = (line: string): string[] => {
    const out: string[] = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i]!;
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        out.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur.trim());
    return out;
  };

  const header = splitRow(lines[0]!);
  const idxName = header.findIndex((h) => /公司名称|名称|name/i.test(h));
  const idxAlias = header.findIndex((h) => /原名称|曾用名|alias/i.test(h));
  const idxRegion = header.findIndex((h) => /片区|板块|region|sector/i.test(h));
  const idxTax = header.findIndex((h) => /税号|纳税人识别号|信用代码|tax/i.test(h));

  const startRow = idxName >= 0 || idxRegion >= 0 ? 1 : 0;
  const colName = idxName >= 0 ? idxName : 0;
  const colAlias = idxAlias >= 0 ? idxAlias : 1;
  const colRegion = idxRegion >= 0 ? idxRegion : 2;
  const colTax = idxTax >= 0 ? idxTax : 3;

  const entries: CompanySectorEntry[] = [];
  for (let i = startRow; i < lines.length; i += 1) {
    const cols = splitRow(lines[i]!);
    const n = (cols[colName] ?? '').trim();
    const a = (cols[colAlias] ?? '').trim();
    const r = (cols[colRegion] ?? '').trim();
    const t = normalizeTaxNo(cols[colTax]);
    if (!n || !r) continue;
    entries.push({
      n,
      ...(a ? { a } : {}),
      ...(t ? { t } : {}),
      r,
    });
  }
  return entries;
}

/**
 * 注册/覆盖企业自定义公司抬头→板块映射（供服务端加载本地私有 CSV 及前端启动时同步）。
 */
export function registerLegalEntitySectorEntries(
  entries: readonly CompanySectorEntry[],
  options?: { includeDefaults?: boolean }
): number {
  const merged =
    options?.includeDefaults === false
      ? [...entries]
      : [...entries, ...DEFAULT_COMPANY_SECTOR_ENTRIES];
  rebuildSectorIndex(merged);
  return entries.length;
}

export function getRegisteredCompanySectorEntries(): CompanySectorEntry[] {
  return REGISTERED_ENTRIES;
}

function mapRegionToSectors(
  region: string,
  companyName: string
): {
  businessLine: GroupBusinessLine;
  allowedSectors: FenbeitongSector[];
  preferredSector: FenbeitongSector;
} {
  const cleanName = companyName.trim();

  if (region === '总部' || region === '集团总部') {
    return {
      businessLine: '集团',
      allowedSectors: ['集团', '饲料'],
      preferredSector: '集团',
    };
  }

  // 养殖板块
  if (region.includes('养殖')) {
    const isFoodOrSlaughter = /食品|屠宰|肉业|肉食/.test(cleanName);
    return {
      businessLine: '养殖',
      allowedSectors: isFoodOrSlaughter
        ? ['养殖', '猪屠宰', '屠宰', '集团']
        : ['养殖', '集团'],
      preferredSector: '养殖',
    };
  }

  // 食品/超市/粮油板块
  if (region.includes('超市')) {
    const isCateringOrSupply = /餐饮|食配|配送|供应链/.test(cleanName);
    return {
      businessLine: '食品',
      allowedSectors: isCateringOrSupply
        ? ['食配', '超市', '集团']
        : ['超市', '食配', '集团'],
      preferredSector: isCateringOrSupply ? '食配' : '超市',
    };
  }

  if (region.includes('粮油') || region.includes('食品') || region.includes('食配')) {
    if (cleanName.endsWith('集团有限公司')) {
      return {
        businessLine: '集团',
        allowedSectors: ['集团', '食配', '饲料', '超市'],
        preferredSector: '集团',
      };
    }
    return {
      businessLine: '食品',
      allowedSectors: ['食配', '超市', '集团'],
      preferredSector: '食配',
    };
  }

  // 饲料：各区域/片区及配套物流/生物板块
  return {
    businessLine: '饲料',
    allowedSectors: ['饲料', '集团'],
    preferredSector: '饲料',
  };
}

/**
 * 基于公司抬头或税号解析其所属集团业务线与允许的分贝通费用板块。
 * 优先级：税号精确命中 > 公司名称/曾用名精确命中 > 分公司前缀命中总公司 > 名称关键词兜底。
 */
export function resolveLegalEntitySectorProfile(input: {
  legalEntityName?: string | null;
  taxNumber?: string | null;
}): LegalEntitySectorProfile | null {
  const rawName = (input.legalEntityName ?? '').trim();
  const normTax = normalizeTaxNo(input.taxNumber);
  const normName = normalizeCompanyName(rawName);

  if (!rawName && !normTax) return null;

  let hit: CompanySectorEntry | undefined;
  let matchSource: LegalEntitySectorProfile['matchSource'] = 'exact_name';

  if (normTax && ENTRY_BY_TAX.has(normTax)) {
    hit = ENTRY_BY_TAX.get(normTax);
    matchSource = 'tax';
  } else if (normName && ENTRY_BY_NAME.has(normName)) {
    hit = ENTRY_BY_NAME.get(normName);
    matchSource = 'exact_name';
  } else if (normName && normName.length >= 6) {
    // 分公司按所属总公司前缀匹配（如 示例餐饮管理有限公司南宁分公司 -> 示例餐饮管理有限公司）
    const branchMatch = BASE_ENTRIES_SORTED_DESC.find(
      (x) => x.normName.length >= 6 && normName.startsWith(x.normName)
    );
    if (branchMatch) {
      hit = branchMatch.entry;
      matchSource = 'branch_prefix';
    }
  }

  if (hit) {
    const mapped = mapRegionToSectors(hit.r, rawName || hit.n);
    return {
      matched: true,
      matchSource,
      region: hit.r,
      businessLine: mapped.businessLine,
      allowedSectors: mapped.allowedSectors,
      preferredSector: mapped.preferredSector,
      displayLabel: `${hit.r}（${mapped.allowedSectors.join(' / ')}）`,
    };
  }

  // 名称关键词兜底（仅用于映射表未覆盖的主体；含“集团有限公司/集团股份有限公司”的非分公司主体优先归属“集团”）
  if (/集团(?:股份)?有限公司$/.test(rawName) && !/分公司$/.test(rawName)) {
    return {
      matched: false,
      matchSource: 'keyword_fallback',
      region: '集团总部',
      businessLine: '集团',
      allowedSectors: ['集团', '饲料'],
      preferredSector: '集团',
      displayLabel: '集团（集团 / 饲料）',
    };
  }
  if (/饲料/.test(rawName)) {
    return {
      matched: false,
      matchSource: 'keyword_fallback',
      region: '饲料片区',
      businessLine: '饲料',
      allowedSectors: ['饲料', '集团'],
      preferredSector: '饲料',
      displayLabel: '饲料（饲料 / 集团）',
    };
  }
  if (/畜牧|养殖|种猪|种禽|禽业|农牧|牧业/.test(rawName)) {
    return {
      matched: false,
      matchSource: 'keyword_fallback',
      region: '养殖板块',
      businessLine: '养殖',
      allowedSectors: ['养殖', '集团'],
      preferredSector: '养殖',
      displayLabel: '养殖（养殖 / 集团）',
    };
  }
  if (/超市|餐饮|食配|食品|粮油|供应链/.test(rawName)) {
    const isSupermarket = /超市|便利店/.test(rawName);
    return {
      matched: false,
      matchSource: 'keyword_fallback',
      region: '食品板块',
      businessLine: '食品',
      allowedSectors: isSupermarket ? ['超市', '食配', '集团'] : ['食配', '超市', '集团'],
      preferredSector: isSupermarket ? '超市' : '食配',
      displayLabel: isSupermarket ? '食品（超市 / 食配 / 集团）' : '食品（食配 / 超市 / 集团）',
    };
  }
  if (/屠宰|肉业|肉食/.test(rawName)) {
    return {
      matched: false,
      matchSource: 'keyword_fallback',
      region: '屠宰板块',
      businessLine: '食品',
      allowedSectors: ['屠宰', '猪屠宰', '集团'],
      preferredSector: '屠宰',
      displayLabel: '屠宰（屠宰 / 猪屠宰 / 集团）',
    };
  }

  return null;
}

/**
 * 从分贝通费用类别的 description（如 "分组：饲料-差旅费用类"）或名称前缀提取其所属板块。
 */
export function extractCategorySector(
  category: Pick<ExpenseCategory, 'name' | 'description'>
): FenbeitongSector | null {
  const desc = (category.description ?? '').trim();
  const groupMatch = /分组[：:]\s*(猪屠宰|屠宰|饲料|养殖|食配|超市|集团)(?:[-_—\s]|$)/.exec(desc);
  if (groupMatch?.[1]) {
    return groupMatch[1] as FenbeitongSector;
  }

  const name = (category.name ?? '').trim();
  const nameMatch = /^(猪屠宰|屠宰|饲料|养殖|食配|超市|集团)[-_—]/.exec(name);
  if (nameMatch?.[1]) {
    return nameMatch[1] as FenbeitongSector;
  }
  return null;
}

/**
 * 根据公司抬头映射过滤并排序费用类别：
 * - 非分贝通多板块类别（如 Mock 类别无板块分组）不受影响、完整保留；
 * - 若过滤后为空，自动回退返回原列表，确保不误杀合法类别；
 * - 优先板块排在前面，其次按 allowedSectors 顺序排列。
 */
export function filterCategoriesByLegalEntityProfile(
  categories: ExpenseCategory[],
  profile: LegalEntitySectorProfile | null
): ExpenseCategory[] {
  if (!profile || categories.length === 0) return categories;

  // 若当前类别列表不包含任何分贝通板块标签（如 Mock 环境），直接原样返回
  const hasSectorTaggedCategories = categories.some((c) => extractCategorySector(c) !== null);
  if (!hasSectorTaggedCategories) return categories;

  const allowedSet = new Set<FenbeitongSector>(profile.allowedSectors);
  const filtered = categories.filter((c) => {
    const sec = extractCategorySector(c);
    if (!sec) return false;
    return allowedSet.has(sec);
  });

  if (filtered.length === 0) return categories;

  const orderIndex = (c: ExpenseCategory): number => {
    const sec = extractCategorySector(c);
    if (!sec) return 99;
    if (sec === profile.preferredSector) return 0;
    const idx = profile.allowedSectors.indexOf(sec);
    return idx >= 0 ? idx + 1 : 98;
  };

  return [...filtered].sort((a, b) => orderIndex(a) - orderIndex(b));
}
