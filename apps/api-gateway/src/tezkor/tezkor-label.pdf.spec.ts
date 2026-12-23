import PDFDocument from 'pdfkit';
import { CITY_LABEL_FORMATS } from '@app/common';
import {
  renderTezkorLabelsPdf,
  tezkorLabelDate,
  TezkorLabelRow,
} from './tezkor-label.pdf';

/**
 * Elchi Tezkor (BE-02 PR-C) — yorliq PDF smoke: har format bo'sh emas,
 * `%PDF`, sahifa soni = yorliq soni, buyurtma raqami va QR chiziladi,
 * kirill/o'zbek harflari (Noto) yiqitmaydi, telefon chop etilmaydi.
 */
const ROW: TezkorLabelRow = {
  order_id: '1024',
  order_number: 'ET-1024',
  qr_payload: 'ETL1:abcdefghijklmnopqrstuv',
  market_id: '11',
  market_order_ref: 'A-77',
  recipient_name: 'Азиза Ғуломова',
  dropoff_address: 'Chilonzor 9-kvartal, 12-uy, 45-xonadon — o‘ng tomonda',
  dropoff_district_id: '5',
  dropoff_district_name: 'Chilonzor',
  pickup_name: 'Do‘kon «Yulduz»',
  pickup_address: 'Chilonzor 1',
  size_class: 'M',
  service_level: 'express',
  cod_amount: 1_250_000,
  created_at: '2026-12-23T19:30:00.000Z',
};

const pageCount = (pdf: Buffer) =>
  (pdf.toString('latin1').match(/\/Type \/Page\b/g) ?? []).length;

/** Info lug'atidagi `/Title` — pdfkit uni alohida obyektga yozadi. */
const pdfTitle = (pdf: Buffer) => {
  const raw = pdf.toString('latin1');
  const ref = /\/Title (\d+) 0 R/.exec(raw)?.[1];
  if (!ref) return /\/Title \(([^)]*)\)/.exec(raw)?.[1] ?? null;
  return new RegExp(`\\n${ref} 0 obj\\n\\(([^)]*)\\)`).exec(raw)?.[1] ?? null;
};

describe('Tezkor yorliq PDF (smoke)', () => {
  afterEach(() => jest.restoreAllMocks());

  it.each(CITY_LABEL_FORMATS)(
    '⭐ format %s: bo‘sh emas, %%PDF, 1 sahifa, sarlavha = buyurtma raqami',
    async (format) => {
      const pdf = await renderTezkorLabelsPdf([ROW], format);
      expect(pdf.length).toBeGreaterThan(1_000);
      expect(pdf.subarray(0, 5).toString()).toBe('%PDF-');
      expect(pageCount(pdf)).toBe(1);
      expect(pdfTitle(pdf)).toBe('ET-1024');
      // QR rasm sifatida joylangan.
      expect(pdf.toString('latin1')).toContain('/Subtype /Image');
    },
  );

  it('⭐ buyurtma raqami, manzil, COD chiziladi; telefon yo‘q', async () => {
    const text = jest.spyOn(PDFDocument.prototype, 'text');
    await renderTezkorLabelsPdf([ROW], 'a6');
    // `pdfRuns` matnni shrift qamroviga ko'ra bo'laklaydi (Ғ — Noto).
    const drawn = text.mock.calls
      .map(([value]) => String(value))
      .join('')
      .replace(/\u00a0/g, ' ');
    expect(drawn).toContain('ET-1024');
    expect(drawn).toContain('Азиза Ғуломова');
    expect(drawn).toContain('Chilonzor 9-kvartal');
    expect(drawn).toContain('A-77');
    expect(drawn).toMatch(/1[\s\u00a0]?250[\s\u00a0]?000/);
    expect(drawn).not.toMatch(/\+?998/);
  });

  it('⭐ ommaviy: 3 yorliq — 3 sahifa, umumiy sarlavha', async () => {
    const rows = ['7', '8', '9'].map((id) => ({
      ...ROW,
      order_id: id,
      order_number: `ET-${id}`,
      cod_amount: 0,
    }));
    const pdf = await renderTezkorLabelsPdf(rows, '80');
    expect(pageCount(pdf)).toBe(3);
    expect(pdfTitle(pdf)).toBe('Elchi Tezkor yorliqlari');
  });

  it('sana Toshkent vaqtida (UTC+5)', () => {
    expect(tezkorLabelDate('2026-12-23T19:30:00.000Z')).toBe(
      '24.12.2026 00:30',
    );
  });
});
