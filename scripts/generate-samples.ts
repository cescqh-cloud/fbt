import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  buildMockSamplePdfBuffer,
  MOCK_INVOICE_SAMPLES,
} from '../packages/invoice-engine/src/index.js';

function main() {
  const outDir = resolve(process.cwd(), 'samples');
  mkdirSync(outDir, { recursive: true });
  for (const sample of MOCK_INVOICE_SAMPLES) {
    const buf = buildMockSamplePdfBuffer(sample);
    writeFileSync(resolve(outDir, sample.fileName), buf);
  }
  console.log(`[seed:samples] 已生成 ${MOCK_INVOICE_SAMPLES.length} 份脱敏 Mock 发票 PDF 样例至 ${outDir}`);
}

main();
