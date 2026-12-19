import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryColumn,
} from 'typeorm';

/**
 * Bo'laklab yuklash seansi (`file.upload_start` → `…_chunk` → `…_complete`).
 *
 * Kelgan bo'laklar bu yerda SANALMAYDI — haqiqat MinIO'dagi vaqtinchalik
 * obyektlarda (`ai-tmp/upload-<id>/<nomer>`), shuning uchun uzilishdan keyin
 * davom ettirish servis qayta ishga tushganda ham ishlaydi. `key` boshidan
 * ma'lum: yig'ish takrorlansa ham AYNAN o'sha fayl chiqadi.
 * Bo'laklar 1 soatdan, qator 24 soatdan keyin tozalanadi.
 */
@Entity({ name: 'file_uploads' })
@Index('IDX_FILE_UPLOADS_CREATED', ['created_at'])
export class FileUpload {
  @PrimaryColumn({ type: 'uuid' })
  id!: string;

  @Column({ type: 'varchar', length: 1024 })
  key!: string;

  @Column({ type: 'varchar', length: 64 })
  folder!: string;

  @Column({ type: 'varchar', length: 64 })
  owner_id!: string;

  @Column({ type: 'varchar', length: 32, nullable: true })
  owner_role!: string | null;

  @Column({ type: 'varchar', length: 32, nullable: true })
  owner_branch_id!: string | null;

  @Column({ type: 'varchar', length: 128 })
  mime_type!: string;

  @Column({ type: 'integer' })
  size_bytes!: number;

  @Column({ type: 'integer' })
  chunk_bytes!: number;

  @Column({ type: 'timestamptz', nullable: true })
  completed_at!: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  created_at!: Date;
}
