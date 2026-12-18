import { execFileSync } from 'node:child_process';
import PDFDocument from 'pdfkit';
import {
  isPdfUpload,
  looksLikePdf,
  pdfFirstPageToPng,
  setPdfRendererForTesting,
} from './pdf-receipt';

/** (ega 2026-12-18) PDF kassa cheki → 1-sahifa PNG. */
afterEach(() => setPdfRendererForTesting(null));

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

const makePdf = (): Promise<Buffer> =>
  new Promise((resolve) => {
    const doc = new PDFDocument({ size: [300, 500] });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.fontSize(18).text('Chek 2 000 000 UZS');
    doc.addPage().text('2-sahifa');
    doc.end();
  });

const hasPdftoppm = (() => {
  try {
    execFileSync('pdftoppm', ['-v'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe('pdf-receipt', () => {
  it('looksLikePdf / isPdfUpload: `%PDF-` boshi; octet-stream ham, rasm — yo`q', () => {
    const pdf = Buffer.from('%PDF-1.4\n%âãÏÓ\n1 0 obj\n');
    expect(looksLikePdf(pdf)).toBe(true);
    expect(looksLikePdf(Buffer.from('\n\n%PDF-1.7'))).toBe(true);
    expect(looksLikePdf(Buffer.from([0xff, 0xd8, 0xff]))).toBe(false);
    expect(looksLikePdf(null)).toBe(false);
    expect(isPdfUpload('application/pdf', pdf)).toBe(true);
    expect(isPdfUpload('application/octet-stream', pdf)).toBe(true);
    // e'lon PDF, mazmuni emas — PDF yo'lidan o'tmaydi (rasm tekshiruvi rad etadi)
    expect(isPdfUpload('application/pdf', Buffer.from('hello'))).toBe(false);
    expect(isPdfUpload('image/jpeg', pdf)).toBe(false);
  });

  it('⭐ aylantiruvchi: PDF emas — chaqirilmaydi; xato / bo`sh — null', async () => {
    const calls: Buffer[] = [];
    setPdfRendererForTesting((pdf) => {
      calls.push(pdf);
      return Promise.resolve(PNG_MAGIC);
    });
    expect(await pdfFirstPageToPng(Buffer.from('not a pdf'))).toBeNull();
    expect(calls).toHaveLength(0);
    const pdf = await makePdf();
    expect(await pdfFirstPageToPng(pdf)).toEqual(PNG_MAGIC);
    expect(calls).toEqual([pdf]);
    setPdfRendererForTesting(() => Promise.reject(new Error('boom')));
    expect(await pdfFirstPageToPng(pdf)).toBeNull();
  });

  (hasPdftoppm ? it : it.skip)(
    '⭐ haqiqiy pdftoppm: 2 sahifali PDF → bitta PNG (1-sahifa); buzilgan PDF — null',
    async () => {
      const png = await pdfFirstPageToPng(await makePdf());
      expect(png?.subarray(0, 4)).toEqual(PNG_MAGIC);
      expect(
        await pdfFirstPageToPng(Buffer.from('%PDF-1.4\nbuzilgan')),
      ).toBeNull();
    },
  );
});
