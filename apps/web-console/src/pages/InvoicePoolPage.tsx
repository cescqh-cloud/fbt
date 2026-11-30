import { useCallback, useEffect, useRef, useState } from 'react';
import { CloudDownloadOutlined, InboxOutlined, MailOutlined, PlusOutlined, ReloadOutlined } from '@ant-design/icons';
import { Alert, Button, Card, Checkbox, Collapse, Descriptions, Empty, Form, Grid, Input, Modal, Popconfirm, Select, Space, Table, Tag, Typography, Upload, message } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  MAILBOX_PROVIDERS,
  TASK_STATUS_LABELS,
  detectMailboxProviderByEmail,
  getMailboxProviderSpec,
  sumMoney,
  type MailboxProviderId,
  type MailboxStatusResponse,
  type PoolInvoiceData,
  type PoolInvoiceView,
} from '@ai-reimbursement/shared';
import { api, type TaskDetail } from '../api';

const { Text, Title } = Typography;
const statusText: Record<PoolInvoiceView['status'], string> = {
  RECOGNIZING: '识别中',
  READY: '已识别',
  NEEDS_REVIEW: '待核对',
  FAILED: '识别失败',
  UNSUPPORTED: '格式暂不支持',
};
const selectable = (p: PoolInvoiceView) =>
  !p.linkedTaskId && !p.usedTaskId && !p.duplicateOfId && !!p.invoice && ['READY', 'NEEDS_REVIEW'].includes(p.status);
const dateText = (value: string | null) =>
  value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '尚未同步';
const editFields: Array<[keyof PoolInvoiceData, string]> = [
  ['invoiceNumber', '发票号码'],
  ['invoiceCode', '发票代码'],
  ['invoiceDate', '开票日期（YYYY-MM-DD）'],
  ['goodsName', '开票项目'],
  ['sellerName', '销售方'],
  ['sellerTaxNumber', '销售方税号'],
  ['buyerName', '购买方'],
  ['buyerTaxNumber', '购买方税号'],
  ['amount', '不含税金额'],
  ['taxAmount', '税额'],
  ['totalAmount', '价税合计'],
];

function sourceTagLabel(p: PoolInvoiceView): string {
  if (p.source === 'upload') return '手动上传';
  if (p.source === 'qq_mail') return 'QQ 邮箱';
  return '邮箱同步';
}

export function InvoicePoolPage({ onOpenTask }: { onOpenTask: (detail: TaskDetail) => void }) {
  const screens = Grid.useBreakpoint();
  const isMobile =
    screens.md === undefined
      ? typeof window !== 'undefined' && window.innerWidth < 768
      : !screens.md;
  const [invoices, setInvoices] = useState<PoolInvoiceView[]>([]);
  const [mailbox, setMailbox] = useState<MailboxStatusResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [selected, setSelected] = useState<React.Key[]>([]);
  const [filter, setFilter] = useState('all');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<PoolInvoiceView | null>(null);
  const [bindOpen, setBindOpen] = useState(false);
  const [selectedProvider, setSelectedProvider] = useState<MailboxProviderId>('qq');
  const [mailTested, setMailTested] = useState(false);
  const [draftOpen, setDraftOpen] = useState(false);
  const [purpose, setPurpose] = useState('');
  const [editForm] = Form.useForm();
  const [mailForm] = Form.useForm();
  const alive = useRef(true);

  const refresh = useCallback(async () => {
    const [pool, mail] = await Promise.all([api.getInvoicePool(), api.getMailbox()]);
    if (!alive.current) return;
    setInvoices(pool.invoices);
    setMailbox(mail);
    setError(null);
    setSelected((ids) => ids.filter((id) => pool.invoices.some((p) => p.id === id && selectable(p))));
  }, []);

  useEffect(() => {
    alive.current = true;
    void refresh()
      .catch((e) => alive.current && setError(e.message))
      .finally(() => alive.current && setLoading(false));
    return () => {
      alive.current = false;
    };
  }, [refresh]);

  useEffect(() => {
    if (!mailbox?.syncing && !invoices.some((p) => p.status === 'RECOGNIZING')) return;
    const timer = setInterval(() => void refresh().catch(() => {}), 2500);
    return () => clearInterval(timer);
  }, [mailbox?.syncing, invoices, refresh]);

  const action = async (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    try {
      await fn();
      if (alive.current) await refresh();
    } catch (e) {
      if (alive.current) message.error(e instanceof Error ? e.message : '操作失败');
    } finally {
      if (alive.current) setBusy(null);
    }
  };

  const picked = invoices.filter((p) => selected.includes(p.id) && selectable(p));
  const pickedTotal = sumMoney(picked.map((p) => p.invoice?.totalAmount ?? '0.00'));
  const canBind = !!mailbox?.canBind;
  const activeProviderSpec = getMailboxProviderSpec(selectedProvider);
  const boundProviderSpec = mailbox?.provider ? getMailboxProviderSpec(mailbox.provider) : null;

  const filtered = invoices.filter((p) => {
    const available = selectable(p);
    const used = !!(p.linkedTaskId || p.usedTaskId);
    if (filter === 'available' && !available) return false;
    if (filter === 'used' && !used) return false;
    if (filter === 'review' && (!['NEEDS_REVIEW', 'FAILED', 'UNSUPPORTED'].includes(p.status) || used)) return false;
    return (
      !search ||
      [p.originalName, p.invoice?.invoiceNumber, p.invoice?.sellerName, p.invoice?.goodsName]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase())
    );
  });

  const columns: ColumnsType<PoolInvoiceView> = [
    {
      title: '发票',
      key: 'invoice',
      width: 270,
      render: (_, p) => (
        <Space direction="vertical" size={2}>
          <Text strong>{p.invoice?.sellerName || p.originalName}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {p.invoice?.goodsName || p.originalName}
          </Text>
          <Text type="secondary" style={{ fontSize: 12 }}>
            {p.invoice?.invoiceNumber || '票号待核对'}
          </Text>
        </Space>
      ),
    },
    {
      title: '价税合计',
      width: 110,
      align: 'right',
      render: (_, p) => (
        <Text strong style={{ fontVariantNumeric: 'tabular-nums' }}>
          {p.invoice?.totalAmount ? `¥ ${p.invoice.totalAmount}` : '—'}
        </Text>
      ),
    },
    { title: '开票日期', width: 110, render: (_, p) => p.invoice?.invoiceDate || '—' },
    {
      title: '来源',
      width: 105,
      render: (_, p) => (
        <Tag icon={p.source !== 'upload' ? <MailOutlined /> : <InboxOutlined />}>
          {sourceTagLabel(p)}
        </Tag>
      ),
    },
    {
      title: '状态',
      width: 140,
      render: (_, p) => (
        <Space direction="vertical" size={3}>
          <Tag color={p.status === 'READY' ? 'green' : p.status === 'RECOGNIZING' ? 'processing' : 'orange'}>
            {statusText[p.status]}
          </Tag>
          {p.duplicateOfId && <Tag color="red">票号重复</Tag>}
          {(p.linkedTaskId || p.usedTaskId) && (
            <Tag color="blue">
              {p.taskStatus === 'SUBMITTED' ? '已推送' : p.usedTaskId ? '已使用，任务已删除' : '草稿占用'}
            </Tag>
          )}
        </Space>
      ),
    },
    {
      title: '操作',
      width: 155,
      fixed: 'right',
      render: (_, p) => (
        <Space size={4} wrap>
          <Button
            type="link"
            size="small"
            onClick={() => {
              setEditing(p);
              editForm.resetFields();
              editForm.setFieldsValue(p.invoice || {});
            }}
          >
            查看
          </Button>
          <Button
            type="link"
            size="small"
            onClick={() =>
              void action('download', async () => {
                await api.downloadPoolOriginal(p.id, p.originalName);
              })
            }
          >
            原件
          </Button>
          {!p.linkedTaskId && !p.usedTaskId && (
            <Popconfirm
              title="删除这张发票？"
              description="邮箱中的原邮件不会删除。"
              onConfirm={() =>
                action('delete', async () => {
                  await api.deletePoolInvoice(p.id);
                })
              }
            >
              <Button type="link" danger size="small" disabled={p.status === 'RECOGNIZING' || !!busy}>
                删除
              </Button>
            </Popconfirm>
          )}
        </Space>
      ),
    },
  ];

  const openBindModal = () => {
    const initialProvider = mailbox?.provider ?? 'qq';
    setSelectedProvider(initialProvider);
    mailForm.resetFields();
    mailForm.setFieldsValue({
      provider: initialProvider,
      email: mailbox?.email ?? '',
    });
    setMailTested(false);
    setBindOpen(true);
  };

  if (error) {
    return (
      <Alert
        type="warning"
        showIcon
        message="暂时无法打开我的发票"
        description={error}
        action={<Button onClick={() => void refresh().catch((e) => setError(e.message))}>重试</Button>}
      />
    );
  }

  return (
    <div className="invoice-pool-shell">
      <div className="pool-heading">
        <div>
          <Title level={3} style={{ margin: '0 0 6px' }}>
            我的发票
          </Title>
          <Text type="secondary">先收好每一张票，需要报销时再选择。同步和上传不会自动提交报销。</Text>
        </div>
        <Button icon={<ReloadOutlined />} loading={loading} onClick={() => void action('refresh', refresh)}>
          刷新
        </Button>
      </div>

      <Card className="pool-mail-card" loading={loading}>
        <div className="pool-mail-row">
          <div className="pool-mail-identity">
            <div className="pool-mail-icon">
              <MailOutlined />
            </div>
            <div>
              <Space size={6} wrap>
                <Text strong>{mailbox?.email || '绑定个人邮箱（支持 QQ / 网易 / 钉钉 / 企业邮箱）'}</Text>
                {boundProviderSpec && <Tag color="blue">{boundProviderSpec.shortLabel}</Tag>}
              </Space>
              <div>
                <Text type="secondary" style={{ fontSize: 12 }}>
                  {mailbox?.bound
                    ? `最近同步：${dateText(mailbox.lastSyncAt)}`
                    : '授权一次，支持自动收取邮件中的 PDF / 图片发票以及 .zip 压缩包内的发票'}
                </Text>
              </div>
            </div>
          </div>
          <Space wrap>
            <Button disabled={!!busy || mailbox?.syncing} onClick={openBindModal}>
              {mailbox?.bound ? '教程与邮箱设置' : '绑定我的邮箱'}
            </Button>
            {mailbox?.bound && (
              <>
                <Button
                  type="primary"
                  icon={<CloudDownloadOutlined />}
                  loading={mailbox.syncing || busy === 'sync'}
                  disabled={!!busy || mailbox.syncing}
                  onClick={() =>
                    void action('sync', async () => {
                      await api.syncMailbox();
                      message.info('同步已开始，正在收取并自动解压发票附件');
                    })
                  }
                >
                  同步发票
                </Button>
                <Popconfirm
                  title="解除邮箱绑定？"
                  description="将清除本系统保存的授权码，已导入的发票继续保留。"
                  onConfirm={() =>
                    action('unbind', async () => {
                      await api.unbindMailbox();
                    })
                  }
                >
                  <Button disabled={!!busy || mailbox.syncing}>解绑</Button>
                </Popconfirm>
              </>
            )}
          </Space>
        </div>
        {!canBind && (
          <div className="pool-binding-note">
            <Text type="secondary">
              邮箱由本人按教程自助绑定。当前入口为 HTTP，暂不开放授权码录入；启用 HTTPS 后即可在此完成绑定。手动上传（含 .zip 压缩包）和选票报销可正常使用。
            </Text>
          </div>
        )}
        {mailbox?.lastError && (
          <Alert style={{ marginTop: 14 }} type="warning" showIcon message={mailbox.lastError} />
        )}
        {mailbox?.summary && (
          <div className="pool-sync-result">
            <Text type="secondary">
              {mailbox.syncing ? '正在同步' : '上次结果'}：扫描 {mailbox.summary.scanned} 封 · 新增{' '}
              {mailbox.summary.imported} 份 · 已有 {mailbox.summary.duplicates} 份
              {mailbox.summary.skipped > 0 ? ` · 跳过 ${mailbox.summary.skipped} 份` : ''}
              {mailbox.summary.failed > 0 ? ` · 识别失败 ${mailbox.summary.failed} 份` : ''}
              {mailbox.summary.hasMore ? '。仍有邮件未扫描，请完成后再次同步。' : ''}
            </Text>
          </div>
        )}
        <Text type="secondary" style={{ display: 'block', fontSize: 12, marginTop: 12 }}>
          支持 QQ/Foxmail、网易（163/126/yeah）、钉钉邮箱及阿里/腾讯/网易企业邮箱；只读扫描近 90 天收件箱发票附件（自动解压 .zip 压缩包内的 PDF/图片并跳过冗余 OFD/XML），不更改已读状态。仅含正文下载链接的邮件需手动下载上传。
        </Text>
      </Card>

      <Card styles={{ body: { padding: 0 } }}>
        <div className="pool-toolbar">
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              gap: 8,
              flexWrap: 'wrap',
              flex: isMobile ? '1 1 100%' : '0 1 auto',
            }}
          >
            <Select
              aria-label="发票筛选"
              value={filter}
              onChange={setFilter}
              style={{ width: isMobile ? 110 : 125 }}
              options={[
                { value: 'all', label: `全部 ${invoices.length}` },
                { value: 'available', label: '可选用' },
                { value: 'review', label: '待处理' },
                { value: 'used', label: '已使用' },
              ]}
            />
            <Input.Search
              aria-label="搜索发票"
              placeholder="搜索票号、销售方或项目"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              allowClear
              style={{ width: isMobile ? undefined : 240, flex: isMobile ? 1 : undefined, minWidth: 140 }}
            />
          </div>
          <Upload
            multiple
            accept=".pdf,.jpg,.jpeg,.png,.ofd,.xml,.zip"
            showUploadList={false}
            disabled={!!busy}
            beforeUpload={(_, list) => {
              if (list[0] === _) {
                void action('upload', async () => {
                  const result = await api.uploadPoolFiles(list as File[]);
                  message.success(
                    `已处理 ${result.results.length} 份发票，其中 ${result.results.filter((r) => r.duplicate).length} 份已存在`
                  );
                });
              }
              return Upload.LIST_IGNORE;
            }}
          >
            <Button
              type={isMobile ? 'primary' : 'default'}
              block={isMobile}
              icon={<PlusOutlined />}
              loading={busy === 'upload'}
              disabled={!!busy}
            >
              上传发票 / ZIP 压缩包
            </Button>
          </Upload>
        </div>

        {isMobile ? (
          filtered.length === 0 ? (
            <div style={{ padding: '24px 12px' }}>
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description="还没有发票。可上传 PDF/图片或 .zip 压缩包，或绑定邮箱后同步。"
              />
            </div>
          ) : (
            <div className="pool-mobile-list">
              {filtered.map((p) => {
                const canPick = selectable(p) && !busy;
                const isChecked = selected.includes(p.id);
                const togglePick = () => {
                  if (!canPick) return;
                  setSelected((prev) =>
                    prev.includes(p.id) ? prev.filter((k) => k !== p.id) : [...prev, p.id]
                  );
                };
                return (
                  <div
                    key={p.id}
                    className={`pool-mobile-card ${isChecked ? 'pool-mobile-card-selected' : ''}`}
                  >
                    <div className="pool-mobile-card-top">
                      <Checkbox
                        checked={isChecked}
                        disabled={!canPick}
                        onChange={togglePick}
                        style={{ marginTop: 2 }}
                      />
                      <div className="pool-mobile-card-body" onClick={togglePick}>
                        <div className="pool-mobile-card-head">
                          <Text strong style={{ fontSize: 14, wordBreak: 'break-word' }}>
                            {p.invoice?.sellerName || p.originalName}
                          </Text>
                          <span className="pool-mobile-card-amount">
                            {p.invoice?.totalAmount ? `¥ ${p.invoice.totalAmount}` : '—'}
                          </span>
                        </div>
                        <div
                          style={{
                            fontSize: 12,
                            color: '#6b7280',
                            marginTop: 4,
                            wordBreak: 'break-word',
                          }}
                        >
                          {p.invoice?.goodsName || p.originalName}
                        </div>
                        <div style={{ fontSize: 11, color: '#9ca3af', marginTop: 2 }}>
                          {p.invoice?.invoiceDate || '日期未识'} · {p.invoice?.invoiceNumber || '票号待核对'}
                        </div>
                      </div>
                    </div>

                    <div className="pool-mobile-card-actions">
                      <Space size={4} wrap>
                        <Tag
                          color={
                            p.status === 'READY'
                              ? 'green'
                              : p.status === 'RECOGNIZING'
                                ? 'processing'
                                : 'orange'
                          }
                          style={{ margin: 0, fontSize: 11 }}
                        >
                          {statusText[p.status]}
                        </Tag>
                        <Tag
                          icon={p.source !== 'upload' ? <MailOutlined /> : <InboxOutlined />}
                          style={{ margin: 0, fontSize: 11 }}
                        >
                          {sourceTagLabel(p)}
                        </Tag>
                        {p.duplicateOfId && (
                          <Tag color="red" style={{ margin: 0, fontSize: 11 }}>
                            票号重复
                          </Tag>
                        )}
                        {(p.linkedTaskId || p.usedTaskId) && (
                          <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                            {p.taskStatus === 'SUBMITTED'
                              ? '已推送'
                              : p.usedTaskId
                                ? '已使用'
                                : '草稿占用'}
                          </Tag>
                        )}
                      </Space>
                      <Space size={2}>
                        <Button
                          type="link"
                          size="small"
                          style={{ padding: '0 4px' }}
                          onClick={() => {
                            setEditing(p);
                            editForm.resetFields();
                            editForm.setFieldsValue(p.invoice || {});
                          }}
                        >
                          查看
                        </Button>
                        <Button
                          type="link"
                          size="small"
                          style={{ padding: '0 4px' }}
                          onClick={() =>
                            void action('download', async () => {
                              await api.downloadPoolOriginal(p.id, p.originalName);
                            })
                          }
                        >
                          原件
                        </Button>
                        {!p.linkedTaskId && !p.usedTaskId && (
                          <Popconfirm
                            title="删除这张发票？"
                            description="邮箱中的原邮件不会删除。"
                            onConfirm={() =>
                              action('delete', async () => {
                                await api.deletePoolInvoice(p.id);
                              })
                            }
                          >
                            <Button
                              type="link"
                              danger
                              size="small"
                              style={{ padding: '0 4px' }}
                              disabled={p.status === 'RECOGNIZING' || !!busy}
                            >
                              删除
                            </Button>
                          </Popconfirm>
                        )}
                      </Space>
                    </div>
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <Table<PoolInvoiceView>
            rowKey="id"
            columns={columns}
            dataSource={filtered}
            loading={loading}
            scroll={{ x: 920 }}
            rowSelection={{
              selectedRowKeys: selected,
              onChange: setSelected,
              preserveSelectedRowKeys: true,
              getCheckboxProps: (p) => ({ disabled: !selectable(p) || !!busy }),
            }}
            locale={{
              emptyText: (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description="还没有发票。可上传 PDF/图片或 .zip 压缩包，或绑定邮箱后同步。"
                />
              ),
            }}
            pagination={{ pageSize: 10, showSizeChanger: false, showTotal: (n) => `共 ${n} 份` }}
          />
        )}
        <div className="pool-selection-bar">
          <div>
            <Text>
              已选 <strong>{picked.length}</strong> 份
            </Text>
            <Text strong className="pool-selection-amount">
              ¥ {pickedTotal}
            </Text>
          </div>
          <Button type="primary" disabled={!picked.length || !!busy} onClick={() => setDraftOpen(true)}>
            选票报销
          </Button>
        </div>
      </Card>
      <Text type="secondary" style={{ fontSize: 12 }}>
        “已推送”表示已发送到分贝通，实际审批及付款以分贝通为准。.zip 压缩包会自动解压提取里面的 PDF / 图片发票；单独上传的 OFD / XML 或加密压缩包暂无法直接推分贝通票夹，请补充 PDF 版本。
      </Text>

      <Modal
        title="绑定个人邮箱（支持 QQ / 网易 / 钉钉 / 企业邮箱）"
        open={bindOpen}
        width={isMobile ? '96vw' : 640}
        onCancel={() => {
          setBindOpen(false);
          mailForm.resetFields();
          setMailTested(false);
        }}
        okText="绑定本人的邮箱"
        okButtonProps={{ disabled: !canBind || !!busy }}
        confirmLoading={busy === 'bind'}
        onOk={() =>
          void action('bind', async () => {
            const fields = await mailForm.validateFields();
            try {
              await api.bindMailbox(fields.email, fields.authorizationCode, fields.provider);
              if (alive.current) {
                setBindOpen(false);
                message.success('邮箱已绑定');
              }
            } finally {
              mailForm.setFieldValue('authorizationCode', '');
            }
          })
        }
      >
        <Collapse
          defaultActiveKey={['guide']}
          style={{ marginBottom: 20 }}
          items={[
            {
              key: 'guide',
              label: `第一次绑定「${activeProviderSpec.shortLabel}」？按这 3 步获取授权码 / 安全密码`,
              children: (
                <ol className="pool-mail-guide">
                  {activeProviderSpec.guideSteps.map((step, i) => (
                    <li key={i}>
                      <strong>{step.title}</strong>
                      <p>{step.detail}</p>
                    </li>
                  ))}
                  <li className="pool-guide-link">
                    <Typography.Link
                      href={activeProviderSpec.guideUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看 {activeProviderSpec.shortLabel}官方配置帮助 ↗
                    </Typography.Link>
                  </li>
                </ol>
              ),
            },
          ]}
        />
        {!canBind && (
          <Alert
            type="warning"
            showIcon
            message="当前入口尚未开启 HTTPS"
            description="为避免授权码通过 HTTP 传输，授权码输入、连接测试和绑定暂未开放。HTTPS 启用后，这里会自动开放本人自助绑定，无需管理员代绑。"
            style={{ marginBottom: 20 }}
          />
        )}
        {canBind && window.location.protocol !== 'https:' && (
          <Alert
            type="warning"
            showIcon
            message="当前入口使用 HTTP，提交时不提供传输加密。授权码保存后会加密且不回显。"
            style={{ marginBottom: 20 }}
          />
        )}
        <Form
          form={mailForm}
          layout="vertical"
          initialValues={{ provider: selectedProvider }}
          onValuesChange={(changed) => {
            setMailTested(false);
            if (typeof changed.provider === 'string') {
              setSelectedProvider(changed.provider as MailboxProviderId);
            } else if (typeof changed.email === 'string') {
              const detected = detectMailboxProviderByEmail(changed.email);
              if (detected && detected !== selectedProvider) {
                setSelectedProvider(detected);
                mailForm.setFieldValue('provider', detected);
              }
            }
          }}
        >
          <Form.Item
            name="provider"
            label="邮箱类型（填 @qq.com / @163.com / @126.com / @dingtalk.com 会自动识别）"
            rules={[{ required: true, message: '请选择邮箱类型' }]}
          >
            <Select
              options={MAILBOX_PROVIDERS.map((p) => ({
                value: p.id,
                label: p.label,
              }))}
            />
          </Form.Item>
          <Form.Item
            name="email"
            label="我的邮箱地址"
            rules={[{ required: true, type: 'email', message: '请输入有效的邮箱地址' }]}
          >
            <Input autoComplete="off" placeholder={activeProviderSpec.emailPlaceholder} />
          </Form.Item>
          <Form.Item
            name="authorizationCode"
            label={activeProviderSpec.codeLabel}
            rules={[
              { required: true, message: '请输入授权码或安全密码' },
              { min: 6, max: 64, message: '长度需在 6~64 位之间' },
            ]}
          >
            <Input.Password
              disabled={!canBind}
              autoComplete="new-password"
              placeholder={canBind ? activeProviderSpec.codePlaceholder : 'HTTPS 启用后可填写'}
            />
          </Form.Item>
        </Form>
        <Space style={{ marginBottom: 16 }}>
          <Button
            disabled={!canBind || !!busy}
            loading={busy === 'mail-test'}
            onClick={() =>
              void action('mail-test', async () => {
                const fields = await mailForm.validateFields();
                await api.testMailbox(fields.email, fields.authorizationCode, fields.provider);
                setMailTested(true);
              })
            }
          >
            测试连接
          </Button>
          {mailTested && <Text type="success">连接成功，可以绑定</Text>}
        </Space>
        <div>
          <Text type="secondary">
            绑定只归属于当前本人。系统仅连接官方加密 IMAP（SSL 993 只读）且授权码加密保存、不回显；测试连接不会保存密码。
          </Text>
        </div>
      </Modal>

      <Modal
        title="创建报销草稿"
        open={draftOpen}
        onCancel={() => setDraftOpen(false)}
        confirmLoading={busy === 'draft'}
        okText="生成草稿并继续核对"
        onOk={() =>
          void action('draft', async () => {
            const detail = await api.createDraftFromPool(
              picked.map((p) => p.id),
              purpose
            );
            if (alive.current) {
              setDraftOpen(false);
              setSelected([]);
              onOpenTask(detail);
            }
          })
        }
      >
        <p>
          已选 {picked.length} 份发票，合计 ¥ {pickedTotal}。生成后这些发票将被草稿占用。
        </p>
        <Input.TextArea
          aria-label="报销事由"
          rows={3}
          maxLength={500}
          placeholder="填写报销事由，稍后也可以补充"
          value={purpose}
          onChange={(e) => setPurpose(e.target.value)}
        />
        <p>
          <Text type="secondary">接下来核对发票、费用分类和必填信息，确认后再提交。</Text>
        </p>
      </Modal>

      <Modal
        title="发票详情"
        open={!!editing}
        width={720}
        onCancel={() => {
          setEditing(null);
          editForm.resetFields();
        }}
        confirmLoading={busy === 'save'}
        okText="保存核对结果"
        okButtonProps={{
          disabled:
            !editing?.invoice ||
            !!editing.linkedTaskId ||
            !!editing.usedTaskId ||
            editing.status === 'RECOGNIZING',
        }}
        onOk={() =>
          void action('save', async () => {
            if (!editing) return;
            const values = await editForm.validateFields();
            const fields = Object.fromEntries(
              editFields.map(([key]) => [
                key,
                typeof values[key] === 'string' && values[key].trim() ? values[key].trim() : null,
              ])
            );
            await api.patchPoolInvoice(editing.id, fields);
            setEditing(null);
            message.success('已保存');
          })
        }
      >
        {editing && (
          <>
            <Descriptions size="small" column={1} style={{ marginBottom: 20 }}>
              <Descriptions.Item label="原件">{editing.originalName}</Descriptions.Item>
              <Descriptions.Item label="来源">
                {editing.source !== 'upload'
                  ? `${editing.mailFrom || '个人邮箱'} · ${editing.mailSubject || '发票邮件'}`
                  : '手动上传'}
              </Descriptions.Item>
              {(editing.linkedTaskId || editing.usedTaskId) && (
                <Descriptions.Item label="关联任务">
                  {editing.linkedTaskId || editing.usedTaskId} ·{' '}
                  {editing.taskStatus ? TASK_STATUS_LABELS[editing.taskStatus] : ''}
                </Descriptions.Item>
              )}
            </Descriptions>
            {editing.errorMessage && (
              <Alert type="warning" showIcon message={editing.errorMessage} style={{ marginBottom: 16 }} />
            )}
            {editing.duplicateOfId && (
              <Alert
                type="warning"
                showIcon
                message="发票号码与池内其他发票重复，请核对原件；重复票不能再次选用。"
                style={{ marginBottom: 16 }}
              />
            )}
            {!!editing.invoice?.issues.length && (
              <Alert
                type="info"
                showIcon
                message="请核对识别字段"
                description={editing.invoice.issues.map((i) => i.message).join('；')}
                style={{ marginBottom: 16 }}
              />
            )}
            <Form
              form={editForm}
              layout="vertical"
              disabled={
                !editing.invoice ||
                !!editing.linkedTaskId ||
                !!editing.usedTaskId ||
                editing.status === 'RECOGNIZING'
              }
            >
              <div className="pool-edit-grid">
                {editFields.map(([key, label]) => (
                  <Form.Item key={key} name={key} label={label}>
                    <Input autoComplete="off" />
                  </Form.Item>
                ))}
              </div>
            </Form>
            {!editing.linkedTaskId && !editing.usedTaskId && editing.status !== 'UNSUPPORTED' && (
              <Button
                loading={busy === 'recognize'}
                disabled={!!busy || editing.status === 'RECOGNIZING'}
                onClick={() =>
                  void action('recognize', async () => {
                    const res = await api.recognizePoolInvoice(editing.id);
                    setEditing(res.invoice);
                    editForm.setFieldsValue(res.invoice.invoice || {});
                  })
                }
              >
                重新识别原件
              </Button>
            )}
          </>
        )}
      </Modal>
    </div>
  );
}
