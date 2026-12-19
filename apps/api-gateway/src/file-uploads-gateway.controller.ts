import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Inject,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { FileInterceptor } from '@nestjs/platform-express';
import {
  ApiBearerAuth,
  ApiBody,
  ApiConflictResponse,
  ApiConsumes,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNotFoundResponse,
  ApiOkResponse,
  ApiOperation,
  ApiPayloadTooLargeResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { memoryStorage } from 'multer';
import { firstValueFrom, timeout } from 'rxjs';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { Roles } from './auth/roles.decorator';
import { RolesGuard } from './auth/roles.guard';
import { StartFileUploadRequestDto } from './dto/file.swagger.dto';
import { fileOwnerOf } from './file-ownership';
import {
  CHUNKED_UPLOAD_MAX_VIDEO_BYTES,
  UPLOAD_CHUNK_MAX_BYTES,
  UPLOAD_FOLDER_POLICY,
  UPLOAD_MAX_FILE_BYTES,
} from './file-upload-policy';

type UploadRequest = {
  user?: { sub?: string; roles?: string[]; branch_id?: string | null };
};

const RPC_TIMEOUT_MS = 60_000;
const MB = 1024 * 1024;
const LIMITS = `rasm ≤ ${UPLOAD_MAX_FILE_BYTES / MB} MB, video (mp4/mov/webm) ≤ ${CHUNKED_UPLOAD_MAX_VIDEO_BYTES / MB} MB`;

/**
 * Katta isbot faylini bo'laklab yuklash: boshlash → bo'laklar → yig'ish.
 *
 * Sekin internet uchun: uzilsa faqat bitta bo'lak qayta yuboriladi, `GET`
 * qaysilari yetib kelganini aytadi. Seans yuklagan foydalanuvchiniki —
 * begonasiga 404. Yig'ilgan videoni file-service fonda siqadi, kalit
 * o'zgarmaydi.
 */
@ApiTags('File')
@ApiBearerAuth()
@Controller('files/uploads')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(...UPLOAD_FOLDER_POLICY.proof.roles)
export class FileUploadsGatewayController {
  constructor(@Inject('FILE') private readonly fileClient: ClientProxy) {}

  @Post()
  @ApiOperation({
    summary: "Katta isbot faylini bo'laklab yuklashni boshlash",
    description: `${LIMITS}. Javobdagi \`chunk_size\` bo'yicha bo'linadi (oxirgi bo'lak kichikroq), so'ng har bo'lak \`POST files/uploads/:id/chunks/:index\` ga (0 dan). Fayl \`proof\` papkasiga tushadi (rollar \`POST files/upload\` dagidek). Seans 24 soat yashaydi.`,
  })
  @ApiCreatedResponse({
    description: '`{ data: { upload_id, chunk_size, total_chunks } }`',
  })
  @ApiForbiddenResponse({ description: "Rolga ruxsat yo'q" })
  @ApiPayloadTooLargeResponse({ description: LIMITS })
  start(@Body() dto: StartFileUploadRequestDto, @Req() req: UploadRequest) {
    return this.rpc('file.upload_start', req, { ...dto, folder: 'proof' });
  }

  /** 80 MB = 40 so'rov, 5 ta fayl — umumiy 60/daqiqa limitga sig'maydi. */
  @Post(':id/chunks/:index')
  @Throttle({ default: { limit: 600, ttl: 60_000 } })
  @ApiOperation({
    summary: "Bitta bo'lak (takror yuborish xavfsiz)",
    description:
      "Hajmi aynan `chunk_size` (oxirgisi — qolgani), aks holda 400. Birinchi bo'lakda fayl turi haqiqiy mazmuni bilan solishtiriladi.",
  })
  @ApiConsumes('multipart/form-data')
  @ApiBody({
    schema: {
      type: 'object',
      properties: { chunk: { type: 'string', format: 'binary' } },
      required: ['chunk'],
    },
  })
  @ApiCreatedResponse({ description: '`{ data: { index } }`' })
  @ApiNotFoundResponse({ description: 'Seans yo‘q, eskirgan yoki begona' })
  @UseInterceptors(
    FileInterceptor('chunk', {
      storage: memoryStorage(),
      limits: { fileSize: UPLOAD_CHUNK_MAX_BYTES },
    }),
  )
  putChunk(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('index', ParseIntPipe) index: number,
    @UploadedFile() chunk: { buffer: Buffer } | undefined,
    @Req() req: UploadRequest,
  ) {
    if (!chunk) throw new BadRequestException("Bo'lak majburiy");
    return this.rpc('file.upload_chunk', req, {
      upload_id: id,
      index,
      body_base64: chunk.buffer.toString('base64'),
    });
  }

  @Get(':id')
  @ApiOperation({ summary: "Qaysi bo'laklar yetib kelgan (davom ettirish)" })
  @ApiOkResponse({
    description:
      "`{ data: { upload_id, chunk_size, total_chunks, received: number[], key } }` — `key` faqat yig'ilgan faylda",
  })
  @ApiNotFoundResponse({ description: 'Seans yo‘q, eskirgan yoki begona' })
  status(@Param('id', ParseUUIDPipe) id: string, @Req() req: UploadRequest) {
    return this.rpc('file.upload_status', req, { upload_id: id });
  }

  @Post(':id/complete')
  @ApiOperation({
    summary: "Bo'laklarni yig'ish (takror chaqirish xavfsiz)",
    description:
      'Javobdagi `key` — `proofFileKeys` uchun. Video shundan keyin fonda siqiladi (720p), kalit o‘zgarmaydi.',
  })
  @ApiCreatedResponse({ description: '`{ data: { key, mime_type, size } }`' })
  @ApiConflictResponse({
    description: "Hamma bo'lak yetib kelmagan — `GET` bilan tekshiring",
  })
  @ApiNotFoundResponse({ description: 'Seans yo‘q, eskirgan yoki begona' })
  complete(@Param('id', ParseUUIDPipe) id: string, @Req() req: UploadRequest) {
    return this.rpc('file.upload_complete', req, { upload_id: id });
  }

  @Delete(':id')
  @ApiOperation({
    summary: "Yuklashni bekor qilish (yig'ilgan fayl o'chmaydi)",
  })
  @ApiOkResponse({ description: '`{ data: { upload_id } }`' })
  abort(@Param('id', ParseUUIDPipe) id: string, @Req() req: UploadRequest) {
    return this.rpc('file.upload_abort', req, { upload_id: id });
  }

  private rpc(cmd: string, req: UploadRequest, payload: object) {
    return firstValueFrom(
      this.fileClient
        .send({ cmd }, { ...payload, owner: fileOwnerOf(req.user) })
        .pipe(timeout(RPC_TIMEOUT_MS)),
    );
  }
}
