import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { AppError } from '@ai-reimbursement/shared';

export interface FileStorage {
  saveOriginal(buffer: Buffer, extension: string): string;
  saveDerived(buffer: Buffer, extension: string): string;
  readFile(storageKey: string): Buffer;
  exists(storageKey: string): boolean;
  deleteFile?(storageKey: string): void;
}

const SAFE_EXTENSION = /^\.[a-z0-9]{1,8}$/;
const SAFE_STORAGE_KEY = /^(originals|derived)\/[0-9a-f-]{36}\.[a-z0-9]{1,8}$/;

export class LocalFileStorage implements FileStorage {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = resolve(rootDir);
    mkdirSync(resolve(this.rootDir, 'originals'), { recursive: true });
    mkdirSync(resolve(this.rootDir, 'derived'), { recursive: true });
  }

  saveOriginal(buffer: Buffer, extension: string): string {
    return this.writeToBucket('originals', buffer, extension);
  }

  saveDerived(buffer: Buffer, extension: string): string {
    return this.writeToBucket('derived', buffer, extension);
  }

  readFile(storageKey: string): Buffer {
    const absPath = this.resolveSafePath(storageKey);
    if (!existsSync(absPath)) {
      throw new AppError('NOT_FOUND', `存储文件不存在: ${storageKey}`);
    }
    return readFileSync(absPath);
  }

  exists(storageKey: string): boolean {
    try {
      return existsSync(this.resolveSafePath(storageKey));
    } catch {
      return false;
    }
  }

  deleteFile(storageKey: string): void {
    try {
      const absPath = this.resolveSafePath(storageKey);
      if (existsSync(absPath)) {
        unlinkSync(absPath);
      }
    } catch {
      // ignore missing/invalid file during cleanup
    }
  }

  private writeToBucket(
    bucket: 'originals' | 'derived',
    buffer: Buffer,
    extension: string
  ): string {
    const normalizedExt = extension.toLowerCase();
    const safeExt = SAFE_EXTENSION.test(normalizedExt) ? normalizedExt : '.bin';
    const key = `${bucket}/${randomUUID()}${safeExt}`;
    const absPath = this.resolveSafePath(key);
    mkdirSync(dirname(absPath), { recursive: true });
    writeFileSync(absPath, buffer);
    return key;
  }

  private resolveSafePath(storageKey: string): string {
    if (!SAFE_STORAGE_KEY.test(storageKey)) {
      throw new AppError('FORBIDDEN_ERROR', '非法存储键路径，已拒绝访问');
    }
    const target = resolve(this.rootDir, storageKey);
    const rel = relative(this.rootDir, target);
    if (rel.startsWith('..') || rel.includes('..')) {
      throw new AppError('FORBIDDEN_ERROR', '检测到路径穿越尝试，已拒绝访问');
    }
    return target;
  }
}
