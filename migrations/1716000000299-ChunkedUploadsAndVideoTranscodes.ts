import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Katta videolarni yuklash (ega, 2026-12-20: «BeePost'dagidek», 80 MB gacha).
 *
 *  - `file_schema.file_uploads` — bo'laklab yuklash seanslari (24 soat);
 *  - `file_schema.video_transcodes` — videoni fonda siqish navbati.
 *
 * Ikkalasi ham YANGI jadval: mavjud jadval, fayl va pulga tegmaydi, qulf yo'q.
 * `IF NOT EXISTS` — qayta yurgizish xatosiz.
 *
 * down(): ikkala jadval o'chadi. Yuklangan va siqilgan fayllar MinIO'da
 * o'z kaliti bilan qoladi; faqat navbatdagi videolar asl hajmida qoladi.
 */
export class ChunkedUploadsAndVideoTranscodes1716000000299 implements MigrationInterface {
  name = 'ChunkedUploadsAndVideoTranscodes1716000000299';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE SCHEMA IF NOT EXISTS "file_schema"`);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "file_schema"."file_uploads" (
        "id" uuid PRIMARY KEY,
        "key" varchar(1024) NOT NULL,
        "folder" varchar(64) NOT NULL,
        "owner_id" varchar(64) NOT NULL,
        "owner_role" varchar(32) NULL,
        "owner_branch_id" varchar(32) NULL,
        "mime_type" varchar(128) NOT NULL,
        "size_bytes" integer NOT NULL,
        "chunk_bytes" integer NOT NULL,
        "completed_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_FILE_UPLOADS_CREATED"
      ON "file_schema"."file_uploads" ("created_at")
    `);
    await queryRunner.query(`
      CREATE TABLE IF NOT EXISTS "file_schema"."video_transcodes" (
        "key" varchar(1024) PRIMARY KEY,
        "status" varchar(16) NOT NULL DEFAULT 'pending',
        "attempts" smallint NOT NULL DEFAULT 0,
        "source_bytes" integer NULL,
        "result_bytes" integer NULL,
        "note" varchar(500) NULL,
        "started_at" timestamptz NULL,
        "finished_at" timestamptz NULL,
        "created_at" timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX IF NOT EXISTS "IDX_VIDEO_TRANSCODES_QUEUE"
      ON "file_schema"."video_transcodes" ("created_at")
      WHERE "status" IN ('pending', 'processing')
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `DROP TABLE IF EXISTS "file_schema"."video_transcodes"`,
    );
    await queryRunner.query(
      `DROP TABLE IF EXISTS "file_schema"."file_uploads"`,
    );
  }
}
