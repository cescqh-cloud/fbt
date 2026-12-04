import { createHash } from 'node:crypto';
import { extname } from 'node:path';
import { inflateSync } from 'node:zlib';
import {
  ALLOWED_UPLOAD_MIME_TYPES,
  DEFERRED_INVOICE_EXTENSIONS,
} from '@ai-reimbursement/shared';

export interface FileInspectionLimits {
  maxFileBytes: number;
  maxPdfPages: number;
}

export interface FileInspectionResult {
  safeOriginalName: string;
  declaredMimeType: string;
  detectedMimeType: string;
  extension: string;
  sizeBytes: number;
  sha256: string;
  pageCount: number | null;
  status: 'VALID' | 'UNSUPPORTED' | 'INVALID';
  errorCode?: string;
  errorMessage?: string;
}

export function sanitizeFilename(rawName: string): string {
  const base = rawName.replace(/\\/g, '/').split('/').pop() ?? 'unnamed';
  const cleaned = base.replace(/[\x00-\x1f<>:"|?*]/g, '_').trim();
  return cleaned.slice(0, 180) || 'unnamed';
}

export function detectMimeFromBuffer(buf: Buffer): string {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'image/png';
  }
  if (
    buf.length >= 5 &&
    buf[0] === 0x25 &&
    buf[1] === 0x50 &&
    buf[2] === 0x44 &&
    buf[3] === 0x46 &&
    buf[4] === 0x2d
  ) {
    return 'application/pdf';
  }
  if (
    buf.length >= 4 &&
    buf[0] === 0x50 &&
    buf[1] === 0x4b &&
    buf[2] === 0x03 &&
    buf[3] === 0x04
  ) {
    return 'application/zip';
  }
  const headText = buf.subarray(0, 64).toString('utf8').trimStart();
  if (headText.startsWith('<?xml') || headText.startsWith('<')) {
    return 'application/xml';
  }
  return 'application/octet-stream';
}

/**
 * 安全解压 PDF 中的压缩对象流（/ObjStm 等 FlateDecode 流），
 * 用于兼容 PDF 1.5+（如运营商话费/数电电子发票）将 /Type /Page 字典压缩在对象流中的合法结构，
 * 并同步防范隐藏在压缩对象流中的恶意脚本。
 */
function extractInflatedPdfStreamText(buf: Buffer): string {
  const MAX_SINGLE_INFLATED = 2 * 1024 * 1024;
  const MAX_TOTAL_INFLATED = 8 * 1024 * 1024;
  const latin = buf.toString('latin1');
  const chunks: string[] = [];
  let totalBytes = 0;

  const streamRe = /stream\r?\n([\s\S]*?)\r?\nendstream/g;
  let m: RegExpExecArray | null;
  while ((m = streamRe.exec(latin)) !== null) {
    if (totalBytes >= MAX_TOTAL_INFLATED) break;
    const raw = m[1];
    if (!raw || raw.length > MAX_SINGLE_INFLATED) continue;
    try {
      const inflated = inflateSync(Buffer.from(raw, 'latin1'), {
        maxOutputLength: MAX_SINGLE_INFLATED,
      });
      totalBytes += inflated.length;
      const chunk = inflated.toString('latin1');
      if (
        /\/Type\s*\/Page\b|\/Count\s+\d+|\/(?:JavaScript|JS|Launch)\b/i.test(chunk)
      ) {
        chunks.push(chunk);
      }
    } catch {
      // 非 FlateDecode 流或二进制图像流，跳过
    }
  }
  return chunks.join('\n');
}

export function inspectPdfBuffer(buf: Buffer): {
  valid: boolean;
  pageCount: number;
  errorMessage?: string;
} {
  const text = buf.toString('latin1');
  if (!text.startsWith('%PDF-')) {
    return { valid: false, pageCount: 0, errorMessage: 'PDF 文件头无效或文件已损坏' };
  }
  if (!text.includes('%%EOF') && !text.includes('endobj')) {
    return { valid: false, pageCount: 0, errorMessage: 'PDF 结构不完整（缺少结束标记）' };
  }

  // 解压 /ObjStm 等 FlateDecode 流，既能准确统计 PDF 1.5+ 对象流页数，也防止脚本隐藏在压缩流中绕过校验
  const inflatedText = /\/ObjStm\b/.test(text) ? extractInflatedPdfStreamText(buf) : '';
  const combinedText = inflatedText ? `${text}\n${inflatedText}` : text;

  // 拦截明显恶意脚本动作
  if (/\/(JavaScript|JS|Launch)\b/i.test(combinedText)) {
    return {
      valid: false,
      pageCount: 0,
      errorMessage: '检测到 PDF 包含潜在危险脚本或执行动作（/JavaScript /Launch），已安全拒绝',
    };
  }

  // 估算页数：优先匹配 /Type /Page（非 /Pages），兼容 /Count N（覆盖明文与解压后的 /ObjStm）
  const pageMatches = combinedText.match(/\/Type\s*\/Page\b(?!s)/g);
  let pageCount = pageMatches ? pageMatches.length : 0;
  if (pageCount === 0) {
    const countMatch = combinedText.match(/\/Type\s*\/Pages[\s\S]{0,200}?\/Count\s+(\d+)/);
    if (countMatch?.[1]) {
      pageCount = Number.parseInt(countMatch[1], 10);
    }
  }
  // 兜底：部分 PDF 1.5+ 使用交叉引用流 + 对象流（/ObjStm + /Root|/Catalog）且采用非 Flate 过滤器时，
  // 只要结构头尾完整即保守按 1 页放行，由下游 PDF.js 完成精确解析
  if (
    pageCount <= 0 &&
    /\/ObjStm\b/.test(text) &&
    /\/(Root|Catalog)\b/.test(text) &&
    text.includes('%%EOF')
  ) {
    pageCount = 1;
  }
  if (pageCount <= 0) {
    return {
      valid: false,
      pageCount: 0,
      errorMessage: '无法从 PDF 中检测到有效页面结构，文件可能损坏',
    };
  }

  return { valid: true, pageCount };
}

export function inspectImageBuffer(
  buf: Buffer,
  detectedMime: string
): { valid: boolean; errorMessage?: string } {
  if (detectedMime === 'image/png') {
    if (buf.length < 32) {
      return { valid: false, errorMessage: 'PNG 图片尺寸异常过小，文件可能已损坏' };
    }
    const ihdr = buf.subarray(12, 16).toString('ascii');
    if (ihdr !== 'IHDR') {
      return { valid: false, errorMessage: 'PNG 文件缺少 IHDR 头，文件已损坏' };
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width === 0 || height === 0 || width > 20000 || height > 20000) {
      return { valid: false, errorMessage: 'PNG 图片分辨率超出安全范围' };
    }
    return { valid: true };
  }
  if (detectedMime === 'image/jpeg') {
    if (buf.length < 32) {
      return { valid: false, errorMessage: 'JPEG 图片过小或已损坏' };
    }
    // 校验 JPEG 结束标记 FFD9（宽松检查后段）
    const hasEoi =
      (buf[buf.length - 2] === 0xff && buf[buf.length - 1] === 0xd9) ||
      buf.indexOf(Buffer.from([0xff, 0xd9])) > 16;
    if (!hasEoi) {
      return { valid: false, errorMessage: 'JPEG 缺少结束标记（EOI），文件可能截断或损坏' };
    }
    return { valid: true };
  }
  return { valid: false, errorMessage: '不支持的图片格式' };
}

export function inspectUploadedFile(
  buffer: Buffer,
  originalName: string,
  declaredMimeType: string,
  limits: FileInspectionLimits
): FileInspectionResult {
  const safeOriginalName = sanitizeFilename(originalName);
  const ext = extname(safeOriginalName).toLowerCase();
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const detectedMimeType = detectMimeFromBuffer(buffer);

  if (buffer.length === 0) {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: 0,
      sha256,
      pageCount: null,
      status: 'INVALID',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: '上传文件为空',
    };
  }

  if (buffer.length > limits.maxFileBytes) {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      pageCount: null,
      status: 'INVALID',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: `文件大小 ${(buffer.length / (1024 * 1024)).toFixed(2)} MB 超过上限 ${(limits.maxFileBytes / (1024 * 1024)).toFixed(0)} MB`,
    };
  }

  // OFD / XML 首版明确提示不支持，绝不静默丢弃
  if (DEFERRED_INVOICE_EXTENSIONS.has(ext) || detectedMimeType === 'application/xml') {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      pageCount: null,
      status: 'UNSUPPORTED',
      errorCode: 'UNSUPPORTED',
      errorMessage: `当前 M1 本地版暂未启用 ${ext || 'XML/OFD'} 原件解析与上传能力，请使用原始 PDF 或 JPG/PNG（系统不会静默丢弃该文件，也不会用截图替代原件）`,
    };
  }

  if (!ALLOWED_UPLOAD_MIME_TYPES.has(detectedMimeType)) {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      pageCount: null,
      status: 'UNSUPPORTED',
      errorCode: 'UNSUPPORTED',
      errorMessage: `不支持或已损坏的文件类型（检测到真实 MIME: ${detectedMimeType}），仅支持 JPG/JPEG、PNG、PDF`,
    };
  }

  // 校验扩展名与真实文件头匹配，防伪装文件
  const extAllowedForMime: Record<string, string[]> = {
    'image/jpeg': ['.jpg', '.jpeg'],
    'image/png': ['.png'],
    'application/pdf': ['.pdf'],
  };
  if (ext && !(extAllowedForMime[detectedMimeType] ?? []).includes(ext)) {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      pageCount: null,
      status: 'INVALID',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: `文件扩展名 ${ext} 与真实内容类型 ${detectedMimeType} 不一致，已拒绝`,
    };
  }

  if (detectedMimeType === 'application/pdf') {
    const pdfCheck = inspectPdfBuffer(buffer);
    if (!pdfCheck.valid) {
      return {
        safeOriginalName,
        declaredMimeType,
        detectedMimeType,
        extension: ext || '.pdf',
        sizeBytes: buffer.length,
        sha256,
        pageCount: null,
        status: 'INVALID',
        errorCode: 'VALIDATION_ERROR',
        errorMessage: pdfCheck.errorMessage,
      };
    }
    if (pdfCheck.pageCount > limits.maxPdfPages) {
      return {
        safeOriginalName,
        declaredMimeType,
        detectedMimeType,
        extension: ext || '.pdf',
        sizeBytes: buffer.length,
        sha256,
        pageCount: pdfCheck.pageCount,
        status: 'INVALID',
        errorCode: 'VALIDATION_ERROR',
        errorMessage: `PDF 页数 ${pdfCheck.pageCount} 超过限制（最多 ${limits.maxPdfPages} 页）`,
      };
    }
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: '.pdf',
      sizeBytes: buffer.length,
      sha256,
      pageCount: pdfCheck.pageCount,
      status: 'VALID',
    };
  }

  const imgCheck = inspectImageBuffer(buffer, detectedMimeType);
  if (!imgCheck.valid) {
    return {
      safeOriginalName,
      declaredMimeType,
      detectedMimeType,
      extension: ext,
      sizeBytes: buffer.length,
      sha256,
      pageCount: 1,
      status: 'INVALID',
      errorCode: 'VALIDATION_ERROR',
      errorMessage: imgCheck.errorMessage,
    };
  }

  return {
    safeOriginalName,
    declaredMimeType,
    detectedMimeType,
    extension: detectedMimeType === 'image/png' ? '.png' : '.jpg',
    sizeBytes: buffer.length,
    sha256,
    pageCount: 1,
    status: 'VALID',
  };
}
