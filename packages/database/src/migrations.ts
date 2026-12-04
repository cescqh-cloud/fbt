export const INITIAL_SQLITE_MIGRATION_ID = '001_initial';

export const INITIAL_SQLITE_SQL = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_migrations (
  id TEXT PRIMARY KEY,
  applied_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS organization_mapping (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  organization_name TEXT NOT NULL,
  legal_entity_id TEXT NOT NULL,
  legal_entity_name TEXT NOT NULL,
  tax_number TEXT,
  is_mock INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, organization_id, legal_entity_id)
);

CREATE TABLE IF NOT EXISTS employee_mapping (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  dingtalk_user_id TEXT,
  fenbeitong_employee_id TEXT,
  name TEXT NOT NULL,
  department_id TEXT NOT NULL,
  department_name TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  legal_entity_id TEXT NOT NULL,
  legal_entity_name TEXT NOT NULL,
  allowed_category_ids_json TEXT NOT NULL,
  is_mock INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, employee_id)
);

CREATE TABLE IF NOT EXISTS expense_category (
  id TEXT NOT NULL,
  environment TEXT NOT NULL,
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT NOT NULL,
  legal_entity_ids_json TEXT NOT NULL,
  version TEXT NOT NULL,
  is_mock INTEGER NOT NULL DEFAULT 1,
  synced_at TEXT NOT NULL,
  PRIMARY KEY (id, environment)
);

CREATE TABLE IF NOT EXISTS form_schema (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  category_id TEXT NOT NULL,
  legal_entity_ids_json TEXT NOT NULL,
  version TEXT NOT NULL,
  fields_json TEXT NOT NULL,
  is_mock INTEGER NOT NULL DEFAULT 1,
  synced_at TEXT NOT NULL,
  UNIQUE(environment, category_id, version)
);

CREATE TABLE IF NOT EXISTS classification_rule (
  id TEXT PRIMARY KEY,
  environment TEXT NOT NULL,
  category_id TEXT NOT NULL,
  keywords_json TEXT NOT NULL,
  goods_patterns_json TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  requires_purpose_disambiguation INTEGER NOT NULL DEFAULT 0,
  disambiguation_question TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  version TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reimbursement_task (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  legal_entity_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  status TEXT NOT NULL,
  approval_status TEXT NOT NULL DEFAULT 'NOT_SUBMITTED',
  revision INTEGER NOT NULL DEFAULT 1,
  external_reimbursement_id TEXT,
  external_approval_instance_id TEXT,
  last_error_code TEXT,
  last_error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_task_actor_env
  ON reimbursement_task(tenant_id, environment, employee_id, created_at);

CREATE TABLE IF NOT EXISTS reimbursement_draft (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  tenant_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  legal_entity_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  purpose TEXT NOT NULL DEFAULT '',
  total_amount TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY',
  schema_version TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  last_confirmation_summary_json TEXT,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS expense_item (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  draft_id TEXT NOT NULL,
  invoice_ids_json TEXT NOT NULL,
  category_id TEXT,
  purpose TEXT NOT NULL DEFAULT '',
  amount TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY',
  fields_json TEXT NOT NULL DEFAULT '{}',
  external_expense_id TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE,
  FOREIGN KEY (draft_id) REFERENCES reimbursement_draft(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_expense_item_task ON expense_item(task_id);

CREATE TABLE IF NOT EXISTS invoice_file (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  detected_mime_type TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  storage_key TEXT NOT NULL,
  derived_storage_key TEXT,
  page_count INTEGER,
  status TEXT NOT NULL,
  error_message TEXT,
  is_mock_sample INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_invoice_file_hash ON invoice_file(environment, sha256);
CREATE INDEX IF NOT EXISTS idx_invoice_file_task ON invoice_file(task_id);

CREATE TABLE IF NOT EXISTS invoice_record (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  file_ids_json TEXT NOT NULL,
  invoice_type TEXT,
  invoice_number TEXT,
  invoice_code TEXT,
  invoice_date TEXT,
  buyer_name TEXT,
  buyer_tax_number TEXT,
  seller_name TEXT,
  seller_tax_number TEXT,
  goods_name TEXT,
  amount TEXT,
  tax_amount TEXT,
  total_amount TEXT,
  currency TEXT NOT NULL DEFAULT 'CNY',
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  issues_json TEXT NOT NULL DEFAULT '[]',
  field_evidence_json TEXT NOT NULL DEFAULT '{}',
  duplicate_check_json TEXT,
  verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_invoice_record_biz_dup
  ON invoice_record(environment, invoice_number, invoice_code);
CREATE INDEX IF NOT EXISTS idx_invoice_record_task ON invoice_record(task_id);

CREATE TABLE IF NOT EXISTS task_step (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  step_type TEXT NOT NULL,
  operation_key TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  external_object_id TEXT,
  external_status TEXT,
  error_code TEXT,
  error_message TEXT,
  reconciliation_info_json TEXT,
  payload_summary_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(environment, operation_key),
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_task_step_task ON task_step(task_id, created_at);

CREATE TABLE IF NOT EXISTS confirmation_token (
  token TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  revision INTEGER NOT NULL,
  nonce TEXT NOT NULL,
  summary_hash TEXT NOT NULL,
  summary_json TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT,
  invalidated_at TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(environment, nonce),
  FOREIGN KEY (task_id) REFERENCES reimbursement_task(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS api_call_log (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  task_id TEXT,
  environment TEXT NOT NULL,
  operation TEXT NOT NULL,
  method TEXT NOT NULL,
  target TEXT NOT NULL,
  duration_ms INTEGER NOT NULL,
  success INTEGER NOT NULL,
  error_code TEXT,
  error_message TEXT,
  request_summary_json TEXT NOT NULL,
  response_summary_json TEXT NOT NULL,
  is_mock INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_call_log_task ON api_call_log(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_api_call_log_env ON api_call_log(environment, created_at);

CREATE TABLE IF NOT EXISTS classification_feedback (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  recommended_category_id TEXT,
  selected_category_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  created_at TEXT NOT NULL
);

-- M2 预留：Agent 会话与授权记忆表
CREATE TABLE IF NOT EXISTS agent_session (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  task_id TEXT,
  state_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_memory (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  layer TEXT NOT NULL,
  owner_employee_id TEXT,
  department_id TEXT,
  policy_version TEXT,
  content_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- M3 预留：消息去重与事务 Outbox 表
CREATE TABLE IF NOT EXISTS message_inbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  channel TEXT NOT NULL,
  external_message_id TEXT NOT NULL,
  sender_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  received_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, channel, external_message_id)
);

CREATE TABLE IF NOT EXISTS message_outbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  topic TEXT NOT NULL,
  dedupe_key TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, dedupe_key)
);
`;

export const SECURITY_RBAC_AUDIT_MIGRATION_ID = '003_security_rbac_audit';

export const SECURITY_RBAC_AUDIT_SQL = `
-- M1.5.1 安全加固：RBAC 角色授权表（经审计，按租户与环境隔离）
CREATE TABLE IF NOT EXISTS role_grants (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  subject_type TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  role TEXT NOT NULL,
  scope_json TEXT NOT NULL DEFAULT '{}',
  granted_by TEXT NOT NULL,
  revoked_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(tenant_id, environment, subject_type, subject_id, role)
);

CREATE INDEX IF NOT EXISTS idx_role_grants_subject
  ON role_grants(tenant_id, environment, subject_type, subject_id, revoked_at);

-- M1.5.1 安全加固：不可由普通用户删除的独立审计事件表
CREATE TABLE IF NOT EXISTS audit_events (
  id TEXT PRIMARY KEY,
  trace_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  actor_roles_json TEXT NOT NULL DEFAULT '[]',
  scope_json TEXT,
  action TEXT NOT NULL,
  object_type TEXT NOT NULL,
  object_id TEXT,
  object_version TEXT,
  result TEXT NOT NULL,
  reason TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_events_env_time
  ON audit_events(tenant_id, environment, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_actor
  ON audit_events(tenant_id, environment, actor_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_audit_events_action
  ON audit_events(tenant_id, environment, action, created_at DESC);

-- M1.5.1 安全加固：会话撤销表（登出或禁用员工后立即失效）
CREATE TABLE IF NOT EXISTS revoked_sessions (
  session_id TEXT PRIMARY KEY,
  revoked_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_revoked_sessions_exp
  ON revoked_sessions(expires_at);
`;

export const ORCHESTRATION_RUNS_MIGRATION_ID = '004_m152_orchestration_runs';

export const ORCHESTRATION_RUNS_SQL = `
-- M1.5.2：统一确定性报销分析运行记录（支持乐观锁丢弃过期结果与 inputHash 去重）
CREATE TABLE IF NOT EXISTS analysis_runs (
  id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES reimbursement_task(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  applied_revision INTEGER,
  input_hash TEXT NOT NULL,
  stage TEXT NOT NULL,
  status TEXT NOT NULL,
  deduplicated INTEGER NOT NULL DEFAULT 0,
  summary TEXT NOT NULL DEFAULT '',
  result_json TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  model_trace_id TEXT,
  error_code TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_analysis_runs_task_time
  ON analysis_runs(task_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_analysis_runs_task_hash
  ON analysis_runs(task_id, input_hash, status);
`;

export const LEARNING_GOVERNANCE_MIGRATION_ID = '005_m153_learning_governance_usage';

export const LEARNING_GOVERNANCE_SQL = `
-- M1.5.3：模型调用与 Token/成本治理统计表
CREATE TABLE IF NOT EXISTS model_usage (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  employee_id TEXT NOT NULL,
  task_id TEXT,
  trace_id TEXT NOT NULL,
  model TEXT NOT NULL,
  provider TEXT NOT NULL,
  prompt_version TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  cached_tokens INTEGER,
  token_usage_source TEXT NOT NULL DEFAULT 'unknown',
  latency_ms INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  cost_estimate_cny REAL,
  cost_estimate_source TEXT NOT NULL DEFAULT 'unknown',
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_model_usage_emp_day
  ON model_usage(tenant_id, environment, employee_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_model_usage_env_time
  ON model_usage(tenant_id, environment, created_at DESC);
`;

export const ASYNC_JOBS_MIGRATION_ID = '006_m154_async_jobs';

export const ASYNC_JOBS_SQL = `
-- M1.5.4：持久化异步任务表（原子领取、租约回收、幂等去重、崩溃恢复）
CREATE TABLE IF NOT EXISTS async_jobs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  environment TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  task_id TEXT,
  type TEXT NOT NULL,
  dedupe_key TEXT,
  payload_ref_json TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 3,
  next_run_at TEXT NOT NULL,
  lease_owner TEXT,
  lease_until TEXT,
  trace_id TEXT NOT NULL,
  last_error TEXT,
  result_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_async_jobs_claim
  ON async_jobs(environment, state, next_run_at, created_at);

CREATE INDEX IF NOT EXISTS idx_async_jobs_actor_state
  ON async_jobs(tenant_id, environment, actor_id, state);

CREATE INDEX IF NOT EXISTS idx_async_jobs_task
  ON async_jobs(task_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS idx_async_jobs_active_dedupe
  ON async_jobs(tenant_id, environment, dedupe_key)
  WHERE dedupe_key IS NOT NULL AND state IN ('pending', 'running', 'retry_wait', 'reconcile_required');
`;

export const PUBLIC_FILE_TOKENS_MIGRATION_ID = '007_persistent_public_file_tokens';

export const PUBLIC_FILE_TOKENS_SQL = `
-- 持久化公网文件令牌表：适配分贝通 ocr_sync (source_type=1) 长期保存 image_url 供异步归档与财务审批人预览，
-- 服务重启/热更新不丢失，采用 256-bit 不可预测随机令牌保障安全。
CREATE TABLE IF NOT EXISTS public_file_tokens (
  token TEXT PRIMARY KEY,
  storage_key TEXT NOT NULL,
  file_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  remaining_uses INTEGER,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_public_file_tokens_storage_key
  ON public_file_tokens(storage_key, expires_at DESC);
`;
