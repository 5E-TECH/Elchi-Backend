import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { AI_IMAGE_TMP_PREFIX } from '@app/common/ai/ai-image-store';
import { ConfigService } from '@nestjs/config';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { randomUUID } from 'crypto';
import { LessThan, Repository } from 'typeorm';
import { matchesDeclaredType } from '@app/common';
import { FileUpload } from './entities/file-upload.entity';
import { FileOwnershipService, FileOwnerInput } from './file-ownership.service';
import { createObjectStorage, putObjectInParts } from './object-storage';
import { VideoTranscodeService, isVideoMime } from './video-transcode.service';

const MB = 1024 * 1024;
/**
 * Bitta bo'lak. Kichik — sekin aloqada uzilsa faqat shuncha qayta yuboriladi
 * (100 kbit/s da ham ~80 s); juda kichik bo'lsa so'rovlar soni vaqtni yeydi.
 */
export const UPLOAD_CHUNK_BYTES = MB;
export const CHUNKED_MAX_VIDEO_BYTES = 80 * MB;
export const CHUNKED_MAX_IMAGE_BYTES = 10 * MB;
const IMAGE_MIME = new Set(['image/png', 'image/jpeg', 'image/webp']);

/** Tugallanmagan seans shuncha vaqtdan keyin o'chiriladi. */
const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_EVERY_MS = 60 * 60 * 1000;

const fail = (statusCode: number, message: string): never => {
  throw new RpcException({ statusCode, message });
};

const ok = <T>(data: T, statusCode = 200, message = 'success') => ({
  statusCode,
  message,
  data,
});

type Requester = { owner?: FileOwnerInput | null };

/**
 * Katta faylni bo'laklab qabul qilish.
 *
 * NEGA. Bitta 80 MB so'rov sekin internetda uzilsa boshidan ketadi, butunlay
 * xotirada turadi va RabbitMQ xabar chegarasiga (128 MB, base64 bilan ~107)
 * yaqinlashadi. Bo'lak esa 1 MB: uzilsa faqat o'zi qayta yuboriladi.
 */
@Injectable()
export class ChunkedUploadService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ChunkedUploadService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private timer?: NodeJS.Timeout;
  /** Javobi yo'lda yo'qolgan «yig'» so'rovi takrorlansa — bitta ish. */
  private readonly assembling = new Map<
    string,
    ReturnType<ChunkedUploadService['assemble']>
  >();

  constructor(
    config: ConfigService,
    @InjectRepository(FileUpload)
    private readonly uploads: Repository<FileUpload>,
    private readonly ownership: FileOwnershipService,
    private readonly transcodes: VideoTranscodeService,
  ) {
    const storage = createObjectStorage(config);
    this.s3 = storage.s3;
    this.bucket = storage.bucket;
  }

  onModuleInit() {
    this.timer = setInterval(() => void this.cleanup(), CLEANUP_EVERY_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    clearInterval(this.timer);
  }

  async start(
    data: Requester & {
      file_name?: string;
      mime_type?: string;
      size?: number;
      folder?: string;
    },
  ) {
    const ownerId = this.ownerOf(data);
    const mimeType = String(data?.mime_type ?? '')
      .trim()
      .toLowerCase()
      .replace(/^image\/jpg$/, 'image/jpeg');
    const size = Number(data?.size);
    const isVideo = isVideoMime(mimeType);
    if (!isVideo && !IMAGE_MIME.has(mimeType)) {
      fail(400, 'Faqat rasm (jpg, png, webp) yoki video (mp4, mov, webm)');
    }
    if (!Number.isInteger(size) || size < 4) {
      fail(400, "Fayl bo'sh yoki hajmi noto'g'ri");
    }
    const limit = isVideo ? CHUNKED_MAX_VIDEO_BYTES : CHUNKED_MAX_IMAGE_BYTES;
    if (size > limit) {
      fail(413, `Fayl hajmi ${limit / MB} MB dan oshmasin`);
    }
    const folder = String(data?.folder ?? '').replace(/[^a-z0-9_-]/g, '');
    if (!folder) fail(400, 'folder majburiy');

    const id = randomUUID();
    const name = String(data?.file_name ?? '')
      .trim()
      .replace(/[^\w.-]/g, '_')
      .replace(/_+/g, '_')
      .slice(-200);
    await this.uploads.insert({
      id,
      key: `${folder}-${Date.now()}-${id}-${name || 'file'}`,
      folder: folder.slice(0, 64),
      owner_id: ownerId.slice(0, 64),
      owner_role: data.owner?.role?.slice(0, 32) ?? null,
      owner_branch_id:
        data.owner?.branch_id == null
          ? null
          : String(data.owner.branch_id).slice(0, 32),
      mime_type: mimeType,
      size_bytes: size,
      chunk_bytes: UPLOAD_CHUNK_BYTES,
    });
    return ok(
      {
        upload_id: id,
        chunk_size: UPLOAD_CHUNK_BYTES,
        total_chunks: Math.ceil(size / UPLOAD_CHUNK_BYTES),
      },
      201,
    );
  }

  /** Takror yuborilgan bo'lak o'zining ustiga yoziladi — xatosiz. */
  async putChunk(
    data: Requester & {
      upload_id?: string;
      index?: number;
      body_base64?: string;
    },
  ) {
    const row = await this.find(data);
    const index = Number(data?.index);
    if (row.completed_at) return ok({ index });
    const total = Math.ceil(row.size_bytes / row.chunk_bytes);
    if (!Number.isInteger(index) || index < 0 || index >= total) {
      fail(400, "Bo'lak tartib raqami noto'g'ri");
    }
    const body = Buffer.from(String(data?.body_base64 ?? ''), 'base64');
    if (body.length !== this.chunkSize(row, index)) {
      fail(400, "Bo'lak hajmi mos kelmadi — qayta yuboring");
    }
    // Turni mijoz yozadi — faylning haqiqiy boshi bilan solishtiriladi.
    if (index === 0 && !matchesDeclaredType(body, row.mime_type)) {
      fail(400, "Fayl mazmuni e'lon qilingan turga mos kelmadi");
    }
    await this.s3.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: this.chunkKey(row.id, index),
        Body: body,
        ContentType: 'application/octet-stream',
      }),
    );
    return ok({ index });
  }

  /** Uzilishdan keyin: qaysi bo'laklar yetib kelgan. */
  async status(data: Requester & { upload_id?: string }) {
    const row = await this.find(data);
    return ok({
      upload_id: row.id,
      chunk_size: row.chunk_bytes,
      total_chunks: Math.ceil(row.size_bytes / row.chunk_bytes),
      received: row.completed_at ? [] : await this.receivedChunks(row),
      key: row.completed_at ? row.key : null,
    });
  }

  async complete(data: Requester & { upload_id?: string }) {
    const row = await this.find(data);
    let job = this.assembling.get(row.id);
    if (!job) {
      job = this.assemble(row).finally(() => this.assembling.delete(row.id));
      this.assembling.set(row.id, job);
    }
    return job;
  }

  private async assemble(row: FileUpload) {
    const result = ok(
      { key: row.key, mime_type: row.mime_type, size: row.size_bytes },
      201,
      'File uploaded',
    );
    if (row.completed_at) return result;

    const total = Math.ceil(row.size_bytes / row.chunk_bytes);
    const received = await this.receivedChunks(row);
    if (received.length !== total) {
      fail(
        409,
        `Fayl to'liq yetib kelmadi (${received.length}/${total}) — qolganini yuboring`,
      );
    }
    await putObjectInParts(
      this.s3,
      { Bucket: this.bucket, Key: row.key, ContentType: row.mime_type },
      this.readChunks(row.id, total),
    );
    await this.uploads.update({ id: row.id }, { completed_at: new Date() });
    await this.ownership.record({
      key: row.key,
      folder: row.folder,
      owner: {
        id: row.owner_id,
        role: row.owner_role,
        branch_id: row.owner_branch_id,
      },
      mimeType: row.mime_type,
      size: row.size_bytes,
    });
    await this.deleteChunks(row.id).catch((error) =>
      this.logger.warn(`Bo'laklar o'chirilmadi (${row.id}): ${String(error)}`),
    );
    if (isVideoMime(row.mime_type)) await this.transcodes.enqueue(row.key);
    return result;
  }

  private async *readChunks(id: string, total: number) {
    for (let index = 0; index < total; index += 1) {
      const { Body } = await this.s3.send(
        new GetObjectCommand({
          Bucket: this.bucket,
          Key: this.chunkKey(id, index),
        }),
      );
      yield Buffer.from(await Body!.transformToByteArray());
    }
  }

  private chunkSize(row: FileUpload, index: number): number {
    return Math.min(row.chunk_bytes, row.size_bytes - index * row.chunk_bytes);
  }

  /**
   * AYNAN `ai-tmp/` ichida: zaxira (`backup-minio-offsite.sh`) faqat shu
   * papkani chetlab o'tadi. Boshqa joyda bo'laklar R2 ga ko'chib, o'chgach
   * `--max-delete 50` dan oshardi — zaxira har soatda rad etilardi. Papkaning
   * umri 1 soat (ai-service tozalaydi): o'chgan bo'lakni ilova qayta yuboradi.
   */
  private chunkPrefix(id: string): string {
    return `${AI_IMAGE_TMP_PREFIX}upload-${id}/`;
  }

  private chunkKey(id: string, index: number): string {
    return this.chunkPrefix(id) + String(index).padStart(5, '0');
  }

  /** Yetib kelgan bo'laklar; chala/ortiqcha hajmdagisi hisobga olinmaydi. */
  private async receivedChunks(row: FileUpload): Promise<number[]> {
    const { Contents = [] } = await this.listChunks(row.id);
    return Contents.map((item) => ({
      index: Number(item.Key!.slice(this.chunkPrefix(row.id).length)),
      size: item.Size,
    }))
      .filter(({ index, size }) => size === this.chunkSize(row, index))
      .map(({ index }) => index);
  }

  /** Ko'pi bilan 80 ta — bitta sahifadan (1000) oshmaydi. */
  private listChunks(id: string) {
    return this.s3.send(
      new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: this.chunkPrefix(id),
      }),
    );
  }

  private async deleteChunks(id: string): Promise<void> {
    const { Contents = [] } = await this.listChunks(id);
    for (const { Key } of Contents) {
      await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key }));
    }
  }

  /** Tashlab ketilgan yuklashlar va yig'ilganlarining eski qatorlari. */
  async cleanup(now = Date.now()): Promise<void> {
    try {
      const stale = await this.uploads.find({
        where: { created_at: LessThan(new Date(now - SESSION_TTL_MS)) },
        order: { created_at: 'ASC' },
        take: 200,
      });
      for (const { id } of stale) {
        await this.deleteChunks(id);
        await this.uploads.delete({ id });
      }
    } catch (error) {
      this.logger.warn(`Eski yuklashlar tozalanmadi: ${String(error)}`);
    }
  }

  private ownerOf(data: Requester): string {
    const id = String(data?.owner?.id ?? '').trim();
    return id || fail(403, 'Yuklovchi aniqlanmadi');
  }

  /** Begona yoki eskirgan seans — farqsiz 404. */
  private async find(
    data: Requester & { upload_id?: string },
  ): Promise<FileUpload> {
    const owner_id = this.ownerOf(data);
    const id = String(data?.upload_id ?? '');
    const row = /^[0-9a-f-]{36}$/i.test(id)
      ? await this.uploads.findOneBy({ id, owner_id })
      : null;
    return row ?? fail(404, 'Yuklash topilmadi — faylni qaytadan yuboring');
  }
}
