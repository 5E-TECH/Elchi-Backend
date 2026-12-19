import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Logger,
  Post,
  Req,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';

/**
 * FRONTEND XATOLARI JURNALI (QKCeGZ3N, 4-band). Ilova xato chegarasi (`ErrorBoundary`) sahifa yiqilganda xato kodini
 * shu yerga yuboradi — prod'da ham ko'rinsin (ilgari xato faqat brauzer konsolida edi). Bazaga YOZILMAYDI: gateway
 * jurnaliga bitta tuzilgan qator (`client_error`) — `docker logs api-gateway | grep client_error`.
 */
export class ClientErrorReportDto {
  @ApiProperty({
    example: 'ERR-7F3A',
    description: 'Qisqa xato kodi (foydalanuvchi ekranda ko‘radi).',
  })
  @IsString()
  @Matches(/^ERR-[0-9A-F]{4}$/)
  code!: string;

  @ApiProperty({ example: 'r.forEach is not a function' })
  @IsString()
  @MaxLength(500)
  message!: string;

  @ApiProperty({
    example: '/orders?status=waiting',
    description: 'Yiqilgan sahifa yo‘li.',
  })
  @IsString()
  @MaxLength(300)
  path!: string;

  @ApiPropertyOptional({
    description: 'Stek (minifikatsiyalangan bo‘lishi mumkin).',
  })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  stack?: string;

  @ApiPropertyOptional({ description: 'React komponentlar steki.' })
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  component_stack?: string;

  @ApiPropertyOptional({ description: 'Ilova versiyasi (build).' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  release?: string;

  @ApiPropertyOptional({ description: 'Bo‘lim yoki sahifa darajasi.' })
  @IsOptional()
  @IsString()
  @Matches(/^(page|section|app)$/)
  scope?: string;
}

/** Bitta so'rovdagi uzilishlar chegarasi (frontend navbati ham shuncha saqlaydi). */
export const CLIENT_NETWORK_MAX_EVENTS = 30;
export const CLIENT_NETWORK_KINDS = ['offline', 'network', 'timeout'] as const;
export const CLIENT_NETWORK_RESULTS = [
  'failed',
  'recovered',
  'cancelled',
] as const;

/**
 * Yo'l SHABLONI (`orders/:id/tracking`) — id, qidiruv matni va telefon raqami bu yerga tushmasligi kerak. Frontend
 * shablonni o'zi tuzadi; server ham himoyalanadi: so'rov satri (`?`), bo'sh joy, `+`, `%`, `@` va ketma-ket 3 ta
 * raqam (telefon, id) — 400.
 */
const ROUTE_TEMPLATE_RE = /^(?!.*\d{3})[A-Za-z0-9._:/-]{1,160}$/;

/** Uzilgan yoki vaqti tugagan BITTA so'rov (jim qayta urinishlari bilan birga). Shaxsiy ma'lumot yo'q. */
export class ClientNetworkEventDto {
  @ApiProperty({
    enum: CLIENT_NETWORK_KINDS,
    description:
      'offline — brauzer oflayn edi; network — javob kelmadi (ulanish uzildi); timeout — vaqt chegarasi tugadi.',
  })
  @IsIn(CLIENT_NETWORK_KINDS)
  kind!: (typeof CLIENT_NETWORK_KINDS)[number];

  @ApiProperty({ example: 'get' })
  @IsIn(['get', 'head', 'post', 'put', 'patch', 'delete'])
  method!: string;

  @ApiProperty({
    example: 'orders/:id/tracking',
    description: 'So‘rov yo‘li shabloni — id va qidiruv matnisiz.',
  })
  @IsString()
  @Matches(ROUTE_TEMPLATE_RE)
  route!: string;

  @ApiProperty({
    enum: CLIENT_NETWORK_RESULTS,
    description:
      'failed — foydalanuvchi xato oldi; recovered — jim qayta urinishdan keyin javob keldi; cancelled — kutilayotganda bekor qilindi.',
  })
  @IsIn(CLIENT_NETWORK_RESULTS)
  result!: (typeof CLIENT_NETWORK_RESULTS)[number];

  @ApiProperty({ example: 3, description: 'Jami urinishlar soni.' })
  @IsInt()
  @Min(1)
  @Max(50)
  attempts!: number;

  @ApiProperty({
    example: 17400,
    description: 'Birinchi urinishdan natijagacha, ms.',
  })
  @IsInt()
  @Min(0)
  @Max(86_400_000)
  ms!: number;

  @ApiProperty({
    example: 42,
    description: 'Yuborilishidan necha soniya oldin bo‘lgan.',
  })
  @IsInt()
  @Min(0)
  @Max(604_800)
  ago_s!: number;

  @ApiPropertyOptional({
    example: '3g',
    description: 'navigator.connection.effectiveType (bo‘lsa).',
  })
  @IsOptional()
  @IsIn(['slow-2g', '2g', '3g', '4g'])
  conn?: string;

  @ApiPropertyOptional({
    description:
      'Ilova yashirin edi (telefon qulfi, boshqa ilova) — foydalanuvchi uzilishni ko‘rmagan.',
  })
  @IsOptional()
  @IsBoolean()
  background?: boolean;
}

export class ClientNetworkReportDto {
  @ApiProperty({ type: [ClientNetworkEventDto] })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(CLIENT_NETWORK_MAX_EVENTS)
  @ValidateNested({ each: true })
  @Type(() => ClientNetworkEventDto)
  events!: ClientNetworkEventDto[];

  @ApiPropertyOptional({
    description: 'Navbatga sig‘may tashlab yuborilgan uzilishlar soni.',
  })
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  dropped?: number;
}

type RequestUser = { sub?: string | number; roles?: string[]; role?: string };
type ReportRequest = {
  user?: RequestUser;
  headers?: Record<string, unknown>;
};

/** Jurnal qatorining umumiy qismi: kim yubordi va qaysi brauzerdan. */
const reporter = (req: ReportRequest) => {
  const userAgent = req?.headers?.['user-agent'];
  return {
    user_id: req?.user?.sub != null ? String(req.user.sub) : null,
    roles: req?.user?.roles ?? (req?.user?.role ? [req.user.role] : []),
    user_agent: typeof userAgent === 'string' ? userAgent.slice(0, 300) : null,
  };
};

@ApiTags('Client errors')
@Controller('client-errors')
export class ClientErrorGatewayController {
  private readonly logger = new Logger('ClientError');

  /**
   * Har qanday kirgan foydalanuvchi (global JWT guard). Foydalanuvchi (JWT sub) bo'yicha 10 / daqiqa — bitta sahifa takror yiqilsa ham
   * jurnal to'lib ketmaydi (frontend ham bir kodni sessiyada bir marta yuboradi).
   */
  @Post()
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Frontend runtime error report (QKCeGZ3N) — logged as a structured `client_error` line, not stored',
  })
  report(@Req() req: ReportRequest, @Body() dto: ClientErrorReportDto): void {
    this.logger.warn(
      JSON.stringify({
        type: 'client_error',
        code: dto.code,
        message: dto.message,
        path: dto.path,
        scope: dto.scope ?? 'page',
        release: dto.release ?? null,
        ...reporter(req),
        stack: dto.stack ?? null,
        component_stack: dto.component_stack ?? null,
      }),
    );
  }

  /**
   * TARMOQ UZILISHLARI (2026-12-19, sekin internet rejasi 0-qadam). Ilova uzilish va vaqt tugashlarini telefonda
   * yig'ib, aloqa qaytgach bitta so'rovda yuboradi — bazaga yozilmaydi, bitta `client_network` qatori:
   * `docker logs api-gateway | grep client_network`.
   */
  @Post('network')
  @HttpCode(HttpStatus.NO_CONTENT)
  @Throttle({ default: { limit: 6, ttl: 60_000 } })
  @ApiBearerAuth()
  @ApiOperation({
    summary:
      'Client network outages batch (timeouts / dropped connections) — logged as one structured `client_network` line, not stored',
  })
  reportNetwork(
    @Req() req: ReportRequest,
    @Body() dto: ClientNetworkReportDto,
  ): void {
    this.logger.log(
      JSON.stringify({
        type: 'client_network',
        ...reporter(req),
        dropped: dto.dropped ?? 0,
        events: dto.events,
      }),
    );
  }
}
