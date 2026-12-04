import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AppError,
  buildTaskDisplayTitle,
  TASK_STATUS_LABELS,
  type ActorContext,
  type AgentMemoryRecord,
  type AgentSessionMessage,
  type AgentSessionRecord,
  type AnalysisRunRecord,
  type AnalysisRunStatus,
  type AnalysisSuggestedPatch,
  type ApiCallLogRecord,
  type ApprovalStatus,
  type AsyncJobRecord,
  type AsyncJobState,
  type AsyncJobType,
  type AuditEventRecord,
  type AuditResult,
  type ClassificationFeedback,
  type ClassificationRule,
  type EmployeeProfile,
  type Environment,
  type ExpenseCategory,
  type ExpenseItem,
  type FeedbackOutcomeStatus,
  type FormSchema,
  type Invoice,
  type InvoiceFileRecord,
  type MemoryLayer,
  type MemoryScope,
  type MemoryStatus,
  type ModelUsageRecord,
  type ModelUsageStatus,
  type OrchestrationStage,
  type PrincipalScope,
  type ReimbursementDraft,
  type ReimbursementEventGroup,
  type ReimbursementTaskRecord,
  type ReviewIssue,
  type ReviewQuestion,
  type Role,
  type RoleGrantRecord,
  type RoleGrantSubjectType,
  type StepStatus,
  type TaskStatus,
  type TaskStepRecord,
} from '@ai-reimbursement/shared';
import {
  ASYNC_JOBS_MIGRATION_ID,
  ASYNC_JOBS_SQL,
  INITIAL_SQLITE_MIGRATION_ID,
  INITIAL_SQLITE_SQL,
  LEARNING_GOVERNANCE_MIGRATION_ID,
  LEARNING_GOVERNANCE_SQL,
  ORCHESTRATION_RUNS_MIGRATION_ID,
  ORCHESTRATION_RUNS_SQL,
  PUBLIC_FILE_TOKENS_MIGRATION_ID,
  PUBLIC_FILE_TOKENS_SQL,
  SECURITY_RBAC_AUDIT_MIGRATION_ID,
  SECURITY_RBAC_AUDIT_SQL,
} from './migrations.js';
import { InvoicePoolRepository, INVOICE_POOL_SQL } from './invoice-pool-repository.js';
import {
  buildMockCategories,
  buildMockClassificationRules,
  buildMockEmployees,
  buildMockFormSchemas,
  buildMockOrganizations,
} from './seed.js';
import type {
  ConfirmationTokenRecord,
  OrganizationRecord,
  PublicFileTokenRecord,
  ReimbursementRepository,
} from './types.js';

function resolveSqlitePath(databaseUrl: string): string {
  if (databaseUrl === ':memory:' || databaseUrl === 'file::memory:') {
    return ':memory:';
  }
  const stripped = databaseUrl.startsWith('file:') ? databaseUrl.slice(5) : databaseUrl;
  const fullPath = resolve(stripped);
  mkdirSync(dirname(fullPath), { recursive: true });
  return fullPath;
}

function nowIso(): string {
  return new Date().toISOString();
}

export class SqliteReimbursementRepository implements ReimbursementRepository {
  private readonly db: DatabaseSync;
  private txDepth = 0;
  readonly invoicePool: InvoicePoolRepository;

  constructor(databaseUrl: string) {
    const dbPath = resolveSqlitePath(databaseUrl);
    this.db = new DatabaseSync(dbPath);
    this.invoicePool = new InvoicePoolRepository(this.db);
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      this.db.exec('PRAGMA synchronous = NORMAL;');
    }
  }

  close(): void {
    this.db.close();
  }

  migrate(): void {
    this.db.exec(INITIAL_SQLITE_SQL);
    this.db.exec(INVOICE_POOL_SQL);
    this.db.exec(SECURITY_RBAC_AUDIT_SQL);
    this.db.exec(ORCHESTRATION_RUNS_SQL);
    this.db.exec(LEARNING_GOVERNANCE_SQL);
    this.db.exec(ASYNC_JOBS_SQL);
    this.db.exec(PUBLIC_FILE_TOKENS_SQL);

    const ensureColumn = (table: string, col: string, defSql: string) => {
      const cols = this.db
        .prepare(`PRAGMA table_info(${table})`)
        .all() as Array<{ name?: string }>;
      if (!cols.some((c) => c.name === col)) {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${defSql};`);
      }
    };

    // 003：归档列
    ensureColumn('reimbursement_task', 'archived_at', 'TEXT');

    // 004：草稿附属事件归组与员工已确认字段保护列
    ensureColumn('reimbursement_draft', 'events_json', 'TEXT');
    ensureColumn('reimbursement_draft', 'confirmed_fields_json', 'TEXT');

    // 005：记忆治理与生命周期列（全向后兼容旧记录）
    ensureColumn('agent_memory', 'status', "TEXT NOT NULL DEFAULT 'ACTIVE'");
    ensureColumn('agent_memory', 'scope_json', 'TEXT');
    ensureColumn('agent_memory', 'source_type', 'TEXT');
    ensureColumn('agent_memory', 'source_id', 'TEXT');
    ensureColumn('agent_memory', 'evidence_count', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('agent_memory', 'last_used_at', 'TEXT');
    ensureColumn('agent_memory', 'last_confirmed_at', 'TEXT');
    ensureColumn('agent_memory', 'expires_at', 'TEXT');
    ensureColumn('agent_memory', 'reviewer_id', 'TEXT');
    ensureColumn('agent_memory', 'revision', 'INTEGER NOT NULL DEFAULT 1');
    ensureColumn('agent_memory', 'valid_from', 'TEXT');
    ensureColumn('agent_memory', 'valid_to', 'TEXT');

    // 005：扩展分类反馈学习与财务标注列（不覆盖旧记录）
    ensureColumn('classification_feedback', 'candidates_json', 'TEXT');
    ensureColumn('classification_feedback', 'evidence_json', 'TEXT');
    ensureColumn('classification_feedback', 'model_version', 'TEXT');
    ensureColumn('classification_feedback', 'prompt_version', 'TEXT');
    ensureColumn('classification_feedback', 'outcome_status', "TEXT NOT NULL DEFAULT 'UNKNOWN'");
    ensureColumn('classification_feedback', 'reason_code', 'TEXT');
    ensureColumn('classification_feedback', 'scenario', 'TEXT');
    ensureColumn('classification_feedback', 'event_id', 'TEXT');
    ensureColumn('classification_feedback', 'revision', 'INTEGER');
    ensureColumn('classification_feedback', 'dedupe_key', 'TEXT');
    ensureColumn('classification_feedback', 'reviewed_by', 'TEXT');
    ensureColumn('classification_feedback', 'reviewed_at', 'TEXT');
    this.db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS idx_feedback_dedupe ON classification_feedback(environment, dedupe_key) WHERE dedupe_key IS NOT NULL;'
    );

    const appliedAt = nowIso();
    const recordMigration = this.db.prepare(
      'INSERT OR IGNORE INTO schema_migrations (id, applied_at) VALUES (?, ?)'
    );
    recordMigration.run(INITIAL_SQLITE_MIGRATION_ID, appliedAt);
    recordMigration.run('002_personal_invoice_pool', appliedAt);
    recordMigration.run(SECURITY_RBAC_AUDIT_MIGRATION_ID, appliedAt);
    recordMigration.run(ORCHESTRATION_RUNS_MIGRATION_ID, appliedAt);
    recordMigration.run(LEARNING_GOVERNANCE_MIGRATION_ID, appliedAt);
    recordMigration.run(ASYNC_JOBS_MIGRATION_ID, appliedAt);
    recordMigration.run(PUBLIC_FILE_TOKENS_MIGRATION_ID, appliedAt);
  }

  seedMockDefaults(): void {
    const now = nowIso();
    this.withTransaction(() => {
      const insertOrg = this.db.prepare(`
        INSERT OR IGNORE INTO organization_mapping (
          id, tenant_id, environment, organization_id, organization_name,
          legal_entity_id, legal_entity_name, tax_number, is_mock, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const org of buildMockOrganizations()) {
        insertOrg.run(
          org.id,
          org.tenantId,
          org.environment,
          org.organizationId,
          org.organizationName,
          org.legalEntityId,
          org.legalEntityName,
          org.taxNumber,
          org.isMock ? 1 : 0,
          now,
          now
        );
      }

      const insertEmp = this.db.prepare(`
        INSERT OR IGNORE INTO employee_mapping (
          id, tenant_id, environment, employee_id, dingtalk_user_id, fenbeitong_employee_id,
          name, department_id, department_name, organization_id, legal_entity_id, legal_entity_name,
          allowed_category_ids_json, is_mock, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const emp of buildMockEmployees()) {
        insertEmp.run(
          `EMPMAP-${emp.employeeId}`,
          emp.tenantId,
          'mock',
          emp.employeeId,
          null,
          emp.employeeId,
          emp.name,
          emp.departmentId,
          emp.departmentName,
          emp.organizationId,
          emp.legalEntityId,
          emp.legalEntityName,
          JSON.stringify(emp.allowedCategoryIds),
          1,
          now,
          now
        );
      }

      this.upsertCategories(buildMockCategories(now));
      this.upsertFormSchemas(buildMockFormSchemas(now));

      const ruleExists = this.db
        .prepare('SELECT COUNT(*) as cnt FROM classification_rule WHERE environment = ?')
        .get('mock') as { cnt: number };
      if (ruleExists.cnt === 0) {
        for (const rule of buildMockClassificationRules(now)) {
          this.upsertClassificationRule(rule);
        }
      }
    });
  }

  withTransaction<T>(fn: () => T): T {
    const isTopLevel = this.txDepth === 0;
    const savepoint = `sp_${this.txDepth + 1}`;
    this.txDepth += 1;
    try {
      this.db.exec(isTopLevel ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${savepoint}`);
      const result = fn();
      this.db.exec(isTopLevel ? 'COMMIT' : `RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      this.db.exec(isTopLevel ? 'ROLLBACK' : `ROLLBACK TO SAVEPOINT ${savepoint}`);
      throw error;
    } finally {
      this.txDepth -= 1;
    }
  }

  listEmployees(environment: Environment, tenantId: string): EmployeeProfile[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM employee_mapping
         WHERE environment = ? AND tenant_id = ?
         ORDER BY employee_id ASC`
      )
      .all(environment, tenantId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEmployee(r));
  }

  getEmployee(
    environment: Environment,
    tenantId: string,
    employeeId: string
  ): EmployeeProfile | null {
    const row = this.db
      .prepare(
        `SELECT * FROM employee_mapping
         WHERE environment = ? AND tenant_id = ? AND employee_id = ?`
      )
      .get(environment, tenantId, employeeId) as Record<string, unknown> | undefined;
    return row ? this.mapEmployee(row) : null;
  }

  getEmployeeByDingTalkUserId(
    environment: Environment,
    tenantId: string,
    dingtalkUserId: string
  ): EmployeeProfile | null {
    const row = this.db
      .prepare(
        `SELECT * FROM employee_mapping
         WHERE environment = ? AND tenant_id = ? AND dingtalk_user_id = ?
         LIMIT 1`
      )
      .get(environment, tenantId, dingtalkUserId) as Record<string, unknown> | undefined;
    return row ? this.mapEmployee(row) : null;
  }

  bindEmployeeDingTalkUserId(
    environment: Environment,
    tenantId: string,
    employeeId: string,
    dingtalkUserId: string
  ): void {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE employee_mapping
         SET dingtalk_user_id = ?, updated_at = ?
         WHERE environment = ? AND tenant_id = ? AND employee_id = ?`
      )
      .run(dingtalkUserId, now, environment, tenantId, employeeId);
  }

  listOrganizations(environment: Environment, tenantId: string): OrganizationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM organization_mapping
         WHERE environment = ? AND tenant_id = ?
         ORDER BY legal_entity_id ASC`
      )
      .all(environment, tenantId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      organizationId: String(r.organization_id),
      organizationName: String(r.organization_name),
      legalEntityId: String(r.legal_entity_id),
      legalEntityName: String(r.legal_entity_name),
      taxNumber: r.tax_number ? String(r.tax_number) : null,
      isMock: Number(r.is_mock) === 1,
    }));
  }

  upsertOrganizations(orgs: OrganizationRecord[]): void {
    const now = nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO organization_mapping (
        id, tenant_id, environment, organization_id, organization_name,
        legal_entity_id, legal_entity_name, tax_number, is_mock, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, environment, organization_id, legal_entity_id) DO UPDATE SET
        organization_name = excluded.organization_name,
        legal_entity_name = excluded.legal_entity_name,
        tax_number = excluded.tax_number,
        is_mock = excluded.is_mock,
        updated_at = excluded.updated_at
    `);
    for (const org of orgs) {
      stmt.run(
        org.id,
        org.tenantId,
        org.environment,
        org.organizationId,
        org.organizationName,
        org.legalEntityId,
        org.legalEntityName,
        org.taxNumber,
        org.isMock ? 1 : 0,
        now,
        now
      );
    }
  }

  upsertEmployees(environment: Environment, employees: EmployeeProfile[]): void {
    const now = nowIso();
    const stmt = this.db.prepare(`
      INSERT INTO employee_mapping (
        id, tenant_id, environment, employee_id, dingtalk_user_id, fenbeitong_employee_id,
        name, department_id, department_name, organization_id, legal_entity_id, legal_entity_name,
        allowed_category_ids_json, is_mock, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, environment, employee_id) DO UPDATE SET
        name = excluded.name,
        department_id = excluded.department_id,
        department_name = excluded.department_name,
        organization_id = excluded.organization_id,
        legal_entity_id = excluded.legal_entity_id,
        legal_entity_name = excluded.legal_entity_name,
        allowed_category_ids_json = excluded.allowed_category_ids_json,
        is_mock = excluded.is_mock,
        updated_at = excluded.updated_at
    `);
    for (const emp of employees) {
      stmt.run(
        `EMPMAP-${environment}-${emp.employeeId}`,
        emp.tenantId,
        environment,
        emp.employeeId,
        null,
        emp.employeeId,
        emp.name,
        emp.departmentId,
        emp.departmentName,
        emp.organizationId,
        emp.legalEntityId,
        emp.legalEntityName,
        JSON.stringify(emp.allowedCategoryIds),
        emp.isMock ? 1 : 0,
        now,
        now
      );
    }
  }

  listCategories(environment: Environment, legalEntityId?: string): ExpenseCategory[] {
    const rows = this.db
      .prepare('SELECT * FROM expense_category WHERE environment = ? ORDER BY code ASC')
      .all(environment) as Array<Record<string, unknown>>;
    const all = rows.map((r) => this.mapCategory(r));
    if (!legalEntityId) return all;
    return all.filter(
      (c) => c.legalEntityIds.length === 0 || c.legalEntityIds.includes(legalEntityId)
    );
  }

  getCategory(environment: Environment, categoryId: string): ExpenseCategory | null {
    const row = this.db
      .prepare('SELECT * FROM expense_category WHERE environment = ? AND id = ?')
      .get(environment, categoryId) as Record<string, unknown> | undefined;
    return row ? this.mapCategory(row) : null;
  }

  upsertCategories(categories: ExpenseCategory[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO expense_category (
        id, environment, code, name, description, legal_entity_ids_json, version, is_mock, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id, environment) DO UPDATE SET
        code = excluded.code,
        name = excluded.name,
        description = excluded.description,
        legal_entity_ids_json = excluded.legal_entity_ids_json,
        version = excluded.version,
        is_mock = excluded.is_mock,
        synced_at = excluded.synced_at
    `);
    for (const cat of categories) {
      stmt.run(
        cat.id,
        cat.environment,
        cat.code,
        cat.name,
        cat.description,
        JSON.stringify(cat.legalEntityIds),
        cat.version,
        cat.isMock ? 1 : 0,
        cat.syncedAt
      );
    }
  }

  listFormSchemas(environment: Environment, categoryId?: string): FormSchema[] {
    const rows = categoryId
      ? (this.db
          .prepare(
            'SELECT * FROM form_schema WHERE environment = ? AND category_id = ? ORDER BY synced_at DESC'
          )
          .all(environment, categoryId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM form_schema WHERE environment = ? ORDER BY category_id ASC')
          .all(environment) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapFormSchema(r));
  }

  getFormSchema(environment: Environment, categoryId: string): FormSchema | null {
    const row = this.db
      .prepare(
        'SELECT * FROM form_schema WHERE environment = ? AND category_id = ? ORDER BY synced_at DESC LIMIT 1'
      )
      .get(environment, categoryId) as Record<string, unknown> | undefined;
    return row ? this.mapFormSchema(row) : null;
  }

  upsertFormSchemas(schemas: FormSchema[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO form_schema (
        id, environment, category_id, legal_entity_ids_json, version, fields_json, is_mock, synced_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(environment, category_id, version) DO UPDATE SET
        legal_entity_ids_json = excluded.legal_entity_ids_json,
        fields_json = excluded.fields_json,
        is_mock = excluded.is_mock,
        synced_at = excluded.synced_at
    `);
    for (const s of schemas) {
      stmt.run(
        s.id,
        s.environment,
        s.categoryId,
        JSON.stringify(s.legalEntityIds),
        s.version,
        JSON.stringify(s.fields),
        s.isMock ? 1 : 0,
        s.syncedAt
      );
    }
  }

  listClassificationRules(environment: Environment): ClassificationRule[] {
    const rows = this.db
      .prepare(
        'SELECT * FROM classification_rule WHERE environment = ? ORDER BY priority ASC, id ASC'
      )
      .all(environment) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      environment: r.environment as Environment,
      categoryId: String(r.category_id),
      keywords: JSON.parse(String(r.keywords_json)) as string[],
      goodsPatterns: JSON.parse(String(r.goods_patterns_json)) as string[],
      priority: Number(r.priority),
      requiresPurposeDisambiguation: Number(r.requires_purpose_disambiguation) === 1,
      disambiguationQuestion: r.disambiguation_question
        ? String(r.disambiguation_question)
        : null,
      enabled: Number(r.enabled) === 1,
      version: String(r.version),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertClassificationRule(rule: ClassificationRule): void {
    this.db
      .prepare(
        `INSERT INTO classification_rule (
          id, environment, category_id, keywords_json, goods_patterns_json,
          priority, requires_purpose_disambiguation, disambiguation_question,
          enabled, version, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          category_id = excluded.category_id,
          keywords_json = excluded.keywords_json,
          goods_patterns_json = excluded.goods_patterns_json,
          priority = excluded.priority,
          requires_purpose_disambiguation = excluded.requires_purpose_disambiguation,
          disambiguation_question = excluded.disambiguation_question,
          enabled = excluded.enabled,
          version = excluded.version,
          updated_at = excluded.updated_at`
      )
      .run(
        rule.id,
        rule.environment,
        rule.categoryId,
        JSON.stringify(rule.keywords),
        JSON.stringify(rule.goodsPatterns),
        rule.priority,
        rule.requiresPurposeDisambiguation ? 1 : 0,
        rule.disambiguationQuestion,
        rule.enabled ? 1 : 0,
        rule.version,
        rule.updatedAt
      );
  }

  deleteClassificationRule(environment: Environment, ruleId: string): boolean {
    const res = this.db
      .prepare('DELETE FROM classification_rule WHERE environment = ? AND id = ?')
      .run(environment, ruleId);
    return Number(res.changes) > 0;
  }

  createTaskWithDraft(task: ReimbursementTaskRecord, draft: ReimbursementDraft): void {
    this.withTransaction(() => {
      this.db
        .prepare(
          `INSERT INTO reimbursement_task (
            id, tenant_id, employee_id, organization_id, legal_entity_id, environment,
            status, approval_status, revision, external_reimbursement_id,
            external_approval_instance_id, last_error_code, last_error_message,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          task.id,
          task.tenantId,
          task.employeeId,
          task.organizationId,
          task.legalEntityId,
          task.environment,
          task.status,
          task.approvalStatus,
          task.revision,
          task.externalReimbursementId,
          task.externalApprovalInstanceId,
          task.lastErrorCode,
          task.lastErrorMessage,
          task.createdAt,
          task.updatedAt
        );

      this.db
        .prepare(
          `INSERT INTO reimbursement_draft (
            id, task_id, revision, tenant_id, employee_id, organization_id, legal_entity_id,
            environment, purpose, total_amount, currency, schema_version, policy_version,
            last_confirmation_summary_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          draft.id,
          draft.taskId,
          draft.revision,
          draft.actor.tenantId,
          draft.actor.employeeId,
          draft.actor.organizationId,
          draft.actor.legalEntityId,
          draft.actor.environment,
          draft.purpose,
          draft.totalAmount,
          draft.currency,
          draft.schemaVersion,
          draft.policyVersion,
          null,
          draft.updatedAt
        );

      this.replaceDraftItems(draft.taskId, draft.id, draft.items, draft.updatedAt);
    });
  }

  private readonly taskSummarySelectSql = `
    SELECT
      t.*,
      d.purpose AS draft_purpose,
      d.total_amount AS draft_total_amount,
      (
        SELECT c.name
        FROM expense_item ei
        LEFT JOIN expense_category c
          ON c.id = ei.category_id AND c.environment = t.environment
        WHERE ei.task_id = t.id
        ORDER BY ei.sort_order ASC
        LIMIT 1
      ) AS primary_category_name,
      (
        SELECT COUNT(*)
        FROM invoice_record ir
        WHERE ir.task_id = t.id
      ) AS invoice_count,
      (
        SELECT ir.goods_name
        FROM invoice_record ir
        WHERE ir.task_id = t.id
        ORDER BY ir.created_at ASC
        LIMIT 1
      ) AS first_goods_name,
      (
        SELECT ir.invoice_date
        FROM invoice_record ir
        WHERE ir.task_id = t.id
        ORDER BY ir.created_at ASC
        LIMIT 1
      ) AS first_invoice_date
    FROM reimbursement_task t
    LEFT JOIN reimbursement_draft d ON d.task_id = t.id
  `;

  getTask(taskId: string): ReimbursementTaskRecord | null {
    const row = this.db
      .prepare(`${this.taskSummarySelectSql} WHERE t.id = ?`)
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapTask(row) : null;
  }

  listTasks(
    actor: ActorContext,
    options?: { includeArchived?: boolean }
  ): ReimbursementTaskRecord[] {
    const archiveClause = options?.includeArchived ? '' : ' AND t.archived_at IS NULL';
    const rows = this.db
      .prepare(
        `${this.taskSummarySelectSql}
         WHERE t.tenant_id = ? AND t.environment = ? AND t.employee_id = ?${archiveClause}
         ORDER BY t.created_at DESC`
      )
      .all(actor.tenantId, actor.environment, actor.employeeId) as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.mapTask(r));
  }

  listUnfinishedTasks(environment: Environment): ReimbursementTaskRecord[] {
    const rows = this.db
      .prepare(
        `${this.taskSummarySelectSql}
         WHERE t.environment = ? AND t.archived_at IS NULL AND t.status IN ('QUEUED', 'EXECUTING')
         ORDER BY t.updated_at ASC`
      )
      .all(environment) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTask(r));
  }

  archiveTask(taskId: string): boolean {
    return this.withTransaction(() => {
      const existing = this.getTask(taskId);
      if (!existing) return false;
      const now = nowIso();
      // 同步将个人发票池中关联该任务的票据固化为已使用状态，防止归档后被重复选票
      this.db
        .prepare(
          `UPDATE invoice_pool_asset
           SET used_task_id = COALESCE(used_task_id, ?),
               used_task_status = COALESCE(used_task_status, ?),
               used_approval_status = COALESCE(used_approval_status, ?),
               updated_at = ?
           WHERE linked_task_id = ?`
        )
        .run(
          existing.id,
          existing.status,
          existing.approvalStatus,
          now,
          existing.id
        );
      const res = this.db
        .prepare(
          `UPDATE reimbursement_task
           SET archived_at = COALESCE(archived_at, ?), updated_at = ?
           WHERE id = ?`
        )
        .run(now, now, taskId);
      return Number(res.changes) > 0;
    });
  }

  deleteTask(taskId: string): boolean {
    return this.withTransaction(() => {
      this.db.prepare('DELETE FROM agent_session WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM classification_feedback WHERE task_id = ?').run(taskId);
      this.db.prepare('DELETE FROM api_call_log WHERE task_id = ?').run(taskId);
      const res = this.db.prepare('DELETE FROM reimbursement_task WHERE id = ?').run(taskId);
      return Number(res.changes) > 0;
    });
  }

  updateTaskStatus(
    taskId: string,
    status: TaskStatus,
    options?: {
      expectedRevision?: number;
      bumpRevision?: boolean;
      approvalStatus?: ApprovalStatus;
      externalReimbursementId?: string | null;
      externalApprovalInstanceId?: string | null;
      lastErrorCode?: string | null;
      lastErrorMessage?: string | null;
    }
  ): ReimbursementTaskRecord {
    const existing = this.getTask(taskId);
    if (!existing) {
      throw new AppError('NOT_FOUND', `任务不存在: ${taskId}`);
    }
    if (
      options?.expectedRevision !== undefined &&
      existing.revision !== options.expectedRevision
    ) {
      throw new AppError(
        'CONFLICT_ERROR',
        `任务版本冲突：期望 revision=${options.expectedRevision}，当前 revision=${existing.revision}`
      );
    }

    const nextRevision = options?.bumpRevision ? existing.revision + 1 : existing.revision;
    const now = nowIso();
    const res = this.db
      .prepare(
        `UPDATE reimbursement_task
         SET status = ?,
             approval_status = ?,
             revision = ?,
             external_reimbursement_id = ?,
             external_approval_instance_id = ?,
             last_error_code = ?,
             last_error_message = ?,
             updated_at = ?
         WHERE id = ? AND revision = ?`
      )
      .run(
        status,
        options?.approvalStatus ?? existing.approvalStatus,
        nextRevision,
        options?.externalReimbursementId !== undefined
          ? options.externalReimbursementId
          : existing.externalReimbursementId,
        options?.externalApprovalInstanceId !== undefined
          ? options.externalApprovalInstanceId
          : existing.externalApprovalInstanceId,
        options?.lastErrorCode !== undefined ? options.lastErrorCode : existing.lastErrorCode,
        options?.lastErrorMessage !== undefined
          ? options.lastErrorMessage
          : existing.lastErrorMessage,
        now,
        taskId,
        existing.revision
      );

    if (Number(res.changes) === 0) {
      throw new AppError('CONFLICT_ERROR', '任务状态并发更新冲突，请刷新后重试');
    }

    return this.getTask(taskId)!;
  }

  getDraftByTaskId(taskId: string): ReimbursementDraft | null {
    const row = this.db
      .prepare('SELECT * FROM reimbursement_draft WHERE task_id = ?')
      .get(taskId) as Record<string, unknown> | undefined;
    if (!row) return null;

    const itemRows = this.db
      .prepare(
        'SELECT * FROM expense_item WHERE draft_id = ? ORDER BY sort_order ASC, id ASC'
      )
      .all(String(row.id)) as Array<Record<string, unknown>>;

    const items: ExpenseItem[] = itemRows.map((ir) => ({
      id: String(ir.id),
      invoiceIds: JSON.parse(String(ir.invoice_ids_json)) as string[],
      categoryId: ir.category_id ? String(ir.category_id) : null,
      purpose: String(ir.purpose ?? ''),
      amount: ir.amount !== null && ir.amount !== undefined ? String(ir.amount) : null,
      currency: String(ir.currency ?? 'CNY'),
      fields: JSON.parse(String(ir.fields_json || '{}')) as Record<string, unknown>,
      externalExpenseId: ir.external_expense_id ? String(ir.external_expense_id) : null,
    }));

    return {
      id: String(row.id),
      taskId: String(row.task_id),
      revision: Number(row.revision),
      actor: {
        tenantId: String(row.tenant_id),
        employeeId: String(row.employee_id),
        organizationId: String(row.organization_id),
        legalEntityId: String(row.legal_entity_id),
        environment: row.environment as Environment,
      },
      purpose: String(row.purpose ?? ''),
      items,
      totalAmount:
        row.total_amount !== null && row.total_amount !== undefined
          ? String(row.total_amount)
          : null,
      currency: String(row.currency ?? 'CNY'),
      schemaVersion: String(row.schema_version),
      policyVersion: String(row.policy_version),
      updatedAt: String(row.updated_at),
      events: row.events_json
        ? (JSON.parse(String(row.events_json)) as ReimbursementEventGroup[])
        : undefined,
      confirmedFields: row.confirmed_fields_json
        ? (JSON.parse(String(row.confirmed_fields_json)) as string[])
        : undefined,
    };
  }

  saveDraftWithOptimisticLock(
    draft: ReimbursementDraft,
    expectedRevision: number
  ): ReimbursementDraft {
    return this.withTransaction(() => {
      const nextRevision = expectedRevision + 1;
      const now = nowIso();
      const eventsJson =
        draft.events !== undefined ? JSON.stringify(draft.events) : null;
      const confirmedFieldsJson =
        draft.confirmedFields !== undefined
          ? JSON.stringify([...new Set(draft.confirmedFields)])
          : null;

      const resDraft = this.db
        .prepare(
          `UPDATE reimbursement_draft
           SET revision = ?,
               legal_entity_id = ?,
               purpose = ?,
               total_amount = ?,
               currency = ?,
               schema_version = ?,
               policy_version = ?,
               events_json = COALESCE(?, events_json),
               confirmed_fields_json = COALESCE(?, confirmed_fields_json),
               updated_at = ?
           WHERE id = ? AND task_id = ? AND revision = ?`
        )
        .run(
          nextRevision,
          draft.actor.legalEntityId,
          draft.purpose,
          draft.totalAmount,
          draft.currency,
          draft.schemaVersion,
          draft.policyVersion,
          eventsJson,
          confirmedFieldsJson,
          now,
          draft.id,
          draft.taskId,
          expectedRevision
        );

      if (Number(resDraft.changes) === 0) {
        throw new AppError(
          'CONFLICT_ERROR',
          `草稿版本冲突（乐观锁校验失败），期望 revision=${expectedRevision}`
        );
      }

      const resTask = this.db
        .prepare(
          `UPDATE reimbursement_task
           SET revision = ?,
               legal_entity_id = ?,
               updated_at = ?
           WHERE id = ? AND revision = ?`
        )
        .run(nextRevision, draft.actor.legalEntityId, now, draft.taskId, expectedRevision);

      if (Number(resTask.changes) === 0) {
        throw new AppError(
          'CONFLICT_ERROR',
          `任务版本冲突（乐观锁校验失败），期望 revision=${expectedRevision}`
        );
      }

      this.replaceDraftItems(draft.taskId, draft.id, draft.items, now);
      return this.getDraftByTaskId(draft.taskId)!;
    });
  }

  updateExpenseItemExternalId(itemId: string, externalExpenseId: string): void {
    this.db
      .prepare('UPDATE expense_item SET external_expense_id = ?, updated_at = ? WHERE id = ?')
      .run(externalExpenseId, nowIso(), itemId);
  }

  insertInvoiceFile(file: InvoiceFileRecord): void {
    this.db
      .prepare(
        `INSERT INTO invoice_file (
          id, task_id, environment, original_name, mime_type, detected_mime_type,
          size_bytes, sha256, storage_key, derived_storage_key, page_count,
          status, error_message, is_mock_sample, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        file.id,
        file.taskId,
        file.environment,
        file.originalName,
        file.mimeType,
        file.detectedMimeType,
        file.sizeBytes,
        file.sha256,
        file.storageKey,
        file.derivedStorageKey,
        file.pageCount,
        file.status,
        file.errorMessage,
        file.isMockSample ? 1 : 0,
        file.createdAt
      );
  }

  listInvoiceFilesByTask(taskId: string): InvoiceFileRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM invoice_file WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvoiceFile(r));
  }

  getInvoiceFile(fileId: string): InvoiceFileRecord | null {
    const row = this.db
      .prepare('SELECT * FROM invoice_file WHERE id = ?')
      .get(fileId) as Record<string, unknown> | undefined;
    return row ? this.mapInvoiceFile(row) : null;
  }

  updateInvoiceFileStatus(
    fileId: string,
    status: InvoiceFileRecord['status'],
    errorMessage: string | null,
    derivedStorageKey?: string | null
  ): void {
    if (derivedStorageKey !== undefined) {
      this.db
        .prepare(
          'UPDATE invoice_file SET status = ?, error_message = ?, derived_storage_key = ? WHERE id = ?'
        )
        .run(status, errorMessage, derivedStorageKey, fileId);
    } else {
      this.db
        .prepare('UPDATE invoice_file SET status = ?, error_message = ? WHERE id = ?')
        .run(status, errorMessage, fileId);
    }
  }

  findFilesBySha256(
    environment: Environment,
    sha256: string,
    excludeTaskId?: string
  ): InvoiceFileRecord[] {
    const rows = excludeTaskId
      ? (this.db
          .prepare(
            'SELECT * FROM invoice_file WHERE environment = ? AND sha256 = ? AND task_id != ?'
          )
          .all(environment, sha256, excludeTaskId) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM invoice_file WHERE environment = ? AND sha256 = ?')
          .all(environment, sha256) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapInvoiceFile(r));
  }

  upsertInvoiceRecord(invoice: Invoice): void {
    const task = this.getTask(invoice.taskId);
    if (!task) {
      throw new AppError('NOT_FOUND', `任务不存在: ${invoice.taskId}`);
    }
    this.db
      .prepare(
        `INSERT INTO invoice_record (
          id, task_id, environment, file_ids_json, invoice_type, invoice_number,
          invoice_code, invoice_date, buyer_name, buyer_tax_number, seller_name,
          seller_tax_number, goods_name, amount, tax_amount, total_amount, currency,
          source, status, issues_json, field_evidence_json, duplicate_check_json,
          verification_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          file_ids_json = excluded.file_ids_json,
          invoice_type = excluded.invoice_type,
          invoice_number = excluded.invoice_number,
          invoice_code = excluded.invoice_code,
          invoice_date = excluded.invoice_date,
          buyer_name = excluded.buyer_name,
          buyer_tax_number = excluded.buyer_tax_number,
          seller_name = excluded.seller_name,
          seller_tax_number = excluded.seller_tax_number,
          goods_name = excluded.goods_name,
          amount = excluded.amount,
          tax_amount = excluded.tax_amount,
          total_amount = excluded.total_amount,
          currency = excluded.currency,
          source = excluded.source,
          status = excluded.status,
          issues_json = excluded.issues_json,
          field_evidence_json = excluded.field_evidence_json,
          duplicate_check_json = excluded.duplicate_check_json,
          verification_status = excluded.verification_status,
          updated_at = excluded.updated_at`
      )
      .run(
        invoice.id,
        invoice.taskId,
        task.environment,
        JSON.stringify(invoice.fileIds),
        invoice.invoiceType,
        invoice.invoiceNumber,
        invoice.invoiceCode,
        invoice.invoiceDate,
        invoice.buyerName,
        invoice.buyerTaxNumber,
        invoice.sellerName,
        invoice.sellerTaxNumber,
        invoice.goodsName,
        invoice.amount,
        invoice.taxAmount,
        invoice.totalAmount,
        invoice.currency,
        invoice.source,
        invoice.status,
        JSON.stringify(invoice.issues),
        JSON.stringify(invoice.fieldEvidence),
        invoice.duplicateCheck ? JSON.stringify(invoice.duplicateCheck) : null,
        invoice.verificationStatus,
        invoice.createdAt,
        invoice.updatedAt
      );
  }

  getInvoiceRecord(invoiceId: string): Invoice | null {
    const row = this.db
      .prepare('SELECT * FROM invoice_record WHERE id = ?')
      .get(invoiceId) as Record<string, unknown> | undefined;
    return row ? this.mapInvoice(row) : null;
  }

  listInvoicesByTask(taskId: string): Invoice[] {
    const rows = this.db
      .prepare('SELECT * FROM invoice_record WHERE task_id = ? ORDER BY created_at ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapInvoice(r));
  }

  findInvoicesByBusinessKey(
    environment: Environment,
    invoiceNumber: string,
    invoiceCode: string | null,
    excludeTaskId?: string
  ): Invoice[] {
    let rows: Array<Record<string, unknown>>;
    if (invoiceCode) {
      rows = excludeTaskId
        ? (this.db
            .prepare(
              `SELECT * FROM invoice_record
               WHERE environment = ? AND invoice_number = ? AND (invoice_code = ? OR invoice_code IS NULL) AND task_id != ?`
            )
            .all(environment, invoiceNumber, invoiceCode, excludeTaskId) as Array<
            Record<string, unknown>
          >)
        : (this.db
            .prepare(
              `SELECT * FROM invoice_record
               WHERE environment = ? AND invoice_number = ? AND (invoice_code = ? OR invoice_code IS NULL)`
            )
            .all(environment, invoiceNumber, invoiceCode) as Array<
            Record<string, unknown>
          >);
    } else {
      rows = excludeTaskId
        ? (this.db
            .prepare(
              `SELECT * FROM invoice_record
               WHERE environment = ? AND invoice_number = ? AND task_id != ?`
            )
            .all(environment, invoiceNumber, excludeTaskId) as Array<
            Record<string, unknown>
          >)
        : (this.db
            .prepare(
              `SELECT * FROM invoice_record
               WHERE environment = ? AND invoice_number = ?`
            )
            .all(environment, invoiceNumber) as Array<Record<string, unknown>>);
    }
    return rows.map((r) => this.mapInvoice(r));
  }

  createConfirmationToken(record: ConfirmationTokenRecord): void {
    this.db
      .prepare(
        `INSERT INTO confirmation_token (
          token, task_id, tenant_id, employee_id, environment, revision, nonce,
          summary_hash, summary_json, expires_at, used_at, invalidated_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.token,
        record.taskId,
        record.tenantId,
        record.employeeId,
        record.environment,
        record.revision,
        record.nonce,
        record.summaryHash,
        JSON.stringify(record.summary),
        record.expiresAt,
        record.usedAt,
        record.invalidatedAt,
        record.createdAt
      );
  }

  getConfirmationToken(token: string): ConfirmationTokenRecord | null {
    const row = this.db
      .prepare('SELECT * FROM confirmation_token WHERE token = ?')
      .get(token) as Record<string, unknown> | undefined;
    return row ? this.mapConfirmationToken(row) : null;
  }

  getConfirmationTokenByNonce(
    environment: Environment,
    nonce: string
  ): ConfirmationTokenRecord | null {
    const row = this.db
      .prepare('SELECT * FROM confirmation_token WHERE environment = ? AND nonce = ?')
      .get(environment, nonce) as Record<string, unknown> | undefined;
    return row ? this.mapConfirmationToken(row) : null;
  }

  markConfirmationTokenUsed(token: string, usedAt: string): boolean {
    const res = this.db
      .prepare(
        `UPDATE confirmation_token
         SET used_at = ?
         WHERE token = ? AND used_at IS NULL AND invalidated_at IS NULL`
      )
      .run(usedAt, token);
    return Number(res.changes) === 1;
  }

  invalidateConfirmationTokensForTask(taskId: string, invalidatedAt: string): void {
    this.db
      .prepare(
        `UPDATE confirmation_token
         SET invalidated_at = ?
         WHERE task_id = ? AND used_at IS NULL AND invalidated_at IS NULL`
      )
      .run(invalidatedAt, taskId);
  }

  createTaskStep(step: TaskStepRecord, environment: Environment): void {
    this.db
      .prepare(
        `INSERT INTO task_step (
          id, task_id, environment, step_type, operation_key, status, attempts,
          external_object_id, external_status, error_code, error_message,
          reconciliation_info_json, payload_summary_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        step.id,
        step.taskId,
        environment,
        step.stepType,
        step.operationKey,
        step.status,
        step.attempts,
        step.externalObjectId,
        step.externalStatus,
        step.errorCode,
        step.errorMessage,
        step.reconciliationInfo ? JSON.stringify(step.reconciliationInfo) : null,
        step.payloadSummary ? JSON.stringify(step.payloadSummary) : null,
        step.createdAt,
        step.updatedAt
      );
  }

  getTaskStepByOperationKey(
    environment: Environment,
    operationKey: string
  ): TaskStepRecord | null {
    const row = this.db
      .prepare('SELECT * FROM task_step WHERE environment = ? AND operation_key = ?')
      .get(environment, operationKey) as Record<string, unknown> | undefined;
    return row ? this.mapTaskStep(row) : null;
  }

  listTaskSteps(taskId: string): TaskStepRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM task_step WHERE task_id = ? ORDER BY created_at ASC, id ASC')
      .all(taskId) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapTaskStep(r));
  }

  updateTaskStep(
    stepId: string,
    patch: {
      status: StepStatus;
      attempts?: number;
      externalObjectId?: string | null;
      externalStatus?: string | null;
      errorCode?: string | null;
      errorMessage?: string | null;
      reconciliationInfo?: Record<string, unknown> | null;
    }
  ): TaskStepRecord {
    const existingRow = this.db
      .prepare('SELECT * FROM task_step WHERE id = ?')
      .get(stepId) as Record<string, unknown> | undefined;
    if (!existingRow) {
      throw new AppError('NOT_FOUND', `任务步骤不存在: ${stepId}`);
    }
    const existing = this.mapTaskStep(existingRow);
    const now = nowIso();

    this.db
      .prepare(
        `UPDATE task_step
         SET status = ?,
             attempts = ?,
             external_object_id = ?,
             external_status = ?,
             error_code = ?,
             error_message = ?,
             reconciliation_info_json = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.status,
        patch.attempts ?? existing.attempts,
        patch.externalObjectId !== undefined
          ? patch.externalObjectId
          : existing.externalObjectId,
        patch.externalStatus !== undefined ? patch.externalStatus : existing.externalStatus,
        patch.errorCode !== undefined ? patch.errorCode : existing.errorCode,
        patch.errorMessage !== undefined ? patch.errorMessage : existing.errorMessage,
        patch.reconciliationInfo !== undefined
          ? patch.reconciliationInfo
            ? JSON.stringify(patch.reconciliationInfo)
            : null
          : existing.reconciliationInfo
            ? JSON.stringify(existing.reconciliationInfo)
            : null,
        now,
        stepId
      );

    const updated = this.db
      .prepare('SELECT * FROM task_step WHERE id = ?')
      .get(stepId) as Record<string, unknown>;
    return this.mapTaskStep(updated);
  }

  insertApiCallLog(log: ApiCallLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO api_call_log (
          id, trace_id, task_id, environment, operation, method, target, duration_ms,
          success, error_code, error_message, request_summary_json, response_summary_json,
          is_mock, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        log.id,
        log.traceId,
        log.taskId,
        log.environment,
        log.operation,
        log.method,
        log.target,
        log.durationMs,
        log.success ? 1 : 0,
        log.errorCode,
        log.errorMessage,
        JSON.stringify(log.requestSummary),
        JSON.stringify(log.responseSummary),
        log.isMock ? 1 : 0,
        log.createdAt
      );
  }

  listApiCallLogs(options: {
    environment: Environment;
    taskId?: string;
    limit?: number;
  }): ApiCallLogRecord[] {
    const limit = Math.min(options.limit ?? 100, 500);
    const rows = options.taskId
      ? (this.db
          .prepare(
            `SELECT * FROM api_call_log
             WHERE environment = ? AND task_id = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(options.environment, options.taskId, limit) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(
            `SELECT * FROM api_call_log
             WHERE environment = ?
             ORDER BY created_at DESC LIMIT ?`
          )
          .all(options.environment, limit) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      traceId: String(r.trace_id),
      taskId: r.task_id ? String(r.task_id) : null,
      environment: r.environment as Environment,
      operation: String(r.operation),
      method: String(r.method),
      target: String(r.target),
      durationMs: Number(r.duration_ms),
      success: Number(r.success) === 1,
      errorCode: r.error_code ? String(r.error_code) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      requestSummary: JSON.parse(String(r.request_summary_json || '{}')) as Record<
        string,
        unknown
      >,
      responseSummary: JSON.parse(String(r.response_summary_json || '{}')) as Record<
        string,
        unknown
      >,
      isMock: Number(r.is_mock) === 1,
      createdAt: String(r.created_at),
    }));
  }

  insertClassificationFeedback(feedback: ClassificationFeedback): void {
    const dedupeKey = feedback.dedupeKey?.trim() || null;
    if (dedupeKey) {
      const existing = this.db
        .prepare(
          'SELECT id FROM classification_feedback WHERE environment = ? AND dedupe_key = ? LIMIT 1'
        )
        .get(feedback.environment, dedupeKey) as { id?: string } | undefined;
      if (existing?.id) {
        return; // 对同一 task/item/revision/event 去重，不重复刷反馈
      }
    }
    this.db
      .prepare(
        `INSERT INTO classification_feedback (
          id, task_id, item_id, environment, employee_id, recommended_category_id,
          selected_category_id, reason, policy_version, created_at,
          candidates_json, evidence_json, model_version, prompt_version,
          outcome_status, reason_code, scenario, event_id, revision, dedupe_key,
          reviewed_by, reviewed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        feedback.id,
        feedback.taskId,
        feedback.itemId,
        feedback.environment,
        feedback.employeeId,
        feedback.recommendedCategoryId,
        feedback.selectedCategoryId,
        feedback.reason,
        feedback.policyVersion,
        feedback.createdAt,
        feedback.candidates ? JSON.stringify(feedback.candidates) : null,
        feedback.evidence ? JSON.stringify(feedback.evidence) : null,
        feedback.modelVersion ?? null,
        feedback.promptVersion ?? null,
        feedback.outcomeStatus ?? 'UNKNOWN',
        feedback.reasonCode ?? null,
        feedback.scenario ?? null,
        feedback.eventId ?? null,
        feedback.revision ?? null,
        dedupeKey,
        feedback.reviewedBy ?? null,
        feedback.reviewedAt ?? null
      );
  }

  getClassificationFeedback(id: string): ClassificationFeedback | null {
    const row = this.db
      .prepare('SELECT * FROM classification_feedback WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapFeedback(row) : null;
  }

  reviewClassificationFeedback(
    id: string,
    patch: {
      outcomeStatus: 'FINANCE_CONFIRMED' | 'FINANCE_REJECTED';
      reasonCode?: string | null;
      reviewedBy: string;
      reviewedAt: string;
    }
  ): ClassificationFeedback | null {
    const res = this.db
      .prepare(
        `UPDATE classification_feedback
         SET outcome_status = ?,
             reason_code = COALESCE(?, reason_code),
             reviewed_by = ?,
             reviewed_at = ?
         WHERE id = ?`
      )
      .run(
        patch.outcomeStatus,
        patch.reasonCode ?? null,
        patch.reviewedBy,
        patch.reviewedAt,
        id
      );
    if (Number(res.changes) === 0) return null;
    return this.getClassificationFeedback(id);
  }

  listClassificationFeedback(
    environment: Environment,
    limit = 100
  ): ClassificationFeedback[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM classification_feedback
         WHERE environment = ?
         ORDER BY created_at DESC LIMIT ?`
      )
      .all(environment, Math.min(limit, 500)) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFeedback(r));
  }

  private mapFeedback(r: Record<string, unknown>): ClassificationFeedback {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      itemId: String(r.item_id),
      environment: r.environment as Environment,
      employeeId: String(r.employee_id),
      recommendedCategoryId: r.recommended_category_id
        ? String(r.recommended_category_id)
        : null,
      selectedCategoryId: String(r.selected_category_id),
      reason: String(r.reason),
      policyVersion: String(r.policy_version),
      createdAt: String(r.created_at),
      candidates: r.candidates_json
        ? (JSON.parse(String(r.candidates_json)) as string[])
        : undefined,
      evidence: r.evidence_json
        ? (JSON.parse(String(r.evidence_json)) as string[])
        : undefined,
      modelVersion: r.model_version ? String(r.model_version) : null,
      promptVersion: r.prompt_version ? String(r.prompt_version) : null,
      outcomeStatus: (r.outcome_status
        ? String(r.outcome_status)
        : 'UNKNOWN') as FeedbackOutcomeStatus,
      reasonCode: r.reason_code ? String(r.reason_code) : null,
      scenario: r.scenario ? String(r.scenario) : null,
      eventId: r.event_id ? String(r.event_id) : null,
      revision:
        r.revision !== null && r.revision !== undefined ? Number(r.revision) : null,
      dedupeKey: r.dedupe_key ? String(r.dedupe_key) : null,
      reviewedBy: r.reviewed_by ? String(r.reviewed_by) : null,
      reviewedAt: r.reviewed_at ? String(r.reviewed_at) : null,
    };
  }

  getAgentSession(
    tenantId: string,
    environment: Environment,
    employeeId: string,
    taskId: string
  ): AgentSessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM agent_session
         WHERE tenant_id = ? AND environment = ? AND employee_id = ? AND task_id = ?
         LIMIT 1`
      )
      .get(tenantId, environment, employeeId, taskId) as
      | Record<string, unknown>
      | undefined;
    if (!row) return null;
    const state = JSON.parse(String(row.state_json || '{}')) as {
      messages?: AgentSessionMessage[];
    };
    return {
      id: String(row.id),
      tenantId: String(row.tenant_id),
      environment: row.environment as Environment,
      employeeId: String(row.employee_id),
      taskId: String(row.task_id ?? ''),
      messages: state.messages ?? [],
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  upsertAgentSession(session: AgentSessionRecord): void {
    this.db
      .prepare(
        `INSERT INTO agent_session (
          id, tenant_id, environment, employee_id, task_id, state_json, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          state_json = excluded.state_json,
          updated_at = excluded.updated_at`
      )
      .run(
        session.id,
        session.tenantId,
        session.environment,
        session.employeeId,
        session.taskId,
        JSON.stringify({ messages: session.messages }),
        session.createdAt,
        session.updatedAt
      );
  }

  upsertAgentMemory(memory: AgentMemoryRecord): void {
    const existing = this.getAgentMemory(memory.id);
    if (existing) {
      if (
        existing.tenantId !== memory.tenantId ||
        existing.environment !== memory.environment ||
        existing.layer !== memory.layer ||
        existing.ownerEmployeeId !== memory.ownerEmployeeId
      ) {
        throw new AppError(
          'FORBIDDEN_ERROR',
          '禁止跨租户、跨环境、跨层级或跨所有者覆盖已有记忆记录'
        );
      }
    }

    const payload = {
      title: memory.title,
      summary: memory.summary,
      tags: memory.tags,
      content: memory.content,
    };
    const nextRevision = existing ? (existing.revision ?? 1) + 1 : memory.revision ?? 1;
    const status: MemoryStatus =
      memory.status ?? (memory.approved ? 'ACTIVE' : 'CANDIDATE');
    this.db
      .prepare(
        `INSERT INTO agent_memory (
          id, tenant_id, environment, layer, owner_employee_id, department_id,
          policy_version, content_json, approved, created_at, updated_at,
          status, scope_json, source_type, source_id, evidence_count,
          last_used_at, last_confirmed_at, expires_at, reviewer_id,
          revision, valid_from, valid_to
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          department_id = excluded.department_id,
          policy_version = excluded.policy_version,
          content_json = excluded.content_json,
          approved = excluded.approved,
          updated_at = excluded.updated_at,
          status = excluded.status,
          scope_json = COALESCE(excluded.scope_json, agent_memory.scope_json),
          source_type = COALESCE(excluded.source_type, agent_memory.source_type),
          source_id = COALESCE(excluded.source_id, agent_memory.source_id),
          evidence_count = excluded.evidence_count,
          last_used_at = COALESCE(excluded.last_used_at, agent_memory.last_used_at),
          last_confirmed_at = COALESCE(excluded.last_confirmed_at, agent_memory.last_confirmed_at),
          expires_at = excluded.expires_at,
          reviewer_id = COALESCE(excluded.reviewer_id, agent_memory.reviewer_id),
          revision = excluded.revision,
          valid_from = COALESCE(excluded.valid_from, agent_memory.valid_from),
          valid_to = excluded.valid_to`
      )
      .run(
        memory.id,
        memory.tenantId,
        memory.environment,
        memory.layer,
        memory.ownerEmployeeId,
        memory.departmentId,
        memory.policyVersion,
        JSON.stringify(payload),
        memory.approved ? 1 : 0,
        memory.createdAt,
        memory.updatedAt,
        status,
        memory.scope ? JSON.stringify(memory.scope) : null,
        memory.sourceType ?? null,
        memory.sourceId ?? null,
        memory.evidenceCount ?? 1,
        memory.lastUsedAt ?? null,
        memory.lastConfirmedAt ?? null,
        memory.expiresAt ?? null,
        memory.reviewerId ?? null,
        nextRevision,
        memory.validFrom ?? null,
        memory.validTo ?? null
      );
  }

  listAgentMemories(filter: {
    tenantId: string;
    environment: Environment;
    layer?: MemoryLayer;
    ownerEmployeeId?: string;
    departmentId?: string;
    approvedOnly?: boolean;
    limit?: number;
  }): AgentMemoryRecord[] {
    const clauses: string[] = ['tenant_id = ?', 'environment = ?'];
    const params: Array<string | number> = [filter.tenantId, filter.environment];

    if (filter.layer) {
      clauses.push('layer = ?');
      params.push(filter.layer);
    }
    if (filter.ownerEmployeeId) {
      clauses.push('owner_employee_id = ?');
      params.push(filter.ownerEmployeeId);
    }
    if (filter.departmentId) {
      clauses.push('(department_id = ? OR department_id IS NULL)');
      params.push(filter.departmentId);
    }
    if (filter.approvedOnly) {
      clauses.push('approved = 1');
    }

    const limit = Math.min(filter.limit ?? 100, 500);
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM agent_memory
         WHERE ${clauses.join(' AND ')}
         ORDER BY updated_at DESC LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapAgentMemory(r));
  }

  getAgentMemory(id: string): AgentMemoryRecord | null {
    const row = this.db
      .prepare('SELECT * FROM agent_memory WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAgentMemory(row) : null;
  }

  approveAgentMemory(
    id: string,
    approved: boolean,
    options?: { reviewerId?: string | null; status?: MemoryStatus }
  ): AgentMemoryRecord | null {
    const nextStatus: MemoryStatus =
      options?.status ?? (approved ? 'ACTIVE' : 'DISABLED');
    const now = nowIso();
    const res = this.db
      .prepare(
        `UPDATE agent_memory
         SET approved = ?,
             status = ?,
             reviewer_id = COALESCE(?, reviewer_id),
             last_confirmed_at = CASE WHEN ? = 1 THEN ? ELSE last_confirmed_at END,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        approved ? 1 : 0,
        nextStatus,
        options?.reviewerId ?? null,
        approved ? 1 : 0,
        now,
        now,
        id
      );
    if (Number(res.changes) === 0) return null;
    return this.getAgentMemory(id);
  }

  updateAgentMemoryStatus(
    id: string,
    status: MemoryStatus,
    options?: { confirmedAt?: string | null; reviewerId?: string | null }
  ): AgentMemoryRecord | null {
    const now = nowIso();
    const approved = status === 'ACTIVE' ? 1 : 0;
    const res = this.db
      .prepare(
        `UPDATE agent_memory
         SET status = ?,
             approved = ?,
             last_confirmed_at = COALESCE(?, last_confirmed_at),
             reviewer_id = COALESCE(?, reviewer_id),
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        status,
        approved,
        options?.confirmedAt ?? null,
        options?.reviewerId ?? null,
        now,
        id
      );
    if (Number(res.changes) === 0) return null;
    return this.getAgentMemory(id);
  }

  markL3CasesNeedsReverify(
    tenantId: string,
    environment: Environment,
    excludePolicyVersion: string
  ): number {
    const now = nowIso();
    const res = this.db
      .prepare(
        `UPDATE agent_memory
         SET status = 'NEEDS_REVERIFY',
             approved = 0,
             updated_at = ?
         WHERE tenant_id = ?
           AND environment = ?
           AND layer = 'L3_DEPT_CASE'
           AND approved = 1
           AND (policy_version IS NULL OR policy_version <> ?)`
      )
      .run(now, tenantId, environment, excludePolicyVersion);
    return Number(res.changes);
  }

  touchAgentMemoryUsed(id: string): void {
    this.db
      .prepare('UPDATE agent_memory SET last_used_at = ? WHERE id = ?')
      .run(nowIso(), id);
  }

  deleteAgentMemory(id: string): boolean {
    const res = this.db.prepare('DELETE FROM agent_memory WHERE id = ?').run(id);
    return Number(res.changes) > 0;
  }

  clearPersonalMemories(
    tenantId: string,
    environment: Environment,
    ownerEmployeeId: string
  ): number {
    const res = this.db
      .prepare(
        `DELETE FROM agent_memory
         WHERE tenant_id = ? AND environment = ? AND layer = 'L2_PERSONAL' AND owner_employee_id = ?`
      )
      .run(tenantId, environment, ownerEmployeeId);
    return Number(res.changes);
  }

  // M1.5.1：RBAC 角色授权、不可删审计事件与会话撤销
  listRoleGrants(filter: {
    tenantId: string;
    environment: Environment;
    subjectType?: RoleGrantSubjectType;
    subjectId?: string;
    includeRevoked?: boolean;
  }): RoleGrantRecord[] {
    const clauses: string[] = ['tenant_id = ?', 'environment = ?'];
    const params: Array<string> = [filter.tenantId, filter.environment];
    if (filter.subjectType) {
      clauses.push('subject_type = ?');
      params.push(filter.subjectType);
    }
    if (filter.subjectId) {
      clauses.push('subject_id = ?');
      params.push(filter.subjectId);
    }
    if (!filter.includeRevoked) {
      clauses.push('revoked_at IS NULL');
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM role_grants
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapRoleGrant(r));
  }

  upsertRoleGrant(grant: RoleGrantRecord): RoleGrantRecord {
    this.db
      .prepare(
        `INSERT INTO role_grants (
          id, tenant_id, environment, subject_type, subject_id, role,
          scope_json, granted_by, revoked_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tenant_id, environment, subject_type, subject_id, role) DO UPDATE SET
          scope_json = excluded.scope_json,
          granted_by = excluded.granted_by,
          revoked_at = excluded.revoked_at,
          updated_at = excluded.updated_at`
      )
      .run(
        grant.id,
        grant.tenantId,
        grant.environment,
        grant.subjectType,
        grant.subjectId,
        grant.role,
        JSON.stringify(grant.scope ?? { legalEntityIds: [], departmentIds: [] }),
        grant.grantedBy,
        grant.revokedAt,
        grant.createdAt,
        grant.updatedAt
      );
    const row = this.db
      .prepare(
        `SELECT * FROM role_grants
         WHERE tenant_id = ? AND environment = ? AND subject_type = ? AND subject_id = ? AND role = ?`
      )
      .get(
        grant.tenantId,
        grant.environment,
        grant.subjectType,
        grant.subjectId,
        grant.role
      ) as Record<string, unknown>;
    return this.mapRoleGrant(row);
  }

  revokeRoleGrant(id: string): boolean {
    const now = nowIso();
    const res = this.db
      .prepare(
        `UPDATE role_grants
         SET revoked_at = COALESCE(revoked_at, ?), updated_at = ?
         WHERE id = ?`
      )
      .run(now, now, id);
    return Number(res.changes) > 0;
  }

  insertAuditEvent(event: AuditEventRecord): void {
    this.db
      .prepare(
        `INSERT INTO audit_events (
          id, trace_id, tenant_id, environment, actor_id, actor_roles_json,
          scope_json, action, object_type, object_id, object_version,
          result, reason, metadata_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        event.id,
        event.traceId,
        event.tenantId,
        event.environment,
        event.actorId,
        JSON.stringify(event.actorRoles ?? []),
        event.scope ? JSON.stringify(event.scope) : null,
        event.action,
        event.objectType,
        event.objectId,
        event.objectVersion,
        event.result,
        event.reason,
        event.metadata ? JSON.stringify(event.metadata) : null,
        event.createdAt
      );
  }

  listAuditEvents(filter: {
    tenantId: string;
    environment: Environment;
    actorId?: string;
    action?: string;
    limit?: number;
  }): AuditEventRecord[] {
    const clauses: string[] = ['tenant_id = ?', 'environment = ?'];
    const params: Array<string | number> = [filter.tenantId, filter.environment];
    if (filter.actorId) {
      clauses.push('actor_id = ?');
      params.push(filter.actorId);
    }
    if (filter.action) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    params.push(limit);
    const rows = this.db
      .prepare(
        `SELECT * FROM audit_events
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAuditEvent(r));
  }

  revokeSession(sessionId: string, expiresAt: string, reason: string): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO revoked_sessions (session_id, revoked_at, expires_at, reason)
         VALUES (?, ?, ?, ?)`
      )
      .run(sessionId, nowIso(), expiresAt, reason);
  }

  isSessionRevoked(sessionId: string): boolean {
    const row = this.db
      .prepare('SELECT session_id FROM revoked_sessions WHERE session_id = ?')
      .get(sessionId) as { session_id?: string } | undefined;
    return Boolean(row?.session_id);
  }

  purgeExpiredRevokedSessions(): number {
    const res = this.db
      .prepare('DELETE FROM revoked_sessions WHERE expires_at < ?')
      .run(nowIso());
    return Number(res.changes);
  }

  // M1.5.2：统一确定性分析运行记录持久化
  createAnalysisRun(run: AnalysisRunRecord): AnalysisRunRecord {
    const resultPayload = {
      invoiceIds: run.invoiceIds,
      events: run.events,
      suggestedPatches: run.suggestedPatches,
      issues: run.issues,
      questions: run.questions,
      sources: run.sources,
    };
    this.db
      .prepare(
        `INSERT INTO analysis_runs (
          id, task_id, tenant_id, environment, employee_id, revision, applied_revision,
          input_hash, stage, status, deduplicated, summary, result_json,
          policy_version, model_trace_id, error_code, error_message, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        run.id,
        run.taskId,
        run.tenantId,
        run.environment,
        run.employeeId,
        run.revision,
        run.appliedRevision,
        run.inputHash,
        run.stage,
        run.status,
        run.deduplicated ? 1 : 0,
        run.summary,
        JSON.stringify(resultPayload),
        run.policyVersion,
        run.modelTraceId,
        run.errorCode,
        run.errorMessage,
        run.createdAt,
        run.updatedAt
      );
    return this.getAnalysisRun(run.id)!;
  }

  updateAnalysisRun(run: AnalysisRunRecord): AnalysisRunRecord {
    const resultPayload = {
      invoiceIds: run.invoiceIds,
      events: run.events,
      suggestedPatches: run.suggestedPatches,
      issues: run.issues,
      questions: run.questions,
      sources: run.sources,
    };
    this.db
      .prepare(
        `UPDATE analysis_runs
         SET applied_revision = ?,
             stage = ?,
             status = ?,
             deduplicated = ?,
             summary = ?,
             result_json = ?,
             policy_version = ?,
             model_trace_id = ?,
             error_code = ?,
             error_message = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        run.appliedRevision,
        run.stage,
        run.status,
        run.deduplicated ? 1 : 0,
        run.summary,
        JSON.stringify(resultPayload),
        run.policyVersion,
        run.modelTraceId,
        run.errorCode,
        run.errorMessage,
        run.updatedAt,
        run.id
      );
    return this.getAnalysisRun(run.id)!;
  }

  getAnalysisRun(id: string): AnalysisRunRecord | null {
    const row = this.db
      .prepare('SELECT * FROM analysis_runs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAnalysisRun(row) : null;
  }

  getLatestAnalysisRunByTask(taskId: string): AnalysisRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM analysis_runs
         WHERE task_id = ?
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(taskId) as Record<string, unknown> | undefined;
    return row ? this.mapAnalysisRun(row) : null;
  }

  findCompletedAnalysisRunByHash(
    taskId: string,
    inputHash: string
  ): AnalysisRunRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM analysis_runs
         WHERE task_id = ? AND input_hash = ? AND status = 'COMPLETED'
         ORDER BY created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(taskId, inputHash) as Record<string, unknown> | undefined;
    return row ? this.mapAnalysisRun(row) : null;
  }

  private mapAnalysisRun(r: Record<string, unknown>): AnalysisRunRecord {
    const parsed = JSON.parse(String(r.result_json || '{}')) as {
      invoiceIds?: string[];
      events?: ReimbursementEventGroup[];
      suggestedPatches?: AnalysisSuggestedPatch[];
      issues?: ReviewIssue[];
      questions?: ReviewQuestion[];
      sources?: string[];
    };
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      employeeId: String(r.employee_id),
      revision: Number(r.revision),
      appliedRevision:
        r.applied_revision !== null && r.applied_revision !== undefined
          ? Number(r.applied_revision)
          : null,
      inputHash: String(r.input_hash),
      stage: r.stage as OrchestrationStage,
      status: r.status as AnalysisRunStatus,
      deduplicated: Number(r.deduplicated) === 1,
      invoiceIds: Array.isArray(parsed.invoiceIds) ? parsed.invoiceIds : [],
      events: Array.isArray(parsed.events) ? parsed.events : [],
      suggestedPatches: Array.isArray(parsed.suggestedPatches)
        ? parsed.suggestedPatches
        : [],
      issues: Array.isArray(parsed.issues) ? parsed.issues : [],
      questions: Array.isArray(parsed.questions) ? parsed.questions : [],
      summary: String(r.summary ?? ''),
      sources: Array.isArray(parsed.sources) ? parsed.sources : [],
      policyVersion: String(r.policy_version),
      modelTraceId: r.model_trace_id ? String(r.model_trace_id) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapRoleGrant(r: Record<string, unknown>): RoleGrantRecord {
    const rawScope = JSON.parse(String(r.scope_json || '{}')) as Partial<PrincipalScope>;
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      subjectType: r.subject_type as RoleGrantSubjectType,
      subjectId: String(r.subject_id),
      role: r.role as Role,
      scope: {
        legalEntityIds: Array.isArray(rawScope.legalEntityIds) ? rawScope.legalEntityIds : [],
        departmentIds: Array.isArray(rawScope.departmentIds) ? rawScope.departmentIds : [],
        allEntities: Boolean(rawScope.allEntities),
      },
      grantedBy: String(r.granted_by),
      revokedAt: r.revoked_at ? String(r.revoked_at) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapAuditEvent(r: Record<string, unknown>): AuditEventRecord {
    return {
      id: String(r.id),
      traceId: String(r.trace_id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      actorId: String(r.actor_id),
      actorRoles: JSON.parse(String(r.actor_roles_json || '[]')) as Role[],
      scope: r.scope_json ? (JSON.parse(String(r.scope_json)) as PrincipalScope) : null,
      action: String(r.action),
      objectType: String(r.object_type),
      objectId: r.object_id ? String(r.object_id) : null,
      objectVersion: r.object_version ? String(r.object_version) : null,
      result: r.result as AuditResult,
      reason: r.reason ? String(r.reason) : null,
      metadata: r.metadata_json
        ? (JSON.parse(String(r.metadata_json)) as Record<string, unknown>)
        : null,
      createdAt: String(r.created_at),
    };
  }

  private mapAgentMemory(r: Record<string, unknown>): AgentMemoryRecord {
    const parsed = JSON.parse(String(r.content_json || '{}')) as {
      title?: string;
      summary?: string;
      tags?: string[];
      content?: Record<string, unknown>;
    };
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      layer: r.layer as MemoryLayer,
      ownerEmployeeId: r.owner_employee_id ? String(r.owner_employee_id) : null,
      departmentId: r.department_id ? String(r.department_id) : null,
      policyVersion: r.policy_version ? String(r.policy_version) : null,
      title: parsed.title ?? '未命名记忆条目',
      summary: parsed.summary ?? '',
      tags: Array.isArray(parsed.tags) ? parsed.tags : [],
      content: parsed.content ?? {},
      approved: Number(r.approved) === 1,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      status: (r.status
        ? String(r.status)
        : Number(r.approved) === 1
          ? 'ACTIVE'
          : 'CANDIDATE') as MemoryStatus,
      scope: r.scope_json ? (JSON.parse(String(r.scope_json)) as MemoryScope) : null,
      sourceType: r.source_type
        ? (String(r.source_type) as AgentMemoryRecord['sourceType'])
        : null,
      sourceId: r.source_id ? String(r.source_id) : null,
      evidenceCount:
        r.evidence_count !== null && r.evidence_count !== undefined
          ? Number(r.evidence_count)
          : 1,
      lastUsedAt: r.last_used_at ? String(r.last_used_at) : null,
      lastConfirmedAt: r.last_confirmed_at ? String(r.last_confirmed_at) : null,
      expiresAt: r.expires_at ? String(r.expires_at) : null,
      reviewerId: r.reviewer_id ? String(r.reviewer_id) : null,
      revision:
        r.revision !== null && r.revision !== undefined ? Number(r.revision) : 1,
      validFrom: r.valid_from ? String(r.valid_from) : null,
      validTo: r.valid_to ? String(r.valid_to) : null,
    };
  }

  // M1.5.3：模型调用与 Token/成本治理统计
  insertModelUsage(record: ModelUsageRecord): void {
    this.db
      .prepare(
        `INSERT INTO model_usage (
          id, tenant_id, environment, employee_id, task_id, trace_id,
          model, provider, prompt_version, input_tokens, output_tokens, cached_tokens,
          token_usage_source, latency_ms, status, cost_estimate_cny, cost_estimate_source, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        record.id,
        record.tenantId,
        record.environment,
        record.employeeId,
        record.taskId,
        record.traceId,
        record.model,
        record.provider,
        record.promptVersion,
        record.inputTokens,
        record.outputTokens,
        record.cachedTokens,
        record.tokenUsageSource,
        record.latencyMs,
        record.status,
        record.costEstimateCny,
        record.costEstimateSource,
        record.createdAt
      );
  }

  listModelUsage(filter: {
    tenantId: string;
    environment: Environment;
    employeeId?: string;
    sinceIso?: string;
    limit?: number;
  }): ModelUsageRecord[] {
    const clauses: string[] = ['tenant_id = ?', 'environment = ?'];
    const params: Array<string | number> = [filter.tenantId, filter.environment];
    if (filter.employeeId) {
      clauses.push('employee_id = ?');
      params.push(filter.employeeId);
    }
    if (filter.sinceIso) {
      clauses.push('created_at >= ?');
      params.push(filter.sinceIso);
    }
    params.push(Math.min(Math.max(filter.limit ?? 200, 1), 1000));
    const rows = this.db
      .prepare(
        `SELECT * FROM model_usage
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      employeeId: String(r.employee_id),
      taskId: r.task_id ? String(r.task_id) : null,
      traceId: String(r.trace_id),
      model: String(r.model),
      provider: String(r.provider),
      promptVersion: String(r.prompt_version),
      inputTokens:
        r.input_tokens !== null && r.input_tokens !== undefined
          ? Number(r.input_tokens)
          : null,
      outputTokens:
        r.output_tokens !== null && r.output_tokens !== undefined
          ? Number(r.output_tokens)
          : null,
      cachedTokens:
        r.cached_tokens !== null && r.cached_tokens !== undefined
          ? Number(r.cached_tokens)
          : null,
      tokenUsageSource: String(r.token_usage_source || 'unknown') as ModelUsageRecord['tokenUsageSource'],
      latencyMs: Number(r.latency_ms ?? 0),
      status: String(r.status) as ModelUsageStatus,
      costEstimateCny:
        r.cost_estimate_cny !== null && r.cost_estimate_cny !== undefined
          ? Number(r.cost_estimate_cny)
          : null,
      costEstimateSource: String(r.cost_estimate_source || 'unknown') as ModelUsageRecord['costEstimateSource'],
      createdAt: String(r.created_at),
    }));
  }

  getDailyModelUsageSummary(filter: {
    tenantId: string;
    environment: Environment;
    employeeId: string;
    sinceIso: string;
  }): { callCount: number; totalTokens: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt,
                COALESCE(SUM(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0) AS total_tokens
         FROM model_usage
         WHERE tenant_id = ? AND environment = ? AND employee_id = ? AND created_at >= ?
           AND status IN ('SUCCESS', 'FALLBACK')`
      )
      .get(
        filter.tenantId,
        filter.environment,
        filter.employeeId,
        filter.sinceIso
      ) as { cnt?: number; total_tokens?: number } | undefined;
    return {
      callCount: Number(row?.cnt ?? 0),
      totalTokens: Number(row?.total_tokens ?? 0),
    };
  }

  private replaceDraftItems(
    taskId: string,
    draftId: string,
    items: ExpenseItem[],
    now: string
  ): void {
    this.db.prepare('DELETE FROM expense_item WHERE draft_id = ?').run(draftId);
    const stmt = this.db.prepare(
      `INSERT INTO expense_item (
        id, task_id, draft_id, invoice_ids_json, category_id, purpose,
        amount, currency, fields_json, external_expense_id, sort_order, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    items.forEach((item, index) => {
      stmt.run(
        item.id,
        taskId,
        draftId,
        JSON.stringify(item.invoiceIds),
        item.categoryId,
        item.purpose,
        item.amount,
        item.currency,
        JSON.stringify(item.fields ?? {}),
        item.externalExpenseId ?? null,
        index,
        now
      );
    });
  }

  private mapEmployee(r: Record<string, unknown>): EmployeeProfile {
    return {
      employeeId: String(r.employee_id),
      tenantId: String(r.tenant_id),
      name: String(r.name),
      departmentId: String(r.department_id),
      departmentName: String(r.department_name),
      organizationId: String(r.organization_id),
      legalEntityId: String(r.legal_entity_id),
      legalEntityName: String(r.legal_entity_name),
      allowedCategoryIds: JSON.parse(String(r.allowed_category_ids_json)) as string[],
      isMock: Number(r.is_mock) === 1,
    };
  }

  private mapCategory(r: Record<string, unknown>): ExpenseCategory {
    return {
      id: String(r.id),
      environment: r.environment as Environment,
      code: String(r.code),
      name: String(r.name),
      description: String(r.description),
      legalEntityIds: JSON.parse(String(r.legal_entity_ids_json)) as string[],
      version: String(r.version),
      isMock: Number(r.is_mock) === 1,
      syncedAt: String(r.synced_at),
    };
  }

  private mapFormSchema(r: Record<string, unknown>): FormSchema {
    return {
      id: String(r.id),
      environment: r.environment as Environment,
      categoryId: String(r.category_id),
      legalEntityIds: JSON.parse(String(r.legal_entity_ids_json)) as string[],
      version: String(r.version),
      fields: JSON.parse(String(r.fields_json)) as FormSchema['fields'],
      isMock: Number(r.is_mock) === 1,
      syncedAt: String(r.synced_at),
    };
  }

  private mapTask(r: Record<string, unknown>): ReimbursementTaskRecord {
    const status = r.status as TaskStatus;
    const categoryName = r.primary_category_name ? String(r.primary_category_name) : null;
    const totalAmount = r.draft_total_amount ? String(r.draft_total_amount) : null;
    const invoiceCount =
      typeof r.invoice_count === 'number'
        ? r.invoice_count
        : r.invoice_count !== undefined && r.invoice_count !== null
          ? Number(r.invoice_count)
          : 0;
    const createdAt = String(r.created_at);

    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      employeeId: String(r.employee_id),
      organizationId: String(r.organization_id),
      legalEntityId: String(r.legal_entity_id),
      environment: r.environment as Environment,
      status,
      approvalStatus: r.approval_status as ApprovalStatus,
      revision: Number(r.revision),
      externalReimbursementId: r.external_reimbursement_id
        ? String(r.external_reimbursement_id)
        : null,
      externalApprovalInstanceId: r.external_approval_instance_id
        ? String(r.external_approval_instance_id)
        : null,
      lastErrorCode: r.last_error_code ? String(r.last_error_code) : null,
      lastErrorMessage: r.last_error_message ? String(r.last_error_message) : null,
      createdAt,
      updatedAt: String(r.updated_at),
      displayTitle: buildTaskDisplayTitle({
        categoryName,
        purpose: r.draft_purpose ? String(r.draft_purpose) : null,
        goodsName: r.first_goods_name ? String(r.first_goods_name) : null,
        totalAmount,
        invoiceCount,
        invoiceDate: r.first_invoice_date ? String(r.first_invoice_date) : null,
        createdAt,
      }),
      statusLabel: TASK_STATUS_LABELS[status] ?? status,
      categoryName,
      totalAmount,
      invoiceCount,
      archivedAt: r.archived_at ? String(r.archived_at) : null,
    };
  }

  private mapInvoiceFile(r: Record<string, unknown>): InvoiceFileRecord {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      environment: r.environment as Environment,
      originalName: String(r.original_name),
      mimeType: String(r.mime_type),
      detectedMimeType: String(r.detected_mime_type),
      sizeBytes: Number(r.size_bytes),
      sha256: String(r.sha256),
      storageKey: String(r.storage_key),
      derivedStorageKey: r.derived_storage_key ? String(r.derived_storage_key) : null,
      pageCount:
        r.page_count !== null && r.page_count !== undefined ? Number(r.page_count) : null,
      status: r.status as InvoiceFileRecord['status'],
      errorMessage: r.error_message ? String(r.error_message) : null,
      isMockSample: Number(r.is_mock_sample) === 1,
      createdAt: String(r.created_at),
    };
  }

  private mapInvoice(r: Record<string, unknown>): Invoice {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      fileIds: JSON.parse(String(r.file_ids_json)) as string[],
      invoiceType: r.invoice_type ? String(r.invoice_type) : null,
      invoiceNumber: r.invoice_number ? String(r.invoice_number) : null,
      invoiceCode: r.invoice_code ? String(r.invoice_code) : null,
      invoiceDate: r.invoice_date ? String(r.invoice_date) : null,
      buyerName: r.buyer_name ? String(r.buyer_name) : null,
      buyerTaxNumber: r.buyer_tax_number ? String(r.buyer_tax_number) : null,
      sellerName: r.seller_name ? String(r.seller_name) : null,
      sellerTaxNumber: r.seller_tax_number ? String(r.seller_tax_number) : null,
      goodsName: r.goods_name ? String(r.goods_name) : null,
      amount: r.amount !== null && r.amount !== undefined ? String(r.amount) : null,
      taxAmount:
        r.tax_amount !== null && r.tax_amount !== undefined ? String(r.tax_amount) : null,
      totalAmount:
        r.total_amount !== null && r.total_amount !== undefined
          ? String(r.total_amount)
          : null,
      currency: String(r.currency ?? 'CNY'),
      source: r.source as Invoice['source'],
      status: r.status as Invoice['status'],
      issues: JSON.parse(String(r.issues_json || '[]')) as Invoice['issues'],
      fieldEvidence: JSON.parse(
        String(r.field_evidence_json || '{}')
      ) as Invoice['fieldEvidence'],
      duplicateCheck: r.duplicate_check_json
        ? (JSON.parse(String(r.duplicate_check_json)) as Invoice['duplicateCheck'])
        : undefined,
      verificationStatus: r.verification_status as Invoice['verificationStatus'],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapConfirmationToken(r: Record<string, unknown>): ConfirmationTokenRecord {
    return {
      token: String(r.token),
      taskId: String(r.task_id),
      tenantId: String(r.tenant_id),
      employeeId: String(r.employee_id),
      environment: r.environment as Environment,
      revision: Number(r.revision),
      nonce: String(r.nonce),
      summaryHash: String(r.summary_hash),
      summary: JSON.parse(String(r.summary_json)) as ConfirmationTokenRecord['summary'],
      expiresAt: String(r.expires_at),
      usedAt: r.used_at ? String(r.used_at) : null,
      invalidatedAt: r.invalidated_at ? String(r.invalidated_at) : null,
      createdAt: String(r.created_at),
    };
  }

  // ===== M1.5.4：持久化异步任务队列仓储（原子领取、租约回收、去重） =====

  private mapAsyncJob(r: Record<string, unknown>): AsyncJobRecord {
    return {
      id: String(r.id),
      tenantId: String(r.tenant_id),
      environment: r.environment as Environment,
      actorId: String(r.actor_id),
      taskId: r.task_id ? String(r.task_id) : null,
      type: r.type as AsyncJobType,
      dedupeKey: r.dedupe_key ? String(r.dedupe_key) : null,
      payloadRef: r.payload_ref_json
        ? (JSON.parse(String(r.payload_ref_json)) as Record<string, unknown>)
        : null,
      state: r.state as AsyncJobState,
      attempt: Number(r.attempt ?? 0),
      maxAttempts: Number(r.max_attempts ?? 3),
      nextRunAt: String(r.next_run_at),
      leaseOwner: r.lease_owner ? String(r.lease_owner) : null,
      leaseUntil: r.lease_until ? String(r.lease_until) : null,
      traceId: String(r.trace_id),
      lastError: r.last_error ? String(r.last_error) : null,
      result: r.result_json
        ? (JSON.parse(String(r.result_json)) as Record<string, unknown>)
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  enqueueAsyncJob(job: AsyncJobRecord): { job: AsyncJobRecord; deduplicated: boolean } {
    return this.withTransaction(() => {
      if (job.dedupeKey) {
        const existing = this.db
          .prepare(
            `SELECT * FROM async_jobs
             WHERE tenant_id = ? AND environment = ? AND dedupe_key = ?
               AND state IN ('pending', 'running', 'retry_wait', 'reconcile_required')
             LIMIT 1`
          )
          .get(job.tenantId, job.environment, job.dedupeKey) as
          | Record<string, unknown>
          | undefined;
        if (existing) {
          return { job: this.mapAsyncJob(existing), deduplicated: true };
        }
      }

      this.db
        .prepare(
          `INSERT INTO async_jobs (
            id, tenant_id, environment, actor_id, task_id, type, dedupe_key,
            payload_ref_json, state, attempt, max_attempts, next_run_at,
            lease_owner, lease_until, trace_id, last_error, result_json,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          job.id,
          job.tenantId,
          job.environment,
          job.actorId,
          job.taskId,
          job.type,
          job.dedupeKey,
          job.payloadRef ? JSON.stringify(job.payloadRef) : null,
          job.state,
          job.attempt,
          job.maxAttempts,
          job.nextRunAt,
          job.leaseOwner,
          job.leaseUntil,
          job.traceId,
          job.lastError,
          job.result ? JSON.stringify(job.result) : null,
          job.createdAt,
          job.updatedAt
        );
      return { job, deduplicated: false };
    });
  }

  claimNextAsyncJob(options: {
    environment: Environment;
    types?: AsyncJobType[];
    workerId: string;
    leaseMs: number;
    nowIso?: string;
  }): AsyncJobRecord | null {
    const now = options.nowIso ?? nowIso();
    const leaseUntil = new Date(Date.parse(now) + Math.max(1000, options.leaseMs)).toISOString();

    return this.withTransaction(() => {
      const params: Array<string> = [options.environment, now];
      let typeClause = '';
      if (options.types && options.types.length > 0) {
        typeClause = `AND type IN (${options.types.map(() => '?').join(', ')})`;
        params.push(...options.types);
      }

      const candidate = this.db
        .prepare(
          `SELECT * FROM async_jobs
           WHERE environment = ?
             AND state IN ('pending', 'retry_wait')
             AND next_run_at <= ?
             ${typeClause}
           ORDER BY next_run_at ASC, created_at ASC
           LIMIT 1`
        )
        .get(...params) as Record<string, unknown> | undefined;

      if (!candidate) return null;

      const updated = this.db
        .prepare(
          `UPDATE async_jobs
           SET state = 'running',
               attempt = attempt + 1,
               lease_owner = ?,
               lease_until = ?,
               updated_at = ?
           WHERE id = ? AND state IN ('pending', 'retry_wait')`
        )
        .run(options.workerId, leaseUntil, now, String(candidate.id));

      if (Number(updated.changes ?? 0) === 0) {
        return null;
      }

      return this.getAsyncJob(String(candidate.id));
    });
  }

  completeAsyncJob(
    id: string,
    result?: Record<string, unknown> | null
  ): AsyncJobRecord | null {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE async_jobs
         SET state = 'succeeded',
             lease_owner = NULL,
             lease_until = NULL,
             result_json = ?,
             last_error = NULL,
             updated_at = ?
         WHERE id = ?`
      )
      .run(result ? JSON.stringify(result) : null, now, id);
    return this.getAsyncJob(id);
  }

  failOrRetryAsyncJob(
    id: string,
    patch: {
      state: 'retry_wait' | 'failed' | 'reconcile_required';
      nextRunAt?: string;
      lastError: string;
    }
  ): AsyncJobRecord | null {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE async_jobs
         SET state = ?,
             next_run_at = COALESCE(?, next_run_at),
             lease_owner = NULL,
             lease_until = NULL,
             last_error = ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(patch.state, patch.nextRunAt ?? null, patch.lastError.slice(0, 500), now, id);
    return this.getAsyncJob(id);
  }

  cancelAsyncJob(id: string, reason = '用户取消'): AsyncJobRecord | null {
    const now = nowIso();
    this.db
      .prepare(
        `UPDATE async_jobs
         SET state = 'cancelled',
             lease_owner = NULL,
             lease_until = NULL,
             last_error = ?,
             updated_at = ?
         WHERE id = ? AND state IN ('pending', 'retry_wait')`
      )
      .run(reason.slice(0, 300), now, id);
    return this.getAsyncJob(id);
  }

  recoverExpiredAsyncJobLeases(
    environment: Environment,
    nowIsoStr?: string
  ): {
    recoveredToRetry: AsyncJobRecord[];
    markedReconcileRequired: AsyncJobRecord[];
    markedFailed: AsyncJobRecord[];
  } {
    const now = nowIsoStr ?? nowIso();
    const recoveredToRetry: AsyncJobRecord[] = [];
    const markedReconcileRequired: AsyncJobRecord[] = [];
    const markedFailed: AsyncJobRecord[] = [];

    this.withTransaction(() => {
      const expired = this.db
        .prepare(
          `SELECT * FROM async_jobs
           WHERE environment = ?
             AND state = 'running'
             AND lease_until IS NOT NULL
             AND lease_until <= ?`
        )
        .all(environment, now) as Array<Record<string, unknown>>;

      for (const row of expired) {
        const job = this.mapAsyncJob(row);
        // 安全铁律：涉及外部财务写入（FBT_WRITE）且进程中断/租约过期时，严禁盲重试，必须先核对！
        if (job.type === 'FBT_WRITE') {
          const updated = this.failOrRetryAsyncJob(job.id, {
            state: 'reconcile_required',
            lastError: '外部写入任务租约已过期，状态未知，已转人工/自动核对（禁止盲重试）',
          });
          if (updated) markedReconcileRequired.push(updated);
          continue;
        }

        if (job.attempt >= job.maxAttempts) {
          const updated = this.failOrRetryAsyncJob(job.id, {
            state: 'failed',
            lastError: `任务租约过期且已达最大重试次数（${job.maxAttempts}）`,
          });
          if (updated) markedFailed.push(updated);
        } else {
          const updated = this.failOrRetryAsyncJob(job.id, {
            state: 'retry_wait',
            nextRunAt: now,
            lastError: '进程重启或租约过期，已安全回收并重新排队',
          });
          if (updated) recoveredToRetry.push(updated);
        }
      }
    });

    return { recoveredToRetry, markedReconcileRequired, markedFailed };
  }

  getAsyncJob(id: string): AsyncJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM async_jobs WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? this.mapAsyncJob(row) : null;
  }

  listAsyncJobs(filter: {
    tenantId?: string;
    environment: Environment;
    actorId?: string;
    taskId?: string;
    type?: AsyncJobType;
    state?: AsyncJobState;
    limit?: number;
  }): AsyncJobRecord[] {
    const clauses: string[] = ['environment = ?'];
    const params: Array<string | number> = [filter.environment];
    if (filter.tenantId) {
      clauses.push('tenant_id = ?');
      params.push(filter.tenantId);
    }
    if (filter.actorId) {
      clauses.push('actor_id = ?');
      params.push(filter.actorId);
    }
    if (filter.taskId) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.type) {
      clauses.push('type = ?');
      params.push(filter.type);
    }
    if (filter.state) {
      clauses.push('state = ?');
      params.push(filter.state);
    }
    const limit = Math.max(1, Math.min(500, filter.limit ?? 100));
    params.push(limit);

    const rows = this.db
      .prepare(
        `SELECT * FROM async_jobs
         WHERE ${clauses.join(' AND ')}
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAsyncJob(r));
  }

  countActiveJobsByActor(
    tenantId: string,
    environment: Environment,
    actorId: string
  ): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM async_jobs
         WHERE tenant_id = ? AND environment = ? AND actor_id = ?
           AND state IN ('pending', 'running', 'retry_wait')`
      )
      .get(tenantId, environment, actorId) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  countActiveJobsTotal(environment: Environment): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM async_jobs
         WHERE environment = ? AND state IN ('pending', 'running', 'retry_wait')`
      )
      .get(environment) as { cnt?: number } | undefined;
    return Number(row?.cnt ?? 0);
  }

  // ===== 007：持久化公网原件访问令牌 =====

  private mapPublicFileToken(r: Record<string, unknown>): PublicFileTokenRecord {
    return {
      token: String(r.token),
      storageKey: String(r.storage_key),
      fileName: String(r.file_name),
      mimeType: String(r.mime_type),
      expiresAt: String(r.expires_at),
      remainingUses:
        r.remaining_uses !== null && r.remaining_uses !== undefined
          ? Number(r.remaining_uses)
          : null,
      createdAt: String(r.created_at),
    };
  }

  upsertPublicFileToken(record: PublicFileTokenRecord): void {
    this.db
      .prepare(
        `INSERT INTO public_file_tokens (
           token, storage_key, file_name, mime_type, expires_at, remaining_uses, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           storage_key = excluded.storage_key,
           file_name = excluded.file_name,
           mime_type = excluded.mime_type,
           expires_at = excluded.expires_at,
           remaining_uses = excluded.remaining_uses`
      )
      .run(
        record.token,
        record.storageKey,
        record.fileName,
        record.mimeType,
        record.expiresAt,
        record.remainingUses,
        record.createdAt
      );
  }

  getPublicFileToken(token: string): PublicFileTokenRecord | null {
    const row = this.db
      .prepare('SELECT * FROM public_file_tokens WHERE token = ?')
      .get(token) as Record<string, unknown> | undefined;
    return row ? this.mapPublicFileToken(row) : null;
  }

  findReusablePublicFileToken(
    storageKey: string,
    minExpiresAtIso: string
  ): PublicFileTokenRecord | null {
    const row = this.db
      .prepare(
        `SELECT * FROM public_file_tokens
         WHERE storage_key = ?
           AND expires_at >= ?
           AND remaining_uses IS NULL
         ORDER BY expires_at DESC
         LIMIT 1`
      )
      .get(storageKey, minExpiresAtIso) as Record<string, unknown> | undefined;
    return row ? this.mapPublicFileToken(row) : null;
  }

  consumePublicFileToken(token: string): PublicFileTokenRecord | null {
    const row = this.getPublicFileToken(token);
    if (!row) return null;
    const now = Date.now();
    const expMs = Date.parse(row.expiresAt);
    if (!Number.isFinite(expMs) || expMs <= now) {
      this.db.prepare('DELETE FROM public_file_tokens WHERE token = ?').run(token);
      return null;
    }
    if (row.remainingUses === null) {
      return row;
    }
    if (row.remainingUses <= 0) {
      this.db.prepare('DELETE FROM public_file_tokens WHERE token = ?').run(token);
      return null;
    }
    const nextUses = row.remainingUses - 1;
    if (nextUses <= 0) {
      this.db.prepare('DELETE FROM public_file_tokens WHERE token = ?').run(token);
    } else {
      this.db
        .prepare('UPDATE public_file_tokens SET remaining_uses = ? WHERE token = ?')
        .run(nextUses, token);
    }
    return { ...row, remainingUses: nextUses };
  }

  purgeExpiredPublicFileTokens(): number {
    const res = this.db
      .prepare(
        `DELETE FROM public_file_tokens
         WHERE expires_at <= ? OR (remaining_uses IS NOT NULL AND remaining_uses <= 0)`
      )
      .run(nowIso());
    return Number(res.changes ?? 0);
  }

  private mapTaskStep(r: Record<string, unknown>): TaskStepRecord {
    return {
      id: String(r.id),
      taskId: String(r.task_id),
      stepType: r.step_type as TaskStepRecord['stepType'],
      operationKey: String(r.operation_key),
      status: r.status as StepStatus,
      attempts: Number(r.attempts),
      externalObjectId: r.external_object_id ? String(r.external_object_id) : null,
      externalStatus: r.external_status ? String(r.external_status) : null,
      errorCode: r.error_code ? String(r.error_code) : null,
      errorMessage: r.error_message ? String(r.error_message) : null,
      reconciliationInfo: r.reconciliation_info_json
        ? (JSON.parse(String(r.reconciliation_info_json)) as Record<string, unknown>)
        : null,
      payloadSummary: r.payload_summary_json
        ? (JSON.parse(String(r.payload_summary_json)) as Record<string, unknown>)
        : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}
