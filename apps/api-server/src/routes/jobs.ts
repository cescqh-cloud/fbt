import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { SqliteReimbursementRepository } from '@ai-reimbursement/database';
import type { ReimbursementService } from '@ai-reimbursement/reimbursement-core';
import type { LocalTaskQueue, PersistentJobQueue } from '@ai-reimbursement/task-queue';
import {
  AppError,
  type ActorContext,
  type AsyncJobState,
  type AsyncJobType,
  type AuthPrincipal,
  type Environment,
} from '@ai-reimbursement/shared';
import { canPerformAction, type SecurityAction } from '../auth/index.js';

export interface RegisterJobRoutesDeps {
  environment: Environment;
  repo: SqliteReimbursementRepository;
  service: ReimbursementService;
  queue: LocalTaskQueue;
  persistentQueue: PersistentJobQueue;
  resolvePrincipal: (req: FastifyRequest) => AuthPrincipal;
  resolveActor: (req: FastifyRequest) => ActorContext;
  requireAction: (
    req: FastifyRequest,
    action: SecurityAction,
    meta?: { objectType: string; objectId?: string | null }
  ) => AuthPrincipal;
}

const VALID_TYPES = new Set<AsyncJobType>(['OCR', 'AI', 'MAILBOX', 'FBT_READ', 'FBT_WRITE']);
const VALID_STATES = new Set<AsyncJobState>([
  'pending',
  'running',
  'succeeded',
  'failed',
  'retry_wait',
  'reconcile_required',
  'cancelled',
]);

/**
 * M1.5.4 渐进拆分路由：持久化异步任务与全局队列状态查询（严格强认证 + 跨用户隔离）。
 */
export function registerJobRoutes(
  app: FastifyInstance,
  deps: RegisterJobRoutesDeps
): void {
  const {
    environment,
    repo,
    service,
    queue,
    persistentQueue,
    resolvePrincipal,
    resolveActor,
    requireAction,
  } = deps;

  app.get('/api/jobs', async (req) => {
    const principal = resolvePrincipal(req);
    const query = (req.query as {
      type?: string;
      state?: string;
      taskId?: string;
      limit?: string;
    }) ?? {};
    const canReadAll = canPerformAction(principal, 'jobs:read_all');

    const typeFilter =
      query.type && VALID_TYPES.has(query.type as AsyncJobType)
        ? (query.type as AsyncJobType)
        : undefined;
    const stateFilter =
      query.state && VALID_STATES.has(query.state as AsyncJobState)
        ? (query.state as AsyncJobState)
        : undefined;
    const limit = query.limit ? Math.max(1, Math.min(200, Number(query.limit) || 50)) : 50;

    if (!canReadAll && !principal.employeeId) {
      throw new AppError('FORBIDDEN_ERROR', '缺少员工身份且无全量作业查看权限');
    }

    const jobs = repo.listAsyncJobs({
      tenantId: principal.tenantId,
      environment,
      actorId: canReadAll ? undefined : principal.employeeId!,
      taskId: query.taskId?.trim() || undefined,
      type: typeFilter,
      state: stateFilter,
      limit,
    });

    return {
      environment,
      persistentQueueEnabled: persistentQueue.enabled,
      jobs,
    };
  });

  app.get('/api/jobs/:id', async (req) => {
    const principal = resolvePrincipal(req);
    const { id } = req.params as { id: string };
    const job = repo.getAsyncJob(id);
    if (!job || job.tenantId !== principal.tenantId || job.environment !== environment) {
      throw new AppError('NOT_FOUND', `异步任务不存在: ${id}`);
    }
    const canReadAll = canPerformAction(principal, 'jobs:read_all');
    if (!canReadAll && job.actorId !== principal.employeeId) {
      throw new AppError('FORBIDDEN_ERROR', '无权查看其他员工的异步任务状态');
    }
    return { job };
  });

  app.get('/api/tasks/:id/jobs', async (req) => {
    const actor = resolveActor(req);
    const { id } = req.params as { id: string };
    // 先校验本人任务访问权限，防越权窥探他人任务作业
    service.getTaskDetail(actor, id);
    const jobs = repo.listAsyncJobs({
      tenantId: actor.tenantId,
      environment,
      taskId: id,
      limit: 100,
    });
    return {
      taskId: id,
      persistentQueueEnabled: persistentQueue.enabled,
      jobs,
    };
  });

  app.get('/api/queue/stats', async (req, reply) => {
    requireAction(req, 'jobs:read_all', { objectType: 'queue_stats' });
    reply.header('Cache-Control', 'no-store');
    const activeTotal = repo.countActiveJobsTotal(environment);
    const reconcileJobs = repo.listAsyncJobs({
      environment,
      state: 'reconcile_required',
      limit: 50,
    });
    return {
      environment,
      persistentQueueEnabled: persistentQueue.enabled,
      localQueue: queue.getStats(),
      persistentSummary: {
        activeTotal,
        reconcileRequiredCount: reconcileJobs.length,
      },
    };
  });
}
