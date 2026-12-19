import { execFileSync, spawnSync } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
} from '@aws-sdk/client-s3';
import { ConfigService } from '@nestjs/config';
import { DataSource } from 'typeorm';
import { FileOwnershipRegistry1716000000193 } from '../../../migrations/1716000000193-FileOwnershipRegistry';
import { ChunkedUploadsAndVideoTranscodes1716000000299 } from '../../../migrations/1716000000299-ChunkedUploadsAndVideoTranscodes';
import {
  ChunkedUploadService,
  UPLOAD_CHUNK_BYTES,
} from './chunked-upload.service';
import { FileObject } from './entities/file-object.entity';
import { FileUpload } from './entities/file-upload.entity';
import { VideoTranscode } from './entities/video-transcode.entity';
import { FileOwnershipService } from './file-ownership.service';
import { FileServiceService } from './file-service.service';
import { createObjectStorage } from './object-storage';
import {
  ffmpegMemoryLimit,
  VideoTranscodeService,
} from './video-transcode.service';

/**
 * HAQIQIY Postgres + MinIO (+ ffmpeg) — mock bu yerda hech narsani
 * isbotlamaydi: S3 bo'lak qoidalari, navbat SQL'i va ffmpeg natijasi.
 *
 *   FILE_PG_TEST_URI=postgres://…/elchi_file_test \
 *   FILE_MINIO_TEST_PORT=9000 npx jest apps/file-service/src/media.pg.spec.ts
 *
 * Faqat `/elchi_file_test` bazasi: `file_schema` jadvallari oxirida o'chadi.
 */
const PG_URI = process.env.FILE_PG_TEST_URI;
const MINIO_PORT = process.env.FILE_MINIO_TEST_PORT;
const enabled = Boolean(PG_URI?.endsWith('/elchi_file_test') && MINIO_PORT);
const describeMedia = enabled ? describe : describe.skip;
const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;
const itFfmpeg = hasFfmpeg ? it : it.skip;

const MB = 1024 * 1024;
const owner = { id: '721', role: 'courier', branch_id: '14' };
const sha = (data: Uint8Array) =>
  createHash('sha256').update(data).digest('hex');

describeMedia('Katta fayl: bo‘laklab yuklash va video siqish', () => {
  const config = new ConfigService({
    MINIO_ENDPOINT: '127.0.0.1',
    MINIO_PORT,
    MINIO_ACCESS_KEY: 'minioadmin',
    MINIO_SECRET_KEY: 'minioadmin',
    MINIO_BUCKET: 'elchi-file-test',
  });
  const { s3, bucket } = createObjectStorage(config);
  let ds: DataSource;
  let files: FileServiceService;
  let uploads: ChunkedUploadService;
  let transcodes: VideoTranscodeService;
  let dir: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'elchi-media-spec-'));
    ds = await new DataSource({
      type: 'postgres',
      url: PG_URI,
      schema: 'file_schema',
      entities: [FileObject, FileUpload, VideoTranscode],
    }).initialize();
    const runner = ds.createQueryRunner();
    await new FileOwnershipRegistry1716000000193().up(runner);
    const migration = new ChunkedUploadsAndVideoTranscodes1716000000299();
    await migration.up(runner);
    await migration.up(runner); // qayta yurgizish xatosiz
    await runner.release();
    const ownership = new FileOwnershipService(ds.getRepository(FileObject));
    transcodes = new VideoTranscodeService(
      config,
      ds.getRepository(VideoTranscode),
    );
    files = new FileServiceService(config, ownership, transcodes);
    await files.onModuleInit(); // bucket
    uploads = new ChunkedUploadService(
      config,
      ds.getRepository(FileUpload),
      ownership,
      transcodes,
    );
  }, 60_000);

  afterAll(async () => {
    transcodes.onModuleDestroy();
    const runner = ds.createQueryRunner();
    await new ChunkedUploadsAndVideoTranscodes1716000000299().down(runner);
    await new FileOwnershipRegistry1716000000193().down(runner);
    await runner.release();
    await ds.destroy();
    rmSync(dir, { recursive: true, force: true });
  });

  // Navbat faqat o'z testida yuradi — qolganlari ffmpeg'ga bog'liq emas.
  beforeEach(() => {
    jest.spyOn(transcodes, 'run').mockResolvedValue(undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const video = (size: number) => {
    const data = randomBytes(size);
    data.write('ftyp', 4, 'latin1');
    return data;
  };
  const begin = async (data: Buffer, mime = 'video/mp4', name = 'v.mp4') =>
    (
      await uploads.start({
        owner,
        file_name: name,
        mime_type: mime,
        size: data.length,
        folder: 'proof',
      })
    ).data;
  const send = (id: string, data: Buffer, index: number) =>
    uploads.putChunk({
      owner,
      upload_id: id,
      index,
      body_base64: data
        .subarray(index * UPLOAD_CHUNK_BYTES, (index + 1) * UPLOAD_CHUNK_BYTES)
        .toString('base64'),
    });
  const uploadAll = async (data: Buffer, mime?: string, name?: string) => {
    const { upload_id, total_chunks } = await begin(data, mime, name);
    for (let i = 0; i < total_chunks; i += 1) await send(upload_id, data, i);
    return (await uploads.complete({ owner, upload_id })).data.key;
  };
  const stored = async (Key: string) => {
    const object = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    return {
      type: object.ContentType,
      body: Buffer.from(await object.Body!.transformToByteArray()),
    };
  };
  const chunksLeft = async (id: string) =>
    (
      await s3.send(
        new ListObjectsV2Command({
          Bucket: bucket,
          // Zaxira skripti chetlab o'tadigan papka (MO_EXCLUDE).
          Prefix: `ai-tmp/upload-${id}/`,
        }),
      )
    ).KeyCount;
  const rejects = (work: Promise<unknown>, statusCode: number) =>
    expect(work).rejects.toMatchObject({ error: { statusCode } });

  it('⭐ uzilib davom etgan 11 MB video baytma-bayt butun yig‘iladi', async () => {
    const data = video(10 * MB + 123);
    const { upload_id, total_chunks } = await begin(data);
    expect(total_chunks).toBe(11);

    for (const index of [0, 2, 10, 1]) await send(upload_id, data, index);
    expect(await chunksLeft(upload_id)).toBe(4);
    await send(upload_id, data, 2); // javobi yo'qolgan bo'lak takrorlandi
    const status = await uploads.status({ owner, upload_id });
    expect(status.data.received).toEqual([0, 1, 2, 10]);
    await rejects(uploads.complete({ owner, upload_id }), 409);

    for (let i = 3; i < 10; i += 1) await send(upload_id, data, i);
    // Ikki marta bosilgan «yig'» — bitta fayl.
    const [first, second] = await Promise.all([
      uploads.complete({ owner, upload_id }),
      uploads.complete({ owner, upload_id }),
    ]);
    const { key } = first.data;
    expect(second.data.key).toBe(key);
    expect(key).toMatch(/^proof-\d+-[0-9a-f-]{36}-v\.mp4$/);

    const file = await stored(key);
    expect(file.type).toBe('video/mp4');
    expect(sha(file.body)).toBe(sha(data));
    expect(await chunksLeft(upload_id)).toBe(0);
    expect(await ds.getRepository(FileObject).findOneBy({ key })).toMatchObject(
      { owner_id: '721', owner_branch_id: '14' },
    );
    expect(
      await ds.getRepository(VideoTranscode).findOneBy({ key }),
    ).toMatchObject({ status: 'pending' });

    // Javobi yo'qolgan bo'lsa ham shu kalit.
    expect((await uploads.complete({ owner, upload_id })).data.key).toBe(key);
  }, 60_000);

  it('noto‘g‘ri bo‘lak, tur, hajm va begona foydalanuvchi rad etiladi', async () => {
    const data = video(3 * MB);
    const { upload_id } = await begin(data);
    await rejects(send(upload_id, data.subarray(0, MB / 2), 0), 400);
    await rejects(send(upload_id, randomBytes(3 * MB), 0), 400);
    await rejects(send(upload_id, data, 3), 400);
    await rejects(
      uploads.status({ owner: { ...owner, id: '722' }, upload_id }),
      404,
    );
    await rejects(uploads.status({ owner, upload_id: '../x' }), 404);

    const start = (mime_type: string, size: number) =>
      uploads.start({
        owner,
        file_name: 'f',
        mime_type,
        size,
        folder: 'proof',
      });
    await rejects(start('video/mp4', 80 * MB + 1), 413);
    await rejects(start('image/jpeg', 10 * MB + 1), 413);
    await rejects(start('application/pdf', MB), 400);
    await expect(start('video/mp4', 80 * MB)).resolves.toBeDefined();
  });

  it('24 soatdan eski yuklash izsiz o‘chadi', async () => {
    const data = video(3 * MB);
    const stale = await begin(data);
    await send(stale.upload_id, data, 0);
    await uploads.cleanup();
    expect(await chunksLeft(stale.upload_id)).toBe(1);
    await uploads.cleanup(Date.now() + 25 * 60 * 60 * 1000);
    expect(await chunksLeft(stale.upload_id)).toBe(0);
    await rejects(uploads.status({ owner, upload_id: stale.upload_id }), 404);
  });

  it('bo‘laklab o‘qish; fayl almashsa 409', async () => {
    const data = video(9 * MB);
    const key = await uploadAll(data);
    const first = await files.read({ key, length: 4 * MB });
    expect(first.data).toMatchObject({ total_size: 9 * MB });
    const { etag } = first.data as { etag?: string };
    const last = await files.read({
      key,
      offset: 8 * MB,
      length: 4 * MB,
      etag,
    });
    expect(Buffer.from(last.data.body_base64, 'base64')).toEqual(
      data.subarray(8 * MB),
    );
    await s3.send(
      new PutObjectCommand({ Bucket: bucket, Key: key, Body: video(6 * MB) }),
    );
    await rejects(files.read({ key, offset: 4 * MB, length: MB, etag }), 409);
  });

  describe('siqish', () => {
    const ffmpeg = (...args: string[]) =>
      execFileSync('ffmpeg', ['-v', 'error', '-y', ...args]);
    const make = (name: string, size: string, ...extra: string[]) => {
      const path = join(dir, name);
      ffmpeg(
        '-f',
        'lavfi',
        '-i',
        `testsrc2=size=${size}:rate=25:duration=4`,
        '-f',
        'lavfi',
        '-i',
        'sine=duration=4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-crf',
        '12',
        '-pix_fmt',
        'yuv420p',
        ...extra,
        path,
      );
      return readFileSync(path);
    };
    const probe = (data: Buffer) => {
      const path = join(dir, 'probe.mp4');
      writeFileSync(path, data);
      return execFileSync('ffprobe', [
        '-v',
        'error',
        '-show_entries',
        'stream=codec_name,width,height:format=duration',
        '-of',
        'json',
        path,
      ]).toString();
    };
    const transcode = async (key: string) => {
      jest.restoreAllMocks();
      await transcodes.run();
      return ds.getRepository(VideoTranscode).findOneByOrFail({ key });
    };
    beforeEach(() => ds.getRepository(VideoTranscode).clear());

    itFfmpeg(
      '⭐ 1080p mp4 → 720p, kalit o‘sha, davomiyligi o‘sha',
      async () => {
        const source = make('big.mp4', '1920x1080');
        const key = await uploadAll(source);
        const job = await transcode(key);
        expect(job).toMatchObject({
          status: 'done',
          source_bytes: source.length,
        });
        const file = await stored(key);
        expect(file.body.length).toBe(job.result_bytes);
        expect(file.body.length).toBeLessThan(source.length);
        const info = JSON.parse(probe(file.body));
        expect(info.streams[0]).toMatchObject({
          codec_name: 'h264',
          width: 1280,
          height: 720,
        });
        expect(info.streams[1].codec_name).toBe('aac');
        expect(Number(info.format.duration)).toBeCloseTo(4, 0);
      },
      120_000,
    );

    itFfmpeg(
      'tik .mov → mp4 turi, 720×1280',
      async () => {
        const key = await uploadAll(
          make('tall.mov', '1080x1920'),
          'video/quicktime',
          'tall.mov',
        );
        expect((await transcode(key)).status).toBe('done');
        const file = await stored(key);
        expect(file.type).toBe('video/mp4');
        expect(JSON.parse(probe(file.body)).streams[0]).toMatchObject({
          width: 720,
          height: 1280,
        });
      },
      120_000,
    );

    itFfmpeg(
      'kichik chiqmasa — asl fayl qoladi',
      async () => {
        const small = make('small.mp4', '320x240', '-crf', '40');
        const key = await uploadAll(small);
        expect((await transcode(key)).status).toBe('kept');
        expect(sha((await stored(key)).body)).toBe(sha(small));
      },
      120_000,
    );

    itFfmpeg(
      'buzuq video — asl fayl qoladi',
      async () => {
        const broken = video(3 * MB);
        const key = await uploadAll(broken);
        expect(await transcode(key)).toMatchObject({
          status: 'failed',
          attempts: 1,
        });
        expect(sha((await stored(key)).body)).toBe(sha(broken));
      },
      120_000,
    );

    itFfmpeg(
      'o‘rtasidan kesilgan video qisqartirib almashtirilmaydi',
      async () => {
        const whole = make('whole.mp4', '1280x720', '-movflags', '+faststart');
        const cut = whole.subarray(0, Math.floor(whole.length * 0.4));
        const key = await uploadAll(cut);
        expect((await transcode(key)).status).toBe('failed');
        expect(sha((await stored(key)).body)).toBe(sha(cut));
      },
      120_000,
    );

    itFfmpeg(
      'xotira yetmasa ffmpeg o‘zi to‘xtaydi — asl fayl qoladi',
      async () => {
        expect(ffmpegMemoryLimit(`${512 * MB}\n`)).toBe(292 * MB);
        expect(ffmpegMemoryLimit('max\n')).toBe(800 * MB);
        const source = make('memory.mp4', '1920x1080');
        const key = await uploadAll(source);
        jest.restoreAllMocks();
        jest
          .spyOn(
            transcodes as unknown as { memoryLimit(): Promise<number> },
            'memoryLimit',
          )
          .mockResolvedValue(24 * MB);
        await transcodes.run();
        expect(
          await ds.getRepository(VideoTranscode).findOneByOrFail({ key }),
        ).toMatchObject({ status: 'failed', attempts: 1 });
        expect(sha((await stored(key)).body)).toBe(sha(source));
      },
      120_000,
    );

    it('o‘chirilgan fayl qayta paydo bo‘lmaydi; qotgan ish qayta olinadi', async () => {
      const key = await uploadAll(video(3 * MB));
      await ds
        .getRepository(VideoTranscode)
        .update(
          { key },
          { status: 'processing', started_at: new Date(), attempts: 1 },
        );
      await files.remove({ key });
      // Hali ishlayotgan bo'lishi mumkin — tegilmaydi.
      expect((await transcode(key)).status).toBe('processing');
      await ds
        .getRepository(VideoTranscode)
        .update({ key }, { started_at: new Date(Date.now() - 21 * 60_000) });
      expect(await transcode(key)).toMatchObject({
        status: 'kept',
        attempts: 2,
      });
      await expect(
        s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key })),
      ).rejects.toThrow();
    });

    it('ffmpeg yo‘q bo‘lsa navbat saqlanadi, asl fayl qoladi', async () => {
      const data = video(3 * MB);
      const key = await uploadAll(data);
      jest.restoreAllMocks();
      const service = transcodes as unknown as {
        exec(command: string, args: string[]): Promise<string>;
      };
      const exec = service.exec.bind(transcodes);
      jest
        .spyOn(service, 'exec')
        .mockImplementation((command, args) => exec(`${command}-yoq`, args));
      await transcodes.run();
      expect(
        await ds.getRepository(VideoTranscode).findOneByOrFail({ key }),
      ).toMatchObject({ status: 'pending', attempts: 0 });
      expect(sha((await stored(key)).body)).toBe(sha(data));
    });
  });
});
