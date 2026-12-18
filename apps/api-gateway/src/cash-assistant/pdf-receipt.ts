import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * (ega 2026-12-18) Bank / Click / Payme cheklari ko'pincha PDF bo'lib keladi.
 * Kassa cheki faqat RASM saqlaydi (veb uni `<img>` bilan ko'rsatadi, AI
 * tekshiruvi rasm o'qiydi) — shuning uchun PDF ning 1-sahifasi PNG ga
 * aylantiriladi va keyin oddiy rasm yo'lidan o'tadi (EXIF tozalash, sha256,
 * AI). Aylantirish — `pdftoppm` (poppler-utils, gateway Docker obrazida).
 */
export const PDF_MIME = 'application/pdf';

/** PDF chekdan olinadigan rasmning eng uzun tomoni (px). */
const PDF_RENDER_MAX_SIDE = 1600;
const PDF_RENDER_TIMEOUT_MS = 15_000;

/** Fayl haqiqatan PDF mi (birinchi 1 KB ichida `%PDF-`). */
export function looksLikePdf(buffer: Buffer | undefined | null): boolean {
  if (!buffer || buffer.length < 5) return false;
  return buffer.subarray(0, 1024).includes('%PDF-');
}

/** `photo` maydonidagi fayl PDF sifatida qabul qilinadimi (Telegram ba'zan octet-stream beradi). */
export function isPdfUpload(
  mime: string | undefined,
  buffer: Buffer | undefined | null,
): boolean {
  const m = String(mime ?? '').toLowerCase();
  return (
    (m === PDF_MIME || m === 'application/octet-stream') && looksLikePdf(buffer)
  );
}

export type PdfRenderer = (pdf: Buffer) => Promise<Buffer | null>;

let renderer: PdfRenderer | null = null;

/** Testlar uchun: aylantiruvchini almashtirish (`null` — haqiqiy `pdftoppm`). */
export function setPdfRendererForTesting(next: PdfRenderer | null): void {
  renderer = next;
}

function run(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      cmd,
      args,
      { timeout: PDF_RENDER_TIMEOUT_MS, maxBuffer: 1024 * 1024 },
      (error) => (error ? reject(new Error(error.message)) : resolve()),
    );
  });
}

/** `pdftoppm`: faqat 1-sahifa, PNG, eng uzun tomon ≤ 1600 px. Shell yo'q. */
async function renderWithPdftoppm(pdf: Buffer): Promise<Buffer | null> {
  const dir = await mkdtemp(join(tmpdir(), 'elchi-pdf-'));
  try {
    const input = join(dir, 'receipt.pdf');
    const outRoot = join(dir, 'page');
    await writeFile(input, pdf);
    await run('pdftoppm', [
      '-png',
      '-f',
      '1',
      '-l',
      '1',
      '-singlefile',
      '-scale-to',
      String(PDF_RENDER_MAX_SIDE),
      input,
      outRoot,
    ]);
    const png = await readFile(`${outRoot}.png`);
    return png.length ? png : null;
  } catch {
    return null;
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * PDF ning 1-sahifasi → PNG. O'qib bo'lmasa (buzilgan / parolli PDF,
 * `pdftoppm` yo'q, vaqt tugadi) — `null`: chaqiruvchi 400 beradi
 * («chekni SURAT qilib yuboring»).
 */
export async function pdfFirstPageToPng(pdf: Buffer): Promise<Buffer | null> {
  if (!looksLikePdf(pdf)) return null;
  try {
    return await (renderer ?? renderWithPdftoppm)(pdf);
  } catch {
    return null;
  }
}

export const PDF_RECEIPT_UNREADABLE_MESSAGE =
  "PDF chekni o'qib bo'lmadi — chekni SURAT (skrinshot) qilib yuboring";

/**
 * (2026-12-18 staging sinovi) Chek yuklash va bot tahlilida qabul qilinadigan
 * turlar — PDF ham. Avvalgi «Faqat jpeg, png yoki webp» matni PDF yuborgan
 * adminni chalg'itardi. Smena karta rasmi (faqat rasm) o'z matnida qoladi.
 */
export const RECEIPT_FILE_TYPE_MESSAGE =
  'Faqat JPG, PNG, WebP rasm yoki PDF qabul qilinadi';
