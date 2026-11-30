import { inflateRawSync } from 'node:zlib';
import { basename } from 'node:path';
import type { MailAttachment } from './mailbox.js';

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LFH_SIG = 0x04034b50;

const RECOGNIZABLE_EXT = /\.(pdf|jpe?g|png)$/i;
const ARCHIVE_SECONDARY_EXT = /\.(ofd|xml)$/i;

export interface ZipExtractionLimits {
  maxEntries: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  /** 最大压缩比上限（默认 100），拦截高压缩比 ZIP Bomb */
  maxCompressionRatio?: number;
  /** 允许嵌套压缩包深度（默认 0，严禁递归展开嵌套 ZIP） */
  maxDepth?: number;
}

export interface ZipExtractionResult {
  files: MailAttachment[];
  skippedCount: number;
  encryptedCount: number;
  redundantSecondarySkipped: number;
  nestedArchiveSkipped?: number;
  bombSuspectedSkipped?: number;
}

function decodeZipFileName(raw: Buffer, isUtf8: boolean): string {
  if (isUtf8) {
    return raw.toString('utf8');
  }
  try {
    // 严格校验是否为合法 UTF-8，否则按中文发票 ZIP 常见的 GB18030/GBK 解码
    return new TextDecoder('utf-8', { fatal: true }).decode(raw);
  } catch {
    try {
      return new TextDecoder('gb18030').decode(raw);
    } catch {
      return raw.toString('latin1');
    }
  }
}

function guessMimeByExt(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.ofd')) return 'application/ofd';
  if (lower.endsWith('.xml')) return 'application/xml';
  return 'application/octet-stream';
}

export function isZipBuffer(fileName: string, mimeType: string, buffer: Buffer): boolean {
  const hasZipMagic =
    buffer.length >= 22 &&
    buffer[0] === 0x50 &&
    buffer[1] === 0x4b &&
    (buffer[2] === 0x03 || buffer[2] === 0x05) &&
    (buffer[3] === 0x04 || buffer[3] === 0x06);
  if (!hasZipMagic) return false;
  // 注意：OFD 本质也是 ZIP 容器，绝不能把单个 .ofd 当普通 ZIP 拆散！
  if (/\.ofd$/i.test(fileName)) return false;
  return (
    /\.zip$/i.test(fileName) ||
    /zip/i.test(mimeType)
  );
}

/**
 * 零依赖安全 ZIP 解压器（防 ZIP Bomb / Zip Slip / 加密包挂死）：
 * - 仅解析中央目录，拒绝路径穿越并仅保留安全文件名；
 * - 使用 inflateRawSync maxOutputLength 硬件级防高压缩比炸弹；
 * - 智能识别国内数电发票三件套压缩包（同时含 PDF + OFD/XML 时优先提取 PDF/图片，自动过滤冗余 OFD/XML）。
 */
export function extractInvoiceFilesFromZip(
  zipBuffer: Buffer,
  limits: ZipExtractionLimits
): ZipExtractionResult {
  const maxCommentSearch = Math.min(zipBuffer.length, 65557);
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= zipBuffer.length - maxCommentSearch; i -= 1) {
    if (i >= 0 && zipBuffer.readUInt32LE(i) === EOCD_SIG) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error('压缩包结构损坏或不是标准 ZIP 文件');
  }

  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  const cdSize = zipBuffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  if (cdOffset + cdSize > zipBuffer.length) {
    throw new Error('压缩包目录越界');
  }

  const primaryFiles: MailAttachment[] = [];
  const secondaryFiles: MailAttachment[] = [];
  let skippedCount = 0;
  let encryptedCount = 0;
  let nestedArchiveSkipped = 0;
  let bombSuspectedSkipped = 0;
  let totalOutputBytes = 0;
  let cursor = cdOffset;
  const maxToInspect = Math.min(totalEntries, 200);
  const maxCompressionRatio = Math.max(10, limits.maxCompressionRatio ?? 100);

  for (let idx = 0; idx < maxToInspect && cursor + 46 <= cdOffset + cdSize; idx += 1) {
    if (zipBuffer.readUInt32LE(cursor) !== CD_SIG) break;
    const flags = zipBuffer.readUInt16LE(cursor + 8);
    const method = zipBuffer.readUInt16LE(cursor + 10);
    const compSize = zipBuffer.readUInt32LE(cursor + 20);
    const uncompSize = zipBuffer.readUInt32LE(cursor + 24);
    const nameLen = zipBuffer.readUInt16LE(cursor + 28);
    const extraLen = zipBuffer.readUInt16LE(cursor + 30);
    const commentLen = zipBuffer.readUInt16LE(cursor + 32);
    const lfhOffset = zipBuffer.readUInt32LE(cursor + 42);

    const nameStart = cursor + 46;
    const rawNameBuf = zipBuffer.subarray(nameStart, nameStart + nameLen);
    cursor = nameStart + nameLen + extraLen + commentLen;

    const decodedPath = decodeZipFileName(rawNameBuf, (flags & 0x0800) !== 0).replace(/\\/g, '/');
    if (
      !decodedPath ||
      decodedPath.endsWith('/') ||
      decodedPath.includes('__MACOSX/') ||
      decodedPath.split('/').some((seg) => seg.startsWith('.') || seg === '..')
    ) {
      continue;
    }

    const safeName = basename(decodedPath).trim();
    // 禁止递归展开嵌套压缩包（防嵌套 ZIP 炸弹）
    if (/\.(zip|rar|7z|tar|gz)$/i.test(safeName)) {
      nestedArchiveSkipped += 1;
      skippedCount += 1;
      continue;
    }

    const isPrimary = RECOGNIZABLE_EXT.test(safeName);
    const isSecondary = !isPrimary && ARCHIVE_SECONDARY_EXT.test(safeName);
    if (!isPrimary && !isSecondary) {
      skippedCount += 1;
      continue;
    }

    if (primaryFiles.length + secondaryFiles.length >= limits.maxEntries) {
      skippedCount += 1;
      continue;
    }

    // 加密条目无法自动解压
    if ((flags & 0x0001) !== 0) {
      encryptedCount += 1;
      skippedCount += 1;
      continue;
    }

    if (method !== 0 && method !== 8) {
      skippedCount += 1;
      continue;
    }

    // 高压缩比炸弹预检（仅针对压缩条目且解压体积 > 64KB）
    if (
      method === 8 &&
      compSize > 0 &&
      uncompSize > 64 * 1024 &&
      uncompSize / compSize > maxCompressionRatio
    ) {
      bombSuspectedSkipped += 1;
      skippedCount += 1;
      continue;
    }

    if (uncompSize > limits.maxFileBytes || totalOutputBytes + uncompSize > limits.maxTotalBytes) {
      skippedCount += 1;
      continue;
    }

    if (lfhOffset + 30 > zipBuffer.length || zipBuffer.readUInt32LE(lfhOffset) !== LFH_SIG) {
      skippedCount += 1;
      continue;
    }
    const lfhNameLen = zipBuffer.readUInt16LE(lfhOffset + 26);
    const lfhExtraLen = zipBuffer.readUInt16LE(lfhOffset + 28);
    const dataStart = lfhOffset + 30 + lfhNameLen + lfhExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBuffer.length) {
      skippedCount += 1;
      continue;
    }

    const compressedSlice = zipBuffer.subarray(dataStart, dataEnd);
    let content: Buffer;
    try {
      if (method === 0) {
        content = Buffer.from(compressedSlice);
      } else {
        content = inflateRawSync(compressedSlice, {
          maxOutputLength: limits.maxFileBytes + 1,
        });
      }
    } catch {
      bombSuspectedSkipped += 1;
      skippedCount += 1;
      continue;
    }

    if (
      method === 8 &&
      compSize > 0 &&
      content.length > 64 * 1024 &&
      content.length / compSize > maxCompressionRatio
    ) {
      bombSuspectedSkipped += 1;
      skippedCount += 1;
      continue;
    }

    if (
      content.length === 0 ||
      content.length > limits.maxFileBytes ||
      totalOutputBytes + content.length > limits.maxTotalBytes
    ) {
      skippedCount += 1;
      continue;
    }

    totalOutputBytes += content.length;
    const extracted: MailAttachment = {
      originalName: safeName,
      mimeType: guessMimeByExt(safeName),
      buffer: content,
    };
    if (isPrimary) {
      primaryFiles.push(extracted);
    } else {
      secondaryFiles.push(extracted);
    }
  }

  // 若压缩包内已有可识别的 PDF / JPG / PNG 发票原件，自动跳过同包附带的 OFD / XML 冗余副本
  if (primaryFiles.length > 0) {
    return {
      files: primaryFiles,
      skippedCount,
      encryptedCount,
      redundantSecondarySkipped: secondaryFiles.length,
      nestedArchiveSkipped,
      bombSuspectedSkipped,
    };
  }

  return {
    files: secondaryFiles,
    skippedCount,
    encryptedCount,
    redundantSecondarySkipped: 0,
    nestedArchiveSkipped,
    bombSuspectedSkipped,
  };
}
