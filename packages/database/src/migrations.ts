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
