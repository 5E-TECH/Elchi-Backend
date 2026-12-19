import { Controller } from '@nestjs/common';
import {
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
} from '@nestjs/microservices';
import { RmqService, executeAndAck } from '@app/common';
import { ChunkedUploadService } from './chunked-upload.service';
import { FileServiceService } from './file-service.service';
import { UploadFileDto } from './dto/upload-file.dto';
import { GetFileUrlDto } from './dto/get-file-url.dto';
import { DeleteFileDto } from './dto/delete-file.dto';
import { GenerateQrDto } from './dto/generate-qr.dto';
import { GeneratePdfDto } from './dto/generate-pdf.dto';
import { ReadFileDto } from './dto/read-file.dto';

@Controller()
export class FileServiceController {
  constructor(
    private readonly rmqService: RmqService,
    private readonly fileService: FileServiceService,
    private readonly uploads: ChunkedUploadService,
  ) {}

  private executeAndAck<T>(
    context: RmqContext,
    handler: () => Promise<T> | T,
  ): Promise<T> {
    return executeAndAck(this.rmqService, context, handler);
  }

  @MessagePattern({ cmd: 'file.health' })
  health(@Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => ({
      service: 'file-service',
      status: 'ok',
      timestamp: new Date().toISOString(),
    }));
  }

  @MessagePattern({ cmd: 'file.upload' })
  upload(@Payload() data: UploadFileDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.upload(data));
  }

  // Katta faylni bo'laklab yuklash — `chunked-upload.service.ts`.
  @MessagePattern({ cmd: 'file.upload_start' })
  uploadStart(
    @Payload() data: Parameters<ChunkedUploadService['start']>[0],
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => this.uploads.start(data));
  }

  @MessagePattern({ cmd: 'file.upload_chunk' })
  uploadChunk(
    @Payload() data: Parameters<ChunkedUploadService['putChunk']>[0],
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => this.uploads.putChunk(data));
  }

  @MessagePattern({ cmd: 'file.upload_status' })
  uploadStatus(
    @Payload() data: Parameters<ChunkedUploadService['status']>[0],
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => this.uploads.status(data));
  }

  @MessagePattern({ cmd: 'file.upload_complete' })
  uploadComplete(
    @Payload() data: Parameters<ChunkedUploadService['complete']>[0],
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => this.uploads.complete(data));
  }

  @MessagePattern({ cmd: 'file.upload_abort' })
  uploadAbort(
    @Payload() data: Parameters<ChunkedUploadService['abort']>[0],
    @Ctx() context: RmqContext,
  ) {
    return this.executeAndAck(context, () => this.uploads.abort(data));
  }

  @MessagePattern({ cmd: 'file.get_url' })
  getUrl(@Payload() data: GetFileUrlDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.getUrl(data));
  }

  @MessagePattern({ cmd: 'file.exists' })
  exists(@Payload() data: { key?: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.exists(data));
  }

  /** (dgvwZasd B) Egalik reestri qatori yoki `data: null` (eski fayl). */
  @MessagePattern({ cmd: 'file.find_owner' })
  findOwner(@Payload() data: { key?: string }, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.findOwner(data));
  }

  @MessagePattern({ cmd: 'file.read' })
  read(@Payload() data: ReadFileDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.read(data));
  }

  @MessagePattern({ cmd: 'file.delete' })
  remove(@Payload() data: DeleteFileDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.remove(data));
  }

  @MessagePattern({ cmd: 'file.generate_qr' })
  generateQr(@Payload() data: GenerateQrDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () => this.fileService.generateQr(data));
  }

  @MessagePattern({ cmd: 'file.generate_pdf' })
  generatePdf(@Payload() data: GeneratePdfDto, @Ctx() context: RmqContext) {
    return this.executeAndAck(context, () =>
      this.fileService.generatePdf(data),
    );
  }
}
