import type { AgentMemoryRecord } from '@ai-reimbursement/shared';

/**
 * 中文报销业务同义词词典（替代过早引入向量库，先提升中文短文本与口语表达召回率）。
 * 注意：仅用于过滤后的排序召回，严禁把相似度当作合法性或权限依据。
 */
export const REIMBURSEMENT_SYNONYM_GROUPS: ReadonlyArray<readonly string[]> = [
  ['打车', '打滴', '网约车', '滴滴', '高德', '高德打车', '曹操出行', 't3出行', '出租车', '市内交通', '客运服务', '交通费', '的士'],
  ['餐饮', '吃饭', '聚餐', '餐费', '餐饮服务', '招待', '业务招待', '宴请', '客情', '工作餐', '出差餐', '团建'],
  ['酒店', '住宿', '宾馆', '民宿', '旅馆', '房费', '差旅住宿', '住店'],
  ['机票', '航空', '飞机票', '航班', '行程单', '高铁', '火车票', '动车', '铁路', '差旅交通', '车票'],
  ['加油', '油费', '汽油', '柴油', '成品油', 'etc', '通行费', '过路费', '停车费', '汽车费', '私车公用'],
  ['会务', '会议', '会展', '研讨会', '培训', '签到表', '会议章程', '场地租金'],
  ['宣传', '广告', '制作费', '印刷', '物料', '请购单', 'logo', '标识'],
  ['通讯', '话费', '手机号', '电信', '移动', '联通', '宽带', '网络电话'],
  ['水电', '电费', '水费', '用电清单', '分割单', '物业'],
  ['租赁', '房租', '租金', '租赁合同', '场地费'],
  ['办公用品', '文具', '耗材', '打印纸', '硒鼓', '办公费'],
  ['快递', '物流', '邮寄', '顺丰', '圆通', '中通', '运费'],
  ['电子发票', '数电票', '原件', 'pdf', 'ofd', '截图', '拍照', '电子会计凭证'],
];

export interface MemoryScopeFilter {
  legalEntityId?: string | null;
  departmentId?: string | null;
  sector?: string | null;
  categoryId?: string | null;
}

/**
 * 依据同义词词典提取扩展检索词。
 */
export function expandSynonymsForQuery(query: string): string[] {
  const normalized = query.trim().toLowerCase();
  if (!normalized) return [];
  const expanded = new Set<string>();
  for (const group of REIMBURSEMENT_SYNONYM_GROUPS) {
    const matched = group.some((term) => normalized.includes(term.toLowerCase()));
    if (matched) {
      for (const term of group) {
        const lower = term.toLowerCase();
        if (!normalized.includes(lower)) {
          expanded.add(lower);
        }
      }
    }
  }
  return [...expanded];
}

/**
 * 改进的中文关键词 + 同义词 + 2字 bigram 相关性评分：
 * - 空 query 返回 1（用于列表浏览）
 * - 非空 query 仅在至少命中原词、同义词或中文 bigram 时返回正分，否则严格返回 0（绝不塞无关默认条目）。
 */
export function scoreTextRelevance(query: string, haystacks: string[]): number {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) return 1;

  const full = haystacks.join(' ').toLowerCase();
  let score = 0;

  // 1. 整体精确命中
  if (full.includes(normalizedQuery)) {
    score += 20;
  }

  // 2. 词元与中文 2 字 bigram 命中
  const tokens = normalizedQuery
    .split(/[\s,，。；;、/|]+/)
    .map((t) => t.trim())
    .filter(Boolean);

  const seenBigrams = new Set<string>();
  for (const tok of tokens) {
    if (tok.length >= 2 && full.includes(tok)) {
      score += 8;
    } else if (tok.length === 1 && full.includes(tok)) {
      score += 2;
    }
    if (tok.length >= 2) {
      for (let i = 0; i < tok.length - 1; i += 1) {
        const bg = tok.slice(i, i + 2);
        if (/^[\u4e00-\u9fa5]{2}$/.test(bg) && !seenBigrams.has(bg)) {
          seenBigrams.add(bg);
          if (full.includes(bg)) {
            score += 3;
          }
        }
      }
    }
  }

  // 3. 同义词词典扩展召回（加分封顶，避免长组压过精确命中）
  const synonyms = expandSynonymsForQuery(normalizedQuery);
  let synonymScore = 0;
  for (const syn of synonyms) {
    if (full.includes(syn)) {
      synonymScore += 5;
      if (synonymScore >= 20) break;
    }
  }
  score += synonymScore;

  return score;
}

/**
 * 判断一条记忆当前是否处于可自动检索的生效状态：
 * - approved === true
 * - status === 'ACTIVE'（旧数据无 status 时默认视作 ACTIVE）
 * - 满足 validFrom <= now <= validTo 且未超过 expiresAt
 */
export function isMemoryRecordEffective(
  rec: AgentMemoryRecord,
  nowIso = new Date().toISOString()
): boolean {
  if (!rec.approved) return false;
  const status = rec.status ?? 'ACTIVE';
  if (status !== 'ACTIVE') return false;
  if (rec.validFrom && nowIso < rec.validFrom) return false;
  if (rec.validTo && nowIso > rec.validTo) return false;
  if (rec.expiresAt && nowIso > rec.expiresAt) return false;
  return true;
}

/**
 * 严格先过滤后排序的边界校验：
 * - L3 部门案例：若查询者 departmentId 为空，绝不扩大到特定部门私有案例（仅允许 departmentId == null 的通用案例）；
 * - 若记忆定义了 scope.legalEntityId / scope.sector / scope.categoryId，必须显式匹配；
 */
export function matchesMemoryScope(
  rec: AgentMemoryRecord,
  filter?: MemoryScopeFilter
): boolean {
  const scope = rec.scope;

  if (rec.layer === 'L3_DEPT_CASE') {
    const reqDept = filter?.departmentId?.trim() || null;
    const recDept = rec.departmentId ?? scope?.departmentId ?? null;
    if (!reqDept) {
      // 部门为空时不扩大到其他部门私有案例
      if (recDept !== null) return false;
    } else if (recDept !== null && recDept !== reqDept) {
      return false;
    }
  }

  if (scope?.legalEntityId) {
    if (!filter?.legalEntityId || filter.legalEntityId !== scope.legalEntityId) {
      return false;
    }
  }

  if (scope?.sector) {
    if (!filter?.sector || filter.sector !== scope.sector) {
      return false;
    }
  }

  if (scope?.categoryId && filter?.categoryId && scope.categoryId !== filter.categoryId) {
    return false;
  }

  return true;
}

export interface RankedMemoryHit {
  record: AgentMemoryRecord;
  score: number;
}

/**
 * 对已过滤的候选记忆集合打分排序，无匹配时明确返回空数组（绝不把无关条目凑数返回）。
 */
export function filterAndRankMemories(
  records: AgentMemoryRecord[],
  query: string,
  options?: {
    limit?: number;
    nowIso?: string;
    scopeFilter?: MemoryScopeFilter;
    preferDepartmentId?: string | null;
  }
): RankedMemoryHit[] {
  const nowIso = options?.nowIso ?? new Date().toISOString();
  const limit = options?.limit ?? 5;
  const trimmedQuery = query.trim();

  const eligible = records.filter(
    (rec) =>
      isMemoryRecordEffective(rec, nowIso) &&
      matchesMemoryScope(rec, options?.scopeFilter)
  );

  const ranked = eligible
    .map((record) => {
      let score = scoreTextRelevance(trimmedQuery, [
        record.title,
        record.summary,
        record.tags.join(' '),
        JSON.stringify(record.content),
      ]);
      // 仅当文本本身已匹配（或空 query 列表）时，给本部门精确匹配与更高确认证据量加微调权重
      if (score > 0) {
        if (
          options?.preferDepartmentId &&
          record.departmentId === options.preferDepartmentId
        ) {
          score += 4;
        }
        if ((record.evidenceCount ?? 0) > 1) {
          score += Math.min(4, Math.floor((record.evidenceCount ?? 1) / 2));
        }
        // 若存在矛盾警告标记，降低推荐权重
        if (record.content && record.content.conflictWarning === true) {
          score = Math.max(1, score - 8);
        }
      }
      return { record, score };
    })
    .filter((item) => (trimmedQuery ? item.score > 0 : true))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.record.updatedAt.localeCompare(a.record.updatedAt);
    });

  return ranked.slice(0, limit);
}
