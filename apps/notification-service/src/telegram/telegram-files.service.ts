import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { escapeTelegramHtml, maskPhonesForLog, rmqSend } from '@app/common';

const MB = 1024 * 1024;
/** Bitta xabardagi fayllar JAMI: Telegram so'rovi 50 MB gacha. */
export const MEDIA_MAX_BYTES = 49 * MB;
/** Telegram rasmni shundan katta bo'lsa rad etadi (butun albom bilan). */
const PHOTO_MAX_BYTES = 10 * MB;
/** Shundan katta xabarlar navbat bilan bittadan yuboriladi. */
const LARGE_MEDIA_BYTES = 4 * MB;
/** Birinchi bo'lak kichik: hajmni bilish uchun (siqilgan rasm shunga sig'adi). */
const FIRST_READ_BYTES = MB;
const READ_BYTES = 4 * MB;

export type MediaFile = { buffer: Buffer; mime: string; name: string };
/** Boshi o'qilgan, hajmi ma'lum fayl. */
type OpenedFile = MediaFile & { key: string; total: number; etag?: string };

const short = (error: unknown) =>
  maskPhonesForLog(String((error as Error)?.message ?? error)).slice(0, 200);

/** Telegram'ga yuboriladigan fayllarni file-service'dan o'qish. */
@Injectable()
export class TelegramFilesService {
  private readonly logger = new Logger(TelegramFilesService.name);
  /** Katta faylli xabarlar navbati (`withFiles`). */
  private largeMedia: Promise<unknown> = Promise.resolve();

  constructor(@Inject('FILE') private readonly fileClient: ClientProxy) {}

  /**
   * Fayllarni o'qib, `send` ga beradi. Isbot videosi 80 MB gacha, bitta
   * so'rovda 5 ta, so'rovlar esa bir vaqtda keladi: hammasini butunlay o'qish
   * xotirani tugatib, butun xizmatni o'chirardi (o'lchangan: bitta 80 MB fayl
   * +700 MB). Shuning uchun:
   *  - avval hajmi bilinadi, sig'maydigani umuman o'qilmaydi;
   *  - katta xabarlar bittadan: oldingisi ketmaguncha keyingisi o'qilmaydi.
   */
  async withFiles<T>(
    keys: string[],
    send: (files: MediaFile[]) => Promise<T>,
  ): Promise<T> {
    const opened: OpenedFile[] = [];
    let total = 0;
    for (const key of keys.slice(0, 10)) {
      const file = await this.openFile(key);
      if (!file) continue;
      const fits =
        total + file.total <= MEDIA_MAX_BYTES &&
        (!file.mime.startsWith('image/') || file.total <= PHOTO_MAX_BYTES);
      if (!fits) continue;
      total += file.total;
      opened.push(file);
    }
    const run = async () => {
      const files: MediaFile[] = [];
      for (const file of opened) {
        const buffer = await this.readRest(file);
        if (buffer) files.push({ buffer, mime: file.mime, name: file.name });
      }
      return send(files);
    };
    if (total <= LARGE_MEDIA_BYTES) return run();
    const turn = this.largeMedia.then(run);
    this.largeMedia = turn.catch(() => undefined);
    return turn;
  }

  private async openFile(key: string): Promise<OpenedFile | null> {
    try {
      const part = await this.readPart(key, 0, FIRST_READ_BYTES);
      if (!part.buffer.length) return null;
      return {
        key,
        buffer: part.buffer,
        mime: part.mime || 'application/octet-stream',
        name: telegramFileName(key),
        total: Math.max(part.total, part.buffer.length),
        etag: part.etag,
      };
    } catch (error) {
      this.logger.warn(`isbot fayli o'qilmadi: ${short(error)}`);
      return null;
    }
  }

  private async readRest(file: OpenedFile): Promise<Buffer | null> {
    if (file.buffer.length >= file.total) return file.buffer;
    try {
      const whole = Buffer.allocUnsafe(file.total);
      let offset = file.buffer.copy(whole);
      while (offset < file.total) {
        const { buffer } = await this.readPart(
          file.key,
          offset,
          READ_BYTES,
          file.etag,
        );
        if (!buffer.length) throw new Error("fayl oxirigacha o'qilmadi");
        offset += buffer.copy(whole, offset);
      }
      return whole;
    } catch (error) {
      this.logger.warn(`isbot fayli o'qilmadi: ${short(error)}`);
      return null;
    }
  }

  private async readPart(
    key: string,
    offset: number,
    length: number,
    etag?: string,
  ) {
    const res = await rmqSend<{
      data?: {
        body_base64?: string;
        mime_type?: string;
        total_size?: number;
        etag?: string;
      };
    }>(
      this.fileClient,
      { cmd: 'file.read' },
      { key, offset, length, etag },
      { timeoutMs: 20_000 },
    );
    return {
      buffer: Buffer.from(res?.data?.body_base64 ?? '', 'base64'),
      mime: res?.data?.mime_type ?? '',
      total: Number(res?.data?.total_size) || 0,
      etag: res?.data?.etag,
    };
  }
}

/**
 * file-service kaliti `<folder>-<vaqt>-<uuid>-<asl nom>` — Telegram'da asl
 * nom ko'rinadi (masalan `smena-77-hisobot.xlsx`).
 */
export function telegramFileName(key: string): string {
  const last = key.split('/').pop() ?? key;
  const original = last.replace(
    /^.*?-\d{10,}-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i,
    '',
  );
  return (original || last).slice(-60) || 'file';
}

/** Fayl izohi — oddiy matn (HTML escape), ≤200 belgi; berilmasa sukut. */
export function mediaCaption(value: unknown): string {
  const text = typeof value === 'string' ? value.trim().slice(0, 200) : '';
  return escapeTelegramHtml(text || '📎 Ilova');
}
