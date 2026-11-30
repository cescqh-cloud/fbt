import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type {
  ClassificationFeedback,
  ClassificationRule,
  ExpenseCategory,
} from '@ai-reimbursement/shared';
import {
  Button,
  Card,
  Checkbox,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Select,
  Space,
  Table,
  Tag,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { api } from '../api';

const { Text } = Typography;

interface Props {
  categories: ExpenseCategory[];
  isMock: boolean;
}

export function RulesPage({ categories, isMock }: Props) {
  const [rules, setRules] = useState<ClassificationRule[]>([]);
  const [feedback, setFeedback] = useState<ClassificationFeedback[]>([]);
  const [modalOpen, setModalOpen] = useState(false);
  const [form] = Form.useForm();

  const loadData = async () => {
    try {
      const [r, f] = await Promise.all([api.getRules(), api.getFeedback()]);
      setRules(r.rules);
      setFeedback(f.feedback);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载分类规则失败');
    }
  };

  useEffect(() => {
    loadData();
  }, []);

  const catName = (id: string | null) =>
    (id ? categories.find((c) => c.id === id)?.name : null) ?? id ?? '-';

  const handleSaveRule = async () => {
    try {
      const values = await form.validateFields();
      await api.saveRule({
        categoryId: values.categoryId,
        keywords: String(values.keywordsText || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        goodsPatterns: String(values.goodsText || '')
          .split(/[,，\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        priority: values.priority ?? 50,
        requiresPurposeDisambiguation: Boolean(values.requiresPurposeDisambiguation),
        disambiguationQuestion: values.disambiguationQuestion || null,
        enabled: true,
      });
      message.success('分类规则已保存');
      setModalOpen(false);
      form.resetFields();
      loadData();
    } catch (err) {
      if (err instanceof Error) message.error(err.message);
    }
  };

  const handleDelete = async (ruleId: string) => {
    try {
      await api.deleteRule(ruleId);
      message.success('规则已删除');
      loadData();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Card
        title={
          <Space>
            <span>当前环境合法费用类别与生效范围</span>
            {isMock && <Tag color="orange">MOCK</Tag>}
          </Space>
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={categories}
          columns={[
            { title: '类别 ID', dataIndex: 'id', render: (v) => <Text code>{v}</Text> },
            { title: '类别名称', dataIndex: 'name' },
            { title: '说明', dataIndex: 'description' },
            {
              title: '生效法人范围',
              dataIndex: 'legalEntityIds',
              render: (arr: string[]) =>
                arr.length ? arr.map((le) => <Tag key={le}>{le}</Tag>) : <Tag>全部</Tag>,
            },
            { title: '版本', dataIndex: 'version' },
          ]}
        />
      </Card>

      <Card
        title="确定性分类关键字规则配置"
        extra={
          <Button
            type="primary"
            icon={<PlusOutlined />}
            onClick={() => {
              form.setFieldsValue({ priority: 50, requiresPurposeDisambiguation: false });
              setModalOpen(true);
            }}
          >
            新增规则
          </Button>
        }
      >
        <Table
          size="small"
          rowKey="id"
          pagination={false}
          dataSource={rules}
          columns={[
            { title: '优先级', dataIndex: 'priority', width: 80 },
            { title: '目标费用类别', dataIndex: 'categoryId', render: (v) => catName(v) },
            {
              title: '事由关键字',
              dataIndex: 'keywords',
              render: (arr: string[]) => arr.map((k) => <Tag color="blue" key={k}>{k}</Tag>),
            },
            {
              title: '票面商品特征',
              dataIndex: 'goodsPatterns',
              render: (arr: string[]) => arr.map((k) => <Tag color="cyan" key={k}>{k}</Tag>),
            },
            {
              title: '事由歧义澄清',
              dataIndex: 'requiresPurposeDisambiguation',
              render: (v: boolean) => (v ? <Tag color="gold">需澄清</Tag> : <Tag>否</Tag>),
            },
            {
              title: '操作',
              width: 90,
              render: (_, rec) => (
                <Popconfirm title="确认删除此规则？" onConfirm={() => handleDelete(rec.id)}>
                  <Button danger size="small" icon={<DeleteOutlined />} />
                </Popconfirm>
              ),
            },
          ]}
        />
      </Card>

      <Card title="员工分类修正反馈记录（为 M2 记忆与规则迭代积累脱敏数据）">
        <Table
          size="small"
          rowKey="id"
          pagination={{ pageSize: 8 }}
          dataSource={feedback}
          locale={{ emptyText: '暂无分类修正反馈（当员工在草稿中修改推荐类别时自动记录）' }}
          columns={[
            { title: '时间', dataIndex: 'createdAt', width: 190 },
            { title: '任务 ID', dataIndex: 'taskId', width: 150 },
            { title: '原推荐类别', dataIndex: 'recommendedCategoryId', render: (v) => catName(v) },
            { title: '人工修正类别', dataIndex: 'selectedCategoryId', render: (v) => <Tag color="green">{catName(v)}</Tag> },
            { title: '修正理由', dataIndex: 'reason' },
            { title: '适用制度版本', dataIndex: 'policyVersion' },
          ]}
        />
      </Card>

      <Modal
        open={modalOpen}
        title="新增费用分类关键字规则"
        okText="保存"
        cancelText="取消"
        onOk={handleSaveRule}
        onCancel={() => setModalOpen(false)}
      >
        <Form form={form} layout="vertical">
          <Form.Item name="categoryId" label="目标费用类别" rules={[{ required: true }]}>
            <Select
              options={categories.map((c) => ({
                value: c.id,
                label: `${c.name} (${c.id})`,
              }))}
            />
          </Form.Item>
          <Form.Item name="keywordsText" label="用户事由关键字（逗号分隔）">
            <Input placeholder="例如：出差, 差旅, 驻场" />
          </Form.Item>
          <Form.Item name="goodsText" label="票面商品特征（逗号分隔）">
            <Input placeholder="例如：餐饮, 住宿, 客运" />
          </Form.Item>
          <Form.Item name="priority" label="优先级（数字越小越优先）">
            <InputNumber min={1} max={1000} style={{ width: '100%' }} />
          </Form.Item>
          <Form.Item name="requiresPurposeDisambiguation" valuePropName="checked">
            <Checkbox>事由模糊时要求用户补充澄清而非直接定类</Checkbox>
          </Form.Item>
          <Form.Item name="disambiguationQuestion" label="澄清追问文案（可选）">
            <Input placeholder="请说明这笔费用的具体业务场景？" />
          </Form.Item>
        </Form>
      </Modal>
    </Space>
  );
}
