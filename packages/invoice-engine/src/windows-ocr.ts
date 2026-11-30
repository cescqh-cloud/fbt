import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const WINDOWS_OCR_PS_SCRIPT = `
param([string]$ImagePath)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[void][Windows.Storage.StorageFile,Windows.Storage,ContentType=WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder,Windows.Graphics.Imaging,ContentType=WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine,Windows.Foundation,ContentType=WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and
  $_.GetParameters().Count -eq 1 -and
  $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($ImagePath)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$ocr = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if ($null -eq $ocr) { throw 'Windows OCR language pack unavailable' }
$res = Await ($ocr.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$lines = $res.Lines | ForEach-Object { $_.Text }
Write-Output ($lines -join [Environment]::NewLine)
`.trim();

/**
 * 调用 Windows 10/11 原生离线中文 OCR（Windows.Media.Ocr）识别本地 JPG/PNG 图片。
 * 完全离线运行，不向任何外部网络发送发票图像。
 */
export async function recognizeImageWithWindowsOcr(
  buffer: Buffer,
  mimeType: string
): Promise<string> {
  if (process.platform !== 'win32') {
    throw new Error('Windows 本地 OCR 仅在 Windows 系统可用');
  }
  const ext = mimeType === 'image/png' ? '.png' : '.jpg';
  const workDir = join(tmpdir(), 'ai-reimb-winocr');
  mkdirSync(workDir, { recursive: true });
  const id = randomUUID();
  const imgPath = join(workDir, `${id}${ext}`);
  const psPath = join(workDir, `${id}.ps1`);

  writeFileSync(imgPath, buffer);
  writeFileSync(psPath, WINDOWS_OCR_PS_SCRIPT, 'utf8');

  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', psPath, '-ImagePath', imgPath],
      {
        timeout: 20_000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      }
    );
    return stdout.trim();
  } finally {
    try {
      unlinkSync(imgPath);
    } catch {
      // ignore
    }
    try {
      unlinkSync(psPath);
    } catch {
      // ignore
    }
  }
}
