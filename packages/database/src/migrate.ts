import { resolve } from 'node:path';
import { SqliteReimbursementRepository } from './sqlite-repository.js';

function main() {
  const rawUrl = process.env.DATABASE_URL || 'file:./data/app.db';
  const dbUrl =
    rawUrl.startsWith('file:./') || rawUrl.startsWith('./')
      ? `file:${resolve(process.cwd(), '..', '..', rawUrl.replace(/^file:/, ''))}`
      : rawUrl;
  const repo = new SqliteReimbursementRepository(dbUrl);
  try {
    repo.migrate();
    repo.seedMockDefaults();
    console.log(`[db:migrate] SQLite 迁移与 Mock 默认数据初始化完成: ${dbUrl}`);
  } finally {
    repo.close();
  }
}

main();
