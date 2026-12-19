import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import {
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { ChildProcess, execFile } from 'child_process';
import { createReadStream, createWriteStream } from 'fs';
import { mkdtemp, readFile, rm, stat, writeFile } from 'fs/promises';
import { setPriority, tmpdir } from 'os';
import { join } from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import { Repository } from 'typeorm';
import {
  VideoTranscode,
  VideoTranscodeStatus,
} from './entities/video-transcode.entity';
import { createObjectStorage, putObjectInParts } from './object-storage';

const VIDEO_MIME = new Set(['video/mp4', 'video/quicktime', 'video/webm']);
export const isVideoMime = (mime: string): boolean => VIDEO_MIME.has(mime);

const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;
/** Servis siqish o'rtasida o'chsa — shuncha vaqtdan keyin qayta olinadi. */
const STALE_MINUTES = 20;
const MAX_ATTEMPTS = 3;
const POLL_MS = 60 * 1000;
/** Dalil yo'qolmasin: natija aslidan shuncha soniyadan ko'p qisqa bo'lmaydi. */
const MAX_LOST_SECONDS = 2;

const MB = 1024 * 1024;
/** Konteyner xotirasidan xizmatning o'ziga (Node, yuklashlar) qoladigani. */
const SERVICE_MEMORY = 220 * MB;
const MAX_FFMPEG_MEMORY = 800 * MB;

/**
 * ffmpeg ola oladigan xotira. Chegara o'ziniki bo'lishi SHART: 4K 60 kadr/s
 * HDR video 512 MB li konteynerni to'ldirganda yadro ffmpeg bilan birga
 * xizmatni ham o'chirgan (o'lchangan) — yuklashlar uzilardi. Endi yetmasa
 * ffmpeg'ning o'zi xato qaytaradi va video asl holida qoladi.
 */
export const ffmpegMemoryLimit = (containerLimit: string): number => {
  const limit = Number.parseInt(containerLimit, 10) || Infinity; // «max»
  return Math.min(limit - SERVICE_MEMORY, MAX_FFMPEG_MEMORY);
};

/**
 * 720p (uzun tomoni ≤ 1280), ≤ 30 kadr/s, H.264 + AAC, `faststart`. Kichik
 * video kattalashtirilmaydi, tomonlar juft songa yaxlitlanadi. Dekoder bitta
 * oqimda: har qo'shimcha oqim 4K da o'nlab MB kadr ushlab turadi. Enkoder 2 —
 * server'ning qolgan ishiga protsessor qoladi. `-max_error_rate 0` — xotira
 * o'rtada yetmay kadrlar tushib qolsa ham natija qabul qilinmaydi. `-maxrate` — diskdagi joy kafolatlangan: bir daqiqa ≤ ~16 MB.
 */
export const ffmpegArgs = (source: string, output: string): string[] => [
  '-nostdin',
  '-hide_banner',
  '-loglevel',
  'error',
  '-y',
  '-max_error_rate',
  '0',
  '-protocol_whitelist',
  'file',
  '-filter_threads',
  '1',
  '-threads',
  '1',
  '-i',
  source,
  '-vf',
  "scale='min(1280,iw)':'min(1280,ih)':force_original_aspect_ratio=decrease,scale=trunc(iw/2)*2:trunc(ih/2)*2",
  '-map',
  '0:v:0',
  '-map',
  '0:a:0?',
  '-c:v',
  'libx264',
  '-preset',
  'veryfast',
  '-crf',
  '28',
  '-maxrate',
  '2M',
  '-bufsize',
  '4M',
  '-fpsmax',
  '30',
  '-pix_fmt',
  'yuv420p',
  '-threads',
  '2',
  '-movflags',
  '+faststart',
  '-c:a',
  'aac',
  '-b:a',
  '64k',
  '-ac',
  '1',
  '-max_muxing_queue_size',
  '1024',
  output,
];

class UnusableVideoError extends Error {}
class FfmpegMissingError extends Error {}

/**
 * Videoni FONDA siqish: yuklash va sotuv kutmaydi. Bittadan, past ustuvorlik
 * bilan. Natija AYNAN shu kalitga yoziladi — buyurtmadagi havola o'zgarmaydi.
 * Har qanday xatoda asl fayl joyida qoladi.
 */
@Injectable()
export class VideoTranscodeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(VideoTranscodeService.name);
  private readonly s3: S3Client;
  private readonly bucket: string;
  private timer?: NodeJS.Timeout;
  private child?: ChildProcess;
  private running = false;
  private stopped = false;
  private ffmpegMissing = false;

  constructor(
    config: ConfigService,
    @InjectRepository(VideoTranscode)
    private readonly jobs: Repository<VideoTranscode>,
  ) {
    const storage = createObjectStorage(config);
    this.s3 = storage.s3;
    this.bucket = storage.bucket;
  }

  onModuleInit() {
    this.timer = setInterval(() => void this.run(), POLL_MS);
    this.timer.unref();
    void this.run();
  }

  onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    this.child?.kill('SIGKILL');
  }

  /** Throw qilmaydi: navbatga tushmasa video asl hajmida qoladi, xolos. */
  async enqueue(key: string): Promise<void> {
    try {
      await this.jobs
        .createQueryBuilder()
        .insert()
        .values({ key })
        .orIgnore()
        .execute();
      void this.run();
    } catch (error) {
      this.logger.warn(`Video navbatga qo'yilmadi (${key}): ${String(error)}`);
    }
  }

  /** Navbat bo'shaguncha bittadan. Parallel chaqiruv hech narsa qilmaydi. */
  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.stopped && !this.ffmpegMissing) {
        const job = await this.claim();
        if (!job) break;
        await this.process(job.key, job.attempts);
      }
    } catch (error) {
      // Baza/MinIO xatosi: qator `processing` da qoladi, keyin qayta olinadi.
      this.logger.warn(`Video siqish to'xtadi: ${String(error)}`);
    } finally {
      this.running = false;
    }
  }

  private async claim(): Promise<{ key: string; attempts: number } | null> {
    const table = this.jobs.metadata.tablePath
      .split('.')
      .map((part) => `"${part}"`)
      .join('.');
    const [rows] = await this.jobs.query<
      [Array<{ key: string; attempts: number }>, number]
    >(`
      UPDATE ${table}
         SET "status" = 'processing', "started_at" = now(),
             "attempts" = "attempts" + 1
       WHERE "key" = (
         SELECT "key" FROM ${table}
          WHERE "status" = 'pending'
             OR ("status" = 'processing'
                 AND "started_at" < now() - interval '${STALE_MINUTES} minutes')
          ORDER BY "created_at"
          LIMIT 1
          FOR UPDATE SKIP LOCKED)
      RETURNING "key", "attempts"
    `);
    return rows[0] ?? null;
  }

  private async process(key: string, attempts: number): Promise<void> {
    if (attempts > MAX_ATTEMPTS) {
      await this.finish(key, 'failed', { note: 'urinishlar tugadi' });
      return;
    }
    const dir = await mkdtemp(join(tmpdir(), 'elchi-video-'));
    try {
      await this.transcode(key, join(dir, 'source'), join(dir, 'result.mp4'));
    } catch (error) {
      if (this.stopped) return;
      if (error instanceof FfmpegMissingError) {
        this.ffmpegMissing = true;
        this.logger.error('ffmpeg topilmadi — videolar asl hajmida qoladi');
        await this.jobs.update({ key }, { status: 'pending', attempts: 0 });
        return;
      }
      if (!(error instanceof UnusableVideoError)) throw error;
      this.logger.warn(`Video siqilmadi (${key}): ${error.message}`);
      await this.finish(key, 'failed', { note: error.message });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  private async transcode(key: string, source: string, result: string) {
    const object = { Bucket: this.bucket, Key: key };
    const original = await this.s3
      .send(new GetObjectCommand(object))
      .catch((error: { name?: string }) => {
        if (error?.name === 'NoSuchKey') return null;
        throw error;
      });
    if (!original) {
      await this.finish(key, 'kept', { note: "fayl o'chirilgan" });
      return;
    }
    await pipeline(original.Body as Readable, createWriteStream(source));

    await this.exec('ffmpeg', ffmpegArgs(source, result));
    const [before, after] = [await stat(source), await stat(result)];
    const [sourceSeconds, resultSeconds] = [
      await this.duration(source),
      await this.duration(result),
    ];
    if (sourceSeconds - resultSeconds > MAX_LOST_SECONDS) {
      throw new UnusableVideoError(
        `natija qisqa: ${resultSeconds} s / ${sourceSeconds} s`,
      );
    }
    const sizes = { source_bytes: before.size, result_bytes: after.size };
    // mov/webm hamma telefonda ochilmaydi — mp4 nusxasi kattaroq bo'lsa ham.
    if (original.ContentType === 'video/mp4' && after.size >= before.size) {
      await this.finish(key, 'kept', { ...sizes, note: 'kichik chiqmadi' });
      return;
    }
    const current = await this.s3
      .send(new HeadObjectCommand(object))
      .catch(() => null);
    if (current?.ETag !== original.ETag) {
      await this.finish(key, 'kept', {
        ...sizes,
        note: "fayl o'chirilgan yoki almashgan",
      });
      return;
    }
    await putObjectInParts(
      this.s3,
      { ...object, ContentType: 'video/mp4' },
      createReadStream(result),
    );
    await this.finish(key, 'done', sizes);
    this.logger.log(`Video siqildi: ${before.size} → ${after.size} bayt`);
  }

  /** Soniya; noma'lum (ba'zi webm) — 0, ya'ni tekshiruv o'tkazib yuboriladi. */
  private async duration(path: string): Promise<number> {
    const text = await this.exec('ffprobe', [
      '-v',
      'error',
      '-protocol_whitelist',
      'file',
      '-show_entries',
      'format=duration',
      '-of',
      'csv=p=0',
      path,
    ]);
    return Number.parseFloat(text) || 0;
  }

  private async memoryLimit(): Promise<number> {
    return ffmpegMemoryLimit(
      await readFile('/sys/fs/cgroup/memory.max', 'utf8').catch(() => 'max'),
    );
  }

  private async exec(command: string, args: string[]): Promise<string> {
    const limitKb = Math.floor((await this.memoryLimit()) / 1024);
    return new Promise((resolve, reject) => {
      const child = execFile(
        'sh',
        // macOS'da (dev) bu chegara yo'q — siqish chegarasiz ketaveradi.
        [
          '-c',
          `ulimit -d ${limitKb} 2>/dev/null; exec "$@"`,
          'sh',
          command,
          ...args,
        ],
        { timeout: FFMPEG_TIMEOUT_MS, killSignal: 'SIGKILL' },
        (error, stdout, stderr) => {
          this.child = undefined;
          if (!error) return resolve(stdout);
          // 127 ni kutubxona xotiraga sig'maganda ham beradi — matn farqlaydi.
          if (error.code === 127 && stderr.includes('not found')) {
            return reject(new FfmpegMissingError(command));
          }
          reject(
            new UnusableVideoError(
              error.killed
                ? `${command}: vaqt tugadi`
                : `${command}: ${stderr.trim().slice(0, 400) || error.signal || error.message}`,
            ),
          );
        },
      );
      this.child = child;
      if (!child.pid) return;
      try {
        setPriority(child.pid, 19);
      } catch {
        // Jarayon allaqachon tugagan.
      }
      // Ikkinchi himoya: xotira baribir yetmasa yadro avval shuni tanlaydi.
      writeFile(`/proc/${child.pid}/oom_score_adj`, '1000').catch(
        () => undefined, // Linux emas yoki jarayon tugagan
      );
    });
  }

  private async finish(
    key: string,
    status: VideoTranscodeStatus,
    extra: Partial<VideoTranscode>,
  ): Promise<void> {
    await this.jobs.update(
      { key },
      {
        ...extra,
        status,
        note: extra.note?.slice(0, 500) ?? null,
        finished_at: new Date(),
      },
    );
  }
}
