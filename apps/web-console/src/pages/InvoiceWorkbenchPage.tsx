import {
  AppstoreOutlined,
  CheckCircleOutlined,
  CopyOutlined,
  DeleteOutlined,
  ExportOutlined,
  EyeOutlined,
  FileAddOutlined,
  InboxOutlined,
  LoadingOutlined,
  PaperClipOutlined,
  PlusOutlined,
  ReloadOutlined,
  RobotOutlined,
  SafetyCertificateOutlined,
  SendOutlined,
  SplitCellsOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import {
  extractCategorySector,
  filterCategoriesByLegalEntityProfile,
  resolveLegalEntitySectorProfile,
  type AgentSessionMessage,
  type ConfirmationPreview,
  type EmployeeProfile,
  type ExpenseCategory,
  type ExpenseItem,
  type Invoice,
  type TaskStepRecord,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Button,
  Checkbox,
  Col,
  Descriptions,
  Divider,
  Drawer,
  Grid,
  Input,
  Modal,
  Popconfirm,
  Result,
  Row,
  Select,
  Space,
  Spin,
  Steps,
  Table,
  Tag,
  Typography,
  Upload,
  message,
} from 'antd';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  getActiveEmployeeId,
  type FenbeitongExpenseTemplateResponse,
  type OrganizationItem,
  type SampleDefinition,
  type SupportingFileItem,
  type TaskDetail,
} from '../api';

const { Text } = Typography;
const { Dragger } = Upload;

const INVOICE_ACCEPT = '.pdf,.jpg,.jpeg,.png,application/pdf,image/jpeg,image/png';
const MAX_INVOICE_FILE_BYTES = 20 * 1024 * 1024;
const ALLOWED_INVOICE_EXT_RE = /\.(pdf|jpe?g|png)$/i;
const ALLOWED_INVOICE_MIMES = new Set(['application/pdf', 'image/jpeg', 'image/png']);

function validateInvoiceFileLocally(file: File): string | null {
  if (file.size <= 0) {
    return `「${file.name}」是空文件，无法识别`;
  }
  if (file.size > MAX_INVOICE_FILE_BYTES) {
    const mb = (file.size / 1024 / 1024).toFixed(1);
    return `「${file.name}」大小为 ${mb}MB，超过单文件 20MB 限制（仅支持电子发票 PDF / JPG / PNG）`;
  }
  const extOk = ALLOWED_INVOICE_EXT_RE.test(file.name);
  const mimeOk = file.type ? ALLOWED_INVOICE_MIMES.has(file.type.toLowerCase()) : false;
  if (!extOk && !mimeOk) {
    return `「${file.name}」不是支持的发票格式，仅支持 PDF、JPG、PNG 文件`;
  }
  return null;
}

interface Props {
  taskDetail: TaskDetail | null;
  currentEmployee: EmployeeProfile | null;
  organizations: OrganizationItem[];
  categories: ExpenseCategory[];
  samples: SampleDefinition[];
  isMock: boolean;
  expenseOnlyMode?: boolean;
  aiAnalyzerStatus?: {
    ready: boolean;
    model: string | null;
    note: string;
  };
  onCreateTask: () => Promise<TaskDetail | null>;
  onRefreshTask: (detail: TaskDetail) => void;
  onGoDraft: () => void;
  onGoLogs: () => void;
  onOpenFenbeitongJump?: () => void;
}

interface ItemEditState {
  categoryId?: string;
  amount: string;
  paymentDate: string;
  purpose: string;
  selectedAttrs: Record<string, string>;
}

function cleanInvoiceTitle(goodsName: string | null | undefined): string {
  if (!goodsName) return '电子发票';
  const stripped = goodsName.replace(/^\*[^*]+\*/, '').trim();
  return stripped || goodsName.trim();
}

function maskInvoiceNo(no: string | null | undefined): string {
  if (!no) return '未识别';
  if (no.length <= 8) return no;
  return `${no.slice(0, 4)}****${no.slice(-4)}`;
}

function resolveItemSupplierName(item: ExpenseItem, invoices: Invoice[]): string {
  if (typeof item.fields.supplierName === 'string' && item.fields.supplierName.trim()) {
    return item.fields.supplierName.trim();
  }
  const firstInv = invoices.find((inv) => item.invoiceIds.includes(inv.id));
  return firstInv?.sellerName?.trim() || '未识别供应商';
}

export function InvoiceWorkbenchPage({
  taskDetail,
  currentEmployee,
  organizations,
  categories,
  samples,
  isMock,
  expenseOnlyMode = true,
  aiAnalyzerStatus,
  onCreateTask,
  onRefreshTask,
  onGoLogs,
  onOpenFenbeitongJump,
}: Props) {
  const screens = Grid.useBreakpoint();
  const isMobile =
    screens.md === undefined
      ? typeof window !== 'undefined' && window.innerWidth < 768
      : !screens.md;

  const [uploading, setUploading] = useState(false);
  const [recognizing, setRecognizing] = useState(false);
  const [regrouping, setRegrouping] = useState(false);
  const [supportingUploading, setSupportingUploading] = useState(false);
  const [supportingLabel, setSupportingLabel] = useState<string>('行程单 / 佐证材料');

  // 批量拖拽收集队列（解决 AntD multiple 并发触发多次 beforeUpload 的问题）
  const pendingFilesRef = useRef<File[]>([]);
  const batchTimerRef = useRef<number | null>(null);
  const batchBusyRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const activeUploadTaskIdRef = useRef<string | null>(null);
  const [uploadStatusText, setUploadStatusText] = useState<string>('');
  const [localUploadError, setLocalUploadError] = useState<string | null>(null);

  // 多组汇总单据编辑态（每条 ExpenseItem 独立保存编辑值与对应的分贝通模板）
  const [activeItemId, setActiveItemId] = useState<string | null>(null);
  const [legalEntityId, setLegalEntityId] = useState('');
  const [itemEdits, setItemEdits] = useState<Record<string, ItemEditState>>({});
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templatesByItem, setTemplatesByItem] = useState<
    Record<string, FenbeitongExpenseTemplateResponse>
  >({});
  const [savingFields, setSavingFields] = useState(false);

  // 确认推送态 & 推送后实时结果弹窗（含直达分贝通链接）
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<ConfirmationPreview | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [pushFeedback, setPushFeedback] = useState<{
    open: boolean;
    taskId: string;
    status: 'pushing' | 'success' | 'error';
    title: string;
    detailMessage?: string;
    itemCount: number;
    totalAmount: string;
    externalId?: string | null;
    canRetry?: boolean;
    steps: TaskStepRecord[];
    loginLink?: { pcUrl: string; h5Url: string; isMock: boolean } | null;
    loginLinkLoading?: boolean;
  } | null>(null);

  // 抽屉与弹窗
  const [aiDrawerOpen, setAiDrawerOpen] = useState(false);
  const [policyModalOpen, setPolicyModalOpen] = useState(false);
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [agentMessages, setAgentMessages] = useState<AgentSessionMessage[]>([]);
  const [previewFile, setPreviewFile] = useState<{
    title: string;
    mimeType: string;
    url: string;
  } | null>(null);
  const [editingInvoice, setEditingInvoice] = useState<Invoice | null>(null);
  const [editForm, setEditForm] = useState<Record<string, string>>({});
  const [savingEdit, setSavingEdit] = useState(false);
  const [selectedSampleId, setSelectedSampleId] = useState<string>(
    samples[0]?.sampleId ?? 'SAMPLE_TRAVEL_MEAL'
  );

  const locked = Boolean(
    taskDetail &&
      ['QUEUED', 'EXECUTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'CANCELLED'].includes(
        taskDetail.task.status
      )
  );

  // 同步当前任务草稿所有汇总单据到本地编辑态
  useEffect(() => {
    if (!taskDetail) {
      setLegalEntityId('');
      setActiveItemId(null);
      setItemEdits({});
      setTemplatesByItem({});
      return;
    }
    setLegalEntityId(taskDetail.draft.actor.legalEntityId || '');
    const invById = new Map(taskDetail.invoices.map((i) => [i.id, i]));
    const nextEdits: Record<string, ItemEditState> = {};

    for (const item of taskDetail.draft.items) {
      const firstInv = item.invoiceIds.map((id) => invById.get(id)).find(Boolean);
      const savedDate =
        typeof item.fields?.paymentDate === 'string' && item.fields.paymentDate
          ? item.fields.paymentDate
          : firstInv?.invoiceDate ?? '';
      const savedCustom = Array.isArray(item.fields?.customAttributions)
        ? (item.fields.customAttributions as Array<{ archiveId?: string; projectId?: string }>)
        : [];
      const attrMap: Record<string, string> = {};
      for (const c of savedCustom) {
        if (c.archiveId && c.projectId) attrMap[c.archiveId] = c.projectId;
      }
      const fallbackGoods = firstInv?.goodsName ? cleanInvoiceTitle(firstInv.goodsName) : '';
      const defaultPurpose =
        item.purpose?.trim() ||
        taskDetail.draft.purpose?.trim() ||
        (savedDate && fallbackGoods && fallbackGoods !== '电子发票'
          ? `${savedDate} ${fallbackGoods}`
          : fallbackGoods && fallbackGoods !== '电子发票'
            ? fallbackGoods
            : '');
      nextEdits[item.id] = {
        categoryId: item.categoryId ?? undefined,
        amount: item.amount ?? '',
        paymentDate: savedDate,
        purpose: defaultPurpose,
        selectedAttrs: attrMap,
      };
    }

    setItemEdits(nextEdits);
    setActiveItemId((prev) =>
      prev && taskDetail.draft.items.some((it) => it.id === prev)
        ? prev
        : taskDetail.draft.items[0]?.id ?? null
    );

    const reqAtts = taskDetail.validation.requiredAttachments ?? [];
    const firstExtra = reqAtts.find((a) => !/电子发票原件/.test(a));
    if (firstExtra) setSupportingLabel(firstExtra);
  }, [taskDetail]);

  useEffect(() => {
    if (!taskDetail?.task.id) {
      setAgentMessages([]);
      return;
    }
    api
      .getAgentSession(taskDetail.task.id)
      .then((s) => setAgentMessages(s.messages))
      .catch(() => setAgentMessages([]));
  }, [taskDetail?.task.id]);

  const activeItem: ExpenseItem | null = useMemo(() => {
    if (!taskDetail || taskDetail.draft.items.length === 0) return null;
    return (
      taskDetail.draft.items.find((it) => it.id === activeItemId) ??
      taskDetail.draft.items[0] ??
      null
    );
  }, [taskDetail, activeItemId]);

  const activeEdit: ItemEditState = useMemo(() => {
    if (!activeItem) {
      return { amount: '', paymentDate: '', purpose: '', selectedAttrs: {} };
    }
    return (
      itemEdits[activeItem.id] ?? {
        categoryId: activeItem.categoryId ?? undefined,
        amount: activeItem.amount ?? '',
        paymentDate: '',
        purpose: activeItem.purpose || '',
        selectedAttrs: {},
      }
    );
  }, [activeItem, itemEdits]);

  const updateActiveEdit = useCallback(
    (patch: Partial<ItemEditState>) => {
      if (!activeItem) return;
      setItemEdits((prev) => {
        const cur = prev[activeItem.id] ?? {
          categoryId: activeItem.categoryId ?? undefined,
          amount: activeItem.amount ?? '',
          paymentDate: '',
          purpose: activeItem.purpose || '',
          selectedAttrs: {},
        };
        return {
          ...prev,
          [activeItem.id]: { ...cur, ...patch },
        };
      });
    },
    [activeItem]
  );

  // 为指定汇总单据拉取分贝通真实模板与自定义归属，并自动预填推荐项（同 item+category 已拉取则跳过重复请求）
  const templatesRef = useRef<Record<string, FenbeitongExpenseTemplateResponse>>({});
  templatesRef.current = templatesByItem;

  const loadTemplateForItem = useCallback(
    async (
      targetItemId: string,
      targetCatId?: string,
      targetTaskId?: string,
      force = false
    ) => {
      if (!targetCatId) return;
      const existing = templatesRef.current[targetItemId];
      if (!force && existing && existing.template.categoryId === targetCatId) {
        return;
      }
      setTemplateLoading(true);
      try {
        const res = await api.getFenbeitongExpenseTemplate(
          targetCatId,
          targetTaskId,
          targetItemId
        );
        setTemplatesByItem((prev) => ({ ...prev, [targetItemId]: res }));
        setItemEdits((prev) => {
          const cur = prev[targetItemId];
          if (!cur) return prev;
          const nextAttrs = { ...cur.selectedAttrs };
          for (const spec of res.template.customAttributions) {
            if (!nextAttrs[spec.archiveId] && spec.recommendedProjectId) {
              nextAttrs[spec.archiveId] = spec.recommendedProjectId;
            }
          }
          return {
            ...prev,
            [targetItemId]: { ...cur, selectedAttrs: nextAttrs },
          };
        });
      } catch (err) {
        message.warning(
          err instanceof Error
            ? `获取分贝通费用模板失败：${err.message}`
            : '暂未能加载分贝通费用模板'
        );
      } finally {
        setTemplateLoading(false);
      }
    },
    []
  );

  useEffect(() => {
    if (activeItem && activeEdit.categoryId && taskDetail?.task.id) {
      loadTemplateForItem(activeItem.id, activeEdit.categoryId, taskDetail.task.id);
    }
  }, [activeItem?.id, activeEdit.categoryId, taskDetail?.task.id, loadTemplateForItem]);

  const fbtTemplate = activeItem ? templatesByItem[activeItem.id] ?? null : null;

  const catName = (id: string | null | undefined) =>
    (id ? categories.find((c) => c.id === id)?.name : null) ?? '未分类';

  const selectedOrg = useMemo(
    () => organizations.find((o) => o.legalEntityId === legalEntityId) ?? null,
    [organizations, legalEntityId]
  );

  const entitySectorProfile = useMemo(
    () =>
      resolveLegalEntitySectorProfile({
        legalEntityName: selectedOrg?.legalEntityName,
        taxNumber: selectedOrg?.taxNumber,
      }),
    [selectedOrg]
  );

  const allowedCategories = useMemo(() => {
    const baseAllowed = categories.filter(
      (c) =>
        (!currentEmployee ||
          currentEmployee.allowedCategoryIds.includes('*') ||
          currentEmployee.allowedCategoryIds.includes(c.id)) &&
        (c.legalEntityIds.length === 0 || c.legalEntityIds.includes(legalEntityId))
    );
    return filterCategoriesByLegalEntityProfile(baseAllowed, entitySectorProfile);
  }, [categories, currentEmployee, legalEntityId, entitySectorProfile]);

  const allowedCategoryIdSet = useMemo(
    () => new Set(allowedCategories.map((c) => c.id)),
    [allowedCategories]
  );

  const handleChangeLegalEntity = useCallback(
    (nextLegalEntityId: string) => {
      setLegalEntityId(nextLegalEntityId);
      const nextOrg = organizations.find((o) => o.legalEntityId === nextLegalEntityId);
      const nextProfile = resolveLegalEntitySectorProfile({
        legalEntityName: nextOrg?.legalEntityName,
        taxNumber: nextOrg?.taxNumber,
      });
      if (!nextProfile || !taskDetail) return;

      const nextBase = categories.filter(
        (c) =>
          (!currentEmployee ||
            currentEmployee.allowedCategoryIds.includes('*') ||
            currentEmployee.allowedCategoryIds.includes(c.id)) &&
          (c.legalEntityIds.length === 0 || c.legalEntityIds.includes(nextLegalEntityId))
      );
      const nextAllowedIds = new Set(
        filterCategoriesByLegalEntityProfile(nextBase, nextProfile).map((c) => c.id)
      );

      let clearedCount = 0;
      setItemEdits((prev) => {
        const next: Record<string, ItemEditState> = { ...prev };
        for (const it of taskDetail.draft.items) {
          const cur = next[it.id];
          const curCat = cur?.categoryId ?? it.categoryId;
          if (curCat && !nextAllowedIds.has(curCat)) {
            clearedCount += 1;
            next[it.id] = {
              ...(cur ?? {
                amount: it.amount ?? '',
                paymentDate:
                  typeof it.fields?.paymentDate === 'string' ? it.fields.paymentDate : '',
                purpose: it.purpose || '',
                selectedAttrs: {},
              }),
              categoryId: undefined,
              selectedAttrs: {},
            };
          }
        }
        return next;
      });
      if (clearedCount > 0) {
        setTemplatesByItem({});
        message.warning(
          `报销主体已切换为「${nextOrg?.legalEntityName}」（${nextProfile.displayLabel}），已自动清空 ${clearedCount} 笔不匹配板块的原费用类别，请重新选择`
        );
      }
    },
    [organizations, taskDetail, categories, currentEmployee]
  );

  // 当前汇总单据对应的发票与佐证附件
  const activeInvoices: Invoice[] = useMemo(() => {
    if (!taskDetail || !activeItem) return taskDetail?.invoices ?? [];
    const idSet = new Set(activeItem.invoiceIds);
    return taskDetail.invoices.filter((inv) => idSet.has(inv.id));
  }, [taskDetail, activeItem]);

  const activeSupportingFiles: SupportingFileItem[] = useMemo(() => {
    if (!activeItem || !Array.isArray(activeItem.fields.supportingFiles)) return [];
    return (activeItem.fields.supportingFiles as SupportingFileItem[]).filter(
      (sf) => Boolean(sf && sf.id)
    );
  }, [activeItem]);

  const totalSupportingCount = useMemo(() => {
    if (!taskDetail) return 0;
    return taskDetail.draft.items.reduce(
      (acc, it) =>
        acc + (Array.isArray(it.fields.supportingFiles) ? it.fields.supportingFiles.length : 0),
      0
    );
  }, [taskDetail]);

  const requiredExtraMaterials = useMemo(() => {
    const all = taskDetail?.validation.requiredAttachments ?? [];
    return all.filter((a) => !/电子发票原件/.test(a));
  }, [taskDetail]);

  const getItemMissingFields = useCallback(
    (item: ExpenseItem): string[] => {
      const ed = itemEdits[item.id];
      const catId = ed?.categoryId ?? item.categoryId;
      const amt = ed?.amount ?? item.amount ?? '';
      const date =
        ed?.paymentDate ??
        (typeof item.fields.paymentDate === 'string' ? item.fields.paymentDate : '');
      const purp = ed?.purpose ?? item.purpose ?? '';
      const tpl = templatesByItem[item.id];
      const attrs = ed?.selectedAttrs ?? {};
      const missing: string[] = [];
      if (!catId) {
        missing.push('费用类别');
      } else if (allowedCategoryIdSet.size > 0 && !allowedCategoryIdSet.has(catId)) {
        const picked = categories.find((c) => c.id === catId);
        const pickedSec = picked ? extractCategorySector(picked) : null;
        missing.push(
          pickedSec && entitySectorProfile
            ? `费用类别（当前主体仅限 ${entitySectorProfile.allowedSectors.join('/')} 板块，不可选「${pickedSec}」）`
            : '费用类别（请重选当前主体允许的类别）'
        );
      }
      if (!amt || !(Number(amt) > 0)) missing.push('费用金额');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) missing.push('发生日期');
      if (!purp.trim()) missing.push('报销事由');
      if (tpl) {
        for (const a of tpl.template.customAttributions) {
          if (a.required && !attrs[a.archiveId]) {
            missing.push(a.archiveName);
          }
        }
      }
      return missing;
    },
    [itemEdits, templatesByItem, allowedCategoryIdSet, categories, entitySectorProfile]
  );

  const isItemReady = useCallback(
    (item: ExpenseItem): boolean => getItemMissingFields(item).length === 0,
    [getItemMissingFields]
  );

  const pendingItemDetails = useMemo(() => {
    if (!taskDetail) return [];
    return taskDetail.draft.items
      .map((item, idx) => ({
        item,
        index: idx + 1,
        supplier: resolveItemSupplierName(item, taskDetail.invoices),
        amount: itemEdits[item.id]?.amount || item.amount || '0.00',
        missing: getItemMissingFields(item),
      }))
      .filter((x) => x.missing.length > 0);
  }, [taskDetail, itemEdits, getItemMissingFields]);

  // 检测是否存在「相同费用类别 + 相同供应商」可重新合并的单据
  const hasMergeableItems = useMemo(() => {
    if (!taskDetail || taskDetail.draft.items.length < 2) return false;
    const keys = new Set<string>();
    for (const item of taskDetail.draft.items) {
      const catId = itemEdits[item.id]?.categoryId ?? item.categoryId;
      if (!catId) continue;
      const supplier = resolveItemSupplierName(item, taskDetail.invoices);
      const key = `${catId}::${supplier}`;
      if (keys.has(key)) return true;
      keys.add(key);
    }
    return false;
  }, [taskDetail, itemEdits]);

  // 过滤已被前端实时接管校验的后端旧错误，仅保留法人不匹配/损坏附件等硬阻断，并替换机器 ID 为中文单据名
  const hardBlockingErrors = useMemo(() => {
    if (!taskDetail) return [];
    const liveHandledCodes = new Set([
      'MISSING_DRAFT_PURPOSE',
      'MISSING_CATEGORY',
      'INVALID_ITEM_AMOUNT',
      'CATEGORY_SECTOR_MISMATCH',
    ]);
    const itemLabelById = new Map(
      taskDetail.draft.items.map((it, idx) => [
        it.id,
        `第 ${idx + 1} 笔（${resolveItemSupplierName(it, taskDetail.invoices)}）`,
      ])
    );
    return taskDetail.validation.issues
      .filter((i) => i.severity === 'error' && !liveHandledCodes.has(i.code))
      .map((i) => {
        let text = i.message;
        for (const [id, label] of itemLabelById.entries()) {
          if (text.includes(id)) {
            text = text.replaceAll(`费用明细 ${id}`, label).replaceAll(id, label);
          }
        }
        return { ...i, message: text };
      });
  }, [taskDetail]);

  const allItemsReady = useMemo(() => {
    if (!taskDetail || taskDetail.draft.items.length === 0) return false;
    return pendingItemDetails.length === 0 && hardBlockingErrors.length === 0;
  }, [taskDetail, pendingItemDetails.length, hardBlockingErrors.length]);

  const currentStep = useMemo(() => {
    if (!taskDetail || taskDetail.invoices.length === 0) return 0;
    if (taskDetail.task.status === 'SUBMITTED') return 3;
    if (requiredExtraMaterials.length > 0 && totalSupportingCount === 0) return 1;
    return 2;
  }, [taskDetail, requiredExtraMaterials.length, totalSupportingCount]);

  // 构建保存全部汇总单据的完整 Patch Payload（可传入刚补拉的模板映射）
  const buildDraftPatchPayload = (
    overrideTemplates?: Record<string, FenbeitongExpenseTemplateResponse>,
    overrideEdits?: Record<string, ItemEditState>
  ) => {
    if (!taskDetail) return null;
    const editsMap = overrideEdits ?? itemEdits;
    const tplsMap = overrideTemplates ?? templatesByItem;
    const anyItemPurpose =
      (activeItem && editsMap[activeItem.id]?.purpose?.trim()) ||
      taskDetail.draft.items
        .map((it) => editsMap[it.id]?.purpose?.trim() || it.purpose?.trim() || '')
        .find(Boolean) ||
      '';
    const resolvedDraftPurpose = taskDetail.draft.purpose?.trim() || anyItemPurpose || '费用报销';

    return {
      expectedRevision: taskDetail.draft.revision,
      purpose: resolvedDraftPurpose,
      legalEntityId: legalEntityId || taskDetail.draft.actor.legalEntityId,
      items: taskDetail.draft.items.map((it) => {
        const ed = editsMap[it.id];
        const tpl = tplsMap[it.id];
        const customAttributions = tpl
          ? tpl.template.customAttributions
              .filter((arc) => Boolean(ed?.selectedAttrs[arc.archiveId]))
              .map((arc) => {
                const pid = ed!.selectedAttrs[arc.archiveId]!;
                const pName = arc.options.find((o) => o.id === pid)?.name;
                return {
                  archiveId: arc.archiveId,
                  archiveName: arc.archiveName,
                  projectId: pid,
                  projectName: pName,
                  weight: 100,
                };
              })
          : it.fields.customAttributions;

        return {
          id: it.id,
          invoiceIds: it.invoiceIds,
          categoryId: ed?.categoryId ?? it.categoryId,
          purpose: ed?.purpose?.trim() || it.purpose || resolvedDraftPurpose,
          amount: ed?.amount?.trim() || it.amount,
          currency: it.currency,
          fields: {
            ...it.fields,
            paymentDate: ed?.paymentDate?.trim() || it.fields.paymentDate,
            attachmentControlId:
              tpl?.template.attachmentControlId ||
              (typeof it.fields.attachmentControlId === 'string'
                ? it.fields.attachmentControlId
                : 'FYFJ__c'),
            ...(customAttributions ? { customAttributions } : {}),
          },
        };
      }),
    };
  };

  const cancelOngoingUpload = useCallback((silent = false) => {
    if (batchTimerRef.current !== null) {
      window.clearTimeout(batchTimerRef.current);
      batchTimerRef.current = null;
    }
    pendingFilesRef.current = [];
    if (uploadAbortRef.current) {
      uploadAbortRef.current.abort();
      uploadAbortRef.current = null;
    }
    activeUploadTaskIdRef.current = null;
    batchBusyRef.current = false;
    setUploading(false);
    setRecognizing(false);
    setUploadStatusText('');
    if (!silent) {
      message.info('已取消当前上传，可重新选择发票文件');
    }
  }, []);

  // 切换或删除任务时，自动取消旧任务未完成的上传并复位加载锁，防止卡死在加载中
  useEffect(() => {
    const currentId = taskDetail?.task.id ?? null;
    if (
      activeUploadTaskIdRef.current &&
      activeUploadTaskIdRef.current !== currentId
    ) {
      cancelOngoingUpload(true);
    }
  }, [taskDetail?.task.id, cancelOngoingUpload]);

  useEffect(() => {
    return () => {
      cancelOngoingUpload(true);
    };
  }, [cancelOngoingUpload]);

  // 批量上传核心执行器（本地预检 -> 单次建任务 -> 带超时/可取消批量上传 -> 识别并按「类别+供应商」自动汇总）
  const flushUploadBatch = useCallback(async () => {
    if (batchBusyRef.current) return;
    const rawFiles = pendingFilesRef.current.splice(0);
    if (rawFiles.length === 0) return;

    // 1. 0 秒本地校验：直接拦截非 PDF/JPG/PNG 或超 20MB 的误选文件，绝不发请求、绝不建空任务
    const validFiles: File[] = [];
    const rejectedReasons: string[] = [];
    for (const f of rawFiles) {
      const errMsg = validateInvoiceFileLocally(f);
      if (errMsg) {
        rejectedReasons.push(errMsg);
      } else {
        validFiles.push(f);
      }
    }
    if (rejectedReasons.length > 0) {
      const tip = rejectedReasons.slice(0, 3).join('；');
      setLocalUploadError(tip);
      message.error(tip);
    } else {
      setLocalUploadError(null);
    }
    if (validFiles.length === 0) return;

    batchBusyRef.current = true;
    setUploading(true);
    setUploadStatusText(`正在上传 ${validFiles.length} 份发票…`);

    const controller = new AbortController();
    uploadAbortRef.current = controller;
    let timedOut = false;
    let timeoutId = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, 45_000);

    try {
      let targetTaskId = taskDetail?.task.id;
      if (!targetTaskId || locked) {
        const created = await onCreateTask();
        if (!created || controller.signal.aborted) return;
        targetTaskId = created.task.id;
      }
      activeUploadTaskIdRef.current = targetTaskId;

      const res = await api.uploadFiles(targetTaskId, validFiles, controller.signal);
      if (controller.signal.aborted) return;
      onRefreshTask(res.detail);

      const failedFiles = res.uploaded.filter(
        (u) => u.file.status === 'UNSUPPORTED' || u.file.status === 'FAILED'
      );
      const validUploadedCount = res.uploaded.length - failedFiles.length;
      const dupWarnings = res.uploaded
        .map((u) => u.duplicateWarning)
        .filter((w): w is string => Boolean(w));

      if (failedFiles.length > 0) {
        const firstErr =
          failedFiles[0]?.file.errorMessage ||
          `「${failedFiles[0]?.file.originalName}」格式不受支持或文件已损坏`;
        setLocalUploadError(firstErr);
        message.error(firstErr);
      }
      if (dupWarnings.length > 0) {
        message.warning(dupWarnings[0]);
      }

      // 若本次上传文件全部被服务端拒收且任务中无历史有效文件，立即结束不卡识别
      const hasAnyRecognizableFile = res.detail.files.some(
        (f) => f.status === 'STORED' || f.status === 'PROCESSED'
      );
      if (validUploadedCount === 0 && !hasAnyRecognizableFile) {
        return;
      }

      window.clearTimeout(timeoutId);
      timeoutId = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 60_000);

      setRecognizing(true);
      setUploadStatusText('正在识别票面并按「相同费用类别 + 供应商」自动汇总…');
      try {
        const recognized = await api.recognizeTask(targetTaskId, controller.signal);
        if (controller.signal.aborted) return;
        onRefreshTask(recognized);
        const invCount = recognized.invoices.length;
        const groupCount = recognized.draft.items.length;
        if (invCount > 1) {
          message.success(
            `已识别 ${invCount} 张发票，并按「相同费用类别 + 供应商」汇总为 ${groupCount} 笔单据`
          );
        } else if (invCount === 1) {
          const firstCatId = recognized.draft.items[0]?.categoryId;
          message.success(
            firstCatId
              ? `已识别为「${catName(firstCatId)}」，请核对下方信息`
              : `已识别发票：${validFiles[0]!.name}`
          );
        }
      } finally {
        setRecognizing(false);
      }
    } catch (err) {
      if (controller.signal.aborted) {
        if (timedOut) {
          const timeoutMsg = '上传或识别超时，请检查文件是否为有效发票或网络是否畅通后重试';
          setLocalUploadError(timeoutMsg);
          message.error(timeoutMsg);
        }
      } else {
        const errText = err instanceof Error ? err.message : '上传或识别失败，请重试';
        setLocalUploadError(errText);
        message.error(errText);
      }
    } finally {
      window.clearTimeout(timeoutId);
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      activeUploadTaskIdRef.current = null;
      setUploading(false);
      setRecognizing(false);
      setUploadStatusText('');
      batchBusyRef.current = false;
      if (pendingFilesRef.current.length > 0) {
        void flushUploadBatch();
      }
    }
  }, [taskDetail?.task.id, locked, onCreateTask, onRefreshTask, categories]);

  const enqueueInvoiceUpload = (file: File) => {
    pendingFilesRef.current.push(file);
    if (batchTimerRef.current !== null) {
      window.clearTimeout(batchTimerRef.current);
    }
    batchTimerRef.current = window.setTimeout(() => {
      batchTimerRef.current = null;
      void flushUploadBatch();
    }, 40);
    return false;
  };

  const handleRegroup = async (mode: 'category_supplier' | 'per_invoice') => {
    if (!taskDetail) return;
    setRegrouping(true);
    try {
      // 先保存当前用户修改的类别/字段再重新归组
      const payload = buildDraftPatchPayload();
      if (payload) {
        await api.patchDraft(taskDetail.task.id, payload);
      }
      const updated = await api.groupTaskItems(taskDetail.task.id, mode);
      onRefreshTask(updated);
      message.success(
        mode === 'category_supplier'
          ? `已按「相同费用类别 + 供应商」汇总为 ${updated.draft.items.length} 笔单据`
          : `已拆分为 ${updated.draft.items.length} 笔逐张报销单据`
      );
    } catch (err) {
      message.error(err instanceof Error ? err.message : '重新汇总失败');
    } finally {
      setRegrouping(false);
    }
  };

  const handleUploadSupporting = async (file: File) => {
    if (!taskDetail) return false;
    const localErr = validateInvoiceFileLocally(file);
    if (localErr) {
      message.error(localErr);
      return false;
    }
    setSupportingUploading(true);
    try {
      const res = await api.uploadSupportingFiles(taskDetail.task.id, [file], {
        itemId: activeItem?.id,
        label: supportingLabel,
      });
      onRefreshTask(res.detail);
      message.success(`已添加附件：${file.name}`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '上传附件失败');
    } finally {
      setSupportingUploading(false);
    }
    return false;
  };

  const handleDeleteSupporting = async (fileId: string) => {
    if (!taskDetail) return;
    try {
      const res = await api.deleteSupportingFile(taskDetail.task.id, fileId);
      onRefreshTask(res.detail);
      message.success('已移除附件');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '移除失败');
    }
  };

  const handleSaveRequiredFields = async () => {
    if (!taskDetail) return;
    const payload = buildDraftPatchPayload();
    if (!payload) return;
    setSavingFields(true);
    try {
      const updated = await api.patchDraft(taskDetail.task.id, payload);
      onRefreshTask(updated);
      message.success('已暂存草稿');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '暂存失败');
    } finally {
      setSavingFields(false);
    }
  };

  const handleOpenPushPreview = async () => {
    if (!taskDetail) return;
    setPreviewLoading(true);
    try {
      // 为批量单据中尚未点开过的单据补拉分贝通模板并自动预填推荐的自定义归属，避免遗漏 V3 归属项
      const mergedTemplates: Record<string, FenbeitongExpenseTemplateResponse> = {
        ...templatesByItem,
      };
      const mergedEdits: Record<string, ItemEditState> = { ...itemEdits };
      const missingTplItems = taskDetail.draft.items.filter((it) => {
        const cid = mergedEdits[it.id]?.categoryId ?? it.categoryId;
        return Boolean(cid) && !mergedTemplates[it.id];
      });
      if (missingTplItems.length > 0) {
        await Promise.all(
          missingTplItems.map(async (it) => {
            const cid = (mergedEdits[it.id]?.categoryId ?? it.categoryId)!;
            try {
              const tplRes = await api.getFenbeitongExpenseTemplate(
                cid,
                taskDetail.task.id,
                it.id
              );
              mergedTemplates[it.id] = tplRes;
              const cur = mergedEdits[it.id] ?? {
                categoryId: cid,
                amount: it.amount ?? '',
                paymentDate:
                  typeof it.fields?.paymentDate === 'string' ? it.fields.paymentDate : '',
                purpose: it.purpose || taskDetail.draft.purpose || '',
                selectedAttrs: {},
              };
              const nextAttrs = { ...cur.selectedAttrs };
              for (const spec of tplRes.template.customAttributions) {
                if (!nextAttrs[spec.archiveId] && spec.recommendedProjectId) {
                  nextAttrs[spec.archiveId] = spec.recommendedProjectId;
                }
              }
              mergedEdits[it.id] = { ...cur, selectedAttrs: nextAttrs };
            } catch {
              // 单项模板拉取失败不阻塞，由后端兜底解析
            }
          })
        );
        setTemplatesByItem(mergedTemplates);
        setItemEdits(mergedEdits);
      }

      const payload = buildDraftPatchPayload(mergedTemplates, mergedEdits);
      if (!payload) return;
      const saved = await api.patchDraft(taskDetail.task.id, payload);
      onRefreshTask(saved);
      const pv = await api.createPreview(taskDetail.task.id);
      setPreview(pv);
      setConfirmChecked(false);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '请先完善所有汇总单据的必填项后再推送');
    } finally {
      setPreviewLoading(false);
    }
  };

  const waitForTaskTerminalAndShowResult = async (
    taskId: string,
    expectedItemCount: number,
    expectedTotalAmount: string
  ) => {
    let latest = await api.getTask(taskId);
    const deadline = Date.now() + 60_000;
    while (
      (latest.task.status === 'QUEUED' || latest.task.status === 'EXECUTING') &&
      Date.now() < deadline
    ) {
      setPushFeedback((prev) =>
        prev
          ? {
              ...prev,
              steps: latest.steps,
              title:
                latest.steps.some((s) => s.stepType === 'CREATE_EXPENSE' && s.status === 'RUNNING')
                  ? '正在分贝通创建待报销费用单…'
                  : '正在识别验真发票并导入分贝通票夹…',
            }
          : prev
      );
      await new Promise((r) => window.setTimeout(r, 1000));
      latest = await api.getTask(taskId);
    }

    onRefreshTask(latest);

    if (latest.task.status === 'SUBMITTED') {
      const cnt = latest.draft.items.length || expectedItemCount;
      setPushFeedback({
        open: true,
        taskId,
        status: 'success',
        title: isMock
          ? `已完成模拟推送（共 ${cnt} 笔）`
          : `已成功推送 ${cnt} 笔待报销费用单至分贝通`,
        detailMessage: isMock
          ? '当前为模拟演练环境，未写入真实分贝通。'
          : '发票已自动导入您的分贝通票夹并关联到待报销费用单，请点击下方按钮直达分贝通自选审批人提交报销。',
        itemCount: cnt,
        totalAmount: latest.draft.totalAmount ?? expectedTotalAmount,
        externalId: latest.task.externalReimbursementId,
        canRetry: false,
        steps: latest.steps,
        loginLink: null,
        loginLinkLoading: !isMock,
      });
      message.success(
        isMock ? `已完成模拟推送（共 ${cnt} 笔）` : `已成功推送 ${cnt} 笔待报销单至分贝通`
      );

      if (!isMock) {
        try {
          const link = await api.createFenbeitongLoginLink();
          setPushFeedback((prev) =>
            prev && prev.taskId === taskId
              ? {
                  ...prev,
                  loginLink: {
                    pcUrl: link.pcUrl,
                    h5Url: link.h5Url,
                    isMock: link.isMock,
                  },
                  loginLinkLoading: false,
                }
              : prev
          );
        } catch {
          setPushFeedback((prev) =>
            prev && prev.taskId === taskId ? { ...prev, loginLinkLoading: false } : prev
          );
        }
      }
      return;
    }

    const failMsg =
      latest.task.lastErrorMessage ||
      latest.steps.find((s) => s.errorMessage)?.errorMessage ||
      `当前状态为 ${latest.task.statusLabel || latest.task.status}，请查看步骤明细或稍后重试`;
    setPushFeedback({
      open: true,
      taskId,
      status: 'error',
      title: '推送分贝通未成功',
      detailMessage: failMsg,
      itemCount: expectedItemCount,
      totalAmount: expectedTotalAmount,
      externalId: latest.task.externalReimbursementId,
      canRetry: latest.task.status === 'FAILED_RETRYABLE',
      steps: latest.steps,
      loginLink: null,
      loginLinkLoading: false,
    });
    message.error(failMsg);
  };

  const handleConfirmPush = async () => {
    if (!taskDetail || !preview || !confirmChecked) return;
    const targetTaskId = taskDetail.task.id;
    const cnt = preview.summary.items.length;
    const totalAmt = preview.summary.totalAmount;
    const confirmPayload = {
      token: preview.token,
      nonce: preview.nonce,
      expectedRevision: preview.summary.revision,
      confirmedByUser: true as const,
    };

    setConfirming(true);
    setPreview(null);
    setPushFeedback({
      open: true,
      taskId: targetTaskId,
      status: 'pushing',
      title: '正在推送至分贝通，请稍候…',
      detailMessage: '正在将发票原件送分贝通识别验真、导入票夹并创建待报销费用单（约 3~8 秒）',
      itemCount: cnt,
      totalAmount: totalAmt,
      steps: [],
    });

    try {
      await api.confirmTask(targetTaskId, confirmPayload);
      await waitForTaskTerminalAndShowResult(targetTaskId, cnt, totalAmt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '推送请求失败，请检查网络后重试';
      try {
        const latest = await api.getTask(targetTaskId);
        onRefreshTask(latest);
        setPushFeedback({
          open: true,
          taskId: targetTaskId,
          status: latest.task.status === 'SUBMITTED' ? 'success' : 'error',
          title: latest.task.status === 'SUBMITTED' ? '已推送至分贝通' : '推送分贝通失败',
          detailMessage: latest.task.lastErrorMessage || errMsg,
          itemCount: cnt,
          totalAmount: totalAmt,
          externalId: latest.task.externalReimbursementId,
          canRetry: latest.task.status === 'FAILED_RETRYABLE',
          steps: latest.steps,
        });
      } catch {
        setPushFeedback({
          open: true,
          taskId: targetTaskId,
          status: 'error',
          title: '推送分贝通失败',
          detailMessage: errMsg,
          itemCount: cnt,
          totalAmount: totalAmt,
          canRetry: false,
          steps: [],
        });
      }
      message.error(errMsg);
    } finally {
      setConfirming(false);
    }
  };

  const handleRetryFromFeedbackModal = async () => {
    if (!pushFeedback) return;
    const { taskId, itemCount: cnt, totalAmount: totalAmt } = pushFeedback;
    setPushFeedback((prev) =>
      prev
        ? {
            ...prev,
            status: 'pushing',
            title: '正在安全重试推送至分贝通…',
            detailMessage: '已完成的步骤会自动跳过，仅重试失败步骤',
          }
        : prev
    );
    try {
      await api.retryTask(taskId);
      await waitForTaskTerminalAndShowResult(taskId, cnt, totalAmt);
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : '安全重试失败';
      setPushFeedback((prev) =>
        prev
          ? {
              ...prev,
              status: 'error',
              title: '安全重试仍未成功',
              detailMessage: errMsg,
            }
          : prev
      );
      message.error(errMsg);
    }
  };

  const handleDeleteTrialExpense = async () => {
    if (!taskDetail) return;
    try {
      const res = await api.deleteExternalExpense(taskDetail.task.id);
      const latest = await api.getTask(taskDetail.task.id);
      onRefreshTask(latest);
      message.success(`已从分贝通撤销 ${res.deletedCount} 笔待报销单`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '撤销失败');
    }
  };

  const handleLoadSample = async () => {
    let targetTaskId = taskDetail?.task.id;
    if (!targetTaskId || locked) {
      const created = await onCreateTask();
      if (!created) return;
      targetTaskId = created.task.id;
    }
    setUploading(true);
    try {
      const res = await api.loadMockSample(targetTaskId, selectedSampleId);
      onRefreshTask(res.detail);
      setRecognizing(true);
      const rec = await api.recognizeTask(targetTaskId);
      onRefreshTask(rec);
      message.success(`已加载示例发票：${res.uploaded.file.originalName}`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载失败');
    } finally {
      setRecognizing(false);
      setUploading(false);
    }
  };

  const handleSendChat = async (overrideMessage?: string) => {
    const content = (overrideMessage ?? chatInput).trim();
    if (!taskDetail || !content) return;
    setChatLoading(true);
    try {
      const res = await api.agentChat(taskDetail.task.id, content);
      setAgentMessages(res.messages);
      onRefreshTask(res.detail);
      if (!overrideMessage) setChatInput('');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '助手回复失败');
    } finally {
      setChatLoading(false);
    }
  };

  const openEditModal = (inv: Invoice) => {
    setEditingInvoice(inv);
    setEditForm({
      invoiceNumber: inv.invoiceNumber ?? '',
      invoiceDate: inv.invoiceDate ?? '',
      buyerName: inv.buyerName ?? '',
      sellerName: inv.sellerName ?? '',
      goodsName: inv.goodsName ?? '',
      totalAmount: inv.totalAmount ?? '',
    });
  };

  const handleSaveInvoiceEdit = async () => {
    if (!taskDetail || !editingInvoice) return;
    setSavingEdit(true);
    try {
      const updated = await api.patchDraft(taskDetail.task.id, {
        expectedRevision: taskDetail.draft.revision,
        invoices: [
          {
            invoiceId: editingInvoice.id,
            invoiceNumber: editForm.invoiceNumber || null,
            invoiceDate: editForm.invoiceDate || null,
            buyerName: editForm.buyerName || null,
            sellerName: editForm.sellerName || null,
            goodsName: editForm.goodsName || null,
            totalAmount: editForm.totalAmount || null,
          },
        ],
      });
      onRefreshTask(updated);
      setEditingInvoice(null);
      message.success('票面信息已更新（如修改了供应商，可点「按类别+供应商汇总」重新归组）');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '更新失败');
    } finally {
      setSavingEdit(false);
    }
  };

  const hasInvoices = Boolean(taskDetail && taskDetail.invoices.length > 0);
  const itemCount = taskDetail?.draft.items.length ?? 0;
  const totalInvCount = taskDetail?.invoices.length ?? 0;
  const showGroupingBar = hasInvoices && (itemCount > 1 || totalInvCount > 1);
  const activeRecommendation = activeItem
    ? taskDetail?.recommendations.find((r) => r.itemId === activeItem.id)
    : undefined;
  const hasUnmatchedWallet =
    !isMock &&
    Boolean(fbtTemplate && fbtTemplate.walletMatches.some((w) => !w.matched));

  const focusItemForEdit = (itemId: string) => {
    setActiveItemId(itemId);
    const el = document.getElementById('reimb-required-fields-card');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="workbench-shell">
      <Space direction="vertical" style={{ width: '100%' }} size={18}>
        {/* 顶部极简步骤条 + AI 助手入口（置顶不遮挡底部任何操作按钮） */}
        <div
          style={{
            padding: isMobile ? '2px 0' : '4px 8px',
            display: 'flex',
            alignItems: 'center',
            gap: isMobile ? 8 : 16,
            flexWrap: 'wrap',
          }}
        >
          {isMobile ? (
            <div style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div className="mobile-steps-compact">
                {['1 上传', '2 佐证', '3 核对', '4 推送'].map((label, idx) => (
                  <div
                    key={label}
                    className={`mobile-step-pill ${
                      idx < currentStep
                        ? 'mobile-step-pill-done'
                        : idx === currentStep
                          ? 'mobile-step-pill-active'
                          : ''
                    }`}
                  >
                    <span>{label}</span>
                  </div>
                ))}
              </div>
              {taskDetail && (
                <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                  <Button
                    type="default"
                    size="small"
                    icon={<RobotOutlined style={{ color: '#1677ff' }} />}
                    onClick={() => setAiDrawerOpen(true)}
                  >
                    问 AI 助手
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <>
              <div style={{ flex: 1, minWidth: 280 }}>
                <Steps
                  size="small"
                  current={currentStep}
                  items={[
                    { title: '批量上传发票' },
                    { title: '补传佐证材料' },
                    { title: '核对汇总必填项' },
                    { title: '推送分贝通' },
                  ]}
                />
              </div>
              {taskDetail && (
                <Button
                  type="default"
                  size="small"
                  icon={<RobotOutlined style={{ color: '#1677ff' }} />}
                  onClick={() => setAiDrawerOpen(true)}
                >
                  问 AI 助手
                </Button>
              )}
            </>
          )}
        </div>

        {/* 场景 A：空状态（尚未上传任何发票） */}
        {!hasInvoices && (
          <div
            className="clean-card"
            style={{ padding: isMobile ? '18px 12px' : '36px 32px' }}
          >
            {localUploadError && (
              <Alert
                type="error"
                showIcon
                closable
                onClose={() => setLocalUploadError(null)}
                style={{ marginBottom: 16 }}
                message="文件校验未通过"
                description={localUploadError}
              />
            )}

            <Dragger
              disabled={uploading || recognizing}
              multiple
              accept={INVOICE_ACCEPT}
              showUploadList={false}
              beforeUpload={(file) => enqueueInvoiceUpload(file)}
              style={{
                background: '#fafbfd',
                borderColor: '#d0d7e2',
                borderRadius: 12,
                padding: isMobile ? '16px 10px' : '32px 16px',
              }}
            >
              <p className="ant-upload-drag-icon" style={{ marginBottom: 10 }}>
                <InboxOutlined style={{ color: '#1677ff', fontSize: isMobile ? 36 : 44 }} />
              </p>
              <p
                className="ant-upload-text"
                style={{
                  fontSize: isMobile ? 15 : 16,
                  fontWeight: 600,
                  color: '#111827',
                  marginBottom: 8,
                }}
              >
                {uploading || recognizing
                  ? uploadStatusText || '正在处理发票…'
                  : isMobile
                    ? '点击选择或拍照上传发票（可多选）'
                    : '拖入或点击上传电子发票（支持一次批量选多张）'}
              </p>
              <p className="ant-upload-hint" style={{ fontSize: isMobile ? 12 : 13, color: '#6b7280' }}>
                仅支持 PDF / JPG / PNG（单文件 ≤ 20MB，单次最多 30 张），自动按「相同费用类别 + 供应商」合并成单
              </p>
            </Dragger>

            {(uploading || recognizing) && (
              <div style={{ marginTop: 14, textAlign: 'center' }}>
                <Button size="small" danger onClick={() => cancelOngoingUpload(false)}>
                  取消上传 / 重新选择
                </Button>
              </div>
            )}

            {taskDetail &&
              taskDetail.files.some(
                (f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED'
              ) && (
                <Space direction="vertical" style={{ width: '100%', marginTop: 14 }} size={8}>
                  {taskDetail.files
                    .filter((f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED')
                    .map((ff) => (
                      <Alert
                        key={ff.id}
                        type="error"
                        showIcon
                        message={`「${ff.originalName}」无法识别：${ff.errorMessage ?? ff.status}`}
                      />
                    ))}
                </Space>
              )}

            {isMock && samples.length > 0 && (
              <div
                style={{
                  marginTop: 20,
                  display: 'flex',
                  justifyContent: 'center',
                  gap: 8,
                  flexWrap: 'wrap',
                }}
              >
                <Select
                  style={{ width: 240 }}
                  value={selectedSampleId}
                  onChange={setSelectedSampleId}
                  options={samples.map((s) => ({ value: s.sampleId, label: s.label }))}
                />
                <Button loading={uploading || recognizing} onClick={handleLoadSample}>
                  使用示例发票体验
                </Button>
              </div>
            )}
          </div>
        )}

        {/* 场景 B：已上传发票 */}
        {hasInvoices && taskDetail && activeItem && (
          <>
            {/* 推送成功摘要卡 */}
            {taskDetail.task.status === 'SUBMITTED' && (
              <div
                className="clean-card"
                style={{
                  background: '#f0fdf4',
                  borderColor: '#bbf7d0',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  flexWrap: 'wrap',
                  gap: 12,
                }}
              >
                <Space size={10}>
                  <CheckCircleOutlined style={{ fontSize: 22, color: '#16a34a' }} />
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 15, color: '#14532d' }}>
                      {isMock
                        ? `模拟推送成功（共 ${itemCount} 笔）`
                        : `已推送 ${itemCount} 笔待报销单至分贝通`}
                    </div>
                    <div style={{ fontSize: 12, color: '#166534', marginTop: 2 }}>
                      {taskDetail.task.displayTitle}
                      {taskDetail.task.externalReimbursementId
                        ? ` · 单号 ${taskDetail.task.externalReimbursementId}`
                        : ''}
                    </div>
                  </div>
                </Space>
                <Space wrap>
                  {!isMock && onOpenFenbeitongJump && (
                    <Button
                      type="primary"
                      icon={<ExportOutlined />}
                      onClick={onOpenFenbeitongJump}
                    >
                      打开分贝通选审批人
                    </Button>
                  )}
                  <Button icon={<FileAddOutlined />} onClick={() => onCreateTask()}>
                    再报一笔
                  </Button>
                  {!isMock && taskDetail.task.approvalStatus === 'NOT_SUBMITTED' && (
                    <Popconfirm
                      title="确认从分贝通删除本次推送的全部待报销单？"
                      okText="确认删除"
                      cancelText="取消"
                      onConfirm={handleDeleteTrialExpense}
                    >
                      <Button type="text" danger icon={<DeleteOutlined />}>
                        撤销试单
                      </Button>
                    </Popconfirm>
                  )}
                </Space>
              </div>
            )}

            {/* 推送失败提醒 */}
            {(taskDetail.task.status === 'FAILED_RETRYABLE' ||
              taskDetail.task.status === 'FAILED_FINAL') &&
              taskDetail.task.lastErrorMessage && (
                <Alert
                  type="error"
                  showIcon
                  message="上次推送未完成"
                  description={
                    <Space direction="vertical" size={4}>
                      <span>{taskDetail.task.lastErrorMessage}</span>
                      <Button size="small" onClick={onGoLogs}>
                        前往「报销记录」查看详情或重试
                      </Button>
                    </Space>
                  }
                />
              )}

            {/* 多发票汇总单据切换栏（按相同费用类别 + 供应商） */}
            {showGroupingBar && (
              <div className="clean-card" style={{ padding: '16px 20px' }}>
                <div className="clean-card-header" style={{ marginBottom: 12 }}>
                  <div className="clean-card-title">
                    <AppstoreOutlined style={{ color: '#1677ff' }} />
                    <span>
                      汇总单据（{totalInvCount} 张发票 → {itemCount} 笔单据，合计 ¥{' '}
                      {taskDetail.draft.totalAmount ?? '0.00'}）
                    </span>
                  </div>
                  {!locked && (
                    <Space size={4} wrap>
                      <Button
                        size="small"
                        type={hasMergeableItems ? 'primary' : 'link'}
                        ghost={hasMergeableItems}
                        loading={regrouping}
                        onClick={() => handleRegroup('category_supplier')}
                      >
                        {hasMergeableItems ? '合并同类别+供应商单据' : '按类别+供应商汇总'}
                      </Button>
                      {itemCount < totalInvCount && (
                        <Button
                          size="small"
                          type="link"
                          icon={<SplitCellsOutlined />}
                          loading={regrouping}
                          onClick={() => handleRegroup('per_invoice')}
                        >
                          拆为逐张
                        </Button>
                      )}
                      <Upload
                        multiple
                        accept={INVOICE_ACCEPT}
                        showUploadList={false}
                        beforeUpload={(file) => enqueueInvoiceUpload(file)}
                      >
                        <Button
                          size="small"
                          icon={<PlusOutlined />}
                          loading={uploading || recognizing}
                        >
                          继续添加发票
                        </Button>
                      </Upload>
                      {(uploading || recognizing) && (
                        <Button
                          size="small"
                          type="link"
                          danger
                          onClick={() => cancelOngoingUpload(false)}
                        >
                          取消
                        </Button>
                      )}
                    </Space>
                  )}
                </div>

                <div className="group-tab-grid">
                  {taskDetail.draft.items.map((it, idx) => {
                    const ed = itemEdits[it.id];
                    const supplier = resolveItemSupplierName(it, taskDetail.invoices);
                    const cat = catName(ed?.categoryId ?? it.categoryId);
                    const amt = ed?.amount || it.amount || '0.00';
                    const ready = isItemReady(it);
                    const isActive = it.id === activeItem.id;
                    return (
                      <div
                        key={it.id}
                        className={`group-tab-card ${isActive ? 'group-tab-card-active' : ''}`}
                        onClick={() => setActiveItemId(it.id)}
                      >
                        <div
                          style={{
                            display: 'flex',
                            justifyContent: 'space-between',
                            alignItems: 'center',
                            gap: 8,
                            marginBottom: 6,
                          }}
                        >
                          <Text
                            strong
                            ellipsis={{ tooltip: supplier }}
                            style={{ fontSize: 13, flex: 1, minWidth: 0, maxWidth: isMobile ? '100%' : 165 }}
                          >
                            {idx + 1}. {supplier}
                          </Text>
                          <Text strong style={{ fontSize: 14, color: '#111827' }}>
                            ¥ {amt}
                          </Text>
                        </div>
                        <Space size={6} wrap>
                          <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                            {cat}
                          </Tag>
                          <Tag style={{ margin: 0, fontSize: 11 }}>
                            {it.invoiceIds.length} 张发票
                          </Tag>
                          <Tag
                            color={ready ? 'success' : 'warning'}
                            style={{ margin: 0, fontSize: 11 }}
                          >
                            {ready ? '已就绪' : '待核对'}
                          </Tag>
                        </Space>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 第 1 段：当前汇总单据包含的发票原件 */}
            <div className="clean-card">
              <div className="clean-card-header">
                <div className="clean-card-title">
                  <span className="step-index-dot">1</span>
                  <span>
                    {itemCount > 1
                      ? `本笔单据发票明细（${resolveItemSupplierName(activeItem, taskDetail.invoices)}）`
                      : '已上传发票'}
                  </span>
                  <Text type="secondary" style={{ fontSize: 13, fontWeight: 400 }}>
                    共 {activeInvoices.length} 张
                  </Text>
                </div>
                {!locked && !showGroupingBar && (
                  <Space size={6}>
                    <Upload
                      multiple
                      accept={INVOICE_ACCEPT}
                      showUploadList={false}
                      beforeUpload={(file) => enqueueInvoiceUpload(file)}
                    >
                      <Button
                        size="small"
                        icon={<PlusOutlined />}
                        loading={uploading || recognizing}
                      >
                        批量添加发票
                      </Button>
                    </Upload>
                    {(uploading || recognizing) && (
                      <Button
                        size="small"
                        type="link"
                        danger
                        onClick={() => cancelOngoingUpload(false)}
                      >
                        取消
                      </Button>
                    )}
                  </Space>
                )}
              </div>

              <Space direction="vertical" style={{ width: '100%' }} size={10}>
                {activeInvoices.map((inv) => {
                  const linkedFile = taskDetail.files.find((f) => inv.fileIds.includes(f.id));
                  const walletMatch = fbtTemplate?.walletMatches.find(
                    (w) => w.invoiceId === inv.id
                  );
                  return (
                    <div key={inv.id}>
                      <div className="invoice-row">
                        <div className="invoice-row-main">
                          <div className="invoice-row-title">
                            {cleanInvoiceTitle(inv.goodsName)}
                          </div>
                          <div className="invoice-row-meta">
                            {[
                              inv.sellerName || '供应商未识别',
                              inv.invoiceDate || '日期缺失',
                              `票号 ${maskInvoiceNo(inv.invoiceNumber)}`,
                            ]
                              .filter(Boolean)
                              .join(' · ')}
                          </div>
                        </div>

                        <Space size={12} wrap>
                          <span className="invoice-row-amount">
                            ¥ {inv.totalAmount ?? '--'}
                          </span>
                          {walletMatch &&
                            (walletMatch.matched ? (
                              <Tag color="success" style={{ margin: 0 }}>
                                票夹已匹配
                              </Tag>
                            ) : (
                              <Tag color="processing" style={{ margin: 0 }}>
                                推送时自动入票夹
                              </Tag>
                            ))}
                          <Space size={2}>
                            {linkedFile && (
                              <Button
                                size="small"
                                type="link"
                                icon={<EyeOutlined />}
                                onClick={() =>
                                  setPreviewFile({
                                    title: linkedFile.originalName,
                                    mimeType: linkedFile.detectedMimeType,
                                    url: `/api/tasks/${taskDetail.task.id}/files/${linkedFile.id}/content?emp=${encodeURIComponent(getActiveEmployeeId())}`,
                                  })
                                }
                              >
                                原件
                              </Button>
                            )}
                            {!locked && (
                              <Button
                                size="small"
                                type="link"
                                onClick={() => openEditModal(inv)}
                              >
                                编辑
                              </Button>
                            )}
                          </Space>
                        </Space>
                      </div>

                      {inv.issues.length > 0 && (
                        <div style={{ marginTop: 6, paddingLeft: 4 }}>
                          {inv.issues.map((iss, idx) => (
                            <div
                              key={idx}
                              style={{
                                fontSize: 12,
                                color: iss.severity === 'error' ? '#dc2626' : '#b45309',
                                lineHeight: 1.6,
                              }}
                            >
                              {iss.severity === 'error' ? '• 错误：' : '• 提醒：'}
                              {iss.message}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}

                {taskDetail.files
                  .filter((f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED')
                  .map((ff) => (
                    <Alert
                      key={ff.id}
                      type="error"
                      showIcon
                      message={`「${ff.originalName}」无法识别：${ff.errorMessage ?? ff.status}`}
                    />
                  ))}
              </Space>
            </div>

            {/* 第 2 段：本笔单据需附带材料 */}
            <div className="clean-card">
              <div className="clean-card-header">
                <div className="clean-card-title">
                  <span className="step-index-dot">2</span>
                  <span>需附带材料</span>
                  {activeSupportingFiles.length > 0 && (
                    <Tag color="success" style={{ margin: 0 }}>
                      本笔已传 {activeSupportingFiles.length} 份
                    </Tag>
                  )}
                </div>
                {taskDetail.validation.policyCitations &&
                  taskDetail.validation.policyCitations.length > 0 && (
                    <Button
                      size="small"
                      type="link"
                      onClick={() => setPolicyModalOpen(true)}
                    >
                      查看制度依据（{taskDetail.validation.policyCitations.length}）
                    </Button>
                  )}
              </div>

              <div
                className={`support-bar ${
                  requiredExtraMaterials.length === 0
                    ? 'support-bar-neutral'
                    : activeSupportingFiles.length > 0
                      ? 'support-bar-done'
                      : ''
                }`}
              >
                <div style={{ flex: 1, minWidth: 220 }}>
                  {requiredExtraMaterials.length > 0 ? (
                    <Space size={[6, 6]} wrap>
                      <Text strong style={{ fontSize: 13 }}>
                        {activeSupportingFiles.length > 0
                          ? '已补充材料，建议清单：'
                          : '建议补充上传：'}
                      </Text>
                      {requiredExtraMaterials.map((att) => (
                        <Tag
                          key={att}
                          color={supportingLabel === att ? 'blue' : 'default'}
                          style={{ cursor: 'pointer', margin: 0 }}
                          onClick={() => setSupportingLabel(att)}
                        >
                          {att}
                        </Tag>
                      ))}
                    </Space>
                  ) : (
                    <Text type="secondary" style={{ fontSize: 13 }}>
                      无需强制额外材料；如有行程单、审批说明等可按需补充，将随单推送至分贝通附件。
                    </Text>
                  )}
                </div>

                {!locked && (
                  <Upload
                    multiple
                    showUploadList={false}
                    beforeUpload={(file) => handleUploadSupporting(file)}
                  >
                    <Button
                      type={
                        requiredExtraMaterials.length > 0 && activeSupportingFiles.length === 0
                          ? 'primary'
                          : 'default'
                      }
                      ghost={
                        requiredExtraMaterials.length > 0 && activeSupportingFiles.length === 0
                      }
                      icon={<PaperClipOutlined />}
                      loading={supportingUploading}
                    >
                      上传佐证材料
                    </Button>
                  </Upload>
                )}
              </div>

              {activeSupportingFiles.length > 0 && (
                <Space
                  direction="vertical"
                  style={{ width: '100%', marginTop: 12 }}
                  size={8}
                >
                  {activeSupportingFiles.map((sf) => (
                    <div
                      key={sf.id}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        padding: '8px 12px',
                        borderRadius: 8,
                        background: '#fafbfd',
                        border: '1px solid #edf0f5',
                      }}
                    >
                      <Space size={8} wrap>
                        <Tag color="blue" style={{ margin: 0 }}>
                          {sf.label}
                        </Tag>
                        <Text style={{ fontSize: 13 }}>{sf.originalName}</Text>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {(sf.sizeBytes / 1024).toFixed(1)} KB
                        </Text>
                      </Space>
                      <Space size={4}>
                        <Button
                          size="small"
                          type="link"
                          onClick={() =>
                            setPreviewFile({
                              title: sf.originalName,
                              mimeType: sf.detectedMimeType,
                              url: `/api/tasks/${taskDetail.task.id}/supporting-files/${sf.id}/content?emp=${encodeURIComponent(getActiveEmployeeId())}`,
                            })
                          }
                        >
                          预览
                        </Button>
                        {!locked && (
                          <Button
                            size="small"
                            type="link"
                            danger
                            onClick={() => handleDeleteSupporting(sf.id)}
                          >
                            移除
                          </Button>
                        )}
                      </Space>
                    </div>
                  ))}
                </Space>
              )}
            </div>

            {/* 第 3 段：核对分贝通必填项 */}
            <div id="reimb-required-fields-card" className="clean-card">
              <div className="clean-card-header">
                <div className="clean-card-title">
                  <span className="step-index-dot">3</span>
                  <span>
                    {itemCount > 1
                      ? `核对本笔分贝通必填项（${resolveItemSupplierName(activeItem, taskDetail.invoices)}）`
                      : '核对分贝通必填项'}
                  </span>
                </div>
                <Button
                  size="small"
                  type="text"
                  icon={<ReloadOutlined />}
                  loading={templateLoading}
                  onClick={() =>
                    loadTemplateForItem(
                      activeItem.id,
                      activeEdit.categoryId,
                      taskDetail.task.id,
                      true
                    )
                  }
                >
                  刷新票夹与模板
                </Button>
              </div>

              <div className="meta-strip">
                <span>
                  报销人：<Text strong>{currentEmployee?.name ?? taskDetail.task.employeeId}</Text>
                  {fbtTemplate?.template.departmentPath
                    ? `（${fbtTemplate.template.departmentPath.split('>').pop()?.trim()}）`
                    : currentEmployee?.departmentName
                      ? `（${currentEmployee.departmentName}）`
                      : ''}
                </span>
                <span>
                  供应商：<Text strong>{resolveItemSupplierName(activeItem, taskDetail.invoices)}</Text>
                </span>
                <span>支付方式：纯报销（默认银行卡）</span>
              </div>

              <Spin spinning={templateLoading}>
                <Row gutter={[16, 16]}>
                  <Col xs={24} md={12}>
                    <label className="field-label">
                      <span className="field-required">*</span>费用类别
                      {entitySectorProfile && (
                        <Tag
                          color="blue"
                          style={{ marginLeft: 8, fontSize: 11, fontWeight: 400 }}
                        >
                          仅限 {entitySectorProfile.allowedSectors.join(' / ')}
                        </Tag>
                      )}
                    </label>
                    <Select
                      showSearch
                      optionFilterProp="label"
                      style={{ width: '100%' }}
                      disabled={locked}
                      placeholder={
                        entitySectorProfile
                          ? `搜索并选择（已按抬头筛选 ${entitySectorProfile.allowedSectors.join('/')} 板块）`
                          : '搜索并选择费用类别'
                      }
                      value={
                        activeEdit.categoryId && allowedCategoryIdSet.has(activeEdit.categoryId)
                          ? activeEdit.categoryId
                          : undefined
                      }
                      status={
                        activeEdit.categoryId && allowedCategoryIdSet.has(activeEdit.categoryId)
                          ? undefined
                          : 'error'
                      }
                      onChange={(val) =>
                        updateActiveEdit({ categoryId: val, selectedAttrs: {} })
                      }
                      options={allowedCategories.map((c) => ({
                        value: c.id,
                        label: c.description ? `${c.name} · ${c.description}` : c.name,
                      }))}
                    />
                    {activeEdit.categoryId && !allowedCategoryIdSet.has(activeEdit.categoryId) && (
                      <div style={{ marginTop: 6, fontSize: 12, color: '#dc2626' }}>
                        原选类别「{catName(activeEdit.categoryId)}」不属于当前报销主体板块（
                        {entitySectorProfile?.allowedSectors.join(' / ')}），请在上方重新选择
                      </div>
                    )}
                    {activeRecommendation &&
                      !locked &&
                      (() => {
                        const filteredAlts = activeRecommendation.alternatives.filter((altId) =>
                          allowedCategoryIdSet.has(altId)
                        );
                        if (filteredAlts.length === 0) return null;
                        return (
                          <div style={{ marginTop: 6 }}>
                            <Space size={[6, 4]} wrap>
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                常用候选：
                              </Text>
                              {filteredAlts.slice(0, 3).map((altId) => (
                                <Tag
                                  key={altId}
                                  color={activeEdit.categoryId === altId ? 'blue' : 'default'}
                                  style={{ cursor: 'pointer', margin: 0 }}
                                  onClick={() =>
                                    updateActiveEdit({ categoryId: altId, selectedAttrs: {} })
                                  }
                                >
                                  {catName(altId)}
                                </Tag>
                              ))}
                            </Space>
                          </div>
                        );
                      })()}
                  </Col>

                  <Col xs={24} md={12}>
                    <label className="field-label">
                      <span className="field-required">*</span>报销主体（法人）
                    </label>
                    <Select
                      showSearch
                      optionFilterProp="label"
                      style={{ width: '100%' }}
                      disabled={locked}
                      value={legalEntityId || undefined}
                      onChange={handleChangeLegalEntity}
                      options={organizations.map((o) => ({
                        value: o.legalEntityId,
                        label: o.legalEntityName,
                      }))}
                    />
                    {entitySectorProfile && (
                      <div style={{ marginTop: 6, fontSize: 12, color: '#4b5563' }}>
                        所属片区：<Text strong>{entitySectorProfile.region}</Text> · 允许入账板块：
                        <Text type="secondary">{entitySectorProfile.allowedSectors.join(' / ')}</Text>
                      </div>
                    )}
                  </Col>

                  <Col xs={12} md={12}>
                    <label className="field-label">
                      <span className="field-required">*</span>
                      {activeInvoices.length > 1
                        ? `汇总金额（含 ${activeInvoices.length} 张发票）`
                        : '费用金额（元）'}
                    </label>
                    <Input
                      prefix="¥"
                      disabled={locked}
                      value={activeEdit.amount}
                      onChange={(e) => updateActiveEdit({ amount: e.target.value })}
                      status={
                        activeEdit.amount && Number(activeEdit.amount) > 0 ? undefined : 'error'
                      }
                    />
                  </Col>

                  <Col xs={12} md={12}>
                    <label className="field-label">
                      <span className="field-required">*</span>发生日期
                    </label>
                    <Input
                      type="date"
                      disabled={locked}
                      value={activeEdit.paymentDate}
                      onChange={(e) => updateActiveEdit({ paymentDate: e.target.value })}
                      status={
                        /^\d{4}-\d{2}-\d{2}$/.test(activeEdit.paymentDate) ? undefined : 'error'
                      }
                    />
                  </Col>

                  <Col xs={24}>
                    <label className="field-label">
                      <span className="field-required">*</span>费用描述 / 报销事由
                    </label>
                    <Input
                      disabled={locked}
                      value={activeEdit.purpose}
                      onChange={(e) => updateActiveEdit({ purpose: e.target.value })}
                      placeholder="例如：2026-11-24 拜访客户市内打车费"
                      status={activeEdit.purpose.trim() ? undefined : 'error'}
                    />
                  </Col>
                </Row>

                {fbtTemplate && fbtTemplate.template.customAttributions.length > 0 && (
                  <>
                    <Divider style={{ margin: '20px 0 14px' }} />
                    <div
                      style={{
                        fontSize: 13,
                        fontWeight: 600,
                        color: '#374151',
                        marginBottom: 12,
                      }}
                    >
                      费用归属
                      <Text
                        type="secondary"
                        style={{ fontSize: 12, fontWeight: 400, marginLeft: 8 }}
                      >
                        已按您的部门智能预填，如有需要可直接修改
                      </Text>
                    </div>
                    <Row gutter={[16, 14]}>
                      {fbtTemplate.template.customAttributions.map((arc) => (
                        <Col xs={24} md={8} key={arc.archiveId}>
                          <label className="field-label">
                            {arc.required && <span className="field-required">*</span>}
                            {arc.archiveName}
                          </label>
                          <Select
                            showSearch
                            optionFilterProp="label"
                            style={{ width: '100%' }}
                            disabled={locked}
                            placeholder={`选择${arc.archiveName}`}
                            value={activeEdit.selectedAttrs[arc.archiveId] || undefined}
                            status={
                              arc.required && !activeEdit.selectedAttrs[arc.archiveId]
                                ? 'error'
                                : undefined
                            }
                            onChange={(val) =>
                              updateActiveEdit({
                                selectedAttrs: {
                                  ...activeEdit.selectedAttrs,
                                  [arc.archiveId]: val,
                                },
                              })
                            }
                            options={arc.options.map((o) => ({
                              value: o.id,
                              label: o.name,
                            }))}
                          />
                        </Col>
                      ))}
                    </Row>
                  </>
                )}
              </Spin>

              {hasUnmatchedWallet && (
                <Alert
                  type="info"
                  showIcon
                  style={{ marginTop: 16 }}
                  message="本笔单据中有发票尚未进入您的分贝通票夹"
                  description="无需手动提前导入：点击下方「确认并推送分贝通」时，系统将自动把发票原件送分贝通识别验真、导入您的发票夹并关联生成待报销单。"
                />
              )}

              {pendingItemDetails.length > 0 && !locked && (
                <Alert
                  type="warning"
                  showIcon
                  style={{ marginTop: 14 }}
                  message={`还有 ${pendingItemDetails.length} 笔单据待完善必填项（全部完善后即可推送）`}
                  description={
                    <Space direction="vertical" size={6} style={{ width: '100%', marginTop: 4 }}>
                      {pendingItemDetails.map((p) => (
                        <div
                          key={p.item.id}
                          style={{
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'space-between',
                            gap: 8,
                            flexWrap: 'wrap',
                          }}
                        >
                          <span>
                            第 {p.index} 笔（{p.supplier} · ¥{p.amount}）缺少：
                            <strong>{p.missing.join('、')}</strong>
                          </span>
                          <Button
                            size="small"
                            type="link"
                            style={{ padding: 0, height: 'auto' }}
                            onClick={() => focusItemForEdit(p.item.id)}
                          >
                            {p.item.id === activeItem.id ? '就在当前页 ↑' : '去填写 →'}
                          </Button>
                        </div>
                      ))}
                    </Space>
                  }
                />
              )}

              {hardBlockingErrors.length > 0 && (
                <Alert
                  type="error"
                  showIcon
                  style={{ marginTop: 14 }}
                  message={hardBlockingErrors.map((i) => i.message).join('；')}
                />
              )}

              {!locked && (
                <div
                  style={{
                    marginTop: 22,
                    paddingTop: 16,
                    borderTop: '1px solid #f0f2f5',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    flexWrap: 'wrap',
                    gap: 12,
                  }}
                >
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    {expenseOnlyMode
                      ? '仅推至分贝通「待报销」，审批人由您在分贝通内自行选择'
                      : '核对无误后确认提交'}
                  </Text>
                  <Space
                    size={10}
                    direction={isMobile ? 'vertical' : 'horizontal'}
                    style={isMobile ? { width: '100%' } : undefined}
                    wrap
                  >
                    <Button block={isMobile} loading={savingFields} onClick={handleSaveRequiredFields}>
                      暂存草稿
                    </Button>
                    {pendingItemDetails.length > 0 && hardBlockingErrors.length === 0 ? (
                      (() => {
                        const target =
                          pendingItemDetails.find((p) => p.item.id !== activeItem.id) ??
                          pendingItemDetails[0]!;
                        return (
                          <Button
                            type="primary"
                            ghost
                            block={isMobile}
                            size="large"
                            onClick={() => {
                              focusItemForEdit(target.item.id);
                              message.info(
                                `请先为第 ${target.index} 笔（${target.supplier}）补充：${target.missing.join('、')}`
                              );
                            }}
                          >
                            {target.item.id === activeItem.id
                              ? `请完善本笔必填项（还差 ${pendingItemDetails.length} 笔）`
                              : `去完善第 ${target.index} 笔（还差 ${pendingItemDetails.length} 笔）`}
                          </Button>
                        );
                      })()
                    ) : (
                      <Button
                        type="primary"
                        block={isMobile}
                        size="large"
                        icon={<SafetyCertificateOutlined />}
                        disabled={!allItemsReady}
                        loading={previewLoading}
                        onClick={handleOpenPushPreview}
                      >
                        {itemCount > 1
                          ? `确认并批量推送全部 ${itemCount} 笔单据`
                          : '确认并推送分贝通'}
                      </Button>
                    )}
                  </Space>
                </div>
              )}
            </div>
          </>
        )}
      </Space>

      {/* AI 报账助手抽屉 */}
      <Drawer
        open={aiDrawerOpen}
        onClose={() => setAiDrawerOpen(false)}
        width={isMobile ? '100%' : 420}
        title={
          <Space>
            <RobotOutlined style={{ color: '#1677ff' }} />
            <span>AI 报账助手</span>
            {aiAnalyzerStatus?.ready && (
              <Tag color="blue" style={{ margin: 0 }}>
                在线
              </Tag>
            )}
          </Space>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', height: '100%', gap: 12 }}>
          <Space size={[6, 6]} wrap>
            {[
              '这批发票需要附哪些材料？',
              '帮我按集团规范检查风险',
              '帮我润色报销事由',
            ].map((q) => (
              <Button
                key={q}
                size="small"
                disabled={locked || chatLoading}
                onClick={() => handleSendChat(q)}
              >
                {q}
              </Button>
            ))}
          </Space>

          <div className="chat-box">
            {agentMessages.length === 0 ? (
              <div className="chat-msg chat-msg-assistant">
                不知道怎么选类别、不确定该附什么材料，或者想口述出差/招待事由让我帮您填草稿，直接发给我即可。
              </div>
            ) : (
              agentMessages.map((m) => (
                <div
                  key={m.id}
                  className={`chat-msg ${m.role === 'user' ? 'chat-msg-user' : 'chat-msg-assistant'}`}
                >
                  {m.content}
                </div>
              ))
            )}
          </div>

          <Space.Compact style={{ width: '100%' }}>
            <Input
              disabled={locked || chatLoading}
              placeholder="输入问题或补充报销事由…"
              value={chatInput}
              onChange={(e) => setChatInput(e.target.value)}
              onPressEnter={() => handleSendChat()}
            />
            <Button
              type="primary"
              icon={<SendOutlined />}
              disabled={locked || !chatInput.trim()}
              loading={chatLoading}
              onClick={() => handleSendChat()}
            >
              发送
            </Button>
          </Space.Compact>
        </div>
      </Drawer>

      {/* 制度依据弹窗 */}
      <Modal
        open={policyModalOpen}
        title="集团《凭证规范明细》命中依据"
        footer={null}
        onCancel={() => setPolicyModalOpen(false)}
      >
        <Space direction="vertical" size={10} style={{ width: '100%' }}>
          {(taskDetail?.validation.policyCitations ?? []).map((c) => (
            <div
              key={c.policyId}
              style={{
                padding: '10px 12px',
                background: '#f8fafc',
                borderRadius: 8,
                fontSize: 13,
              }}
            >
              <div style={{ fontWeight: 600, marginBottom: 4 }}>
                <Tag color="blue">{c.policyId}</Tag>
                {c.section}
              </div>
              <div style={{ color: '#374151' }}>{c.ruleExcerpt}</div>
              {c.legalBasis && (
                <div style={{ fontSize: 12, color: '#6b7280', marginTop: 4 }}>
                  依据：{c.legalBasis}
                </div>
              )}
            </div>
          ))}
        </Space>
      </Modal>

      {/* 推送前二次确认弹窗（兼容单笔与按类别+供应商汇总的多笔清单） */}
      <Modal
        open={Boolean(preview)}
        title={
          preview && preview.summary.items.length > 1
            ? `推送前确认（共 ${preview.summary.items.length} 笔汇总待报销单）`
            : '推送分贝通前确认'
        }
        width={isMobile ? '96vw' : 720}
        onCancel={() => setPreview(null)}
        footer={[
          <Button key="back" onClick={() => setPreview(null)}>
            返回修改
          </Button>,
          <Button
            key="push"
            type="primary"
            icon={<ThunderboltOutlined />}
            disabled={!confirmChecked}
            loading={confirming}
            onClick={handleConfirmPush}
          >
            {preview && preview.summary.items.length > 1
              ? `确认推送全部 ${preview.summary.items.length} 笔`
              : '确认推送'}
          </Button>,
        ]}
      >
        {preview && (
          <Space direction="vertical" style={{ width: '100%' }} size={14}>
            <Descriptions bordered size="small" column={isMobile ? 1 : 2}>
              <Descriptions.Item label="报销人">{preview.summary.employeeName}</Descriptions.Item>
              <Descriptions.Item label="报销主体">{preview.summary.legalEntityName}</Descriptions.Item>
              <Descriptions.Item label="汇总总金额">
                <Text strong style={{ color: '#dc2626' }}>
                  ¥ {preview.summary.totalAmount}
                </Text>
              </Descriptions.Item>
              <Descriptions.Item label="待报销笔数 / 佐证">
                {preview.summary.items.length} 笔 · 佐证 {totalSupportingCount} 份
              </Descriptions.Item>
            </Descriptions>

            <Table
              size="small"
              scroll={{ x: 'max-content' }}
              pagination={false}
              rowKey="itemId"
              dataSource={preview.summary.items}
              columns={[
                {
                  title: '供应商',
                  key: 'supplier',
                  render: (_, r) =>
                    typeof r.fields?.supplierName === 'string' ? r.fields.supplierName : '-',
                },
                { title: '费用类别', dataIndex: 'categoryName' },
                {
                  title: '发票数',
                  dataIndex: 'invoiceCount',
                  render: (v: number) => `${v} 张`,
                },
                {
                  title: '金额',
                  dataIndex: 'amount',
                  render: (v: string) => <Text strong>¥ {v}</Text>,
                },
                { title: '费用描述', dataIndex: 'purpose', ellipsis: true },
              ]}
            />

            <Checkbox
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
            >
              我已核对以上{preview.summary.items.length > 1 ? ` ${preview.summary.items.length} 笔汇总单据的` : ''}必填项目与费用归属无误，确认推送至分贝通「待报销」
            </Checkbox>
          </Space>
        )}
      </Modal>

      {/* 提交后实时推送结果弹窗（实时展示进度、成功/报错详情、并直接提供分贝通免登跳转链接） */}
      <Modal
        open={Boolean(pushFeedback?.open)}
        title={
          pushFeedback?.status === 'pushing'
            ? '正在推送至分贝通'
            : pushFeedback?.status === 'success'
              ? '推送分贝通成功'
              : '推送分贝通结果'
        }
        width={isMobile ? '96vw' : 600}
        closable={pushFeedback?.status !== 'pushing'}
        maskClosable={pushFeedback?.status !== 'pushing'}
        onCancel={() => {
          if (pushFeedback?.status !== 'pushing') {
            setPushFeedback(null);
          }
        }}
        footer={null}
      >
        {pushFeedback && pushFeedback.status === 'pushing' && (
          <div style={{ textAlign: 'center', padding: '28px 16px' }}>
            <Spin indicator={<LoadingOutlined style={{ fontSize: 38 }} spin />} />
            <div style={{ fontSize: 16, fontWeight: 600, marginTop: 18, color: '#111827' }}>
              {pushFeedback.title}
            </div>
            <div style={{ fontSize: 13, color: '#6b7280', marginTop: 8 }}>
              {pushFeedback.detailMessage}
            </div>
          </div>
        )}

        {pushFeedback && pushFeedback.status === 'success' && (
          <Result
            status="success"
            title={pushFeedback.title}
            subTitle={
              <Space direction="vertical" size={4}>
                <span>
                  共 {pushFeedback.itemCount} 笔 · 合计 ¥ {pushFeedback.totalAmount}
                  {pushFeedback.externalId ? ` · 外部单号：${pushFeedback.externalId}` : ''}
                </span>
                <span>{pushFeedback.detailMessage}</span>
              </Space>
            }
            extra={
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Space
                  direction={isMobile ? 'vertical' : 'horizontal'}
                  style={isMobile ? { width: '100%' } : { justifyContent: 'center' }}
                  wrap
                >
                  {!isMock && (pushFeedback.loginLink?.h5Url || pushFeedback.loginLink?.pcUrl) ? (
                    <Button
                      type="primary"
                      size="large"
                      block={isMobile}
                      icon={<ExportOutlined />}
                      href={
                        isMobile
                          ? pushFeedback.loginLink.h5Url || pushFeedback.loginLink.pcUrl
                          : pushFeedback.loginLink.pcUrl
                      }
                      target="_blank"
                      rel="noreferrer"
                    >
                      立即跳转分贝通提交审批
                    </Button>
                  ) : !isMock && onOpenFenbeitongJump ? (
                    <Button
                      type="primary"
                      size="large"
                      block={isMobile}
                      loading={pushFeedback.loginLinkLoading}
                      icon={<ExportOutlined />}
                      onClick={onOpenFenbeitongJump}
                    >
                      打开分贝通提交审批
                    </Button>
                  ) : null}

                  {!isMock && (pushFeedback.loginLink?.h5Url || pushFeedback.loginLink?.pcUrl) && (
                    <Button
                      size="large"
                      block={isMobile}
                      icon={<CopyOutlined />}
                      onClick={() => {
                        const targetUrl = isMobile
                          ? pushFeedback.loginLink!.h5Url || pushFeedback.loginLink!.pcUrl
                          : pushFeedback.loginLink!.pcUrl;
                        navigator.clipboard
                          ?.writeText(targetUrl)
                          .then(() => message.success('已复制分贝通免登直达链接'))
                          .catch(() => message.info('请直接点击上方按钮跳转分贝通'));
                      }}
                    >
                      复制直达链接
                    </Button>
                  )}

                  <Button
                    size="large"
                    block={isMobile}
                    icon={<FileAddOutlined />}
                    onClick={() => {
                      setPushFeedback(null);
                      void onCreateTask();
                    }}
                  >
                    再报一笔
                  </Button>
                </Space>

                {pushFeedback.steps.length > 0 && (
                  <div
                    style={{
                      textAlign: 'left',
                      background: '#f8fafc',
                      border: '1px solid #e5e7eb',
                      borderRadius: 8,
                      padding: '10px 12px',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 6, color: '#374151' }}>
                      执行明细：
                    </div>
                    {pushFeedback.steps.map((st) => (
                      <div key={st.id} style={{ lineHeight: 1.8, color: '#4b5563' }}>
                        <Tag color="success" style={{ marginRight: 6 }}>
                          {st.stepType === 'UPLOAD_ATTACHMENT' ? '发票入夹' : '建费用单'}
                        </Tag>
                        {st.externalObjectId ? `ID: ${st.externalObjectId}` : st.status}
                      </div>
                    ))}
                  </div>
                )}
              </Space>
            }
          />
        )}

        {pushFeedback && pushFeedback.status === 'error' && (
          <Result
            status="error"
            title={pushFeedback.title}
            subTitle={
              <Alert
                type="error"
                showIcon
                style={{ textAlign: 'left', marginTop: 8 }}
                message="报错详情"
                description={pushFeedback.detailMessage}
              />
            }
            extra={
              <Space direction="vertical" size={12} style={{ width: '100%' }}>
                <Space wrap style={{ justifyContent: 'center' }}>
                  {pushFeedback.canRetry && (
                    <Button
                      type="primary"
                      icon={<ReloadOutlined />}
                      onClick={handleRetryFromFeedbackModal}
                    >
                      安全重试推送
                    </Button>
                  )}
                  <Button onClick={() => setPushFeedback(null)}>返回查看 / 修改</Button>
                  <Button
                    type="link"
                    onClick={() => {
                      setPushFeedback(null);
                      onGoLogs();
                    }}
                  >
                    查看报销记录日志
                  </Button>
                </Space>

                {pushFeedback.steps.length > 0 && (
                  <div
                    style={{
                      textAlign: 'left',
                      background: '#fff7f7',
                      border: '1px solid #fecaca',
                      borderRadius: 8,
                      padding: '10px 12px',
                      fontSize: 12,
                    }}
                  >
                    <div style={{ fontWeight: 600, marginBottom: 6, color: '#991b1b' }}>
                      步骤执行记录：
                    </div>
                    {pushFeedback.steps.map((st) => (
                      <div key={st.id} style={{ lineHeight: 1.8, color: '#4b5563' }}>
                        <Tag
                          color={
                            st.status === 'SUCCEEDED' || st.status === 'RECONCILED'
                              ? 'success'
                              : 'error'
                          }
                          style={{ marginRight: 6 }}
                        >
                          {st.stepType === 'UPLOAD_ATTACHMENT' ? '发票入夹' : '建费用单'}
                        </Tag>
                        {st.errorMessage || st.externalObjectId || st.status}
                      </div>
                    ))}
                  </div>
                )}
              </Space>
            }
          />
        )}
      </Modal>

      {/* 原件与附件预览弹窗 */}
      <Modal
        open={Boolean(previewFile)}
        title={previewFile?.title ?? '文件预览'}
        footer={
          previewFile ? (
            <Button
              type="primary"
              icon={<ExportOutlined />}
              href={previewFile.url}
              target="_blank"
              rel="noreferrer"
            >
              在新窗口打开原件
            </Button>
          ) : null
        }
        width={isMobile ? '96vw' : 760}
        onCancel={() => setPreviewFile(null)}
      >
        {previewFile &&
          (previewFile.mimeType.startsWith('image/') ? (
            <img
              alt={previewFile.title}
              style={{ maxWidth: '100%', maxHeight: isMobile ? '65vh' : 540, display: 'block', margin: '0 auto' }}
              src={previewFile.url}
            />
          ) : previewFile.mimeType === 'application/pdf' ? (
            <iframe
              title={previewFile.title}
              sandbox=""
              style={{
                width: '100%',
                height: isMobile ? '62vh' : 540,
                border: '1px solid #e5e7eb',
                borderRadius: 8,
              }}
              src={previewFile.url}
            />
          ) : (
            <Alert type="warning" message="该格式暂不支持浏览器直接预览。" />
          ))}
      </Modal>

      {/* 票面编辑弹窗 */}
      <Modal
        open={Boolean(editingInvoice)}
        title="修正票面信息"
        okText="保存"
        cancelText="取消"
        confirmLoading={savingEdit}
        onOk={handleSaveInvoiceEdit}
        onCancel={() => setEditingInvoice(null)}
        width={isMobile ? '96vw' : 520}
      >
        <Row gutter={[12, 12]}>
          {[
            ['goodsName', '商品 / 项目名称'],
            ['totalAmount', '价税合计（元）'],
            ['invoiceDate', '开票日期 (YYYY-MM-DD)'],
            ['invoiceNumber', '发票号码'],
            ['sellerName', '销售方 / 供应商名称'],
            ['buyerName', '购买方抬头'],
          ].map(([key, label]) => (
            <Col xs={24} sm={12} key={key}>
              <label className="field-label">{label}</label>
              <Input
                value={editForm[key!] ?? ''}
                onChange={(e) =>
                  setEditForm((prev) => ({ ...prev, [key!]: e.target.value }))
                }
              />
            </Col>
          ))}
        </Row>
      </Modal>
    </div>
  );
}
