import { BadRequestException } from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import type { Response } from 'express';
import { firstValueFrom, timeout } from 'rxjs';
import { pipeline } from 'stream/promises';

/** file-service `file.read` (base64 baytlar) — sukut 60 s. */
export const PRIVATE_FILE_READ_TIMEOUT_MS = 60_000;

/** Katta fayl (80 MB gacha video) shuncha baytdan o'qilib, darhol uzatiladi. */
const READ_CHUNK_BYTES = 4 * 1024 * 1024;

type ReadChunk = {
  body_base64?: string;
  mime_type?: string;
  total_size?: number;
  etag?: string;
};

/**
 * Maxfiy fayl baytlari (`file.read`) — umumiy kesh va bajarilishsiz.
 * `download` — rasm bo'lmagan fayl (hisobot PDF/XLSX) yangi oynada
 * sandbox ichida emas, yuklab olish sifatida ochiladi.
 *
 * Ruxsat CHAQIRUVCHIDA tekshiriladi: `GET files/:key/content`
 * (`assertCanAccessPrivateKey`), `GET files/signed/:token` (havola tokeni) va
 * (GykuOz8f) `GET orders/extra-costs/:id/proofs/:index` (so'rov ro'yxati bilan
 * AYNI ko'rish qoidasi, order-service). Sarlavhalar uchalasida bir xil.
 */
export async function sendPrivateFileBytes(
  fileClient: Pick<ClientProxy, 'send'>,
  key: string,
  res: Response,
  options: { download?: boolean; timeoutMs?: number } = {},
) {
  const read = async (offset: number, etag?: string) => {
    const response = await firstValueFrom(
      fileClient
        .send<{ data?: ReadChunk }>(
          { cmd: 'file.read' },
          { key, offset, length: READ_CHUNK_BYTES, etag },
        )
        .pipe(timeout(options.timeoutMs ?? PRIVATE_FILE_READ_TIMEOUT_MS)),
    );
    return response?.data;
  };

  const first = await read(0);
  const bodyBase64 = first?.body_base64;
  if (!bodyBase64 || typeof bodyBase64 !== 'string') {
    throw new BadRequestException("Faylni o'qib bo'lmadi");
  }

  const buffer = Buffer.from(bodyBase64, 'base64');
  const mimeType = first?.mime_type ?? 'application/octet-stream';
  const total = Math.max(first?.total_size ?? 0, buffer.length);
  res.setHeader('Content-Type', mimeType);
  res.setHeader('Content-Length', String(total));
  // Maxfiy dalil — umumiy (CDN/proksi) keshga tushmasin.
  res.setHeader('Cache-Control', 'private, max-age=300');
  // Yuklangan fayl hech qachon sahifa sifatida bajarilmasin.
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  if (options.download) {
    const fileName = String(key).replace(/[^\w.-]/g, '_');
    res.setHeader(
      'Content-Disposition',
      mimeType.startsWith('image/')
        ? 'inline'
        : `attachment; filename="${fileName}"`,
    );
    res.setHeader('Referrer-Policy', 'no-referrer');
  }
  if (total === buffer.length) return res.send(buffer);

  await pipeline(async function* () {
    yield buffer;
    let offset = buffer.length;
    while (offset < total) {
      const part = await read(offset, first?.etag);
      const bytes = Buffer.from(part?.body_base64 ?? '', 'base64');
      if (!bytes.length) throw new Error("Fayl oxirigacha o'qilmadi");
      offset += bytes.length;
      yield bytes;
    }
  }, res).catch(() => {
    // Sarlavhalar ketgan — JSON xato yozib bo'lmaydi. `pipeline` ulanishni
    // uzgan: brauzer chala faylni butun deb qabul qilmaydi, qayta so'raydi.
  });
}
