import { SafetyOutlined } from '@ant-design/icons';
import {
  Alert,
  Card,
  Descriptions,
  Space,
  Table,
  Tag,
  Typography,
} from 'antd';
import type { SettingsResponse } from '../api';
import { ModelSettingsCard } from './ModelSettingsCard';

const { Text, Link } = Typography;

interface Props {
  settings: SettingsResponse | null;
  onSettingsChange: (settings: SettingsResponse) => void;
}

export function SettingsPage({ settings, onSettingsChange }: Props) {
  if (!settings) {
    return <Card loading />;
  }

  const capRows = Object.values(settings.capabilities.capabilities);

  return (
    <Space direction="vertical" style={{ width: '100%' }} size={16}>
      <Alert
        type="info"
        showIcon
        icon={<SafetyOutlined />}
        message="密钥保存后仅保留在服务器，读取设置不会返回密钥。"
        description="可在下方配置通用 OpenAI 兼容模型，保存后立即生效。运行模式、发票识别和分贝通参数仍由服务器配置管理。"
      />

      <ModelSettingsCard settings={settings.modelSettings} onSettingsChange={onSettingsChange} />

      <Card title="运行模式与安全配置状态">
        <Descriptions bordered size="small" column={2}>
          <Descriptions.Item label="当前模式">
            <Tag color={settings.isMock ? 'orange' : settings.environment === 'sandbox' ? 'blue' : 'red'}>
              {settings.environment.toUpperCase()}
            </Tag>
          </Descriptions.Item>
          <Descriptions.Item label="服务监听地址">
            <Text code>
              {settings.host}:{settings.port}
            </Text>
          </Descriptions.Item>
          <Descriptions.Item label="分贝通接口配置状态">
            {settings.fenbeitongConfigured ? (
              <Tag color="green">已配置 BaseURL 与凭证（服务端）</Tag>
            ) : (
              <Tag color="default">未配置（当前走 Mock 或拒调真实接口）</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="生产写保护">
            {settings.enableProductionWrites ? (
              <Tag color="red">已开启生产写入（高风险）</Tag>
            ) : (
              <Tag color="green">已启用保护（禁止生产写入）</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="报销审批流授权确认">
            {settings.fenbeitongApprovalFlowAuthorized ? (
              <Tag color="green">已确认授权（可走分贝通审批流）</Tag>
            ) : (
              <Tag color="warning">未确认授权（默认拦截真实创建报销单）</Tag>
            )}
          </Descriptions.Item>
          <Descriptions.Item label="附件限制">
            单文件 ≤ {settings.limits.maxFileMb} MB · 单任务 ≤ {settings.limits.maxFilesPerTask} 份 · PDF ≤ {settings.limits.maxPdfPages} 页
          </Descriptions.Item>
        </Descriptions>
      </Card>

      <Card title="发票识别（OCR）与报账智能体状态">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="发票识别适配器">
            <Space wrap>
              <Tag color="blue">{settings.providers.ocr.provider}</Tag>
              <Text>{settings.providers.ocr.note}</Text>
            </Space>
          </Descriptions.Item>
          <Descriptions.Item label="分类模型适配器">
            <Space wrap>
              <Tag color="purple">{settings.providers.llm.provider}</Tag>
              <Text>{settings.providers.llm.note}</Text>
            </Space>
          </Descriptions.Item>
          {settings.providers.aiAnalyzer && (
            <Descriptions.Item label="AI 发票+对话综合分析引擎">
              <Space wrap>
                <Tag color={settings.providers.aiAnalyzer.ready ? 'green' : 'default'}>
                  {settings.providers.aiAnalyzer.ready
                    ? `已就绪 (${settings.providers.aiAnalyzer.model})`
                    : '未配置模型（规则兜底）'}
                </Tag>
                <Text>{settings.providers.aiAnalyzer.note}</Text>
              </Space>
            </Descriptions.Item>
          )}
          {settings.agentRuntime && (
            <>
              <Descriptions.Item label="M2 白名单安全工具（禁止外部财务直写）">
                <Space wrap size={[4, 4]}>
                  {settings.agentRuntime.registeredTools.map((t) => (
                    <Tag key={t} color="geekblue">
                      {t}
                    </Tag>
                  ))}
                </Space>
              </Descriptions.Item>
              <Descriptions.Item label="M2 领域 Skills">
                <Space wrap size={[4, 4]}>
                  {settings.agentRuntime.skills.map((s) => (
                    <Tag key={s.id} color="cyan">
                      {s.title} ({s.id})
                    </Tag>
                  ))}
                </Space>
              </Descriptions.Item>
            </>
          )}
        </Descriptions>
      </Card>

      <Card title="分贝通适配器能力矩阵与核验状态（CapabilityReport）">
        {settings.capabilities.warnings.map((w, idx) => (
          <Alert
            key={idx}
            type="warning"
            showIcon
            style={{ marginBottom: 10 }}
            message={w}
          />
        ))}
        <Table
          size="small"
          rowKey="operation"
          pagination={false}
          dataSource={capRows}
          columns={[
            { title: '能力标识', dataIndex: 'operation', width: 170, render: (v) => <Text code>{v}</Text> },
            {
              title: '验证状态',
              dataIndex: 'status',
              width: 130,
              render: (s: string) => (
                <Tag
                  color={
                    s === 'VERIFIED'
                      ? 'green'
                      : s === 'MOCK_ONLY'
                        ? 'orange'
                        : s === 'UNVERIFIED'
                          ? 'gold'
                          : 'red'
                  }
                >
                  {s}
                </Tag>
              ),
            },
            {
              title: '写副作用',
              dataIndex: 'hasWriteSideEffect',
              width: 90,
              render: (v: boolean) => (v ? <Tag color="volcano">写操作</Tag> : <Tag>只读</Tag>),
            },
            { title: '说明', dataIndex: 'description' },
            {
              title: '官方文档',
              dataIndex: 'docReference',
              width: 110,
              render: (url?: string) =>
                url ? (
                  <Link href={url} target="_blank">
                    查看手册
                  </Link>
                ) : (
                  '-'
                ),
            },
          ]}
        />
      </Card>
    </Space>
  );
}
