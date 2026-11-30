import {
  CameraOutlined,
  CheckCircleOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
  FileDoneOutlined,
  InboxOutlined,
  MergeCellsOutlined,
  RedoOutlined,
  SafetyCertificateOutlined,
  SplitCellsOutlined,
  SwapOutlined,
  ThunderboltOutlined,
  UploadOutlined,
} from '@ant-design/icons';
import type {
  ConfirmationPreview,
  EmployeeProfile,
  ExpenseCategory,
  ReimbursementEventGroup,
  UnifiedReviewResponse,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Button,
  Card,
  Divider,
  Input,
  List,
  Modal,
  Select,
  Space,
  Steps,
  Tag,
  Typography,
  Upload,
  message,
} from 'antd';
import type { UploadProps } from 'antd';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type OrganizationItem,
  type SampleDefinition,
  type TaskDetail,
} from '../../api';

const { Text, Title } = Typography;

interface SimpleWorkbenchProps {
  taskDetail: TaskDetail | null;
  currentEmployee: EmployeeProfile | null;
  organizations: OrganizationItem[];
  categories: ExpenseCategory[];
  samples: SampleDefinition[];
  isMock: boolean;
  expenseOnlyMode: boolean;
  onCreateTask: () => Promise<TaskDetail | null>;
  onRefreshTask: (detail: TaskDetail) => void;
  onSwitchToProMode: () => void;
  onGoLogs: () => void;
  onOpenFenbeitongJump: () => void;
}

const SCENARIO_SHORTCUTS = [
  { key: 'business_travel', label: '出差报销', note: '因公出差差旅报销' },
  { key: 'client_entertainment', label: '商务接待', note: '商务接待客户餐饮' },
  { key: 'city_commute', label: '市内打车', note: '市内公务外出打车' },
  { key: 'office_general', label: '日常办公', note: '日常办公采购报销' },
] as const;

const STATUS_TAG_COLOR: Record<string, string> = {
  RECOGNIZING: 'processing',
  NEEDS_INPUT: 'warning',
  READY_TO_CONFIRM: 'cyan',
  PUSHING: 'geekblue',
  EXPENSE_CREATED: 'success',
  PARTIAL_OR_RECONCILE: 'magenta',
  FAILED_RETRYABLE: 'volcano',
  FAILED_FINAL: 'error',
  CANCELLED: 'default',
};

const EVIDENCE_LABEL: Record<string, { text: string; color: string }> = {
  strong: { text: '强关联', color: 'green' },
  weak: { text: '弱建议', color: 'gold' },
  single: { text: '单票独立', color: 'default' },
  manual: { text: '已确认分组', color: 'blue' },
};

export function SimpleWorkbench({
  taskDetail,
  currentEmployee,
  organizations,
  categories,
  samples,
  isMock,
  expenseOnlyMode,
  onCreateTask,
  onRefreshTask,
  onSwitchToProMode,
  onGoLogs,
  onOpenFenbeitongJump,
}: SimpleWorkbenchProps) {
  const [review, setReview] = useState<UnifiedReviewResponse | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyText, setBusyText] = useState('');
  const [userNote, setUserNote] = useState('');
  const [selectedScenario, setSelectedScenario] = useState<string>('');
  const [answerValues, setAnswerValues] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<ConfirmationPreview | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const uploadBatchRef = useRef<File[]>([]);
  const uploadTimerRef = useRef<number | null>(null);

  const taskId = taskDetail?.task.id ?? null;
  const revision = taskDetail?.draft.revision ?? 0;

  const categoryNameMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories]
  );

  const loadReview = async (tid: string) => {
    try {
      const r = await api.getUnifiedReview(tid);
      setReview(r);
      setAnswerValues((prev) => {
        const next: Record<string, string> = {};
        for (const q of r.questions) {
          next[q.field] =
            prev[q.field] !== undefined
              ? prev[q.field]!
              : q.currentValue !== undefined && q.currentValue !== null
                ? String(q.currentValue)
                : '';
        }
        return next;
      });
    } catch {
      // 静默回退
    }
  };

  useEffect(() => {
    if (taskId) {
      setUserNote(taskDetail?.draft.purpose ?? '');
      void loadReview(taskId);
    } else {
      setReview(null);
    }
  }, [taskId, revision, taskDetail?.task.status]);

  const ensureTaskId = async (): Promise<string | null> => {
    if (taskId) return taskId;
    const created = await onCreateTask();
    return created?.task.id ?? null;
  };

  const refreshTaskById = async (tid: string) => {
    const latest = await api.getTask(tid);
    onRefreshTask(latest);
  };

  const runUnifiedAnalysis = async (
    tid: string,
    opts?: { userNote?: string; scenario?: string; forceRecompute?: boolean }
  ) => {
    setBusy(true);
    setBusyText('正在整理发票、归组与合规预审…');
    try {
      const res = await api.startAnalysisRun(tid, opts);
      setReview(res.review);
      onRefreshTask(res.detail);
      if (res.run.status === 'STALE_DISCARDED') {
        message.info('检测到您有新的草稿编辑，已保留您的最新修改');
      } else if (res.run.deduplicated) {
        message.info('当前内容无变化，已复用最新整理结果');
      } else {
        message.success('整理完成，请核对下方结果');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '整理分析失败');
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const flushUploadBatch = async () => {
    const batch = uploadBatchRef.current.splice(0);
    if (batch.length === 0) return;
    setBusy(true);
    setBusyText(`正在上传并整理 ${batch.length} 份发票…`);
    try {
      const tid = await ensureTaskId();
      if (!tid) return;
      await api.uploadFiles(tid, batch);
      const res = await api.startAnalysisRun(tid, {
        userNote: userNote.trim() || undefined,
        scenario: selectedScenario || undefined,
      });
      setReview(res.review);
      onRefreshTask(res.detail);
      if (res.review.failedFileCount > 0) {
        message.warning(
          `上传完成，但有 ${res.review.failedFileCount} 份文件识别受阻，请查看下方红标提示`
        );
      } else {
        message.success(`已上传并整理 ${batch.length} 份文件`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '上传或整理失败');
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const uploadProps: UploadProps = {
    multiple: true,
    showUploadList: false,
    accept: '.pdf,.png,.jpg,.jpeg,.webp',
    beforeUpload: (file) => {
      uploadBatchRef.current.push(file as unknown as File);
      if (uploadTimerRef.current) window.clearTimeout(uploadTimerRef.current);
      uploadTimerRef.current = window.setTimeout(() => {
        uploadTimerRef.current = null;
        void flushUploadBatch();
      }, 80);
      return false;
    },
  };

  const handleLoadSample = async (sampleId: string) => {
    setBusy(true);
    setBusyText('正在载入示例发票并整理…');
    try {
      const tid = await ensureTaskId();
      if (!tid) return;
      await api.loadMockSample(tid, sampleId);
      const res = await api.startAnalysisRun(tid, {
        userNote: userNote.trim() || undefined,
        scenario: selectedScenario || undefined,
      });
      setReview(res.review);
      onRefreshTask(res.detail);
      message.success('示例发票已整理完成');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '载入示例失败');
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const handleApplyScenario = async (scenarioKey: string, defaultNote: string) => {
    setSelectedScenario(scenarioKey);
    const nextNote = userNote.trim() ? userNote.trim() : defaultNote;
    setUserNote(nextNote);
    if (!taskId) return;
    await runUnifiedAnalysis(taskId, {
      userNote: nextNote,
      scenario: scenarioKey,
    });
  };

  const handleSubmitAnswers = async () => {
    if (!taskId || !review) return;
    const answers = review.questions
      .map((q) => {
        const raw = (answerValues[q.field] ?? '').trim();
        if (!raw) return null;
        return {
          field: q.field,
          value: q.inputType === 'number' && !Number.isNaN(Number(raw)) ? Number(raw) : raw,
          scope: q.scope,
          targetIds: q.targetIds,
          eventId: q.eventId,
        };
      })
      .filter((x): x is NonNullable<typeof x> => Boolean(x));

    if (answers.length === 0) {
      message.warning('请先填写至少一项待补充信息');
      return;
    }

    setBusy(true);
    setBusyText('正在保存补充信息并重新预审…');
    try {
      const res = await api.submitReviewAnswers(taskId, {
        expectedRevision: review.revision,
        scenario: selectedScenario || undefined,
        answers,
      });
      setReview(res.review);
      onRefreshTask(res.detail);
      if (res.review.canConfirm) {
        message.success('信息已补齐，预审无阻塞项，可核对并推送分贝通');
      } else {
        message.success('补充信息已保存，请处理剩余提示项');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存补充信息失败');
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const handleMergeAllEvents = async () => {
    if (!taskId || !review || review.events.length <= 1) return;
    const allInvIds = review.events.flatMap((e) => e.invoiceIds);
    setBusy(true);
    try {
      const res = await api.patchTaskEvents(taskId, {
        expectedRevision: review.revision,
        events: [
          {
            title: userNote.trim() || `合并报销事件（${allInvIds.length} 张票）`,
            scenario: selectedScenario || null,
            invoiceIds: allInvIds,
          },
        ],
      });
      setReview(res.review);
      onRefreshTask(res.detail);
      message.success('已合并为 1 个报销事件');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '无法合并（可能存在不同法人或币种）');
    } finally {
      setBusy(false);
    }
  };

  const handleSplitEvent = async (ev: ReimbursementEventGroup) => {
    if (!taskId || !review || ev.invoiceIds.length <= 1) return;
    const nextEvents = [
      ...review.events
        .filter((e) => e.id !== ev.id)
        .map((e) => ({
          id: e.id,
          title: e.title,
          scenario: e.scenario,
          invoiceIds: e.invoiceIds,
          travelApplicationId: e.travelApplicationId,
        })),
      ...ev.invoiceIds.map((invId, idx) => ({
        title: `${ev.title} · 拆分 ${idx + 1}`,
        scenario: ev.scenario,
        invoiceIds: [invId],
        travelApplicationId: ev.travelApplicationId,
      })),
    ];
    setBusy(true);
    try {
      const res = await api.patchTaskEvents(taskId, {
        expectedRevision: review.revision,
        events: nextEvents,
      });
      setReview(res.review);
      onRefreshTask(res.detail);
      message.success('已拆分为逐票独立事件');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '拆分事件失败');
    } finally {
      setBusy(false);
    }
  };

  const handleChangeLegalEntity = async (legalEntityId: string) => {
    if (!taskId || !taskDetail) return;
    setBusy(true);
    try {
      const updated = await api.patchDraft(taskId, {
        expectedRevision: taskDetail.draft.revision,
        legalEntityId,
      });
      onRefreshTask(updated);
      await loadReview(taskId);
      message.success('已更新报销主体并重新预审');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '更新报销主体失败');
    } finally {
      setBusy(false);
    }
  };

  const handleOpenConfirm = async () => {
    if (!taskId) return;
    setBusy(true);
    setBusyText('正在生成人工确认预览…');
    try {
      const pv = await api.createPreview(taskId);
      setPreview(pv);
      setConfirmOpen(true);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '尚有阻塞项未解决，无法生成确认预览');
    } finally {
      setBusy(false);
      setBusyText('');
    }
  };

  const handleConfirmPush = async () => {
    if (!taskId || !preview) return;
    setConfirming(true);
    try {
      const res = await api.confirmTask(taskId, {
        token: preview.token,
        nonce: preview.nonce,
        expectedRevision: preview.summary.revision,
        confirmedByUser: true,
      });
      setConfirmOpen(false);
      setPreview(null);
      await refreshTaskById(taskId);
      await loadReview(taskId);
      if (res.task.status === 'SUBMITTED') {
        message.success('已推送至分贝通「待报销费用单」，请免登分贝通自选审批人提交');
      } else {
        message.warning(`当前状态：${res.task.statusLabel ?? res.task.status}`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '推送失败，请稍后重试或核对');
    } finally {
      setConfirming(false);
    }
  };

  const handleRetryPush = async () => {
    if (!taskId) return;
    setBusy(true);
    try {
      const updated = await api.retryTask(taskId);
      onRefreshTask(updated);
      await loadReview(taskId);
      message.success('已执行安全重试');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '重试失败');
    } finally {
      setBusy(false);
    }
  };

  const isLockedSubmitted =
    taskDetail?.task.status === 'SUBMITTED' ||
    taskDetail?.task.status === 'RECONCILIATION_REQUIRED' ||
    taskDetail?.task.status === 'QUEUED' ||
    taskDetail?.task.status === 'EXECUTING';

  const currentStep = !taskDetail || taskDetail.files.length === 0
    ? 0
    : isLockedSubmitted
      ? 2
      : review?.canConfirm
        ? 2
        : 1;

  const failedFiles = (taskDetail?.files ?? []).filter(
    (f) => f.status === 'FAILED' || f.status === 'UNSUPPORTED'
  );
  const blockingIssues = (review?.issues ?? []).filter((i) => i.blocksPush);
  const nonBlockingIssues = (review?.issues ?? []).filter((i) => !i.blocksPush);

  return (
    <Space direction="vertical" size={14} style={{ width: '100%', maxWidth: 960, margin: '0 auto' }}>
      {/* 顶部模式条与三步进度 */}
      <Card size="small" bodyStyle={{ padding: '12px 16px' }}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 10,
            marginBottom: 12,
          }}
        >
          <Space wrap size={8}>
            <Title level={5} style={{ margin: 0 }}>
              简洁报销工作台
            </Title>
            {review && (
              <Tag color={STATUS_TAG_COLOR[review.friendlyStatus] ?? 'default'}>
                {review.friendlyStatusLabel}
              </Tag>
            )}
            {review && review.invoiceCount > 0 && (
              <Text strong style={{ color: '#1677ff' }}>
                合计 ¥{review.totalAmount}（{review.invoiceCount} 张票）
              </Text>
            )}
          </Space>
          <Space size={6}>
            <Button
              size="small"
              icon={<SwapOutlined />}
              onClick={onSwitchToProMode}
            >
              切换专业模式
            </Button>
          </Space>
        </div>

        <Steps
          size="small"
          current={currentStep}
          items={[
            { title: '1. 上传发票' },
            { title: '2. AI 整理与补充' },
            { title: '3. 确认并推送分贝通' },
          ]}
        />
      </Card>

      {busy && busyText && (
        <Alert type="info" showIcon message={busyText} />
      )}

      {/* 推送成功 / 待核对结果卡片 */}
      {taskDetail?.task.status === 'SUBMITTED' && (
        <Alert
          type="success"
          showIcon
          icon={<CheckCircleOutlined />}
          message="已生成分贝通「待报销费用单」"
          description={
            <Space direction="vertical" size={8} style={{ width: '100%' }}>
              <Text>
                {review?.postPushDisclaimer ??
                  '已推送至分贝通待报销，后续审批与打款进度请以分贝通系统为准。'}
              </Text>
              <Space wrap>
                {!isMock && (
                  <Button
                    type="primary"
                    icon={<ExportOutlined />}
                    onClick={onOpenFenbeitongJump}
                  >
                    免登打开分贝通 · 选审批人
                  </Button>
                )}
                <Button icon={<FileDoneOutlined />} onClick={onGoLogs}>
                  查看报销记录与明细
                </Button>
                <Button onClick={() => void onCreateTask()}>
                  继续新建一笔报销
                </Button>
              </Space>
            </Space>
          }
        />
      )}

      {taskDetail?.task.status === 'FAILED_RETRYABLE' && (
        <Alert
          type="warning"
          showIcon
          message="推送遇到临时异常（可安全重试）"
          description={
            <Space wrap>
              <Text>{taskDetail.task.lastErrorMessage ?? '外部接口暂不可用，支持幂等安全重试。'}</Text>
              <Button size="small" type="primary" icon={<RedoOutlined />} onClick={handleRetryPush}>
                安全重试推送
              </Button>
            </Space>
          }
        />
      )}

      {/* 步骤 1：上传/拍照与各票识别结果 */}
      {!isLockedSubmitted && (
        <Card
          size="small"
          title="1. 上传或拍照添加发票"
          extra={
            taskDetail && taskDetail.files.length > 0 ? (
              <Upload {...uploadProps}>
                <Button size="small" icon={<UploadOutlined />} loading={busy}>
                  继续加票
                </Button>
              </Upload>
            ) : null
          }
        >
          {(!taskDetail || taskDetail.files.length === 0) ? (
            <Space direction="vertical" size={12} style={{ width: '100%' }}>
              <Upload.Dragger {...uploadProps} disabled={busy}>
                <p className="ant-upload-drag-icon">
                  <InboxOutlined />
                </p>
                <p className="ant-upload-text">点击拍照或拖入多张电子发票（PDF / PNG / JPG）</p>
                <p className="ant-upload-hint">
                  上传后自动识别、归类并给出集中待补充项，绝不自动提交分贝通
                </p>
              </Upload.Dragger>
              {isMock && samples.length > 0 && (
                <div>
                  <Text type="secondary" style={{ fontSize: 12, marginRight: 8 }}>
                    模拟体验样例：
                  </Text>
                  <Space wrap size={6}>
                    {samples.slice(0, 4).map((s) => (
                      <Button
                        key={s.sampleId}
                        size="small"
                        icon={<CameraOutlined />}
                        disabled={busy}
                        onClick={() => void handleLoadSample(s.sampleId)}
                      >
                        {s.label}
                      </Button>
                    ))}
                  </Space>
                </div>
              )}
            </Space>
          ) : (
            <Space direction="vertical" size={10} style={{ width: '100%' }}>
              {failedFiles.length > 0 && (
                <Alert
                  type="error"
                  showIcon
                  message={`有 ${failedFiles.length} 份文件识别受阻或格式不支持`}
                  description={
                    <List
                      size="small"
                      dataSource={failedFiles}
                      renderItem={(f) => (
                        <List.Item style={{ padding: '4px 0' }}>
                          <Space wrap>
                            <Tag color="red">{f.status}</Tag>
                            <Text strong>{f.originalName}</Text>
                            <Text type="danger">{f.errorMessage ?? '不支持的格式或损坏文件'}</Text>
                          </Space>
                        </List.Item>
                      )}
                    />
                  }
                />
              )}

              <List
                size="small"
                dataSource={taskDetail.invoices}
                locale={{ emptyText: '文件已上传，请点击下方「AI 一键整理」识别发票' }}
                renderItem={(inv) => {
                  const linkedItem = taskDetail.draft.items.find((it) =>
                    it.invoiceIds.includes(inv.id)
                  );
                  const catName = linkedItem?.categoryId
                    ? categoryNameMap.get(linkedItem.categoryId) ?? linkedItem.categoryId
                    : '待确定类别';
                  return (
                    <List.Item style={{ padding: '8px 0' }}>
                      <div
                        style={{
                          width: '100%',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                        }}
                      >
                        <div>
                          <Space wrap size={6}>
                            <Tag color={inv.status === 'FAILED' ? 'red' : 'blue'}>{catName}</Tag>
                            <Text strong>
                              {inv.goodsName?.replace(/\*[^*]+\*/g, '').trim() ||
                                inv.sellerName ||
                                '待核对发票'}
                            </Text>
                            {inv.invoiceDate && (
                              <Text type="secondary" style={{ fontSize: 12 }}>
                                {inv.invoiceDate}
                              </Text>
                            )}
                          </Space>
                          {inv.sellerName && (
                            <div style={{ fontSize: 12, color: '#6b7280' }}>{inv.sellerName}</div>
                          )}
                        </div>
                        <Text strong style={{ fontSize: 15 }}>
                          {inv.totalAmount ? `¥ ${inv.totalAmount}` : '金额待补'}
                        </Text>
                      </div>
                    </List.Item>
                  );
                }}
              />
            </Space>
          )}
        </Card>
      )}

      {/* 步骤 2：一句话事由 + 事件归组 + 集中追问 + 统一预审 */}
      {taskDetail && taskDetail.files.length > 0 && !isLockedSubmitted && (
        <Card
          size="small"
          title="2. 补充一句话事由与待办项"
          extra={
            <Button
              size="small"
              icon={<ThunderboltOutlined />}
              loading={busy}
              onClick={() =>
                taskId &&
                void runUnifiedAnalysis(taskId, {
                  userNote: userNote.trim() || undefined,
                  scenario: selectedScenario || undefined,
                  forceRecompute: true,
                })
              }
            >
              重新整理
            </Button>
          }
        >
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            {/* 一句话事由 + 场景快捷按钮 */}
            <div>
              <Space.Compact style={{ width: '100%' }}>
                <Input
                  placeholder="一句话说明用途（例如：赴上海出差打车住宿，关联出差单 TRV-2026-01）"
                  value={userNote}
                  onChange={(e) => setUserNote(e.target.value)}
                  onPressEnter={() =>
                    taskId &&
                    void runUnifiedAnalysis(taskId, {
                      userNote: userNote.trim(),
                      scenario: selectedScenario || undefined,
                    })
                  }
                />
                <Button
                  type="primary"
                  loading={busy}
                  onClick={() =>
                    taskId &&
                    void runUnifiedAnalysis(taskId, {
                      userNote: userNote.trim(),
                      scenario: selectedScenario || undefined,
                    })
                  }
                >
                  AI 整理
                </Button>
              </Space.Compact>
              <Space wrap size={6} style={{ marginTop: 8 }}>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  常见场景：
                </Text>
                {SCENARIO_SHORTCUTS.map((sc) => (
                  <Button
                    key={sc.key}
                    size="small"
                    type={selectedScenario === sc.key ? 'primary' : 'default'}
                    ghost={selectedScenario === sc.key}
                    disabled={busy}
                    onClick={() => void handleApplyScenario(sc.key, sc.note)}
                  >
                    {sc.label}
                  </Button>
                ))}
              </Space>
            </div>

            {/* 报销事件归组建议层 */}
            {review && review.events.length > 0 && (
              <div>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    marginBottom: 6,
                    flexWrap: 'wrap',
                    gap: 6,
                  }}
                >
                  <Text strong>报销事件分组（{review.events.length} 组）</Text>
                  {review.events.length > 1 && (
                    <Button
                      size="small"
                      icon={<MergeCellsOutlined />}
                      loading={busy}
                      onClick={handleMergeAllEvents}
                    >
                      合并为同一事件
                    </Button>
                  )}
                </div>
                <Space direction="vertical" size={8} style={{ width: '100%' }}>
                  {review.events.map((ev) => {
                    const evTag = EVIDENCE_LABEL[ev.evidenceLevel] ?? EVIDENCE_LABEL.single!;
                    return (
                      <div
                        key={ev.id}
                        style={{
                          padding: '8px 12px',
                          borderRadius: 8,
                          background: '#f8fafc',
                          border: '1px solid #e2e8f0',
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          flexWrap: 'wrap',
                          gap: 8,
                        }}
                      >
                        <div>
                          <Space wrap size={6}>
                            <Text strong>{ev.title}</Text>
                            <Tag color={evTag.color}>{evTag.text}</Tag>
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              {ev.invoiceCount} 张票 · ¥{ev.totalAmount}
                            </Text>
                          </Space>
                          {ev.evidence[0] && (
                            <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                              {ev.evidence[0]}
                            </div>
                          )}
                        </div>
                        {ev.invoiceCount > 1 && (
                          <Button
                            size="small"
                            icon={<SplitCellsOutlined />}
                            loading={busy}
                            onClick={() => void handleSplitEvent(ev)}
                          >
                            拆分逐票
                          </Button>
                        )}
                      </div>
                    );
                  })}
                </Space>
              </div>
            )}

            {/* 集中追问卡片（一屏聚合，同一字段只问一次） */}
            {review && review.questions.length > 0 && (
              <Card
                size="small"
                type="inner"
                title={
                  <Space>
                    <ExclamationCircleOutlined style={{ color: '#fa8c16' }} />
                    <span>需补充信息（{review.questions.length} 项，一次填完）</span>
                  </Space>
                }
              >
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  {review.questions.map((q) => (
                    <div key={q.id}>
                      <div style={{ marginBottom: 4 }}>
                        <Text strong>{q.label}</Text>{' '}
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {q.prompt}
                        </Text>
                      </div>
                      {q.inputType === 'select' && q.options ? (
                        <Select
                          style={{ width: '100%' }}
                          placeholder={`请选择${q.label}`}
                          value={answerValues[q.field] || undefined}
                          onChange={(val) =>
                            setAnswerValues((prev) => ({ ...prev, [q.field]: String(val) }))
                          }
                          options={q.options}
                        />
                      ) : (
                        <Input
                          type={q.inputType === 'number' ? 'number' : 'text'}
                          placeholder={`请输入${q.label}`}
                          value={answerValues[q.field] ?? ''}
                          onChange={(e) =>
                            setAnswerValues((prev) => ({ ...prev, [q.field]: e.target.value }))
                          }
                        />
                      )}
                    </div>
                  ))}
                  <Button type="primary" loading={busy} onClick={handleSubmitAnswers}>
                    保存补充并重新预审
                  </Button>
                </Space>
              </Card>
            )}

            {/* 统一预审问题与合规边界说明 */}
            {blockingIssues.length > 0 && (
              <Alert
                type="error"
                showIcon
                message={`当前有 ${blockingIssues.length} 项阻塞问题需处理后方可推送`}
                description={
                  <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                    {blockingIssues.map((iss) => (
                      <li key={iss.id} style={{ marginBottom: 4 }}>
                        <Text>{iss.message}</Text>
                        <Text type="secondary" style={{ fontSize: 12 }}>
                          {' '}
                          — {iss.action}
                        </Text>
                      </li>
                    ))}
                  </ul>
                }
              />
            )}

            {nonBlockingIssues.length > 0 && (
              <Alert
                type="info"
                showIcon
                message={`温馨提示（${nonBlockingIssues.length} 项，不阻塞推送）`}
                description={
                  <ul style={{ margin: '4px 0 0 16px', padding: 0 }}>
                    {nonBlockingIssues.map((iss) => (
                      <li key={iss.id} style={{ fontSize: 12 }}>
                        {iss.message}
                      </li>
                    ))}
                  </ul>
                }
              />
            )}

            {review && (
              <div style={{ fontSize: 12, color: '#64748b' }}>
                <div>
                  <SafetyCertificateOutlined /> {review.precheckDisclaimer}
                </div>
                {review.unverifiedScopes.length > 0 && (
                  <div style={{ marginTop: 2 }}>
                    未验证范围：{review.unverifiedScopes.join('；')}
                  </div>
                )}
              </div>
            )}
          </Space>
        </Card>
      )}

      {/* 步骤 3：核对报销主体、总额与人工确认推送 */}
      {taskDetail && taskDetail.invoices.length > 0 && !isLockedSubmitted && (
        <Card size="small" title="3. 核对并推送分贝通">
          <Space direction="vertical" size={12} style={{ width: '100%' }}>
            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 10,
              }}
            >
              <Space wrap>
                <Text type="secondary">报销主体：</Text>
                <Select
                  size="small"
                  style={{ minWidth: 220 }}
                  showSearch
                  optionFilterProp="label"
                  value={taskDetail.draft.actor.legalEntityId}
                  onChange={handleChangeLegalEntity}
                  options={organizations.map((o) => ({
                    value: o.legalEntityId,
                    label: o.legalEntityName,
                  }))}
                />
                {currentEmployee && (
                  <Text type="secondary" style={{ fontSize: 12 }}>
                    报销人：{currentEmployee.name}
                  </Text>
                )}
              </Space>
              <Text strong style={{ fontSize: 16, color: '#1677ff' }}>
                待推送合计：¥ {taskDetail.draft.totalAmount ?? '0.00'}
              </Text>
            </div>

            <Divider style={{ margin: '4px 0' }} />

            <div
              style={{
                display: 'flex',
                justifyContent: 'space-between',
                alignItems: 'center',
                flexWrap: 'wrap',
                gap: 8,
              }}
            >
              <Text type="secondary" style={{ fontSize: 12 }}>
                {expenseOnlyMode
                  ? '仅推送至分贝通「待报销费用单」，由您免登分贝通自选审批人提交。'
                  : '推送前将弹出本人二次确认摘要，确认后写入分贝通。'}
              </Text>
              <Space wrap>
                <Button onClick={onSwitchToProMode}>
                  进入专业模式细调归属/附件
                </Button>
                <Button
                  type="primary"
                  size="large"
                  disabled={!review?.canConfirm}
                  loading={busy}
                  onClick={handleOpenConfirm}
                >
                  核对并推送分贝通
                </Button>
              </Space>
            </div>
          </Space>
        </Card>
      )}

      {/* 人工确认预览弹窗（强绑定 revision 与一次性确认令牌） */}
      <Modal
        open={confirmOpen}
        title="请核对本次推送摘要（人工确认）"
        okText="确认推送至分贝通"
        cancelText="返回修改"
        confirmLoading={confirming}
        onOk={handleConfirmPush}
        onCancel={() => setConfirmOpen(false)}
      >
        {preview && (
          <Space direction="vertical" size={10} style={{ width: '100%' }}>
            <Alert
              type={preview.summary.isMock ? 'warning' : 'info'}
              showIcon
              message={
                preview.summary.isMock
                  ? '当前为模拟演练环境，不会写入真实分贝通'
                  : '确认后将推送至分贝通「待报销费用单」，请核对无误后确认'
              }
            />
            <div>
              <div>报销人：<Text strong>{preview.summary.employeeName}</Text></div>
              <div>报销法人：<Text strong>{preview.summary.legalEntityName}</Text></div>
              <div>报销事由：<Text>{preview.summary.purpose}</Text></div>
              <div>
                总金额：
                <Text strong style={{ color: '#1677ff', fontSize: 16 }}>
                  ¥ {preview.summary.totalAmount}
                </Text>
                （草稿版本 rev.{preview.summary.revision}）
              </div>
            </div>
            <List
              size="small"
              bordered
              dataSource={preview.summary.items}
              renderItem={(it) => (
                <List.Item>
                  <Space style={{ width: '100%', justifyContent: 'space-between' }}>
                    <span>
                      <Tag color="blue">{it.categoryName}</Tag>
                      {it.purpose || `${it.invoiceCount} 张发票`}
                    </span>
                    <Text strong>¥ {it.amount}</Text>
                  </Space>
                </List.Item>
              )}
            />
            <Text type="secondary" style={{ fontSize: 12 }}>
              说明：本确认仅针对草稿版本 rev.{preview.summary.revision}；如您修改任何内容，旧确认将自动失效。
            </Text>
          </Space>
        )}
      </Modal>
    </Space>
  );
}
