import { createHash } from 'node:crypto';
import {
  AppError,
  DEFAULT_SCHEMA_VERSION,
  type ActorContext,
  type CapabilityReport,
  type EmployeeProfile,
  type ExpenseCategory,
  type FormSchema,
} from '@ai-reimbursement/shared';
import type {
  AttachmentInput,
  AttachmentRef,
  ExpenseInput,
  ExternalRef,
  FenbeitongAdapter,
  MockFaultConfig,
  MockFaultStep,
  OperationResult,
  QueryInput,
  ReimbursementInput,
  SubmitInput,
} from './types.js';

interface StoredMockObject {
  operationKey: string;
  objectType: 'ATTACHMENT' | 'EXPENSE' | 'REIMBURSEMENT' | 'APPROVAL';
  externalObjectId: string;
  status: string;
  approvalInstanceId?: string;
  approvalStatus?: 'PENDING_APPROVAL' | 'APPROVED';
  reconcilable: boolean;
  createdAt: string;
}

export interface MockMetadataProvider {
  getEmployee(actor: ActorContext): EmployeeProfile | null;
  listCategories(legalEntityId?: string): ExpenseCategory[];
  listFormSchemas(categoryId?: string): FormSchema[];
}

export class MockFenbeitongAdapter implements FenbeitongAdapter {
  public readonly environment = 'mock' as const;
  private readonly objectsByOpKey = new Map<string, StoredMockObject>();
  private readonly objectsByExtId = new Map<string, StoredMockObject>();
  private faultConfig: MockFaultConfig = {
    mode: 'NONE',
    targetStep: 'CREATE_EXPENSE',
    once: true,
  };
  private writeCounter = 0;

  constructor(private readonly metadataProvider: MockMetadataProvider) {}

  setFaultConfig(config: MockFaultConfig): void {
    this.faultConfig = { ...config };
  }

  getFaultConfig(): MockFaultConfig {
    return { ...this.faultConfig };
  }

  getWriteCallCount(): number {
    return this.writeCounter;
  }

  resetState(): void {
    this.objectsByOpKey.clear();
    this.objectsByExtId.clear();
    this.writeCounter = 0;
    this.faultConfig = {
      mode: 'NONE',
      targetStep: 'CREATE_EXPENSE',
      once: true,
    };
  }

  async getCapabilities(_ctx: ActorContext): Promise<CapabilityReport> {
    return {
      environment: 'mock',
      isMock: true,
      productionWritesEnabled: false,
      configured: true,
      createExpenseTriggersApproval: false,
      requiresSeparateReimbursement: true,
      supportsIdempotencyKey: true,
      capabilities: {
        auth: {
          operation: 'auth',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: false,
          description: 'Mock 模拟鉴权（不发起真实网络请求）',
        },
        getEmployee: {
          operation: 'getEmployee',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: false,
          description: 'Mock 模拟员工与法人信息查询',
        },
        listCategories: {
          operation: 'listCategories',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: false,
          description: 'Mock 模拟费用类别列表',
        },
        getFormSchema: {
          operation: 'getFormSchema',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: false,
          description: 'Mock 模拟动态表单配置',
        },
        uploadAttachment: {
          operation: 'uploadAttachment',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: true,
          description: 'Mock 模拟附件上传（仅内存/本地记录）',
        },
        createExpense: {
          operation: 'createExpense',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: true,
          description: 'Mock 模拟创建费用明细',
        },
        createReimbursement: {
          operation: 'createReimbursement',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: true,
          description: 'Mock 模拟合并创建报销单',
        },
        submitReimbursement: {
          operation: 'submitReimbursement',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: true,
          description: 'Mock 模拟发起分贝通审批',
        },
        queryOperation: {
          operation: 'queryOperation',
          supported: true,
          verified: false,
          status: 'MOCK_ONLY',
          hasWriteSideEffect: false,
          description: 'Mock 模拟按 operationKey / 对象 ID 核对状态',
        },
      },
      warnings: [
        '当前处于 MOCK 模拟模式：所有对象 ID、审批实例与返回状态均为本地模拟数据，不会向真实分贝通发送请求。',
      ],
    };
  }

  async getEmployee(ctx: ActorContext): Promise<EmployeeProfile> {
    const emp = this.metadataProvider.getEmployee(ctx);
    if (!emp) {
      throw new AppError('NOT_FOUND', `MOCK 员工不存在: ${ctx.employeeId}`);
    }
    return emp;
  }

  async listCategories(ctx: ActorContext): Promise<ExpenseCategory[]> {
    return this.metadataProvider.listCategories(ctx.legalEntityId);
  }

  async getFormSchema(_ctx: ActorContext, categoryId?: string): Promise<FormSchema[]> {
    return this.metadataProvider.listFormSchemas(categoryId);
  }

  async uploadAttachment(
    _ctx: ActorContext,
    input: AttachmentInput,
    operationKey: string
  ): Promise<AttachmentRef> {
    const existing = this.objectsByOpKey.get(operationKey);
    if (existing) {
      return {
        externalAttachmentId: existing.externalObjectId,
        fileId: input.fileId,
        isMock: true,
      };
    }

    this.writeCounter += 1;
    const extId = `MOCK-ATT-${shortHash(operationKey)}`;
    const fault = this.consumeFault('UPLOAD_ATTACHMENT');

    if (fault === 'DEFINITE_WRITE_FAILURE') {
      throw new AppError('DEFINITE_WRITE_FAILURE', '[MOCK故障注入] 附件上传明确失败（未落库）');
    }
    if (fault === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', '[MOCK故障注入] 接口触发 429 限流');
    }

    const stored: StoredMockObject = {
      operationKey,
      objectType: 'ATTACHMENT',
      externalObjectId: extId,
      status: 'UPLOADED_MOCK',
      reconcilable: fault !== 'UNKNOWN_WRITE_UNRECONCILABLE',
      createdAt: new Date().toISOString(),
    };
    this.objectsByOpKey.set(operationKey, stored);
    this.objectsByExtId.set(extId, stored);

    if (fault === 'UNKNOWN_WRITE_AFTER_SUCCESS' || fault === 'UNKNOWN_WRITE_UNRECONCILABLE') {
      throw new AppError(
        'UNKNOWN_WRITE_RESULT',
        '[MOCK故障注入] 外部附件上传可能已成功但响应网络超时（禁止盲目重试，请先核对）'
      );
    }

    return {
      externalAttachmentId: extId,
      fileId: input.fileId,
      isMock: true,
    };
  }

  async createExpense(
    _ctx: ActorContext,
    input: ExpenseInput,
    operationKey: string
  ): Promise<ExternalRef> {
    const existing = this.objectsByOpKey.get(operationKey);
    if (existing) {
      return {
        externalId: existing.externalObjectId,
        status: existing.status,
        isMock: true,
        rawSummary: { idempotentReplay: true, schemaVersion: DEFAULT_SCHEMA_VERSION },
      };
    }

    this.writeCounter += 1;
    const extId = `MOCK-EXP-${shortHash(operationKey)}`;
    const fault = this.consumeFault('CREATE_EXPENSE');

    if (fault === 'DEFINITE_WRITE_FAILURE') {
      throw new AppError('DEFINITE_WRITE_FAILURE', '[MOCK故障注入] 创建费用参数校验拒绝');
    }
    if (fault === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', '[MOCK故障注入] 创建费用触发 429 限流');
    }

    const stored: StoredMockObject = {
      operationKey,
      objectType: 'EXPENSE',
      externalObjectId: extId,
      status: 'CREATED_MOCK',
      reconcilable: fault !== 'UNKNOWN_WRITE_UNRECONCILABLE',
      createdAt: new Date().toISOString(),
    };
    this.objectsByOpKey.set(operationKey, stored);
    this.objectsByExtId.set(extId, stored);

    if (fault === 'UNKNOWN_WRITE_AFTER_SUCCESS' || fault === 'UNKNOWN_WRITE_UNRECONCILABLE') {
      throw new AppError(
        'UNKNOWN_WRITE_RESULT',
        '[MOCK故障注入] 外部创建费用已受理但网络超时返回未知结果（需核对）'
      );
    }

    return {
      externalId: extId,
      status: 'CREATED_MOCK',
      isMock: true,
      rawSummary: {
        categoryId: input.categoryId,
        amount: input.amount,
        currency: input.currency,
      },
    };
  }

  async createReimbursement(
    _ctx: ActorContext,
    input: ReimbursementInput,
    operationKey: string
  ): Promise<ExternalRef> {
    const existing = this.objectsByOpKey.get(operationKey);
    if (existing) {
      return {
        externalId: existing.externalObjectId,
        status: existing.status,
        isMock: true,
      };
    }

    this.writeCounter += 1;
    const extId = `MOCK-RMB-${shortHash(operationKey)}`;
    const fault = this.consumeFault('CREATE_REIMBURSEMENT');

    if (fault === 'DEFINITE_WRITE_FAILURE') {
      throw new AppError('DEFINITE_WRITE_FAILURE', '[MOCK故障注入] 创建报销单明确失败');
    }
    if (fault === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', '[MOCK故障注入] 创建报销单触发 429 限流');
    }

    const stored: StoredMockObject = {
      operationKey,
      objectType: 'REIMBURSEMENT',
      externalObjectId: extId,
      status: 'DRAFT_CREATED_MOCK',
      reconcilable: fault !== 'UNKNOWN_WRITE_UNRECONCILABLE',
      createdAt: new Date().toISOString(),
    };
    this.objectsByOpKey.set(operationKey, stored);
    this.objectsByExtId.set(extId, stored);

    if (fault === 'UNKNOWN_WRITE_AFTER_SUCCESS' || fault === 'UNKNOWN_WRITE_UNRECONCILABLE') {
      throw new AppError(
        'UNKNOWN_WRITE_RESULT',
        '[MOCK故障注入] 创建报销单网络超时，结果未知（需核对）'
      );
    }

    return {
      externalId: extId,
      status: 'DRAFT_CREATED_MOCK',
      isMock: true,
      rawSummary: {
        expenseCount: input.expenseIds.length,
        totalAmount: input.totalAmount,
      },
    };
  }

  async submitReimbursement(
    _ctx: ActorContext,
    input: SubmitInput,
    operationKey: string
  ): Promise<ExternalRef> {
    const existing = this.objectsByOpKey.get(operationKey);
    if (existing) {
      return {
        externalId: existing.externalObjectId,
        status: existing.status,
        approvalInstanceId: existing.approvalInstanceId,
        approvalStatus: existing.approvalStatus,
        isMock: true,
      };
    }

    this.writeCounter += 1;
    const approvalId = `MOCK-APV-${shortHash(operationKey)}`;
    const fault = this.consumeFault('SUBMIT_REIMBURSEMENT');

    if (fault === 'DEFINITE_WRITE_FAILURE') {
      throw new AppError('DEFINITE_WRITE_FAILURE', '[MOCK故障注入] 提交审批明确失败');
    }
    if (fault === 'RATE_LIMITED') {
      throw new AppError('RATE_LIMITED', '[MOCK故障注入] 提交审批触发 429 限流');
    }

    const stored: StoredMockObject = {
      operationKey,
      objectType: 'APPROVAL',
      externalObjectId: input.reimbursementId,
      status: 'SUBMITTED_MOCK',
      approvalInstanceId: approvalId,
      approvalStatus: 'PENDING_APPROVAL',
      reconcilable: fault !== 'UNKNOWN_WRITE_UNRECONCILABLE',
      createdAt: new Date().toISOString(),
    };
    this.objectsByOpKey.set(operationKey, stored);
    this.objectsByExtId.set(approvalId, stored);

    if (fault === 'UNKNOWN_WRITE_AFTER_SUCCESS' || fault === 'UNKNOWN_WRITE_UNRECONCILABLE') {
      throw new AppError(
        'UNKNOWN_WRITE_RESULT',
        '[MOCK故障注入] 提交报销审批网络超时，结果未知（禁止重提，需核对）'
      );
    }

    return {
      externalId: input.reimbursementId,
      status: 'SUBMITTED_MOCK',
      approvalInstanceId: approvalId,
      approvalStatus: 'PENDING_APPROVAL',
      isMock: true,
      rawSummary: {
        approvalInstanceId: approvalId,
        approvalStatus: 'PENDING_APPROVAL',
      },
    };
  }

  async queryOperation(_ctx: ActorContext, input: QueryInput): Promise<OperationResult> {
    const found =
      (input.operationKey ? this.objectsByOpKey.get(input.operationKey) : undefined) ??
      (input.externalObjectId ? this.objectsByExtId.get(input.externalObjectId) : undefined);

    if (!found || !found.reconcilable) {
      return {
        found: false,
        externalObjectId: null,
        status: null,
        approvalInstanceId: null,
        approvalStatus: 'UNKNOWN',
        isMock: true,
        details: {
          note: found
            ? '[MOCK故障注入] 模拟外部查询接口暂无法核对该笔操作，须人工介入核实'
            : '未在 Mock 存储中找到对应外部记录',
        },
      };
    }

    return {
      found: true,
      externalObjectId: found.externalObjectId,
      status: found.status,
      approvalInstanceId: found.approvalInstanceId ?? null,
      approvalStatus: found.approvalStatus ?? 'PENDING_APPROVAL',
      isMock: true,
      details: {
        objectType: found.objectType,
        createdAt: found.createdAt,
      },
    };
  }

  private consumeFault(step: MockFaultStep): MockFaultConfig['mode'] {
    if (this.faultConfig.mode === 'NONE' || this.faultConfig.targetStep !== step) {
      return 'NONE';
    }
    const mode = this.faultConfig.mode;
    if (this.faultConfig.once) {
      this.faultConfig = { ...this.faultConfig, mode: 'NONE' };
    }
    return mode;
  }
}

function shortHash(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 10).toUpperCase();
}
