#!/usr/bin/env node
/**
 * FBT V1.5 SQLite 一致性热备与恢复演练脚本（M1.5.4）：
 * - 使用 SQLite `VACUUM INTO` 生成 WAL 安全的一致性备份副本（不锁定或破坏在线生产库）；
 * - 在独立沙箱目录执行恢复校验，比对任务数、草稿金额总计、外部 ID 数量、票池占用数及审计事件数；
 * - 严禁读取或打印任何密钥文件；备份密钥需由运维单独受保护存储。
 *
 * 命令行用法：
 *   node scripts/backup-and-restore-sqlite.mjs <sourceDbPath> <outputDir>
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, copyFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function escapeSqlLiteral(val) {
  return String(val).replace(/'/g, "''");
}

function collectDatabaseStats(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').get();
    const safeCount = (sql) => {
      try {
        const row = db.prepare(sql).get();
        return Number(row?.cnt ?? 0);
      } catch {
        return 0;
      }
    };
    const safeSum = (sql) => {
      try {
        const row = db.prepare(sql).get();
        return Number(Number(row?.total ?? 0).toFixed(2));
      } catch {
        return 0;
      }
    };

    return {
      integrityCheck: String(integrity?.integrity_check ?? 'unknown'),
      taskCount: safeCount('SELECT COUNT(*) AS cnt FROM reimbursement_task'),
      externalPushedTaskCount: safeCount(
        'SELECT COUNT(*) AS cnt FROM reimbursement_task WHERE external_reimbursement_id IS NOT NULL'
      ),
      draftTotalAmount: safeSum(
        'SELECT COALESCE(SUM(CAST(total_amount AS REAL)), 0) AS total FROM reimbursement_draft'
      ),
      poolInvoiceCount: safeCount('SELECT COUNT(*) AS cnt FROM invoice_pool_asset'),
      poolUsedCount: safeCount(
        'SELECT COUNT(*) AS cnt FROM invoice_pool_asset WHERE used_task_id IS NOT NULL'
      ),
      auditEventCount: safeCount('SELECT COUNT(*) AS cnt FROM audit_events'),
      asyncJobCount: safeCount('SELECT COUNT(*) AS cnt FROM async_jobs'),
    };
  } finally {
    db.close();
  }
}

export function backupSqliteDatabase(sourceDbPath, backupDbPath) {
  const src = resolve(sourceDbPath);
  const dst = resolve(backupDbPath);
  if (!existsSync(src)) {
    throw new Error(`源数据库不存在: ${src}`);
  }
  mkdirSync(resolve(dst, '..'), { recursive: true });
  if (existsSync(dst)) {
    rmSync(dst, { force: true });
  }

  const db = new DatabaseSync(src);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`VACUUM INTO '${escapeSqlLiteral(dst)}'`);
  } finally {
    db.close();
  }

  const sha256 = createHash('sha256').update(readFileSync(dst)).digest('hex');
  return { sourcePath: src, backupPath: dst, sha256 };
}

export function verifyBackupRestoreDrill(sourceDbPath, backupDbPath, drillRestorePath) {
  const srcStats = collectDatabaseStats(resolve(sourceDbPath));
  mkdirSync(resolve(drillRestorePath, '..'), { recursive: true });
  copyFileSync(resolve(backupDbPath), resolve(drillRestorePath));
  const restoredStats = collectDatabaseStats(resolve(drillRestorePath));

  const mismatches = [];
  if (restoredStats.integrityCheck !== 'ok') {
    mismatches.push(`integrity_check=${restoredStats.integrityCheck}`);
  }
  for (const key of [
    'taskCount',
    'externalPushedTaskCount',
    'draftTotalAmount',
    'poolInvoiceCount',
    'poolUsedCount',
    'auditEventCount',
    'asyncJobCount',
  ]) {
    if (srcStats[key] !== restoredStats[key]) {
      mismatches.push(`${key}: source=${srcStats[key]} vs restored=${restoredStats[key]}`);
    }
  }

  return {
    ok: mismatches.length === 0,
    mismatches,
    sourceStats: srcStats,
    restoredStats,
  };
}

// CLI 入口
if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))) {
  const sourceArg = process.argv[2];
  const outDirArg = process.argv[3] || './backups';
  if (!sourceArg) {
    console.error('用法: node scripts/backup-and-restore-sqlite.mjs <sourceDbPath> [backupDir]');
    process.exit(1);
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outDir = resolve(outDirArg);
  const backupPath = join(outDir, `${basename(sourceArg, '.db')}-${stamp}.backup.db`);
  const drillPath = join(outDir, `${basename(sourceArg, '.db')}-${stamp}.drill-restore.db`);

  const backupInfo = backupSqliteDatabase(sourceArg, backupPath);
  const drillResult = verifyBackupRestoreDrill(sourceArg, backupPath, drillPath);
  rmSync(drillPath, { force: true });

  console.log(JSON.stringify({ backupInfo, drillResult }, null, 2));
  if (!drillResult.ok) {
    process.exit(2);
  }
}
