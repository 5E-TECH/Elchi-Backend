import PDFDocument from 'pdfkit';
import * as QRCode from 'qrcode';
import {
  pdfFontFace,
  pdfRuns,
  pdfSom,
  pdfText,
  registerReportFonts,
  type PdfWeight,
} from '@app/report-kit/pdf';
import type { CityLabelData, CityLabelFormat } from '@app/common';

/**
 * Elchi Tezkor yorlig'i (TZ M-15, BE-02 PR-C) — pdfkit + QR, Manrope/Noto
 * shriftlari (`@app/report-kit/pdf`, o'zbek kirill ham). Bitta buyurtma —
 * bitta sahifa; ommaviy — ko'p sahifa.
 *
 * Yorliqda: `ET-<id>`, QR (`ETL1:<token>`), do'kon raqami, oluvchi ismi,
 * olish → topshirish qisqa manzili (tuman), o'lcham, xizmat, COD, sana.
 * Oluvchi TELEFONI va kodlar YO'Q — paket ustida ochiq yotadi.
 */

const MM = 72 / 25.4;

interface LabelLayout {
  width: number;
  height: number;
  margin: number;
  qr: number;
  numberSize: number;
  textSize: number;
  smallSize: number;
}

/** Sahifa o'lchami, mm: A6 (105×148), termolenta 58 / 80 mm. */
const LAYOUTS: Record<CityLabelFormat, LabelLayout> = {
  a6: {
    width: 105,
    height: 148,
    margin: 6,
    qr: 38,
    numberSize: 22,
    textSize: 10,
    smallSize: 8,
  },
  '58': {
    width: 58,
    height: 100,
    margin: 3,
    qr: 30,
    numberSize: 16,
    textSize: 8,
    smallSize: 6.5,
  },
  '80': {
    width: 80,
    height: 120,
    margin: 4,
    qr: 36,
    numberSize: 19,
    textSize: 9,
    smallSize: 7,
  },
};

export interface TezkorLabelRow extends CityLabelData {
  /** Gateway logistics'dan oladi (yo'q — ko'rsatilmaydi). */
  dropoff_district_name?: string | null;
}

const SERVICE_UZ: Record<string, string> = {
  standard: 'Standart',
  express: 'Tezkor',
};

/** Toshkent vaqti (UTC+5, yozgi vaqt yo'q): «23.12.2026 12:00». */
export function tezkorLabelDate(iso: string): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return '';
  const local = new Date(time + 5 * 60 * 60 * 1000).toISOString();
  return `${local.slice(8, 10)}.${local.slice(5, 7)}.${local.slice(0, 4)} ${local.slice(11, 16)}`;
}

const clip = (value: unknown, max: number): string => {
  const text = pdfText(value);
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
};

function put(
  doc: PDFKit.PDFDocument,
  raw: string,
  x: number,
  y: number,
  width: number,
  size: number,
  weight: PdfWeight,
  maxLines = 1,
  align: 'left' | 'center' = 'left',
): number {
  const text = pdfText(raw);
  if (!text) return y;
  const runs = pdfRuns(text);
  const lineHeight = size * 1.22;
  const height = lineHeight * maxLines;
  if (runs.length <= 1) {
    doc
      .font(pdfFontFace(weight, runs[0]?.noto ?? false))
      .fontSize(size)
      .text(text, x, y, { width, height, ellipsis: true, align, lineGap: 0 });
  } else {
    runs.forEach((run, index) => {
      doc.font(pdfFontFace(weight, run.noto)).fontSize(size);
      const continued = index < runs.length - 1;
      if (index === 0) {
        doc.text(run.text, x, y, { width, height, continued, align });
      } else {
        doc.text(run.text, { continued });
      }
    });
  }
  const used = Math.min(
    height,
    doc
      .font(pdfFontFace(weight, false))
      .fontSize(size)
      .heightOfString(text, { width }),
  );
  return y + Math.max(lineHeight, used) + size * 0.25;
}

/** Yorliq(lar) PDF'i — Buffer. `rows` bo'sh bo'lmasligi kerak. */
export async function renderTezkorLabelsPdf(
  rows: readonly TezkorLabelRow[],
  format: CityLabelFormat,
): Promise<Buffer> {
  const layout = LAYOUTS[format];
  const doc = new PDFDocument({
    size: [layout.width * MM, layout.height * MM],
    margin: 0,
    autoFirstPage: false,
    lang: 'uz',
    info: {
      Title:
        rows.length === 1 ? rows[0].order_number : 'Elchi Tezkor yorliqlari',
      Author: 'Elchi Pochta',
      Creator: 'Elchi Pochta',
    },
  });
  registerReportFonts(doc);
  const chunks: Buffer[] = [];
  const done = new Promise<Buffer>((resolve, reject) => {
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  const qrImages = await Promise.all(
    rows.map((row) =>
      QRCode.toBuffer(row.qr_payload, {
        errorCorrectionLevel: 'M',
        margin: 0,
        width: 360,
      }),
    ),
  );

  const m = layout.margin * MM;
  const width = layout.width * MM - m * 2;
  const pageHeight = layout.height * MM;
  const { textSize: t, smallSize: s } = layout;

  rows.forEach((row, index) => {
    doc.addPage({ size: [layout.width * MM, pageHeight], margin: 0 });
    let y = m;
    y = put(doc, 'ELCHI TEZKOR', m, y, width, s, 'bold');
    y = put(doc, row.order_number, m, y, width, layout.numberSize, 'bold');

    const qr = layout.qr * MM;
    doc.image(qrImages[index], m + (width - qr) / 2, y, {
      width: qr,
      height: qr,
    });
    y += qr + s * 0.6;

    const service = SERVICE_UZ[row.service_level] ?? row.service_level;
    y = put(
      doc,
      `${row.size_class} · ${service} · ${tezkorLabelDate(row.created_at)}`,
      m,
      y,
      width,
      t,
      'semibold',
      1,
      'center',
    );
    if (row.market_order_ref) {
      y = put(
        doc,
        `Do‘kon №: ${clip(row.market_order_ref, 40)}`,
        m,
        y,
        width,
        s,
        'medium',
      );
    }
    y = put(doc, clip(row.recipient_name, 60), m, y, width, t, 'bold');
    const pickup = [row.pickup_name, row.pickup_address]
      .filter(Boolean)
      .join(', ');
    if (pickup) {
      y = put(doc, `Olish: ${clip(pickup, 90)}`, m, y, width, s, 'medium', 2);
    }
    const dropoff = [row.dropoff_district_name, row.dropoff_address]
      .filter(Boolean)
      .join(', ');
    y = put(doc, `Manzil: ${clip(dropoff, 120)}`, m, y, width, s, 'medium', 3);

    const cod =
      row.cod_amount > 0
        ? `To‘lov: ${pdfSom(row.cod_amount)} so‘m`
        : 'To‘lov: olinmaydi';
    const codSize = t + 2;
    const codY = Math.max(y, pageHeight - m - codSize * 1.3);
    put(doc, cod, m, codY, width, codSize, 'bold');
  });

  doc.end();
  return done;
}
