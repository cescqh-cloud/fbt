import {
  DeleteOutlined,
  ExportOutlined,
  RedoOutlined,
  ReloadOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import {
  APPROVAL_STATUS_LABELS,
  TASK_STATUS_LABELS,
  type ApiCallLogRecord,
  type ReimbursementTaskRecord,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Button,
  Card,
  Modal,
  Popconfirm,
  Space,
  Table,
  Tag,
  Timeline,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { api, type TaskDetail } from '../api';

const { Text } = Typography;

interface Props {
  tasks: ReimbursementTaskRecord[];
  selectedTaskDetail: TaskDetail | null;
  isMock: boolean;
  canReadGlobalLogs?: boolean;
  onSelectTask: (taskId: string) => Promise<void>;
  onDeleteTask?: (taskId: string) => Promise<void>;
  onClearAllTasks?: () => Promise<void>;
  onRefreshAll: () => Promise<void>;
}

const FRIENDLY_TASK_STATUS: Record<string, string> = {
  RECEIVED: '待补充',
  RECOGNIZING: '识别中',
  CLASSIFYING: '识别中',
  NEEDS_INPUT: '待补充',
  DRAFT_READY: '可确认',
  AWAITING_CONFIRMATION: '可确认',
  QUEUED: '推送中',
  EXECUTING: '推送中',
  SUBMITTED: '已生成待报销费用',
  FAILED_RETRYABLE: '失败可重试',
  FAILED_FINAL: '推送失败',
  RECONCILIATION_REQUIRED: '部分成功/待核对',
  CANCELLED: '已取消',
};

const STATUS_COLOR: Record<string, string> = {
  RECEIVED: 'default',
  RECOGNIZING: 'processing',
  CLASSIFYING: 'processing',
  NEEDS_INPUT: 'warning',
  DRAFT_READY: 'cyan',
  AWAITING_CONFIRMATION: 'blue',
  QUEUED: 'geekblue',
  EXECUTING: 'processing',
  SUBMITTED: 'success',
  FAILED_RETRYABLE: 'volcano',
  FAILED_FINAL: 'error',
  RECONCILIATION_REQUIRED: 'magenta',
  CANCELLED: 'default',
};

export function LogsHistoryPage({
  tasks,
  selectedTaskDetail,
  isMock,
  canReadGlobalLogs = false,
  onSelectTask,
  onDeleteTask,
  onClearAllTasks,
  onRefreshAll,
}: Props) {
  const [logs, setLogs] = useState<ApiCallLogRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [inspectLog, setInspectLog] = useState<ApiCallLogRecord | null>(null);
  const [ssoLinks, setSsoLinks] = useState<{
    pcUrl: string;
    h5Url: string;
    isMock: boolean;
    note: string;
  } | null>(null);

  const loadLogs = async () => {
    try {
      if (canReadGlobalLogs) {
        const res = await api.getAllLogs();
        setLogs(res.logs);
      } else if (selectedTaskDetail?.task.id) {
        const res = await api.getTaskLogs(selectedTaskDetail.task.id);
        setLogs(res.logs);
      } else {
        setLogs([]);
      }
    } catch {
      setLogs([]);
    }
  };

  useEffect(() => {
    loadLogs();
  }, [canReadGlobalLogs, selectedTaskDetail?.task.id, selectedTaskDetail?.task.updatedAt]);

  const handleReconcile = async (taskId: string) => {
    setBusy(true);
    try {
      await api.reconcileTask(taskId);
      await onRefreshAll();
      await loadLogs();
      message.success('已完成外部状态核对（Reconcile）');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '核对失败');
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async (taskId: string) => {
    setBusy(true);
    try {
      const updated = await api.retryTask(taskId);
      await onRefreshAll();
      await loadLogs();
      if (updated.task.status === 'SUBMITTED') {
        message.success('安全重试成功！已将「待报销」费用单推送到分贝通，可点免登直达分贝通核对');
      } else {
        message.warning(`重试完成，当前状态：${updated.task.status}`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '重试被拒绝或失败');
    } finally {
      setBusy(false);
    }
  };

  const handleOpenFenbeitong = async () => {
    setBusy(true);
    try {
      const link = await api.createFenbeitongLoginLink();
      setSsoLinks(link);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '生成免登链接失败');
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteTrialExpense = async (taskId: string) => {
    setBusy(true);
    try {
      const res = await api.deleteExternalExpense(taskId);
      await onRefreshAll();
      await loadLogs();
      message.success(`已从分贝通撤销待报销试单（删除 ${res.deletedCount} 笔）`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '撤销待报销试单失败');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Card
        title={
          <Space>
            <span>报销记录</span>
            {isMock && <Tag color="orange">模拟模式</Tag>}
          </Space>
        }
        extra={
          <Space>
            {onClearAllTasks && tasks.length > 0 && (
              <Popconfirm
                title="清空全部本地报销记录？"
                description="仅清空本系统的任务草稿与记录，不会删除分贝通中已推送的单据。"
                okText="确认清空"
                cancelText="取消"
                onConfirm={onClearAllTasks}
              >
                <Button danger icon={<DeleteOutlined />}>
                  清空全部记录
                </Button>
              </Popconfirm>
            )}
            <Button icon={<ReloadOutlined />} onClick={() => { onRefreshAll(); loadLogs(); }}>
              刷新
            </Button>
          </Space>
        }
      >
        <Table
          size="small"
          rowKey="id"
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 8 }}
          dataSource={tasks}
          columns={[
            {
              title: '报销单',
              key: 'displayTitle',
              render: (_, rec) => (
                <div>
                  <Button
                    type="link"
                    size="small"
                    style={{ padding: 0, height: 'auto', fontWeight: 600 }}
                    onClick={() => onSelectTask(rec.id)}
                  >
                    {rec.displayTitle || '新报销单'}
                  </Button>
                  <div style={{ fontSize: 11, color: '#9ca3af' }}>{rec.id}</div>
                </div>
              ),
            },
            {
              title: '推送状态',
              dataIndex: 'status',
              render: (s: ReimbursementTaskRecord['status'], rec) => (
                <Tag color={STATUS_COLOR[s] ?? 'default'}>
                  {FRIENDLY_TASK_STATUS[s] || rec.statusLabel || TASK_STATUS_LABELS[s] || s}
                </Tag>
              ),
            },
            {
              title: '审批/付款进度',
              dataIndex: 'approvalStatus',
              render: (s: ReimbursementTaskRecord['approvalStatus'], rec) => (
                <Tag color={s === 'APPROVED' ? 'green' : 'blue'}>
                  {rec.status === 'SUBMITTED' && (s === 'NOT_SUBMITTED' || s === 'UNKNOWN')
                    ? '待分贝通选审批人（以分贝通为准）'
                    : APPROVAL_STATUS_LABELS[s] ?? s}
                </Tag>
              ),
            },
            {
              title: '金额',
              dataIndex: 'totalAmount',
              render: (v: string | null | undefined) => (v && Number(v) > 0 ? `¥ ${v}` : '-'),
            },
            {
              title: '分贝通单号',
              dataIndex: 'externalReimbursementId',
              render: (v) => (v ? <Text code>{v}</Text> : '-'),
            },
            {
              title: '操作',
              render: (_, rec) => (
                <Space>
                  <Button
                    size="small"
                    icon={<SyncOutlined />}
                    loading={busy}
                    onClick={() => handleReconcile(rec.id)}
                  >
                    核对
                  </Button>
                  {rec.status === 'FAILED_RETRYABLE' && (
                    <Button
                      size="small"
                      type="primary"
                      ghost
                      icon={<RedoOutlined />}
                      loading={busy}
                      onClick={() => handleRetry(rec.id)}
                    >
                      重试
                    </Button>
                  )}
                  {onDeleteTask && !['QUEUED', 'EXECUTING'].includes(rec.status) && (
                    <Popconfirm
                      title="删除这条本地报销记录？"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => onDeleteTask(rec.id)}
                    >
                      <Button size="small" type="text" danger icon={<DeleteOutlined />} />
                    </Popconfirm>
                  )}
                </Space>
              ),
            },
          ]}
        />
      </Card>

      {selectedTaskDetail && (
        <Card
          title={`${selectedTaskDetail.task.displayTitle || selectedTaskDetail.task.id} · 执行明细`}
          extra={
            <Space>
              <Tag color={STATUS_COLOR[selectedTaskDetail.task.status]}>
                {selectedTaskDetail.task.statusLabel ||
                  TASK_STATUS_LABELS[selectedTaskDetail.task.status] ||
                  selectedTaskDetail.task.status}
              </Tag>
              {selectedTaskDetail.task.status === 'SUBMITTED' && (
                <>
                  <Button
                    size="small"
                    type="primary"
                    icon={<ExportOutlined />}
                    loading={busy}
                    onClick={handleOpenFenbeitong}
                  >
                    免登跳转分贝通 · 选审批人
                  </Button>
                  <Button
                    size="small"
                    danger
                    icon={<DeleteOutlined />}
                    loading={busy}
                    onClick={() => handleDeleteTrialExpense(selectedTaskDetail.task.id)}
                  >
                    删除待报销试单
                  </Button>
                </>
              )}
              <Button
                size="small"
                icon={<SyncOutlined />}
                loading={busy}
                onClick={() => handleReconcile(selectedTaskDetail.task.id)}
              >
                执行外部核对
              </Button>
            </Space>
          }
        >
          {selectedTaskDetail.task.lastErrorMessage && (
            <Alert
              type="error"
              showIcon
              style={{ marginBottom: 14 }}
              message={`最近异常 [${selectedTaskDetail.task.lastErrorCode ?? 'ERROR'}]`}
              description={selectedTaskDetail.task.lastErrorMessage}
            />
          )}

          {selectedTaskDetail.steps.length === 0 ? (
            <Text type="secondary">该任务尚未进入外部执行步骤（等待用户确认草稿）。</Text>
          ) : (
            <Timeline
              items={selectedTaskDetail.steps.map((st) => ({
                color:
                  st.status === 'SUCCEEDED' || st.status === 'RECONCILED'
                    ? 'green'
                    : st.status === 'UNKNOWN_RESULT'
                      ? 'red'
                      : st.status === 'FAILED_DEFINITE'
                        ? 'orange'
                        : 'blue',
                children: (
                  <div>
                    <Space wrap>
                      <Text strong>{st.stepType}</Text>
                      <Tag>{st.status}</Tag>
                      <Text type="secondary">尝试次数：{st.attempts}</Text>
                      {st.externalObjectId && (
                        <Text code>外部对象：{st.externalObjectId}</Text>
                      )}
                      {st.externalStatus && (
                        <Tag color={st.externalStatus === 'SKIPPED_413_NO_PUBLIC_URL' ? 'gold' : 'green'}>
                          {st.externalStatus}
                        </Tag>
                      )}
                    </Space>
                    <div style={{ fontSize: 12, color: '#64748b', marginTop: 2 }}>
                      operationKey: <Text code>{st.operationKey}</Text>
                    </div>
                    {typeof st.reconciliationInfo?.note === 'string' && (
                      <div style={{ fontSize: 12, color: '#b45309', marginTop: 4 }}>
                        说明：{st.reconciliationInfo.note}
                      </div>
                    )}
                    {st.errorMessage && (
                      <div style={{ fontSize: 12, color: '#dc2626', marginTop: 2 }}>
                        {st.errorCode}: {st.errorMessage}
                      </div>
                    )}
                  </div>
                ),
              }))}
            />
          )}
        </Card>
      )}

      <Card
        title={
          canReadGlobalLogs
            ? '脱敏接口调用审计日志（不含密钥、完整票号与税号）'
            : '当前报销单脱敏执行日志（仅本人可见）'
        }
      >
        <Table
          size="small"
          rowKey="id"
          scroll={{ x: 'max-content' }}
          pagination={{ pageSize: 8 }}
          dataSource={logs}
          columns={[
            { title: '时间', dataIndex: 'createdAt', width: 185 },
            { title: 'Trace ID', dataIndex: 'traceId', width: 145, render: (v) => <Text code>{v}</Text> },
            { title: '操作', dataIndex: 'operation', width: 160 },
            { title: '目标', dataIndex: 'target' },
            { title: '耗时', dataIndex: 'durationMs', width: 85, render: (v) => `${v} ms` },
            {
              title: '结果',
              dataIndex: 'success',
              width: 90,
              render: (ok: boolean, r) =>
                ok ? <Tag color="green">成功</Tag> : <Tag color="red">{r.errorCode || '失败'}</Tag>,
            },
            {
              title: '详情',
              width: 80,
              render: (_, r) => (
                <Button type="link" size="small" onClick={() => setInspectLog(r)}>
                  查看
                </Button>
              ),
            },
          ]}
        />
      </Card>

      <Modal
        open={Boolean(ssoLinks)}
        title="免登跳转分贝通 · 核对并自选审批人提交"
        footer={null}
        onCancel={() => setSsoLinks(null)}
      >
        {ssoLinks && (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Alert
              type={ssoLinks.isMock ? 'warning' : 'success'}
              showIcon
              message={
                ssoLinks.isMock
                  ? '当前为 MOCK 模式预览'
                  : '官方免登链接已签发（有效期由分贝通官方接口决定，本系统不缓存）'
              }
              description={ssoLinks.note}
            />
            <Space wrap>
              <Button
                type="primary"
                icon={<ExportOutlined />}
                href={ssoLinks.pcUrl}
                target="_blank"
                rel="noopener noreferrer"
              >
                打开分贝通 PC 员工端
              </Button>
              <Button
                icon={<ExportOutlined />}
                href={ssoLinks.h5Url}
                target="_blank"
                rel="noopener noreferrer"
              >
                打开分贝通 H5 移动端
              </Button>
            </Space>
          </Space>
        )}
      </Modal>

      <Modal
        open={Boolean(inspectLog)}
        title={`脱敏日志详情：${inspectLog?.traceId ?? ''}`}
        footer={null}
        width={700}
        onCancel={() => setInspectLog(null)}
      >
        {inspectLog && (
          <pre className="json-pre">
            {JSON.stringify(
              {
                operation: inspectLog.operation,
                target: inspectLog.target,
                isMock: inspectLog.isMock,
                durationMs: inspectLog.durationMs,
                errorCode: inspectLog.errorCode,
                errorMessage: inspectLog.errorMessage,
                requestSummary: inspectLog.requestSummary,
                responseSummary: inspectLog.responseSummary,
              },
              null,
              2
            )}
          </pre>
        )}
      </Modal>
    </Space>
  );
}
