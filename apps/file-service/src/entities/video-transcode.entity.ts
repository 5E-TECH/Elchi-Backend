import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';

/**
 * - `pending` — navbatda; `processing` — siqilyapti;
 * - `done` — kichik nusxa shu kalitga yozildi;
 * - `kept` — asl fayl qoldi (siqilgani kichik chiqmadi yoki fayl o'chirilgan);
 * - `failed` — ffmpeg siqa olmadi, asl fayl joyida.
 */
export type VideoTranscodeStatus =
  'pending' | 'processing' | 'done' | 'kept' | 'failed';

/** Videoni fonda siqish navbati — kalit bo'yicha bitta qator. */
@Entity({ name: 'video_transcodes' })
@Index('IDX_VIDEO_TRANSCODES_QUEUE', ['created_at'], {
  where: `"status" IN ('pending', 'processing')`,
})
export class VideoTranscode {
  @PrimaryColumn({ type: 'varchar', length: 1024 })
  key!: string;

  @Column({ type: 'varchar', length: 16, default: 'pending' })
  status!: VideoTranscodeStatus;

  @Column({ type: 'smallint', default: 0 })
  attempts!: number;

  @Column({ type: 'integer', nullable: true })
  source_bytes!: number | null;

  @Column({ type: 'integer', nullable: true })
  result_bytes!: number | null;

  @Column({ type: 'varchar', length: 500, nullable: true })
  note!: string | null;

  @Column({ type: 'timestamptz', nullable: true })
  started_at!: Date | null;

  @Column({ type: 'timestamptz', nullable: true })
  finished_at!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at!: Date;
}
