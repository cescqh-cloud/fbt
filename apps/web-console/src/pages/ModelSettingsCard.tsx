import { ApiOutlined, SaveOutlined, UnorderedListOutlined } from '@ant-design/icons';
import { Alert, AutoComplete, Button, Card, Checkbox, Col, Form, Input, Row, Space, Switch, Tag, Typography, message } from 'antd';
import { useEffect, useState } from 'react';
import { api, type ModelSettingsInput, type ModelSettingsSummary, type SettingsResponse } from '../api';

interface Props {
  settings: ModelSettingsSummary;
  onSettingsChange: (settings: SettingsResponse) => void;
}

export function ModelSettingsCard({ settings, onSettingsChange }: Props) {
  const [form] = Form.useForm<ModelSettingsInput>();
  const [operation, setOperation] = useState<'models' | 'test' | 'save' | null>(null);
  const [models, setModels] = useState<string[]>([]);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
  const enabled = Form.useWatch('enabled', form);
  const clearApiKey = Form.useWatch('clearApiKey', form);

  useEffect(() => {
    form.setFieldsValue({ enabled: settings.enabled, baseUrl: settings.baseUrl, model: settings.model, apiKey: '', clearApiKey: false });
    setTestResult(null);
    setModels([]);
  }, [form, settings.updatedAt, settings.baseUrl, settings.model, settings.enabled, settings.apiKeyConfigured]);

  const perform = async (action: 'models' | 'test' | 'save') => {
    try {
      const fields = action === 'models' ? ['baseUrl', 'apiKey'] : undefined;
      await form.validateFields(fields);
      const input = form.getFieldsValue(true);
      setOperation(action);
      if (action === 'models') {
        const result = await api.listModels(input);
        setModels(result.models);
        message.success(`已读取 ${result.models.length} 个模型，可从模型名称中选择或手动输入`);
      } else if (action === 'test') {
        const result = await api.testModelSettings(input);
        setTestResult(result);
      } else {
        await api.saveModelSettings(input);
        form.setFieldValue('apiKey', '');
        try {
          onSettingsChange(await api.getSettings());
          message.success('模型配置已保存并生效，无需重启服务');
        } catch {
          message.warning('模型配置已保存，请刷新页面查看最新状态');
        }
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'errorFields' in error) return;
      message.error(error instanceof Error ? error.message : '模型设置操作失败');
    } finally {
      setOperation(null);
    }
  };

  return (
    <Card title="模型接口 · OpenAI 兼容协议" extra={<Tag color={settings.ready ? 'green' : 'default'}>{settings.ready ? '当前配置已就绪' : '未启用或待配置'}</Tag>}>
      <Space direction="vertical" size={16} style={{ width: '100%' }}>
        {settings.loadError && <Alert type="error" showIcon message="保存的模型配置读取失败，AI 已暂停使用；请重新填写并保存。" />}
        <Typography.Text type="secondary">
          当前配置：{settings.model || '未选择模型'} · {settings.baseUrl || '未填写接口地址'}
          {' '}（{settings.source === 'settings' ? '设置页保存' : '服务器原有配置'}）
        </Typography.Text>
        <Form form={form} layout="vertical" disabled={operation !== null} onValuesChange={() => setTestResult(null)}>
          <Form.Item name="enabled" label="启用 AI 模型" valuePropName="checked">
            <Switch checkedChildren="已启用" unCheckedChildren="已停用" />
          </Form.Item>
          <Form.Item name="baseUrl" label="接口地址 Base URL" rules={[{ required: enabled, message: '请输入接口地址' }]} extra="例如 https://api.openai.com/v1。127.0.0.1 / localhost 指运行本系统的服务器。">
            <Input placeholder="https://你的模型服务地址/v1" autoComplete="off" spellCheck={false} />
          </Form.Item>
          <Row gutter={16}>
            <Col xs={24} lg={12}>
              <Form.Item name="apiKey" label={<Space>API Key <Tag color={settings.apiKeyConfigured ? 'green' : 'default'}>{settings.apiKeyConfigured ? '已有密钥，留空保留' : '未保存密钥'}</Tag></Space>} extra="密钥保存后不回显；更换接口地址时请填写新 Key，或明确清空原密钥。">
                <Input.Password placeholder={settings.apiKeyConfigured ? '留空保留当前密钥' : '输入接口服务提供的 API Key'} disabled={Boolean(clearApiKey) || operation !== null} autoComplete="new-password" visibilityToggle={false} />
              </Form.Item>
              <Form.Item name="clearApiKey" valuePropName="checked">
                <Checkbox onChange={(event) => { if (event.target.checked) form.setFieldValue('apiKey', ''); }}>清空已保存的 API Key（本机免密接口可用）</Checkbox>
              </Form.Item>
            </Col>
            <Col xs={24} lg={12}>
              <Form.Item name="model" label="模型名称 / Model ID" rules={[{ required: enabled, message: '请输入模型名称或读取模型列表后选择' }]} extra="填写服务商提供的完整模型 ID。报账智能体建议选择支持工具调用的模型。">
                <AutoComplete options={models.map((value) => ({ value }))} filterOption={(input, option) => String(option?.value ?? '').toLowerCase().includes(input.toLowerCase())}>
                  <Input placeholder="手动输入，或读取模型列表后选择" autoComplete="off" />
                </AutoComplete>
              </Form.Item>
            </Col>
          </Row>
          <Space wrap>
            <Button icon={<UnorderedListOutlined />} loading={operation === 'models'} disabled={operation !== null && operation !== 'models'} onClick={() => perform('models')}>读取模型列表</Button>
            <Button icon={<ApiOutlined />} loading={operation === 'test'} disabled={!enabled || (operation !== null && operation !== 'test')} onClick={() => perform('test')}>测试当前填写的配置</Button>
            <Button type="primary" icon={<SaveOutlined />} loading={operation === 'save'} disabled={operation !== null && operation !== 'save'} onClick={() => perform('save')}>保存并立即生效</Button>
          </Space>
        </Form>
        {testResult && <Alert type={testResult.ok ? 'success' : 'error'} showIcon message={testResult.message} />}
        <Typography.Text type="secondary">读取列表和测试连接都不会保存或切换配置；测试只发送简短提示，不发送报销票据或历史对话。保存后下一次识别、分析和对话使用新配置。</Typography.Text>
        {window.location.protocol === 'http:' && <Alert type="warning" showIcon message="当前页面使用 HTTP，建议在内网或 HTTPS 页面配置 API Key。" />}
      </Space>
    </Card>
  );
}
