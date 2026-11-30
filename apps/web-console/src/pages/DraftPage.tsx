import {
  CheckCircleOutlined,
  DeleteOutlined,
  ExclamationCircleOutlined,
  ExportOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
} from '@ant-design/icons';
import type {
  ConfirmationPreview,
  EmployeeProfile,
  ExpenseCategory,
  ExpenseItem,
  FormSchema,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Descriptions,
  Divider,
  Empty,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Row,
  Select,
  Space,
  Statistic,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { api, type OrganizationItem, type TaskDetail } from '../api';

const { Text } = Typography;

interface Props {
  taskDetail: TaskDetail | null;
  currentEmployee: EmployeeProfile | null;
  organizations: OrganizationItem[];
  categories: ExpenseCategory[];
  formSchemas: FormSchema[];
  isMock: boolean;
  expenseOnlyMode?: boolean;
  onRefreshTask: (detail: TaskDetail) => void;
  onGoLogs: () => void;
  onOpenFenbeitongJump?: () => void;
}

export function DraftPage({
  taskDetail,
  currentEmployee,
  organizations,
  categories,
  formSchemas,
  isMock,
  expenseOnlyMode = true,
  onRefreshTask,
  onGoLogs,
  onOpenFenbeitongJump,
}: Props) {
  const [purpose, setPurpose] = useState('');
  const [legalEntityId, setLegalEntityId] = useState('');
  const [items, setItems] = useState<ExpenseItem[]>([]);
  const [saving, setSaving] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<ConfirmationPreview | null>(null);
  const [confirmChecked, setConfirmChecked] = useState(false);
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!taskDetail) return;
    setPurpose(taskDetail.draft.purpose);
    setLegalEntityId(taskDetail.draft.actor.legalEntityId);
    setItems(taskDetail.draft.items);
  }, [taskDetail]);

  if (!taskDetail) {
    return (
      <Card>
        <Empty description="请先在发票工作台创建报销任务并识别发票" />
      </Card>
    );
  }

  const locked = ['QUEUED', 'EXECUTING', 'SUBMITTED', 'RECONCILIATION_REQUIRED', 'CANCELLED'].includes(
    taskDetail.task.status
  );

  const allowedCategories = categories.filter(
    (c) =>
      (!currentEmployee ||
        currentEmployee.allowedCategoryIds.includes('*') ||
        currentEmployee.allowedCategoryIds.includes(c.id)) &&
      (c.legalEntityIds.length === 0 || c.legalEntityIds.includes(legalEntityId))
  );

  const updateItem = (itemId: string, updater: (prev: ExpenseItem) => ExpenseItem) => {
    setItems((prev) => prev.map((it) => (it.id === itemId ? updater(it) : it)));
  };

  const handleSaveDraft = async () => {
    setSaving(true);
    try {
      const updated = await api.patchDraft(taskDetail.task.id, {
        expectedRevision: taskDetail.draft.revision,
        purpose,
        legalEntityId,
        items: items.map((it) => ({
          id: it.id,
          invoiceIds: it.invoiceIds,
          categoryId: it.categoryId,
          purpose: it.purpose,
          amount: it.amount,
          currency: it.currency,
          fields: it.fields,
        })),
      });
      onRefreshTask(updated);
      message.success(`草稿已保存（新版本 revision=${updated.draft.revision}）`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '保存草稿失败');
    } finally {
      setSaving(false);
    }
  };

  const handleGeneratePreview = async () => {
    setPreviewLoading(true);
    try {
      // 先保存未落库修改再生成预览，确保 revision 一致
      const saved = await api.patchDraft(taskDetail.task.id, {
        expectedRevision: taskDetail.draft.revision,
        purpose,
        legalEntityId,
        items: items.map((it) => ({
          id: it.id,
          invoiceIds: it.invoiceIds,
          categoryId: it.categoryId,
          purpose: it.purpose,
          amount: it.amount,
          currency: it.currency,
          fields: it.fields,
        })),
      });
      onRefreshTask(saved);

      const pv = await api.createPreview(taskDetail.task.id);
      setPreview(pv);
      setConfirmChecked(false);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '无法生成确认预览');
    } finally {
      setPreviewLoading(false);
    }
  };

  const handleConfirmSubmit = async () => {
    if (!preview || !confirmChecked) return;
    setConfirming(true);
    try {
      const res = await api.confirmTask(taskDetail.task.id, {
        token: preview.token,
        nonce: preview.nonce,
        expectedRevision: preview.summary.revision,
        confirmedByUser: true,
      });
      const latest = await api.getTask(taskDetail.task.id);
      onRefreshTask(latest);
      setPreview(null);
      if (res.task.status === 'SUBMITTED') {
        message.success(
          `报销已提交成功（${isMock ? 'MOCK 模拟' : '外部'}单号：${res.task.externalReimbursementId}）`
        );
      } else if (res.task.status === 'RECONCILIATION_REQUIRED') {
        message.warning('外部写入返回未知结果，已停止自动重试，请前往执行日志核对！');
      } else {
        message.warning(`任务执行完成，当前状态：${res.task.status}`);
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '提交确认失败');
    } finally {
      setConfirming(false);
    }
  };

  const handleDeleteExternalExpense = async () => {
    if (!taskDetail) return;
    try {
      const res = await api.deleteExternalExpense(taskDetail.task.id);
      const latest = await api.getTask(taskDetail.task.id);
      onRefreshTask(latest);
      message.success(`已撤销/删除 ${res.deletedCount} 笔分贝通待报销费用单`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '撤销失败');
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      {taskDetail.task.status === 'SUBMITTED' && (
        <Alert
          type="success"
          showIcon
          icon={<CheckCircleOutlined />}
          message={
            isMock
              ? '本报销单已完成 MOCK 模拟提交（未进入真实分贝通）'
              : taskDetail.task.approvalStatus === 'NOT_SUBMITTED'
                ? '已将发票与「待报销费用单」推送至分贝通（未自动审批，请点下方链接去分贝通自选审批人提交）'
                : '本报销单已提交至分贝通'
          }
          description={
            <Space wrap>
              <Text>外部对象 ID：{taskDetail.task.externalReimbursementId}</Text>
              {taskDetail.task.externalApprovalInstanceId && (
                <Text>审批实例 ID：{taskDetail.task.externalApprovalInstanceId}</Text>
              )}
              <Tag color={taskDetail.task.approvalStatus === 'NOT_SUBMITTED' ? 'gold' : 'processing'}>
                审批状态：{taskDetail.task.approvalStatus}
              </Tag>
              {!isMock && onOpenFenbeitongJump && (
                <Button
                  type="primary"
                  size="small"
                  icon={<ExportOutlined />}
                  onClick={onOpenFenbeitongJump}
                >
                  免登跳转分贝通 · 选审批人提交
                </Button>
              )}
              {!isMock && taskDetail.task.approvalStatus === 'NOT_SUBMITTED' && (
                <Popconfirm
                  title="确认删除分贝通里刚创建的待报销费用单（试单清理）？"
                  onConfirm={handleDeleteExternalExpense}
                >
                  <Button danger size="small" icon={<DeleteOutlined />}>
                    删除待报销试单
                  </Button>
                </Popconfirm>
              )}
              <Button size="small" onClick={onGoLogs}>
                查看步骤与审计日志
              </Button>
            </Space>
          }
        />
      )}

      <Card
        title={
          <Space>
            <span>报销草稿编辑</span>
            <Tag color="blue">revision v{taskDetail.draft.revision}</Tag>
            <Tag>{taskDetail.task.status}</Tag>
            {isMock && <Tag color="orange">MOCK 数据隔离</Tag>}
          </Space>
        }
        extra={
          <Space>
            <Button
              icon={<SaveOutlined />}
              disabled={locked}
              loading={saving}
              onClick={handleSaveDraft}
            >
              保存草稿
            </Button>
            <Button
              type="primary"
              icon={<SafetyCertificateOutlined />}
              disabled={locked || items.length === 0}
              loading={previewLoading}
              onClick={handleGeneratePreview}
            >
              生成确认预览
            </Button>
          </Space>
        }
      >
        <Row gutter={16} style={{ marginBottom: 16 }}>
          <Col xs={24} md={6}>
            <Text type="secondary">报销员工（服务端身份）</Text>
            <div style={{ marginTop: 4, fontWeight: 500 }}>
              {currentEmployee?.name ?? taskDetail.task.employeeId}
            </div>
            <Text type="secondary" style={{ fontSize: 12 }}>
              部门：{currentEmployee?.departmentName ?? '-'}
            </Text>
          </Col>
          <Col xs={24} md={6}>
            <Text type="secondary">报销法人主体</Text>
            <Select
              showSearch
              optionFilterProp="label"
              style={{ width: '100%', marginTop: 4 }}
              disabled={locked}
              placeholder="识别发票后自动匹配，或输入关键字搜索法人"
              value={legalEntityId || undefined}
              onChange={setLegalEntityId}
              options={organizations.map((o) => ({
                value: o.legalEntityId,
                label: o.legalEntityName,
              }))}
            />
          </Col>
          <Col xs={24} md={8}>
            <Text type="secondary">整体报销事由（必填）</Text>
            <Input
              style={{ marginTop: 4 }}
              disabled={locked}
              value={purpose}
              onChange={(e) => setPurpose(e.target.value)}
              placeholder="例如：赴上海项目现场驻场出差费用"
            />
          </Col>
          <Col xs={24} md={4}>
            <Statistic
              title={`合计金额 (${taskDetail.draft.currency})`}
              value={taskDetail.draft.totalAmount ?? '0.00'}
              prefix="¥"
            />
          </Col>
        </Row>

        <Divider style={{ margin: '12px 0' }}>费用明细与动态必填项</Divider>

        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          {items.map((item, idx) => {
            const schema = formSchemas.find((s) => s.categoryId === item.categoryId);
            const linkedInvoices = taskDetail.invoices.filter((inv) =>
              item.invoiceIds.includes(inv.id)
            );
            return (
              <Card
                key={item.id}
                size="small"
                type="inner"
                title={
                  <Space wrap>
                    <Text strong>明细 #{idx + 1}</Text>
                    <Text type="secondary">{item.id}</Text>
                    {linkedInvoices.map((inv) => (
                      <Tag key={inv.id} color={inv.source === 'mock' ? 'orange' : 'cyan'}>
                        来源：{inv.source} | 票号：{inv.invoiceNumber || '待补录'}
                      </Tag>
                    ))}
                  </Space>
                }
              >
                <Row gutter={[12, 12]}>
                  <Col xs={24} md={8}>
                    <Text style={{ fontSize: 12 }}>费用类别（仅限合法授权范围）</Text>
                    <Select
                      showSearch
                      optionFilterProp="label"
                      style={{ width: '100%', marginTop: 4 }}
                      disabled={locked}
                      placeholder="输入关键字搜索合法费用类别"
                      value={item.categoryId ?? undefined}
                      onChange={(val) =>
                        updateItem(item.id, (prev) => ({ ...prev, categoryId: val }))
                      }
                      options={allowedCategories.map((c) => ({
                        value: c.id,
                        label: `${c.name} (${c.code})`,
                      }))}
                    />
                  </Col>
                  <Col xs={24} md={10}>
                    <Text style={{ fontSize: 12 }}>明细用途说明</Text>
                    <Input
                      style={{ marginTop: 4 }}
                      disabled={locked}
                      value={item.purpose}
                      onChange={(e) =>
                        updateItem(item.id, (prev) => ({ ...prev, purpose: e.target.value }))
                      }
                    />
                  </Col>
                  <Col xs={24} md={6}>
                    <Text style={{ fontSize: 12 }}>金额（定点字符串 CNY）</Text>
                    <Input
                      style={{ marginTop: 4 }}
                      disabled={locked}
                      value={item.amount ?? ''}
                      onChange={(e) =>
                        updateItem(item.id, (prev) => ({ ...prev, amount: e.target.value }))
                      }
                    />
                  </Col>
                </Row>

                {schema && schema.fields.length > 0 && (
                  <Row gutter={[12, 10]} style={{ marginTop: 12 }}>
                    {schema.fields.map((field) => (
                      <Col xs={24} md={8} key={field.key}>
                        <Text style={{ fontSize: 12 }}>
                          {field.required && <Text type="danger">* </Text>}
                          {field.label}
                        </Text>
                        {field.type === 'select' ? (
                          <Select
                            style={{ width: '100%', marginTop: 4 }}
                            disabled={locked}
                            value={item.fields[field.key] as string | undefined}
                            options={field.options}
                            onChange={(val) =>
                              updateItem(item.id, (prev) => ({
                                ...prev,
                                fields: { ...prev.fields, [field.key]: val },
                              }))
                            }
                          />
                        ) : field.type === 'number' ? (
                          <InputNumber
                            style={{ width: '100%', marginTop: 4 }}
                            disabled={locked}
                            value={
                              item.fields[field.key] !== undefined
                                ? Number(item.fields[field.key])
                                : undefined
                            }
                            placeholder={field.placeholder}
                            onChange={(val) =>
                              updateItem(item.id, (prev) => ({
                                ...prev,
                                fields: { ...prev.fields, [field.key]: val ?? '' },
                              }))
                            }
                          />
                        ) : (
                          <Input
                            style={{ marginTop: 4 }}
                            disabled={locked}
                            type={field.type === 'date' ? 'date' : 'text'}
                            placeholder={field.placeholder}
                            value={String(item.fields[field.key] ?? '')}
                            onChange={(e) =>
                              updateItem(item.id, (prev) => ({
                                ...prev,
                                fields: { ...prev.fields, [field.key]: e.target.value },
                              }))
                            }
                          />
                        )}
                      </Col>
                    ))}
                  </Row>
                )}
              </Card>
            );
          })}
        </Space>
      </Card>

      {/* 后端凭证规范依据与必附清单 */}
      {taskDetail.validation.policyCitations &&
        taskDetail.validation.policyCitations.length > 0 && (
          <Card
            size="small"
            title="集团后端凭证规范依据与必附材料核对清单（《凭证规范明细》）"
          >
            {taskDetail.validation.requiredAttachments &&
              taskDetail.validation.requiredAttachments.length > 0 && (
                <Alert
                  type="info"
                  showIcon
                  style={{ marginBottom: 10 }}
                  message="本次报销后端入账必附佐证材料"
                  description={
                    <Space wrap size={[6, 6]} style={{ marginTop: 4 }}>
                      {taskDetail.validation.requiredAttachments.map((att) => (
                        <Tag key={att} color="geekblue">
                          📎 {att}
                        </Tag>
                      ))}
                    </Space>
                  }
                />
              )}
            <Space direction="vertical" size={6} style={{ width: '100%' }}>
              {taskDetail.validation.policyCitations.map((c) => (
                <div key={c.policyId} style={{ fontSize: 13 }}>
                  <Tag color="blue">{c.policyId}</Tag>
                  <Text strong>{c.section}</Text> — {c.ruleExcerpt}
                  {c.legalBasis && (
                    <Text type="secondary">（依据：{c.legalBasis}）</Text>
                  )}
                </div>
              ))}
            </Space>
          </Card>
        )}

      {/* 校验问题面板 */}
      <Card
        title={
          <Space>
            <ExclamationCircleOutlined />
            <span>规则与动态表单校验结果</span>
            <Tag color={taskDetail.validation.canConfirm ? 'green' : 'red'}>
              {taskDetail.validation.canConfirm ? '可生成确认预览' : '存在阻塞项'}
            </Tag>
          </Space>
        }
      >
        {taskDetail.validation.issues.length === 0 ? (
          <Alert type="success" showIcon message="全部确定性规则与动态必填项校验通过。" />
        ) : (
          <Space direction="vertical" style={{ width: '100%' }}>
            {taskDetail.validation.issues.map((iss, idx) => (
              <Alert
                key={idx}
                type={iss.severity === 'error' ? 'error' : 'warning'}
                showIcon
                message={
                  <Space wrap size={4}>
                    {iss.policyId && <Tag color="blue">{iss.policyId}</Tag>}
                    <span>{`[${iss.code}] ${iss.message}`}</span>
                  </Space>
                }
              />
            ))}
          </Space>
        )}
      </Card>

      {/* 人工确认预览弹窗 */}
      <Modal
        open={Boolean(preview)}
        title={
          <Space>
            <span>人工确认提交预览</span>
            {preview?.summary.isMock && <Tag color="orange">MOCK 模拟执行</Tag>}
          </Space>
        }
        width={760}
        onCancel={() => setPreview(null)}
        footer={[
          <Button key="cancel" onClick={() => setPreview(null)}>
            返回修改
          </Button>,
          <Button
            key="confirm"
            type="primary"
            disabled={!confirmChecked}
            loading={confirming}
            onClick={handleConfirmSubmit}
          >
            本人确认并提交报销
          </Button>,
        ]}
      >
        {preview && (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Alert
              type={preview.summary.isMock ? 'warning' : 'info'}
              showIcon
              message={
                preview.summary.isMock
                  ? '当前为 MOCK 模拟模式：确认后仅执行本地模拟链路并生成 MOCK 对象 ID，不写入真实分贝通。'
                  : expenseOnlyMode
                    ? '安全试单模式（FENBEITONG_EXPENSE_ONLY_MODE=true）：确认后仅将发票导入您的分贝通票夹并创建「待报销」费用单（绝不自动审批），随后点击免登链接即可在分贝通自选审批人提交或删除。'
                    : '即将调用真实分贝通接口，请仔细核对人员、法人、金额及费用明细。'
              }
            />

            <Descriptions bordered size="small" column={2}>
              <Descriptions.Item label="报销员工">{preview.summary.employeeName}</Descriptions.Item>
              <Descriptions.Item label="报销法人">{preview.summary.legalEntityName}</Descriptions.Item>
              <Descriptions.Item label="合计金额">
                <Text strong>
                  ¥ {preview.summary.totalAmount} ({preview.summary.currency})
                </Text>
              </Descriptions.Item>
              <Descriptions.Item label="绑定草稿版本">
                revision v{preview.summary.revision}
              </Descriptions.Item>
              <Descriptions.Item label="表单/制度版本">
                {preview.summary.schemaVersion} / {preview.summary.policyVersion}
              </Descriptions.Item>
              <Descriptions.Item label="数据来源">
                {preview.summary.dataSources.join(', ') || '-'}
              </Descriptions.Item>
              <Descriptions.Item label="整体事由" span={2}>
                {preview.summary.purpose}
              </Descriptions.Item>
              <Descriptions.Item label="摘要哈希" span={2}>
                <Text code>{preview.summary.summaryHash.slice(0, 32)}...</Text>
              </Descriptions.Item>
            </Descriptions>

            <Table
              size="small"
              pagination={false}
              rowKey="itemId"
              dataSource={preview.summary.items}
              columns={[
                { title: '费用类别', dataIndex: 'categoryName' },
                { title: '用途', dataIndex: 'purpose' },
                { title: '金额', dataIndex: 'amount', render: (v) => `¥ ${v}` },
                {
                  title: '脱敏票号',
                  dataIndex: 'invoiceNumbersMasked',
                  render: (arr: string[]) => arr.join(', '),
                },
              ]}
            />

            <Checkbox
              checked={confirmChecked}
              onChange={(e) => setConfirmChecked(e.target.checked)}
            >
              我已核对以上人员、法人、发票、类别与金额信息，确认发起报销提交（修改草稿将自动使本确认令牌失效）。
            </Checkbox>
          </Space>
        )}
      </Modal>
    </Space>
  );
}
