import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { ChunkedUploadService } from './chunked-upload.service';
import { FileObject } from './entities/file-object.entity';
import { FileUpload } from './entities/file-upload.entity';
import { VideoTranscode } from './entities/video-transcode.entity';
import { FileOwnershipService } from './file-ownership.service';
import { FileServiceController } from './file-service.controller';
import { FileServiceService } from './file-service.service';
import { VideoTranscodeService } from './video-transcode.service';
import {
  AppLoggerModule,
  DatabaseModule,
  RmqModule,
  fileValidationSchema,
} from '@app/common';

@Module({
  imports: [
    ConfigModule.forRoot({
      isGlobal: true,
      envFilePath: './.env',
      validationSchema: fileValidationSchema,
    }),
    AppLoggerModule.forRoot({ serviceName: 'file-service' }),
    RmqModule,
    // `file_schema`: egalik reestri (dgvwZasd B), bo'laklab yuklash seanslari
    // va video siqish navbati. Fayllarning o'zi — MinIO'da.
    DatabaseModule,
    TypeOrmModule.forFeature([FileObject, FileUpload, VideoTranscode]),
    // TODO: S3Module / MinIO connection qo'shish
  ],
  controllers: [FileServiceController],
  providers: [
    FileServiceService,
    FileOwnershipService,
    ChunkedUploadService,
    VideoTranscodeService,
  ],
})
export class FileServiceModule {}
