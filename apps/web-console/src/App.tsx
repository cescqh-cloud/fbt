import {
  BookOutlined,
  DeleteOutlined,
  DownOutlined,
  ExperimentOutlined,
  ExportOutlined,
  FileDoneOutlined,
  FileTextOutlined,
  HistoryOutlined,
  LockOutlined,
  LogoutOutlined,
  MenuOutlined,
  MobileOutlined,
  PlusOutlined,
  SearchOutlined,
  SettingOutlined,
  SlidersOutlined,
  SyncOutlined,
  UserOutlined,
} from '@ant-design/icons';
import {
  registerLegalEntitySectorEntries,
  TASK_STATUS_LABELS,
  type EmployeeProfile,
  type ExpenseCategory,
  type FormSchema,
  type ReimbursementTaskRecord,
} from '@ai-reimbursement/shared';
import {
  Alert,
  Avatar,
  Button,
  Descriptions,
  Drawer,
  Dropdown,
  Grid,
  Input,
  Layout,
  Menu,
  Modal,
  Popconfirm,
  Select,
  Space,
  Spin,
  Tag,
  Tooltip,
  Typography,
  message,
} from 'antd';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  api,
  ApiClientError,
  setActiveEmployeeId,
  type AuthMeResponse,
  type OrganizationItem,
  type SampleDefinition,
  type SettingsResponse,
  type TaskDetail,
} from './api';
import {
  isInDingTalkClient,
  readUrlParam,
  requestDingTalkAuthCode,
  resolveValidCorpId,
} from './dingtalk-bridge';
import { ApiLabPage } from './pages/ApiLabPage';
import { DraftPage } from './pages/DraftPage';
import { InvoiceWorkbenchPage } from './pages/InvoiceWorkbenchPage';
import { InvoicePoolPage } from './pages/InvoicePoolPage';
import { LogsHistoryPage } from './pages/LogsHistoryPage';
import { MemoryPage } from './pages/MemoryPage';
import { RulesPage } from './pages/RulesPage';
import { SettingsPage } from './pages/SettingsPage';
import { SimpleWorkbench } from './features/reimbursement/SimpleWorkbench';

const { Header, Sider, Content } = Layout;
const { Text } = Typography;

type MenuKey = 'workbench' | 'pool' | 'draft' | 'memory' | 'lab' | 'rules' | 'logs' | 'settings';
type AuthPhase = 'checking' | 'dingtalk_loading' | 'phone_bind' | 'login' | 'ready';

const EMP_STORAGE_KEY = 'ai_reimb_active_employee_id';

function readSavedEmployeeId(): string {
  try {
    const saved = window.localStorage.getItem(EMP_STORAGE_KEY)?.trim();
    if (saved) {
      setActiveEmployeeId(saved);
      return saved;
    }
  } catch {
    // ignore storage error
  }
  return 'EMP-MOCK-001';
}

function formatTaskOptionLabel(t: ReimbursementTaskRecord): string {
  const title = t.displayTitle || '新报销单';
  const statusText = t.statusLabel || TASK_STATUS_LABELS[t.status] || t.status;
  return `${title} · ${statusText}`;
}

export function App() {
  const screens = Grid.useBreakpoint();
  const [viewportWidth, setViewportWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth : 1200
  );
  useEffect(() => {
    const onResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const isMobile = screens.md === undefined ? viewportWidth < 768 : !screens.md;
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [workbenchMode, setWorkbenchMode] = useState<'simple' | 'pro'>('simple');

  // 认证与钉钉免登状态机
  const [authPhase, setAuthPhase] = useState<AuthPhase>('checking');
  const [authInfo, setAuthInfo] = useState<AuthMeResponse | null>(null);
  const [authError, setAuthError] = useState<string | null>(null);
  const [loginUsername, setLoginUsername] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [loginSubmitting, setLoginSubmitting] = useState(false);

  // 钉钉首次手机号验证绑定态（兜底场景）
  const [bindToken, setBindToken] = useState('');
  const [bindDingTalkName, setBindDingTalkName] = useState('');
  const [bindPhone, setBindPhone] = useState('');
  const [bindSubmitting, setBindSubmitting] = useState(false);

  // 工作台业务状态
  const [activeKey, setActiveKey] = useState<MenuKey>('workbench');
  const [settings, setSettings] = useState<SettingsResponse | null>(null);
  const [employees, setEmployees] = useState<EmployeeProfile[]>([]);
  const [selectedEmpId, setSelectedEmpId] = useState<string>(() => readSavedEmployeeId());
  const [organizations, setOrganizations] = useState<OrganizationItem[]>([]);
  const [categories, setCategories] = useState<ExpenseCategory[]>([]);
  const [formSchemas, setFormSchemas] = useState<FormSchema[]>([]);
  const [samples, setSamples] = useState<SampleDefinition[]>([]);
  const [tasks, setTasks] = useState<ReimbursementTaskRecord[]>([]);
  const [activeTaskDetail, setActiveTaskDetail] = useState<TaskDetail | null>(null);
  const [syncingMeta, setSyncingMeta] = useState(false);
  const initialTaskIdRef = useRef<string | null>(readUrlParam('taskId'));

  // 个人切换 / 查找账号弹窗
  const [switchEmpOpen, setSwitchEmpOpen] = useState(false);
  const [lookupOpen, setLookupOpen] = useState(false);
  const [lookupPhone, setLookupPhone] = useState('');
  const [lookupCode, setLookupCode] = useState('');
  const [lookupLoading, setLookupLoading] = useState(false);
  const [lookupResult, setLookupResult] = useState<{
    found: boolean;
    fenbeitongEmployeeId: string | null;
    thirdEmployeeId: string | null;
    name: string | null;
    phoneMasked: string | null;
    legalEntityName: string | null;
    canPushExpense: boolean;
    blockReason: string | null;
    syncedEmployeeId: string | null;
  } | null>(null);

  // 免登分贝通弹窗
  const [jumpModalOpen, setJumpModalOpen] = useState(false);
  const [jumpLoading, setJumpLoading] = useState(false);
  const [jumpLink, setJumpLink] = useState<{
    pcUrl: string;
    h5Url: string;
    expiresInDays: number;
    isMock: boolean;
    note: string;
  } | null>(null);

  const attemptDingTalkAutoLogin = useCallback(async (me: AuthMeResponse) => {
    const corpId = resolveValidCorpId(readUrlParam('corpid'), me.dingtalk.corpId);
    if (!corpId) {
      setAuthError('缺少企业 CorpId，无法发起钉钉免登，请改用账号密码登录');
      setAuthPhase('login');
      return;
    }

    setAuthPhase('dingtalk_loading');
    setAuthError(null);
    try {
      const code = await requestDingTalkAuthCode(corpId);
      const res = await api.loginWithDingTalk(code);
      if (res.ok) {
        setActiveEmployeeId(res.employee.employeeId);
        setSelectedEmpId(res.employee.employeeId);
        try {
          window.localStorage.setItem(EMP_STORAGE_KEY, res.employee.employeeId);
        } catch {
          // ignore
        }
        const refreshedMe = await api.getAuthMe();
        setAuthInfo(refreshedMe);
        setAuthPhase('ready');
        message.success(`钉钉免密登录成功，欢迎您 ${res.employee.name}`);
      } else if (res.needsPhoneBind) {
        setBindToken(res.bindToken);
        setBindDingTalkName(res.dingtalkName || '');
        setAuthPhase('phone_bind');
      }
    } catch (err) {
      setAuthError(
        err instanceof Error
          ? `钉钉免登未完成：${err.message}`
          : '钉钉免登未完成，请重试或改用账号密码登录'
      );
      setAuthPhase('login');
    }
  }, []);

  // 启动认证检查：钉钉内自动免登，非钉钉展示账号密码登录页
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const me = await api.getAuthMe();
        if (cancelled) return;
        setAuthInfo(me);

        if (me.authenticated) {
          if (me.authType === 'dingtalk' && me.employeeId) {
            setActiveEmployeeId(me.employeeId);
            setSelectedEmpId(me.employeeId);
          }
          setAuthPhase('ready');
          return;
        }

        if (isInDingTalkClient() && me.dingtalk.enabled) {
          await attemptDingTalkAutoLogin(me);
        } else {
          setAuthPhase('login');
        }
      } catch (err) {
        if (cancelled) return;
        setAuthError(err instanceof Error ? err.message : '无法连接认证服务');
        setAuthPhase('login');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [attemptDingTalkAutoLogin]);

  const loadBootstrap = useCallback(async () => {
    try {
      const [s, e, o, c, fs, smp, t] = await Promise.all([
        api.getSettings(),
        api.getEmployees(),
        api.getOrganizations(),
        api.getCategories(),
        api.getFormSchemas(),
        api.getSamples(),
        api.listTasks(),
      ]);
      setSettings(s);
      setEmployees(e.employees);
      if (
        authInfo?.authType !== 'dingtalk' &&
        e.employees.length > 0 &&
        !e.employees.some((emp) => emp.employeeId === selectedEmpId)
      ) {
        const firstId = e.employees[0]!.employeeId;
        setActiveEmployeeId(firstId);
        setSelectedEmpId(firstId);
      }
      if (o.sectorEntries && o.sectorEntries.length > 0) {
        registerLegalEntitySectorEntries(o.sectorEntries);
      }
      setOrganizations(o.organizations);
      setCategories(c.categories);
      setFormSchemas(fs.schemas);
      setSamples(smp.samples);
      setTasks(t.tasks);

      if (t.tasks.length > 0) {
        const fromUrl = initialTaskIdRef.current;
        let targetId: string;
        if (fromUrl && t.tasks.some((tk) => tk.id === fromUrl)) {
          targetId = fromUrl;
          initialTaskIdRef.current = null;
        } else {
          const currentStillExists =
            activeTaskDetail && t.tasks.some((tk) => tk.id === activeTaskDetail.task.id);
          targetId = currentStillExists ? activeTaskDetail.task.id : t.tasks[0]!.id;
        }
        const detail = await api.getTask(targetId);
        setActiveTaskDetail(detail);
      } else {
        setActiveTaskDetail(null);
      }
    } catch (err) {
      if (err instanceof ApiClientError && err.code === 'AUTH_REQUIRED') {
        setAuthPhase('login');
        return;
      }
      message.error(
        err instanceof Error
          ? `无法连接后端服务：${err.message}`
          : '无法连接后端服务'
      );
    }
  }, [activeTaskDetail, authInfo?.authType, selectedEmpId]);

  useEffect(() => {
    if (authPhase === 'ready') {
      loadBootstrap();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authPhase, selectedEmpId]);

  const handlePasswordLogin = async () => {
    if (!loginUsername.trim() || !loginPassword) {
      message.warning('请输入账号和密码');
      return;
    }
    setLoginSubmitting(true);
    setAuthError(null);
    try {
      await api.loginWithPassword(loginUsername.trim(), loginPassword);
      const me = await api.getAuthMe();
      setAuthInfo(me);
      setLoginPassword('');
      setAuthPhase('ready');
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '登录失败，请检查账号密码');
    } finally {
      setLoginSubmitting(false);
    }
  };

  const handleBindPhoneSubmit = async () => {
    if (!/^1\d{10}$/.test(bindPhone.trim())) {
      message.warning('请输入 11 位有效手机号');
      return;
    }
    setBindSubmitting(true);
    setAuthError(null);
    try {
      const res = await api.bindDingTalkPhone(bindToken, bindPhone.trim());
      setActiveEmployeeId(res.employee.employeeId);
      setSelectedEmpId(res.employee.employeeId);
      const me = await api.getAuthMe();
      setAuthInfo(me);
      setAuthPhase('ready');
      message.success(`绑定成功，欢迎您 ${res.employee.name}`);
    } catch (err) {
      setAuthError(err instanceof Error ? err.message : '手机号验证失败');
    } finally {
      setBindSubmitting(false);
    }
  };

  const handleLogout = async () => {
    try {
      await api.logout();
    } catch {
      // ignore
    }
    setActiveTaskDetail(null);
    setTasks([]);
    setAuthError(null);
    const me = await api.getAuthMe().catch(() => null);
    if (me) setAuthInfo(me);
    setAuthPhase('login');
  };

  const handleEmployeeChange = (empId: string) => {
    if (authInfo?.authType === 'dingtalk') return;
    setActiveEmployeeId(empId);
    setSelectedEmpId(empId);
    setActiveTaskDetail(null);
    setSwitchEmpOpen(false);
    try {
      window.localStorage.setItem(EMP_STORAGE_KEY, empId);
    } catch {
      // ignore
    }
  };

  const handleCreateTask = async (): Promise<TaskDetail | null> => {
    try {
      const detail = await api.createTask('');
      setActiveTaskDetail(detail);
      const t = await api.listTasks();
      setTasks(t.tasks);
      setActiveKey('workbench');
      return detail;
    } catch (err) {
      message.error(err instanceof Error ? err.message : '新建报销单失败');
      return null;
    }
  };

  const handleSelectTask = async (taskId: string) => {
    try {
      const detail = await api.getTask(taskId);
      setActiveTaskDetail(detail);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '加载报销单失败');
    }
  };

  const handleDeleteTask = async (taskId: string) => {
    try {
      await api.deleteTask(taskId);
      const t = await api.listTasks();
      setTasks(t.tasks);
      if (t.tasks.length > 0) {
        const nextDetail = await api.getTask(t.tasks[0]!.id);
        setActiveTaskDetail(nextDetail);
      } else {
        setActiveTaskDetail(null);
      }
      message.success('已删除该报销单');
    } catch (err) {
      message.error(err instanceof Error ? err.message : '删除失败');
    }
  };

  const handleClearAllTasks = async () => {
    try {
      const res = await api.clearAllTasks();
      const t = await api.listTasks();
      setTasks(t.tasks);
      setActiveTaskDetail(t.tasks.length > 0 ? await api.getTask(t.tasks[0]!.id) : null);
      message.success(`已清空 ${res.deletedCount} 条报销记录`);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '清空失败');
    }
  };

  const handleRefreshTask = (detail: TaskDetail) => {
    setActiveTaskDetail(detail);
    api.listTasks().then((res) => setTasks(res.tasks)).catch(() => {});
  };

  const handleSyncMetadata = async () => {
    setSyncingMeta(true);
    try {
      const res = await api.syncMetadata();
      message.success(
        `同步完成：法人 ${res.legalEntitiesCount} 个、类别 ${res.categoriesCount} 个、员工 ${res.employeesCount} 人`
      );
      await loadBootstrap();
    } catch (err) {
      message.error(err instanceof Error ? err.message : '同步失败');
    } finally {
      setSyncingMeta(false);
    }
  };

  const handleLookupMyAccount = async () => {
    if (!lookupPhone.trim() && !lookupCode.trim()) {
      message.warning('请输入手机号或工号');
      return;
    }
    setLookupLoading(true);
    try {
      const res = await api.lookupFenbeitongEmployee({
        phone: lookupPhone.trim() || undefined,
        code: lookupCode.trim() || undefined,
      });
      setLookupResult({ ...res.lookup, syncedEmployeeId: res.syncedEmployeeId });
      if (res.lookup.found && res.syncedEmployeeId) {
        setActiveEmployeeId(res.syncedEmployeeId);
        setSelectedEmpId(res.syncedEmployeeId);
        try {
          window.localStorage.setItem(EMP_STORAGE_KEY, res.syncedEmployeeId);
        } catch {
          // ignore
        }
        await loadBootstrap();
        message.success(`已切换为本人账号：${res.lookup.name}`);
      } else {
        message.warning(res.lookup.blockReason ?? '未找到匹配员工');
      }
    } catch (err) {
      message.error(err instanceof Error ? err.message : '查询员工失败');
    } finally {
      setLookupLoading(false);
    }
  };

  const handleOpenJumpModal = async () => {
    setJumpModalOpen(true);
    setJumpLoading(true);
    setJumpLink(null);
    try {
      const link = await api.createFenbeitongLoginLink();
      setJumpLink(link);
    } catch (err) {
      message.error(err instanceof Error ? err.message : '生成免登链接失败');
    } finally {
      setJumpLoading(false);
    }
  };

  // === 认证拦截界面（检查中 / 钉钉免登中 / 首次手机号验证 / 普通浏览器账号密码登录） ===
  if (authPhase === 'checking' || authPhase === 'dingtalk_loading') {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f5f7fa',
        }}
      >
        <div
          className="clean-card"
          style={{ width: '100%', maxWidth: 360, textAlign: 'center', padding: '36px 24px', margin: '0 16px' }}
        >
          <Spin size="large" />
          <div style={{ marginTop: 16, fontSize: 15, fontWeight: 600, color: '#111827' }}>
            {authPhase === 'dingtalk_loading' ? '正在通过钉钉免密登录…' : '正在加载 AI 智能报销…'}
          </div>
          <div style={{ marginTop: 6, fontSize: 12, color: '#6b7280' }}>
            {authPhase === 'dingtalk_loading'
              ? '自动校验钉钉身份并匹配您的分贝通账号'
              : '请稍候'}
          </div>
        </div>
      </div>
    );
  }

  if (authPhase === 'phone_bind') {
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f5f7fa',
          padding: 16,
        }}
      >
        <div className="clean-card" style={{ width: '100%', maxWidth: 400, padding: '28px 20px' }}>
          <Space direction="vertical" style={{ width: '100%' }} size={14}>
            <div>
              <div style={{ fontSize: 18, fontWeight: 700, color: '#111827' }}>
                首次使用 · 核验手机号
              </div>
              <div style={{ fontSize: 13, color: '#6b7280', marginTop: 6 }}>
                您好 {bindDingTalkName || '同事'}，输入您在钉钉和分贝通绑定的本人手机号完成一次性关联，以后将自动免密直达。
              </div>
            </div>
            {authError && <Alert type="error" showIcon message={authError} />}
            <Input
              size="large"
              prefix={<MobileOutlined />}
              placeholder="请输入 11 位本人手机号"
              value={bindPhone}
              onChange={(e) => setBindPhone(e.target.value)}
              onPressEnter={handleBindPhoneSubmit}
            />
            <Button
              type="primary"
              size="large"
              block
              loading={bindSubmitting}
              onClick={handleBindPhoneSubmit}
            >
              验证并进入工作台
            </Button>
          </Space>
        </div>
      </div>
    );
  }

  if (authPhase === 'login') {
    const inDingTalk = isInDingTalkClient();
    return (
      <div
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          background: '#f5f7fa',
          padding: 16,
        }}
      >
        <div className="clean-card" style={{ width: '100%', maxWidth: 390, padding: '28px 20px' }}>
          <Space direction="vertical" style={{ width: '100%' }} size={16}>
            <div style={{ textAlign: 'center' }}>
              <div style={{ fontSize: 20, fontWeight: 700, color: '#111827' }}>AI 智能报销</div>
              <div style={{ fontSize: 13, color: '#6b7280', marginTop: 6 }}>
                普通浏览器访问请使用账号密码登录
              </div>
            </div>

            {authError && <Alert type="error" showIcon message={authError} />}

            <Space direction="vertical" style={{ width: '100%' }} size={12}>
              <Input
                size="large"
                prefix={<UserOutlined style={{ color: '#9ca3af' }} />}
                placeholder="账号"
                autoComplete="username"
                value={loginUsername}
                onChange={(e) => setLoginUsername(e.target.value)}
                onPressEnter={handlePasswordLogin}
              />
              <Input.Password
                size="large"
                prefix={<LockOutlined style={{ color: '#9ca3af' }} />}
                placeholder="密码"
                autoComplete="current-password"
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                onPressEnter={handlePasswordLogin}
              />
              <Button
                type="primary"
                size="large"
                block
                loading={loginSubmitting}
                onClick={handlePasswordLogin}
              >
                登录
              </Button>
            </Space>

            {inDingTalk && authInfo?.dingtalk.enabled ? (
              <Button
                block
                onClick={() => authInfo && attemptDingTalkAutoLogin(authInfo)}
              >
                重试钉钉一键免密登录
              </Button>
            ) : (
              <div style={{ textAlign: 'center', fontSize: 12, color: '#9ca3af' }}>
                公司员工也可在钉钉工作台免密直达
              </div>
            )}
          </Space>
        </div>
      </div>
    );
  }

  const isMock = settings?.isMock ?? true;
  const env = settings?.environment ?? 'mock';
  const isDingTalkSession = authInfo?.authType === 'dingtalk';
  const permissions = authInfo?.permissions ?? [];
  const hasPerm = (action: string) => permissions.includes(action);
  const canSwitchEmp = Boolean(authInfo?.canSwitchEmployee);
  const canLookupEmployee = hasPerm('fenbeitong:lookup_employee');
  const canSyncMetadata = hasPerm('metadata:sync');
  const canReadGlobalLogs = hasPerm('logs:read_global');
  const moreMenuChildren = [
    { key: 'draft', icon: <FileDoneOutlined />, label: '多明细草稿' },
    ...(hasPerm('rules:write')
      ? [{ key: 'rules', icon: <SlidersOutlined />, label: '分类规则' }]
      : []),
    ...(hasPerm('settings:llm')
      ? [{ key: 'settings', icon: <SettingOutlined />, label: '系统与模型' }]
      : []),
    ...(hasPerm('lab:read')
      ? [{ key: 'lab', icon: <ExperimentOutlined />, label: '接口调试' }]
      : []),
  ];
  const currentEmployee =
    employees.find((e) => e.employeeId === selectedEmpId) ?? null;

  const canDeleteCurrent = Boolean(
    activeTaskDetail &&
      !['QUEUED', 'EXECUTING'].includes(activeTaskDetail.task.status)
  );

  const userMenuItems = [
    ...(canSwitchEmp
      ? [
          {
            key: 'switch',
            icon: <UserOutlined />,
            label: '切换报销人',
            onClick: () => setSwitchEmpOpen(true),
          },
        ]
      : []),
    ...(!isMock && canLookupEmployee
      ? [
          {
            key: 'lookup',
            icon: <SearchOutlined />,
            label: '手机号查分贝通账号',
            onClick: () => {
              setLookupResult(null);
              setLookupOpen(true);
            },
          },
        ]
      : []),
    ...(!isMock && canSyncMetadata
      ? [
          {
            key: 'sync',
            icon: <SyncOutlined spin={syncingMeta} />,
            label: syncingMeta ? '正在同步分贝通数据…' : '同步法人与费用类别',
            onClick: handleSyncMetadata,
          },
        ]
      : []),
    ...(authInfo?.authRequired
      ? [
          {
            key: 'logout',
            icon: <LogoutOutlined />,
            label: '退出登录',
            onClick: handleLogout,
          },
        ]
      : []),
  ];

  return (
    <Layout style={{ minHeight: '100vh', background: '#f5f7fa' }}>
      {env === 'mock' && (
        <div className="mock-banner">
          <span>当前为模拟演练环境，所有数据均在本地运行，不会推送真实分贝通。</span>
          <Tag color="gold" style={{ margin: 0 }}>
            模拟模式
          </Tag>
        </div>
      )}
      {env === 'sandbox' && (
        <div className="sandbox-banner">
          当前为沙箱测试环境，所有推送均需人工确认后执行。
        </div>
      )}

      <Layout style={{ background: '#f5f7fa', minWidth: 0 }}>
        {!isMobile && (
          <Sider
            width={208}
            theme="light"
            style={{
              borderRight: '1px solid #e8ecf2',
              background: '#ffffff',
            }}
          >
            <div
              style={{
                padding: '18px 18px 14px',
                borderBottom: '1px solid #f0f2f5',
              }}
            >
              <div style={{ fontSize: 16, fontWeight: 700, color: '#111827' }}>
                AI 智能报销
              </div>
              <div
                style={{
                  fontSize: 12,
                  color: '#6b7280',
                  marginTop: 4,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                }}
              >
                <span
                  style={{
                    width: 7,
                    height: 7,
                    borderRadius: '50%',
                    background: isMock ? '#f59e0b' : '#10b981',
                    display: 'inline-block',
                  }}
                />
                <span>
                  {isDingTalkSession
                    ? '钉钉免登 · 本人模式'
                    : isMock
                      ? '本地模拟模式'
                      : '已连接分贝通'}
                </span>
              </div>
            </div>

            <Menu
              mode="inline"
              style={{ borderRight: 0, paddingTop: 8 }}
              selectedKeys={[activeKey]}
              onClick={(e) => setActiveKey(e.key as MenuKey)}
              items={[
                { key: 'workbench', icon: <FileTextOutlined />, label: '开始报销' },
                { key: 'pool', icon: <FileDoneOutlined />, label: '我的发票' },
                { key: 'logs', icon: <HistoryOutlined />, label: '报销记录' },
                { key: 'memory', icon: <BookOutlined />, label: '凭证规范' },
                {
                  key: 'more',
                  icon: <SettingOutlined />,
                  label: '更多管理',
                  children: moreMenuChildren,
                },
              ]}
            />
          </Sider>
        )}

        <Layout style={{ background: '#f5f7fa', minWidth: 0 }}>
          {isMobile ? (
            <>
              <div className="mobile-top-header">
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
                  <Button
                    type="text"
                    icon={<MenuOutlined style={{ fontSize: 18 }} />}
                    onClick={() => setMobileMenuOpen(true)}
                    aria-label="打开菜单"
                  />
                  <div style={{ minWidth: 0 }}>
                    <div
                      style={{
                        fontSize: 15,
                        fontWeight: 700,
                        color: '#111827',
                        lineHeight: 1.2,
                        whiteSpace: 'nowrap',
                      }}
                    >
                      AI 智能报销
                    </div>
                    <div
                      style={{
                        fontSize: 11,
                        color: '#6b7280',
                        display: 'flex',
                        alignItems: 'center',
                        gap: 4,
                        marginTop: 1,
                      }}
                    >
                      <span
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: '50%',
                          background: isMock ? '#f59e0b' : '#10b981',
                          display: 'inline-block',
                        }}
                      />
                      <span>{isMock ? '模拟' : '已连分贝通'}</span>
                    </div>
                  </div>
                </div>

                <Space size={4}>
                  {!isMock && (
                    <Button
                      size="small"
                      icon={<ExportOutlined />}
                      onClick={handleOpenJumpModal}
                    >
                      分贝通
                    </Button>
                  )}
                  <Dropdown menu={{ items: userMenuItems }} trigger={['click']}>
                    <Button
                      type="text"
                      size="small"
                      style={{
                        height: 32,
                        padding: '0 8px',
                        borderRadius: 8,
                        background: '#f5f7fa',
                      }}
                    >
                      <Space size={5}>
                        <Avatar size={22} style={{ backgroundColor: '#1677ff', fontSize: 11 }}>
                          {(currentEmployee?.name ?? authInfo?.displayName ?? '我').slice(-1)}
                        </Avatar>
                        <Text
                          strong
                          style={{
                            fontSize: 12,
                            maxWidth: 64,
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                            display: 'inline-block',
                            verticalAlign: 'middle',
                          }}
                        >
                          {currentEmployee?.name ?? authInfo?.displayName ?? selectedEmpId}
                        </Text>
                        <DownOutlined style={{ fontSize: 10, color: '#6b7280' }} />
                      </Space>
                    </Button>
                  </Dropdown>
                </Space>
              </div>

              {(activeKey === 'workbench' || activeKey === 'draft') && (
                <div className="mobile-task-bar">
                  <Select
                    style={{ flex: 1, minWidth: 0 }}
                    size="middle"
                    placeholder={tasks.length === 0 ? '暂无报销单，直接上传开始' : '切换报销单'}
                    value={activeTaskDetail?.task.id}
                    onChange={handleSelectTask}
                    disabled={tasks.length === 0}
                    options={tasks.map((t) => ({
                      value: t.id,
                      label: formatTaskOptionLabel(t),
                    }))}
                  />
                  <Button
                    type="primary"
                    icon={<PlusOutlined />}
                    onClick={handleCreateTask}
                  >
                    新建
                  </Button>
                  {canDeleteCurrent && activeTaskDetail && (
                    <Popconfirm
                      title="删除当前本地报销单？"
                      description="仅删除本地草稿与记录，不影响分贝通中已建单据。"
                      okText="删除"
                      cancelText="取消"
                      onConfirm={() => handleDeleteTask(activeTaskDetail.task.id)}
                    >
                      <Button
                        type="text"
                        danger
                        icon={<DeleteOutlined />}
                        aria-label="删除当前报销单"
                      />
                    </Popconfirm>
                  )}
                </div>
              )}
            </>
          ) : (
            <Header
              style={{
                background: '#ffffff',
                padding: '0 24px',
                height: 60,
                lineHeight: 'normal',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                borderBottom: '1px solid #e8ecf2',
              }}
            >
              <Space size={8}>
                <Select
                  style={{ width: 290 }}
                  placeholder={tasks.length === 0 ? '暂无报销单，直接上传发票开始' : '选择报销单'}
                  value={activeTaskDetail?.task.id}
                  onChange={handleSelectTask}
                  disabled={tasks.length === 0}
                  options={tasks.map((t) => ({
                    value: t.id,
                    label: formatTaskOptionLabel(t),
                  }))}
                />
                <Button type="primary" icon={<PlusOutlined />} onClick={handleCreateTask}>
                  新建报销
                </Button>
                {canDeleteCurrent && activeTaskDetail && (
                  <Popconfirm
                    title="删除当前本地报销单？"
                    description="仅删除本地草稿与记录，不影响分贝通中已建单据。"
                    okText="删除"
                    cancelText="取消"
                    onConfirm={() => handleDeleteTask(activeTaskDetail.task.id)}
                  >
                    <Tooltip title="删除当前报销单">
                      <Button type="text" danger icon={<DeleteOutlined />} />
                    </Tooltip>
                  </Popconfirm>
                )}
              </Space>

              <Space size={10}>
                {!isMock && (
                  <Button icon={<ExportOutlined />} onClick={handleOpenJumpModal}>
                    打开分贝通
                  </Button>
                )}
                <Dropdown menu={{ items: userMenuItems }} trigger={['click']}>
                  <Button
                    type="text"
                    style={{
                      height: 36,
                      padding: '0 10px',
                      borderRadius: 8,
                      background: '#f5f7fa',
                    }}
                  >
                    <Space size={8}>
                      <Avatar size={24} style={{ backgroundColor: '#1677ff', fontSize: 12 }}>
                        {(currentEmployee?.name ?? authInfo?.displayName ?? '我').slice(-1)}
                      </Avatar>
                      <Text strong style={{ fontSize: 13 }}>
                        {currentEmployee?.name ?? authInfo?.displayName ?? selectedEmpId}
                      </Text>
                      {isDingTalkSession && (
                        <Tag color="blue" style={{ margin: 0, fontSize: 11 }}>
                          钉钉
                        </Tag>
                      )}
                      <DownOutlined style={{ fontSize: 11, color: '#6b7280' }} />
                    </Space>
                  </Button>
                </Dropdown>
              </Space>
            </Header>
          )}

          <Content
            style={{
              padding: isMobile ? '12px 10px 84px' : '24px 28px',
              minWidth: 0,
            }}
          >
            {activeKey === 'pool' && <InvoicePoolPage key={selectedEmpId} onOpenTask={(detail) => {
              setActiveTaskDetail(detail);
              setTasks((previous) => [detail.task, ...previous.filter((task) => task.id !== detail.task.id)]);
              setActiveKey('workbench');
            }} />}
            {activeKey === 'workbench' && (
              settings?.featureFlags?.simpleWorkbench !== false && workbenchMode === 'simple' ? (
                <SimpleWorkbench
                  taskDetail={activeTaskDetail}
                  currentEmployee={currentEmployee}
                  organizations={organizations}
                  categories={categories}
                  samples={samples}
                  isMock={isMock}
                  expenseOnlyMode={settings?.fenbeitongExpenseOnlyMode !== false}
                  onCreateTask={handleCreateTask}
                  onRefreshTask={handleRefreshTask}
                  onSwitchToProMode={() => setWorkbenchMode('pro')}
                  onGoLogs={() => setActiveKey('logs')}
                  onOpenFenbeitongJump={handleOpenJumpModal}
                />
              ) : (
                <Space direction="vertical" size={10} style={{ width: '100%' }}>
                  {settings?.featureFlags?.simpleWorkbench !== false && (
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'center',
                        padding: '6px 12px',
                        borderRadius: 8,
                        background: '#eff6ff',
                        border: '1px solid #bfdbfe',
                      }}
                    >
                      <Text style={{ fontSize: 12, color: '#1e3a8a' }}>
                        当前为专业模式（含完整明细归属、AI 对话与凭证条款拆解）
                      </Text>
                      <Button size="small" type="link" onClick={() => setWorkbenchMode('simple')}>
                        切回简洁工作台
                      </Button>
                    </div>
                  )}
                  <InvoiceWorkbenchPage
                    taskDetail={activeTaskDetail}
                    currentEmployee={currentEmployee}
                    organizations={organizations}
                    categories={categories}
                    samples={samples}
                    isMock={isMock}
                    expenseOnlyMode={settings?.fenbeitongExpenseOnlyMode !== false}
                    aiAnalyzerStatus={settings?.providers.aiAnalyzer}
                    onCreateTask={handleCreateTask}
                    onRefreshTask={handleRefreshTask}
                    onGoDraft={() => setActiveKey('draft')}
                    onGoLogs={() => setActiveKey('logs')}
                    onOpenFenbeitongJump={handleOpenJumpModal}
                  />
                </Space>
              )
            )}
            {activeKey === 'draft' && (
              <DraftPage
                taskDetail={activeTaskDetail}
                currentEmployee={currentEmployee}
                organizations={organizations}
                categories={categories}
                formSchemas={formSchemas}
                isMock={isMock}
                expenseOnlyMode={settings?.fenbeitongExpenseOnlyMode !== false}
                onRefreshTask={handleRefreshTask}
                onGoLogs={() => setActiveKey('logs')}
                onOpenFenbeitongJump={handleOpenJumpModal}
              />
            )}
            {activeKey === 'memory' && <MemoryPage permissions={permissions} />}
            {activeKey === 'lab' && <ApiLabPage isMock={isMock} />}
            {activeKey === 'rules' && (
              <RulesPage categories={categories} isMock={isMock} />
            )}
            {activeKey === 'logs' && (
              <LogsHistoryPage
                tasks={tasks}
                selectedTaskDetail={activeTaskDetail}
                isMock={isMock}
                canReadGlobalLogs={canReadGlobalLogs}
                onSelectTask={async (id) => {
                  await handleSelectTask(id);
                  setActiveKey('workbench');
                }}
                onDeleteTask={handleDeleteTask}
                onClearAllTasks={handleClearAllTasks}
                onRefreshAll={loadBootstrap}
              />
            )}
            {activeKey === 'settings' && (
              <SettingsPage settings={settings} onSettingsChange={setSettings} />
            )}
          </Content>
        </Layout>
      </Layout>

      {/* 切换报销人弹窗（仅非钉钉免登态可用） */}
      <Modal
        open={switchEmpOpen}
        title="切换当前报销人"
        footer={null}
        onCancel={() => setSwitchEmpOpen(false)}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Text type="secondary">
            选择您本人的账号，后续上传的发票和推送的待报销费用单将归属该账号。
          </Text>
          <Select
            showSearch
            optionFilterProp="label"
            style={{ width: '100%' }}
            value={selectedEmpId}
            onChange={handleEmployeeChange}
            options={employees.map((e) => ({
              value: e.employeeId,
              label: e.legalEntityName
                ? `${e.name} · ${e.legalEntityName}`
                : `${e.name} · ${e.departmentName}`,
            }))}
          />
        </Space>
      </Modal>

      {/* 按手机号/工号查找本人分贝通账号 */}
      <Modal
        open={lookupOpen}
        title="查找本人分贝通账号"
        okText="查询并切换"
        cancelText="关闭"
        confirmLoading={lookupLoading}
        onOk={handleLookupMyAccount}
        onCancel={() => setLookupOpen(false)}
      >
        <Space direction="vertical" style={{ width: '100%' }} size={12}>
          <Input
            placeholder="请输入手机号（如 159xxxxxxxx）"
            value={lookupPhone}
            onChange={(e) => setLookupPhone(e.target.value)}
            onPressEnter={handleLookupMyAccount}
          />
          <Input
            placeholder="或员工工号（可选）"
            value={lookupCode}
            onChange={(e) => setLookupCode(e.target.value)}
            onPressEnter={handleLookupMyAccount}
          />
          {lookupResult && (
            <Descriptions bordered size="small" column={1}>
              <Descriptions.Item label="姓名">{lookupResult.name ?? '-'}</Descriptions.Item>
              <Descriptions.Item label="手机">{lookupResult.phoneMasked ?? '-'}</Descriptions.Item>
              <Descriptions.Item label="所属法人">
                {lookupResult.legalEntityName ?? '-'}
              </Descriptions.Item>
              <Descriptions.Item label="推单状态">
                {lookupResult.canPushExpense ? (
                  <Tag color="green">已就绪</Tag>
                ) : (
                  <Text type="danger">{lookupResult.blockReason}</Text>
                )}
              </Descriptions.Item>
            </Descriptions>
          )}
        </Space>
      </Modal>

      {/* 分贝通官方免登直达弹窗 */}
      <Modal
        open={jumpModalOpen}
        title="打开分贝通 · 选择审批人提交报销"
        footer={[
          <Button key="close" onClick={() => setJumpModalOpen(false)}>
            关闭
          </Button>,
        ]}
        onCancel={() => setJumpModalOpen(false)}
      >
        {jumpLoading ? (
          <Alert type="info" message="正在生成分贝通安全免登链接…" />
        ) : jumpLink ? (
          <Space direction="vertical" style={{ width: '100%' }} size={12}>
            <Text type="secondary">
              进入分贝通「费用 / 待报销」即可看到刚刚推送的费用单，选择审批人提交即可。
            </Text>
            <Space direction={isMobile ? 'vertical' : 'horizontal'} style={isMobile ? { width: '100%' } : undefined} wrap>
              {isMobile ? (
                <>
                  <Button
                    type="primary"
                    block
                    size="large"
                    icon={<ExportOutlined />}
                    href={jumpLink.h5Url}
                    target="_blank"
                    rel="noopener noreferrer"
                    disabled={jumpLink.isMock}
                  >
                    打开分贝通手机端
                  </Button>
                  <Button
                    block
                    icon={<ExportOutlined />}
                    href={jumpLink.pcUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    disabled={jumpLink.isMock}
                  >
                    打开分贝通电脑端
                  </Button>
                </>
              ) : (
                <>
                  <Button
                    type="primary"
                    icon={<ExportOutlined />}
                    href={jumpLink.pcUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    disabled={jumpLink.isMock}
                  >
                    打开分贝通电脑端
                  </Button>
                  <Button
                    icon={<ExportOutlined />}
                    href={jumpLink.h5Url}
                    target="_blank"
                    rel="noopener noreferrer"
                    disabled={jumpLink.isMock}
                  >
                    打开手机端
                  </Button>
                </>
              )}
            </Space>
          </Space>
        ) : (
          <Alert
            type="warning"
            message="请先通过右上角个人菜单切换为您本人的真实分贝通账号。"
          />
        )}
      </Modal>

      {/* 手机端完整功能抽屉菜单（含更多管理） */}
      {isMobile && (
        <>
          <Drawer
            placement="left"
            width={260}
            open={mobileMenuOpen}
            onClose={() => setMobileMenuOpen(false)}
            styles={{ body: { padding: 0 } }}
            title={
              <div>
                <div style={{ fontSize: 15, fontWeight: 700, color: '#111827' }}>AI 智能报销</div>
                <div style={{ fontSize: 11, color: '#6b7280', fontWeight: 400, marginTop: 2 }}>
                  {isDingTalkSession
                    ? '钉钉免登 · 本人模式'
                    : isMock
                      ? '本地模拟模式'
                      : '已连接分贝通'}
                </div>
              </div>
            }
          >
            <Menu
              mode="inline"
              style={{ borderRight: 0 }}
              selectedKeys={[activeKey]}
              defaultOpenKeys={['more']}
              onClick={(e) => {
                setActiveKey(e.key as MenuKey);
                setMobileMenuOpen(false);
              }}
              items={[
                { key: 'workbench', icon: <FileTextOutlined />, label: '开始报销' },
                { key: 'pool', icon: <FileDoneOutlined />, label: '我的发票' },
                { key: 'logs', icon: <HistoryOutlined />, label: '报销记录' },
                { key: 'memory', icon: <BookOutlined />, label: '凭证规范' },
                {
                  key: 'more',
                  icon: <SettingOutlined />,
                  label: '更多管理',
                  children: moreMenuChildren,
                },
              ]}
            />
          </Drawer>

          <nav className="mobile-bottom-nav" aria-label="主导航">
            {[
              { key: 'workbench' as MenuKey, icon: <FileTextOutlined />, label: '开始报销' },
              { key: 'pool' as MenuKey, icon: <FileDoneOutlined />, label: '我的发票' },
              { key: 'logs' as MenuKey, icon: <HistoryOutlined />, label: '报销记录' },
              { key: 'memory' as MenuKey, icon: <BookOutlined />, label: '凭证规范' },
            ].map((item) => (
              <button
                key={item.key}
                type="button"
                className={`mobile-bottom-nav-item ${
                  activeKey === item.key ? 'mobile-bottom-nav-item-active' : ''
                }`}
                onClick={() => setActiveKey(item.key)}
              >
                {item.icon}
                <span>{item.label}</span>
              </button>
            ))}
          </nav>
        </>
      )}
    </Layout>
  );
}
