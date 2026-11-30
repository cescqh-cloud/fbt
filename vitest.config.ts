import { resolve } from 'node:path';
import { defineConfig } from 'vitest/config';

const root = process.cwd();

export default defineConfig({
  resolve: {
    alias: {
      '@ai-reimbursement/shared': resolve(root, 'packages/shared/src/index.ts'),
      '@ai-reimbursement/database': resolve(root, 'packages/database/src/index.ts'),
      '@ai-reimbursement/storage': resolve(root, 'packages/storage/src/index.ts'),
      '@ai-reimbursement/task-queue': resolve(root, 'packages/task-queue/src/index.ts'),
      '@ai-reimbursement/invoice-engine': resolve(
        root,
        'packages/invoice-engine/src/index.ts'
      ),
      '@ai-reimbursement/expense-classifier': resolve(
        root,
        'packages/expense-classifier/src/index.ts'
      ),
      '@ai-reimbursement/fenbeitong-sdk': resolve(
        root,
        'packages/fenbeitong-sdk/src/index.ts'
      ),
      '@ai-reimbursement/reimbursement-core': resolve(
        root,
        'packages/reimbursement-core/src/index.ts'
      ),
      '@ai-reimbursement/agent-memory': resolve(
        root,
        'packages/agent-memory/src/index.ts'
      ),
      '@ai-reimbursement/agent-tools': resolve(
        root,
        'packages/agent-tools/src/index.ts'
      ),
      '@ai-reimbursement/agent-core': resolve(
        root,
        'packages/agent-core/src/index.ts'
      ),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    testTimeout: 20000,
    hookTimeout: 20000,
  },
});
