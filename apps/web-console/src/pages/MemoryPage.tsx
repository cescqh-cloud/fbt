import {
  BarChartOutlined,
  BookOutlined,
  CheckCircleOutlined,
  DeleteOutlined,
  PlusOutlined,
  SafetyCertificateOutlined,
  UserOutlined,
} from '@ant-design/icons';
import type {
  AdminQualityReport,
  AgentMemoryRecord,
  ClassificationFeedback,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Button,
  Card,
  Col,
  Form,
  Input,
  Modal,
  Popconfirm,
  Row,
  Space,
  Statistic,
  Table,
  Tabs,
  Tag,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { api } from '../api';

const { Text } = Typography;

interface MemoryPageProps {
  permissions?: string[];
}

export function MemoryPage({ permissions = [] }: MemoryPageProps) {
  const canWritePolicy = permissions.includes('memory:write_l4');
  const canReviewCase = permissions.includes('memory:review_l3');
  const canDeleteCase = permissions.includes('memory:delete_l3');
  const canReviewFeedback = permissions.includes('feedback:review');
  const canReadQuality = permissions.includes('admin:quality_read');
  const [policies, setPolicies] = useState<AgentMemoryRecord[]>([]);
  const [policySearch, setPolicySearch] = useState('');
  const [deptCases, setDeptCases] = useState<AgentMemoryRecord[]>([]);
  const [personal, setPersonal] = useState<AgentMemoryRecord[]>([]);
  const [feedback, setFeedback] = useState<ClassificationFeedback[]>([]);
  const [qualityReport, setQualityReport] = useState<AdminQualityReport | null>(null);

  const [policyModal, setPolicyModal] = useState(false);
  const [personalModal, setPersonalModal] = useState(false);
  const [caseModal, setCaseModal] = useState(false);
  const [policyForm] = Form.useForm();
  const [personalForm] = Form.useForm();
  const [caseForm] = Form.useForm();

  const loadAll = async () => {
    try {
      const [m, fb] = await Promise.all([api.getMemories(), api.getFeedback()]);
      setPolicies(m.policies);
      setDeptCases(m.deptCases);
      setPersonal(m.personal);
      setFeedback(fb.feedback);
      if (canReadQuality) {
        api
          .getAdminQuality()
          .then((q) => setQualityReport(q))
          .catch(() => setQualityReport(null));
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载记忆中心失败');
    }
  };

  useEffect(() => {
    loadAll();
  }, []);

  const handleSavePolicy = async () => {
    const v = await policyForm.validateFields();
    await api.saveGroupPolicy({
      title: v.title,
      summary: v.summary,
      policyVersion: v.policyVersion,
      tags: String(v.tags || '')
        .split(/[,，\s]+/)
        .filter(Boolean),
      rules: String(v.rulesText || '')
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean),
    });
    message.success('L4 集团版本化制度已保存并生效');
    setPolicyModal(false);
    policyForm.resetFields();
    loadAll();
  };

  const handleSavePersonal = async () => {
    const v = await personalForm.validateFields();
    await api.savePersonalMemory({
      title: v.title,
      summary: v.summary,
      tags: String(v.tags || '')
        .split(/[,，\s]+/)
        .filter(Boolean),
      content: { preferenceNote: v.summary },
    });
    message.success('已保存至本人 L2 常用偏好（仅本人可见）');
    setPersonalModal(false);
    personalForm.resetFields();
    loadAll();
  };

  const handleSubmitCase = async () => {
    const v = await caseForm.validateFields();
    await api.submitDeptCase({
      title: v.title,
      summary: v.summary,
      tags: String(v.tags || '')
        .split(/[,，\s]+/)
        .filter(Boolean),
      content: { guidance: v.summary },
    });
    message.success('已提交 L3 脱敏案例，待财务审核通过后生效');
    setCaseModal(false);
    caseForm.resetFields();
    loadAll();
  };

  const handlePromoteFeedback = async (fb: ClassificationFeedback) => {
    await api.submitDeptCase({
      title: `分类修正案例：${fb.selectedCategoryId}`,
      summary: `原推荐 ${fb.recommendedCategoryId || '未分类'} → 修正为 ${fb.selectedCategoryId}（理由：${fb.reason}）`,
      tags: [fb.selectedCategoryId],
      content: {
        recommendedCategoryId: fb.recommendedCategoryId,
        selectedCategoryId: fb.selectedCategoryId,
        reason: fb.reason,
      },
      policyVersion: fb.policyVersion,
    });
    message.success('已转为 L3 待审核部门脱敏案例，请由财务审核通过');
    loadAll();
  };

  const handleReviewCase = async (id: string, approved: boolean) => {
    await api.reviewDeptCase(id, approved);
    message.success(approved ? '财务审核通过：已纳入智能体可检索案例池' : '已取消审核生效状态');
    loadAll();
  };

  const handleClearPersonal = async () => {
    const res = await api.clearPersonalMemories();
    message.success(`已清理本人 ${res.clearedCount} 条 L2 个人偏好记忆`);
    loadAll();
  };

  const handleConfirmPersonalCandidate = async (
    id: string,
    action: 'confirm' | 'disable'
  ) => {
    await api.confirmPersonalCandidate(id, action);
    message.success(
      action === 'confirm'
        ? '已确认启用该个人偏好，仅用于您本人后续推荐参考'
        : '已停用该个人偏好，不会再参与推荐'
    );
    loadAll();
  };

  const handleReviewFeedback = async (
    id: string,
    outcomeStatus: 'FINANCE_CONFIRMED' | 'FINANCE_REJECTED'
  ) => {
    await api.reviewFeedback(id, { outcomeStatus });
    message.success(
      outcomeStatus === 'FINANCE_CONFIRMED'
        ? '已标注为财务审核正确'
        : '已标注为财务错误负样本（后续推荐将降低该误推类别权重）'
    );
    loadAll();
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Alert
        type="info"
        showIcon
        icon={<SafetyCertificateOutlined />}
        message="M2 四层结构化业务记忆与权限隔离"
        description="L1 当前任务由会话承载；L2 本人常用偏好严格按员工隔离且可一键清理；L3 部门脱敏案例必须经财务审核通过才可供检索；L4 集团版本化制度具有最高优先级，历史案例不可覆盖集团制度，智能体绝不可自动改写 L4 制度。"
      />

      <Card>
        <Tabs
          items={[
            {
              key: 'L4',
              label: (
                <Space>
                  <BookOutlined />
                  <span>L4 集团版本化制度 ({policies.length})</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      alignItems: 'center',
                      gap: 10,
                      flexWrap: 'wrap',
                    }}
                  >
                    <Input.Search
                      allowClear
                      style={{ flex: '1 1 220px', maxWidth: 360 }}
                      placeholder="按关键字搜索集团《凭证规范明细》（如：打车、会务、截图、替票、固定资产）"
                      value={policySearch}
                      onChange={(e) => setPolicySearch(e.target.value)}
                    />
                    {canWritePolicy && (
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => {
                          policyForm.setFieldsValue({ policyVersion: 'GROUP-VOUCHER-2026.1' });
                          setPolicyModal(true);
                        }}
                      >
                        新增集团制度条款
                      </Button>
                    )}
                  </div>
                  <Table
                    size="small"
                    rowKey="id"
                    scroll={{ x: 'max-content' }}
                    pagination={{ pageSize: 10 }}
                    dataSource={policies.filter((p) => {
                      const q = policySearch.trim().toLowerCase();
                      if (!q) return true;
                      return (
                        p.title.toLowerCase().includes(q) ||
                        p.summary.toLowerCase().includes(q) ||
                        p.tags.join(' ').toLowerCase().includes(q) ||
                        JSON.stringify(p.content).toLowerCase().includes(q)
                      );
                    })}
                    columns={[
                      {
                        title: '条款与名称',
                        width: 240,
                        render: (_, rec) => (
                          <div>
                            <Text strong>{rec.title}</Text>
                            {typeof rec.content?.section === 'string' && (
                              <div style={{ fontSize: 11, color: '#64748b' }}>
                                {rec.content.section}
                              </div>
                            )}
                          </div>
                        ),
                      },
                      { title: '版本', dataIndex: 'policyVersion', width: 155, render: (v) => <Tag color="blue">{v}</Tag> },
                      {
                        title: '规范细则与必附材料',
                        render: (_, rec) => {
                          const rules = Array.isArray(rec.content?.rules)
                            ? (rec.content.rules as string[])
                            : [rec.summary];
                          const atts = Array.isArray(rec.content?.requiredAttachments)
                            ? (rec.content.requiredAttachments as string[])
                            : [];
                          const legal =
                            typeof rec.content?.legalBasis === 'string'
                              ? rec.content.legalBasis
                              : null;
                          return (
                            <div>
                              {rules.map((r, i) => (
                                <div key={i} style={{ fontSize: 12 }}>
                                  {i + 1}. {r}
                                </div>
                              ))}
                              {atts.length > 0 && (
                                <div style={{ marginTop: 4 }}>
                                  {atts.map((a) => (
                                    <Tag key={a} color="geekblue" style={{ fontSize: 11 }}>
                                      📎 {a}
                                    </Tag>
                                  ))}
                                </div>
                              )}
                              {legal && (
                                <div style={{ fontSize: 11, color: '#64748b', marginTop: 2 }}>
                                  法规依据：{legal}
                                </div>
                              )}
                            </div>
                          );
                        },
                      },
                    ]}
                  />
                </Space>
              ),
            },
            {
              key: 'L3',
              label: (
                <Space>
                  <CheckCircleOutlined />
                  <span>L3 部门脱敏案例 ({deptCases.length})</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" style={{ width: '100%' }} size={16}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text type="secondary">
                      仅状态为「财务已审核」的案例会被报账智能体 `search_similar_cases` 检索参考。
                    </Text>
                    <Button
                      type="primary"
                      icon={<PlusOutlined />}
                      onClick={() => setCaseModal(true)}
                    >
                      新增脱敏案例（待审）
                    </Button>
                  </div>

                  <Table
                    size="small"
                    rowKey="id"
                    pagination={false}
                    dataSource={deptCases}
                    locale={{ emptyText: '暂无 L3 部门案例，可从下方员工分类修正反馈一键转入或手动新增' }}
                    columns={[
                      { title: '案例标题', dataIndex: 'title', width: 200 },
                      { title: '脱敏摘要', dataIndex: 'summary' },
                      {
                        title: '审核状态',
                        width: 145,
                        render: (_: unknown, rec: AgentMemoryRecord) => {
                          if (rec.status === 'NEEDS_REVERIFY') {
                            return <Tag color="orange">制度变更待复核</Tag>;
                          }
                          return rec.approved && (rec.status ?? 'ACTIVE') === 'ACTIVE' ? (
                            <Tag color="green">财务已审核</Tag>
                          ) : (
                            <Tag color="gold">待财务审核</Tag>
                          );
                        },
                      },
                      ...(canReviewCase || canDeleteCase
                        ? [
                            {
                              title: '财务操作',
                              width: 180,
                              render: (_: unknown, rec: AgentMemoryRecord) => (
                                <Space>
                                  {canReviewCase && (
                                    <Button
                                      size="small"
                                      type={rec.approved ? 'default' : 'primary'}
                                      onClick={() => handleReviewCase(rec.id, !rec.approved)}
                                    >
                                      {rec.approved ? '撤销生效' : '审核通过'}
                                    </Button>
                                  )}
                                  {canDeleteCase && (
                                    <Popconfirm
                                      title="删除该案例？"
                                      onConfirm={async () => {
                                        await api.deleteMemory(rec.id);
                                        loadAll();
                                      }}
                                    >
                                      <Button danger size="small" icon={<DeleteOutlined />} />
                                    </Popconfirm>
                                  )}
                                </Space>
                              ),
                            },
                          ]
                        : []),
                    ]}
                  />

                  <Card size="small" title="来自员工的分类修正反馈（可一键转入 L3 待审案例）">
                    <Table
                      size="small"
                      rowKey="id"
                      pagination={{ pageSize: 5 }}
                      dataSource={feedback}
                      locale={{ emptyText: '暂无员工分类修正反馈' }}
                      columns={[
                        { title: '时间', dataIndex: 'createdAt', width: 175 },
                        { title: '原推荐', dataIndex: 'recommendedCategoryId', width: 140 },
                        { title: '实际选择', dataIndex: 'selectedCategoryId', width: 140, render: (v) => <Tag color="green">{v}</Tag> },
                        {
                          title: '审核标注',
                          dataIndex: 'outcomeStatus',
                          width: 130,
                          render: (st?: string) => {
                            if (st === 'FINANCE_CONFIRMED') return <Tag color="green">财务标注正确</Tag>;
                            if (st === 'FINANCE_REJECTED') return <Tag color="red">财务负样本</Tag>;
                            if (st === 'EMPLOYEE_ADOPTED') return <Tag color="blue">员工已确认</Tag>;
                            return <Tag>未知</Tag>;
                          },
                        },
                        { title: '场景/理由', dataIndex: 'reason' },
                        {
                          title: '操作',
                          width: canReviewFeedback ? 280 : 140,
                          render: (_, fb) => (
                            <Space size={4} wrap>
                              {canReviewFeedback && (
                                <>
                                  <Button
                                    size="small"
                                    type="primary"
                                    ghost
                                    onClick={() => handleReviewFeedback(fb.id, 'FINANCE_CONFIRMED')}
                                  >
                                    标正确
                                  </Button>
                                  <Button
                                    size="small"
                                    danger
                                    ghost
                                    onClick={() => handleReviewFeedback(fb.id, 'FINANCE_REJECTED')}
                                  >
                                    标负样本
                                  </Button>
                                </>
                              )}
                              <Button size="small" onClick={() => handlePromoteFeedback(fb)}>
                                转 L3 待审
                              </Button>
                            </Space>
                          ),
                        },
                      ]}
                    />
                  </Card>
                </Space>
              ),
            },
            {
              key: 'L2',
              label: (
                <Space>
                  <UserOutlined />
                  <span>L2 本人常用偏好 ({personal.length})</span>
                </Space>
              ),
              children: (
                <Space direction="vertical" style={{ width: '100%' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                    <Text type="secondary">
                      仅对当前登录员工本人可见，其他员工与跨租户绝不可访问。
                    </Text>
                    <Space>
                      <Button
                        type="primary"
                        icon={<PlusOutlined />}
                        onClick={() => setPersonalModal(true)}
                      >
                        添加我的常用偏好
                      </Button>
                      <Popconfirm
                        title="确认一键清空我的全部 L2 个人偏好记忆？"
                        onConfirm={handleClearPersonal}
                      >
                        <Button danger icon={<DeleteOutlined />}>
                          一键清理个人记忆
                        </Button>
                      </Popconfirm>
                    </Space>
                  </div>
                  <Table
                    size="small"
                    rowKey="id"
                    pagination={false}
                    dataSource={personal}
                    locale={{ emptyText: '暂无个人偏好（例如：常驻城市、常用差旅/打车场景说明）' }}
                    columns={[
                      { title: '偏好主题', dataIndex: 'title', width: 200 },
                      {
                        title: '状态',
                        width: 130,
                        render: (_, rec) => {
                          if (rec.status === 'CANDIDATE') {
                            return <Tag color="gold">待本人确认</Tag>;
                          }
                          if (rec.status === 'DISABLED') {
                            return <Tag color="default">已停用</Tag>;
                          }
                          return <Tag color="green">已启用</Tag>;
                        },
                      },
                      { title: '说明', dataIndex: 'summary' },
                      {
                        title: '证据/关键字',
                        render: (_, rec) => (
                          <Space size={4} wrap>
                            {typeof rec.evidenceCount === 'number' && rec.evidenceCount > 0 && (
                              <Tag color="blue">证据 {rec.evidenceCount} 次</Tag>
                            )}
                            {rec.tags.map((t) => (
                              <Tag key={t}>{t}</Tag>
                            ))}
                          </Space>
                        ),
                      },
                      {
                        title: '操作',
                        width: 170,
                        render: (_, rec) => {
                          const isActive = (rec.status ?? 'ACTIVE') === 'ACTIVE' && rec.approved;
                          return (
                            <Space size={4}>
                              {!isActive ? (
                                <Button
                                  size="small"
                                  type="primary"
                                  onClick={() => handleConfirmPersonalCandidate(rec.id, 'confirm')}
                                >
                                  确认启用
                                </Button>
                              ) : (
                                <Button
                                  size="small"
                                  onClick={() => handleConfirmPersonalCandidate(rec.id, 'disable')}
                                >
                                  停用
                                </Button>
                              )}
                              <Button
                                danger
                                size="small"
                                icon={<DeleteOutlined />}
                                onClick={async () => {
                                  await api.deleteMemory(rec.id);
                                  loadAll();
                                }}
                              />
                            </Space>
                          );
                        },
                      },
                    ]}
                  />
                </Space>
              ),
            },
            ...(canReadQuality
              ? [
                  {
                    key: 'QUALITY',
                    label: (
                      <Space>
                        <BarChartOutlined />
                        <span>质量与模型治理</span>
                      </Space>
                    ),
                    children: qualityReport ? (
                      <Space direction="vertical" style={{ width: '100%' }} size={16}>
                        <Alert
                          type="info"
                          showIcon
                          message="指标口径声明"
                          description={`${qualityReport.feedbackSummary.financeAccuracyNote}；${qualityReport.modelGovernance.costNote}。`}
                        />
                        <Row gutter={[12, 12]}>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="员工推荐采纳率（非财务正确率）"
                                value={
                                  qualityReport.feedbackSummary.adoptionRate !== null
                                    ? `${(qualityReport.feedbackSummary.adoptionRate * 100).toFixed(1)}%`
                                    : 'N/A'
                                }
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="财务标注正确率"
                                value={
                                  qualityReport.feedbackSummary.financeAccuracyRate !== null
                                    ? `${(qualityReport.feedbackSummary.financeAccuracyRate * 100).toFixed(1)}%`
                                    : 'N/A'
                                }
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="L3 待审 / 待复核案例"
                                value={`${qualityReport.memoryGovernance.pendingDeptCases} / ${qualityReport.memoryGovernance.needsReverifyDeptCases}`}
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="L2 已启用 / 待确认偏好"
                                value={`${qualityReport.memoryGovernance.activePersonalPreferences} / ${qualityReport.memoryGovernance.candidatePersonalPreferences}`}
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="模型调用总次数（成功 / 降级 / 超限）"
                                value={`${qualityReport.modelGovernance.totalCalls} (${qualityReport.modelGovernance.successCalls}/${qualityReport.modelGovernance.fallbackCalls}/${qualityReport.modelGovernance.budgetExceededCalls})`}
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="累计输入 / 输出 Token"
                                value={`${qualityReport.modelGovernance.totalInputTokens} / ${qualityReport.modelGovernance.totalOutputTokens}`}
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="平均模型延迟"
                                value={`${qualityReport.modelGovernance.avgLatencyMs} ms`}
                              />
                            </Card>
                          </Col>
                          <Col xs={12} md={6}>
                            <Card size="small">
                              <Statistic
                                title="估算成本（配置单价）"
                                value={
                                  qualityReport.modelGovernance.estimatedCostCny !== null
                                    ? `¥${qualityReport.modelGovernance.estimatedCostCny.toFixed(4)}`
                                    : 'unknown'
                                }
                              />
                            </Card>
                          </Col>
                        </Row>
                      </Space>
                    ) : (
                      <Text type="secondary">正在加载质量与模型治理聚合数据…</Text>
                    ),
                  },
                ]
              : []),
          ]}
        />
      </Card>

      <Modal
        open={policyModal}
        title="新增 L4 集团版本化报销制度"
        okText="保存生效"
        cancelText="取消"
        onOk={handleSavePolicy}
        onCancel={() => setPolicyModal(false)}
      >
        <Form form={policyForm} layout="vertical">
          <Form.Item name="title" label="制度标题" rules={[{ required: true }]}>
            <Input placeholder="例如：高管及普通员工住宿标准说明" />
          </Form.Item>
          <Form.Item name="policyVersion" label="制度版本号" rules={[{ required: true }]}>
            <Input placeholder="例如：GROUP-POLICY-2026.2" />
          </Form.Item>
          <Form.Item name="summary" label="制度简介" rules={[{ required: true }]}>
            <Input />
          </Form.Item>
          <Form.Item name="tags" label="检索关键词（逗号分隔）">
            <Input placeholder="住宿, 酒店, 标准, 一线城市" />
          </Form.Item>
          <Form.Item name="rulesText" label="制度条款明细（每行一条）" rules={[{ required: true }]}>
            <Input.TextArea rows={4} placeholder="每行输入一条正式财务规定" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={caseModal}
        title="新增 L3 部门脱敏案例（需财务审核）"
        okText="提交待审"
        cancelText="取消"
        onOk={handleSubmitCase}
        onCancel={() => setCaseModal(false)}
      >
        <Form form={caseForm} layout="vertical">
          <Form.Item name="title" label="案例名称" rules={[{ required: true }]}>
            <Input placeholder="例如：外派客户现场打车费用归类" />
          </Form.Item>
          <Form.Item name="summary" label="脱敏说明（勿含真实姓名/票号/税号）" rules={[{ required: true }]}>
            <Input.TextArea rows={3} />
          </Form.Item>
          <Form.Item name="tags" label="标签（逗号分隔）">
            <Input placeholder="打车, 客户现场, 市内交通" />
          </Form.Item>
        </Form>
      </Modal>

      <Modal
        open={personalModal}
        title="添加本人 L2 报销偏好"
        okText="保存"
        cancelText="取消"
        onOk={handleSavePersonal}
        onCancel={() => setPersonalModal(false)}
      >
        <Form form={personalForm} layout="vertical">
          <Form.Item name="title" label="常用场景名称" rules={[{ required: true }]}>
            <Input placeholder="例如：常赴深圳驻场出差" />
          </Form.Item>
          <Form.Item name="summary" label="偏好说明" rules={[{ required: true }]}>
            <Input.TextArea rows={3} placeholder="例如：深圳出差网约车通常归市内交通费，常规事由为客户现场支持" />
          </Form.Item>
          <Form.Item name="tags" label="关键词（逗号分隔）">
            <Input placeholder="深圳, 出差, 打车" />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
