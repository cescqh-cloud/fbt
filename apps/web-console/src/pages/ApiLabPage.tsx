import {
  BugOutlined,
  ExperimentOutlined,
  PlayCircleOutlined,
} from '@ant-design/icons';
import {
  Alert,
  Button,
  Card,
  Checkbox,
  Col,
  Divider,
  Input,
  List,
  Row,
  Select,
  Space,
  Switch,
  Tag,
  Typography,
  message,
} from 'antd';
import { useEffect, useState } from 'react';
import { api, type LabOperationMeta } from '../api';

const { Text } = Typography;

interface Props {
  isMock: boolean;
}

const DEFAULT_PAYLOADS: Record<string, Record<string, unknown>> = {
  capabilities: {},
  auth: { forceRefresh: false },
  getEmployee: {},
  listCategories: {},
  getFormSchema: { categoryId: 'MOCK_TRAVEL_MEAL' },
  uploadAttachment: { fileName: 'lab-demo.pdf' },
  createExpense: {
    categoryId: 'MOCK_CITY_TRANSPORT',
    amount: '58.00',
    purpose: '接口实验室测试市内打车',
  },
  createReimbursement: {
    purpose: '接口实验室测试报销单',
    totalAmount: '58.00',
    expenseIds: ['MOCK-EXP-LAB'],
  },
  submitReimbursement: {
    reimbursementId: 'MOCK-RMB-LAB',
  },
  queryOperation: {
    operationKey: '',
    externalObjectId: '',
  },
};

export function ApiLabPage({ isMock }: Props) {
  const [operations, setOperations] = useState<LabOperationMeta[]>([]);
  const [selectedOp, setSelectedOp] = useState<string>('capabilities');
  const [payloadText, setPayloadText] = useState<string>('{}');
  const [confirmWrite, setConfirmWrite] = useState(false);
  const [running, setRunning] = useState(false);
  const [lastOutput, setLastOutput] = useState<{
    operation: string;
    isMock: boolean;
    durationMs: number;
    success: boolean;
    result?: unknown;
    error?: Record<string, unknown>;
  } | null>(null);

  const [faultMode, setFaultMode] = useState('NONE');
  const [faultStep, setFaultStep] = useState('CREATE_EXPENSE');
  const [faultOnce, setFaultOnce] = useState(true);

  useEffect(() => {
    api.getLabOperations().then((res) => setOperations(res.operations)).catch(() => {});
    api.getMockFault().then((res) => {
      if (res.faultConfig) {
        setFaultMode(res.faultConfig.mode);
        setFaultStep(res.faultConfig.targetStep);
        setFaultOnce(res.faultConfig.once);
      }
    }).catch(() => {});
  }, []);

  const currentMeta = operations.find((o) => o.operation === selectedOp);

  const handleSelectOp = (op: string) => {
    setSelectedOp(op);
    setConfirmWrite(false);
    setPayloadText(JSON.stringify(DEFAULT_PAYLOADS[op] ?? {}, null, 2));
  };

  const handleRun = async () => {
    let parsedPayload: Record<string, unknown> = {};
    try {
      parsedPayload = payloadText.trim() ? JSON.parse(payloadText) : {};
    } catch {
      message.error('请求参数必须是合法 JSON');
      return;
    }

    setRunning(true);
    try {
      const res = await api.runLabOperation(selectedOp, {
        confirmWrite,
        payload: parsedPayload,
      });
      setLastOutput(res);
      if (res.success) {
        message.success(`调用完成（耗时 ${res.durationMs} ms）`);
      } else {
        message.warning(
          `接口返回错误：${String(res.error?.code ?? 'ERROR')} - ${String(res.error?.message ?? '')}`
        );
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '调用失败');
    } finally {
      setRunning(false);
    }
  };

  const handleSaveFault = async () => {
    try {
      await api.setMockFault({
        mode: faultMode,
        targetStep: faultStep,
        once: faultOnce,
      });
      message.success('Mock 故障注入配置已生效');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '设置失败');
    }
  };

  return (
    <Row gutter={16}>
      <Col xs={24} lg={9}>
        <Card
          title={
            <Space>
              <ExperimentOutlined />
              <span>白名单接口分步调试</span>
            </Space>
          }
        >
          <Alert
            type="info"
            showIcon
            style={{ marginBottom: 12 }}
            message="仅允许调用白名单定义的能力，禁止任意 URL 代理；所有写操作均须单独人工确认。"
          />
          <List
            size="small"
            bordered
            dataSource={operations}
            renderItem={(op) => (
              <List.Item
                style={{
                  cursor: 'pointer',
                  background: selectedOp === op.operation ? '#eff6ff' : undefined,
                }}
                onClick={() => handleSelectOp(op.operation)}
              >
                <List.Item.Meta
                  title={
                    <Space>
                      <Text strong={selectedOp === op.operation}>{op.label}</Text>
                      <Tag color={op.isWrite ? 'volcano' : 'blue'}>
                        {op.isWrite ? '写操作' : '只读'}
                      </Tag>
                    </Space>
                  }
                  description={<Text type="secondary" style={{ fontSize: 12 }}>{op.description}</Text>}
                />
              </List.Item>
            )}
          />

          {isMock && (
            <>
              <Divider>
                <Space>
                  <BugOutlined />
                  <span>Mock 故障注入器（演练 T11）</span>
                </Space>
              </Divider>
              <Space direction="vertical" style={{ width: '100%' }}>
                <Select
                  style={{ width: '100%' }}
                  value={faultMode}
                  onChange={setFaultMode}
                  options={[
                    { value: 'NONE', label: '无故障（正常模拟）' },
                    {
                      value: 'UNKNOWN_WRITE_AFTER_SUCCESS',
                      label: '外部写成功但网络超时（可自动核对恢复）',
                    },
                    {
                      value: 'UNKNOWN_WRITE_UNRECONCILABLE',
                      label: '外部写超时且无法核对（转人工核对）',
                    },
                    { value: 'DEFINITE_WRITE_FAILURE', label: '明确写入失败（允许安全重试）' },
                    { value: 'RATE_LIMITED', label: '触发 429 限流' },
                  ]}
                />
                <Select
                  style={{ width: '100%' }}
                  value={faultStep}
                  onChange={setFaultStep}
                  options={[
                    { value: 'UPLOAD_ATTACHMENT', label: '步骤：上传附件' },
                    { value: 'CREATE_EXPENSE', label: '步骤：创建费用' },
                    { value: 'CREATE_REIMBURSEMENT', label: '步骤：创建报销单' },
                    { value: 'SUBMIT_REIMBURSEMENT', label: '步骤：提交审批' },
                  ]}
                />
                <Space>
                  <Switch checked={faultOnce} onChange={setFaultOnce} />
                  <Text style={{ fontSize: 12 }}>仅触发一次（演练自动核对或重试后恢复）</Text>
                </Space>
                <Button block onClick={handleSaveFault}>
                  应用 Mock 故障配置
                </Button>
              </Space>
            </>
          )}
        </Card>
      </Col>

      <Col xs={24} lg={15}>
        <Card
          title={`当前调试：${currentMeta?.label ?? selectedOp}`}
          extra={
            <Tag color={isMock ? 'orange' : 'blue'}>
              {isMock ? 'MOCK 模拟适配器' : '真实环境适配器'}
            </Tag>
          }
        >
          <Text type="secondary">脱敏请求参数（JSON）：</Text>
          <Input.TextArea
            rows={7}
            style={{ marginTop: 6, fontFamily: 'monospace' }}
            value={payloadText}
            onChange={(e) => setPayloadText(e.target.value)}
          />

          {currentMeta?.isWrite && (
            <Alert
              type="warning"
              showIcon
              style={{ marginTop: 12 }}
              message="写操作安全确认"
              description={
                <Checkbox
                  checked={confirmWrite}
                  onChange={(e) => setConfirmWrite(e.target.checked)}
                >
                  我确认在当前环境执行写入操作 [{currentMeta.label}]，并已知晓其副作用。
                </Checkbox>
              }
            />
          )}

          <Button
            type="primary"
            icon={<PlayCircleOutlined />}
            style={{ marginTop: 12 }}
            loading={running}
            disabled={Boolean(currentMeta?.isWrite && !confirmWrite)}
            onClick={handleRun}
          >
            执行调试请求
          </Button>

          <Divider>脱敏响应输出</Divider>
          {lastOutput ? (
            <Space direction="vertical" style={{ width: '100%' }}>
              <Space>
                <Tag color={lastOutput.success ? 'green' : 'red'}>
                  {lastOutput.success ? 'SUCCESS' : 'FAILED'}
                </Tag>
                <Tag>耗时：{lastOutput.durationMs} ms</Tag>
                {lastOutput.isMock && <Tag color="orange">MOCK</Tag>}
              </Space>
              <pre className="json-pre">
                {JSON.stringify(
                  lastOutput.success ? lastOutput.result : lastOutput.error,
                  null,
                  2
                )}
              </pre>
            </Space>
          ) : (
            <Text type="secondary">点击上方按钮后，此处展示脱敏后的返回结果、耗时与错误码。</Text>
          )}
        </Card>
      </Col>
    </Row>
  );
}
