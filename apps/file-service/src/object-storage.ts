import { ConfigService } from '@nestjs/config';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  S3Client,
  UploadPartCommand,
} from '@aws-sdk/client-s3';

/** MinIO ulanishi — file-service'ning hamma qismi uchun bitta sozlama. */
export function createObjectStorage(config: ConfigService): {
  s3: S3Client;
  bucket: string;
} {
  const host = config.getOrThrow<string>('MINIO_ENDPOINT');
  const port = Number(config.get<string>('MINIO_PORT') ?? 9000);
  const useSsl =
    String(config.get<string>('MINIO_USE_SSL') ?? 'false') === 'true';
  return {
    bucket: config.get<string>('MINIO_BUCKET') ?? 'elchi-files',
    s3: new S3Client({
      region: 'us-east-1',
      endpoint: `${useSsl ? 'https' : 'http'}://${host}:${port}`,
      forcePathStyle: true,
      credentials: {
        accessKeyId: config.getOrThrow<string>('MINIO_ACCESS_KEY'),
        secretAccessKey: config.getOrThrow<string>('MINIO_SECRET_KEY'),
      },
    }),
  };
}

/** S3 qoidasi: oxirgisidan boshqa har bo'lak kamida 5 MB. */
const MIN_PART_BYTES = 5 * 1024 * 1024;

async function* groupIntoParts(
  source: AsyncIterable<Buffer>,
): AsyncGenerator<Buffer> {
  let held: Buffer[] = [];
  let size = 0;
  for await (const piece of source) {
    held.push(piece);
    size += piece.length;
    if (size >= MIN_PART_BYTES) {
      yield Buffer.concat(held, size);
      held = [];
      size = 0;
    }
  }
  if (size > 0) yield Buffer.concat(held, size);
}

/**
 * Katta obyektni xotiraga TO'LIQ yig'masdan yozadi: bir vaqtda faqat bitta
 * ~5 MB bo'lak RAM'da turadi. Obyekt oxirida bittada paydo bo'ladi — yarim
 * yozilgan fayl hech qachon ko'rinmaydi, xatoda hammasi bekor qilinadi.
 */
export async function putObjectInParts(
  s3: S3Client,
  target: { Bucket: string; Key: string; ContentType: string },
  source: AsyncIterable<Buffer>,
): Promise<void> {
  const { ContentType, ...object } = target;
  const { UploadId } = await s3.send(
    new CreateMultipartUploadCommand({ ...object, ContentType }),
  );
  try {
    const parts: Array<{ ETag?: string; PartNumber: number }> = [];
    for await (const body of groupIntoParts(source)) {
      const PartNumber = parts.length + 1;
      const { ETag } = await s3.send(
        new UploadPartCommand({ ...object, UploadId, PartNumber, Body: body }),
      );
      parts.push({ ETag, PartNumber });
    }
    await s3.send(
      new CompleteMultipartUploadCommand({
        ...object,
        UploadId,
        MultipartUpload: { Parts: parts },
      }),
    );
  } catch (error) {
    await s3
      .send(new AbortMultipartUploadCommand({ ...object, UploadId }))
      .catch(() => undefined);
    throw error;
  }
}
