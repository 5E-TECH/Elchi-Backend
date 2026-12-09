import { Inject, Injectable, Logger } from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { firstValueFrom, timeout } from 'rxjs';
import { In, Repository } from 'typeorm';
import { Order_status } from '@app/common';
import { Order, Order_source } from '../entities/order.entity';

/** Ro'yxat shuncha vaqt keshlanadi — belgi o'zgarsa shu muddatda kuchga kiradi. */
const EXEMPT_MARKETS_TTL_MS = 60_000;
const EXEMPT_MARKETS_TIMEOUT_MS = 3_000;
const MARKET_ID_RE = /^\d{1,19}$/;

/**
 * KUNLIK CHEGARADAN OZOD HAMKOR (ega 2026-12-09, P0-3 «(a) Rizo'ga chegara
 * yo'q»).
 *
 * «Kun tartibi» umumiy: `cutoff_time` dan keyin yangi buyurtma, va
 * `receive_cutoff_time` dan keyin HQ qabuli yopiladi. Rizo esa BARCHA
 * pochtasini Elchi'ga topshiradi va qop o'sha kuni BIR skan bilan qabul
 * qilinishi kerak. Shu bois hamkor ulanishida «kunlik chegaraga
 * bo'ysunmaydi» belgisi (`partners.intake_cutoff_exempt`, sukut o'chiq) bor:
 *  • `partner:` kalitli yaratish (POST /partner/shipments) — shu hamkorga
 *    bog'langan market uchun `ORDER_INTAKE_CLOSED` o'tkazib yuboriladi;
 *  • qop / posilka skani (`order.receive_by_scan`) — qabul qilinadigan
 *    HAMMA posilka shunday marketlarniki bo'lsa `ORDER_RECEIVE_CLOSED`
 *    o'tkazib yuboriladi. Aralash skan (bittasi boshqa marketniki) —
 *    avvalgidek 409, ya'ni boshqa hamkorlar va ichki buyurtmalar uchun hech
 *    narsa o'zgarmaydi.
 *
 * Haqiqat manbai — integration-service (belgi hamkorda, market↔hamkor
 * bog'lanishi u yerda). Bitta market faqat bitta hamkorga bog'lanadi
 * (`PARTNER_MARKET_TAKEN`).
 *
 * ⚠️ XATODA YOPIQ (fail closed). integration-service javob bermasa ozodlik
 * BERILMAYDI — darvoza avvalgidek ishlaydi. Faqat darvoza YOPIQ paytda
 * chaqiriladi, ya'ni oddiy kunduzgi oqimga qo'shimcha so'rov yo'q.
 */
@Injectable()
export class PartnerIntakeExemptionService {
  private readonly logger = new Logger(PartnerIntakeExemptionService.name);
  private cache: { at: number; ids: Set<string> } | null = null;

  constructor(
    @InjectRepository(Order) private readonly orderRepo: Repository<Order>,
    @Inject('INTEGRATION') private readonly integrationClient: ClientProxy,
  ) {}

  /** Ozod hamkorlarga bog'langan marketlar. Xatoda bo'sh to'plam (keshlanmaydi). */
  async exemptMarketIds(now: number = Date.now()): Promise<Set<string>> {
    if (this.cache && now - this.cache.at < EXEMPT_MARKETS_TTL_MS) {
      return this.cache.ids;
    }
    try {
      const res: unknown = await firstValueFrom(
        this.integrationClient
          .send({ cmd: 'integration.partner.intake_exempt_markets' }, {})
          .pipe(timeout(EXEMPT_MARKETS_TIMEOUT_MS)),
      );
      const raw = (res as { data?: { market_ids?: unknown } } | null)?.data
        ?.market_ids;
      if (!Array.isArray(raw)) {
        throw new Error('market_ids javobda yo‘q');
      }
      const ids = new Set(
        raw
          .map((value) =>
            typeof value === 'string' || typeof value === 'number'
              ? String(value).trim()
              : '',
          )
          .filter((value) => MARKET_ID_RE.test(value)),
      );
      this.cache = { at: now, ids };
      return ids;
    } catch (error) {
      this.logger.warn(
        `ozod hamkor marketlari o'qilmadi — darvoza odatdagidek: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
      return new Set();
    }
  }

  /** `partner:` kalitli yaratish — market ozod hamkorga bog'langanmi. */
  async isPartnerCreateExempt(marketId: unknown): Promise<boolean> {
    const market =
      typeof marketId === 'string' || typeof marketId === 'number'
        ? String(marketId).trim()
        : '';
    if (!MARKET_ID_RE.test(market)) return false;
    return (await this.exemptMarketIds()).has(market);
  }

  /**
   * Skan — `receiveExternalByScan` QABUL QILADIGAN posilkalar (NEW, EXTERNAL,
   * o'chirilmagan; qop tokeni yoki posilka tokeni bo'yicha) bo'sh emas va
   * HAMMASI ozod marketlarniki. Bo'sh bo'lsa (topilmadi / allaqachon qabul
   * qilingan) — ozodlik yo'q: qabul qilinadigan narsa yo'q, 409 avvalgidek.
   */
  async isScanExempt(tokens: unknown): Promise<boolean> {
    const list = Array.from(
      new Set(
        (Array.isArray(tokens) ? tokens : [])
          .map((token) =>
            typeof token === 'string' || typeof token === 'number'
              ? String(token).trim()
              : '',
          )
          .filter(Boolean),
      ),
    ).slice(0, 200);
    if (!list.length) return false;
    const exempt = await this.exemptMarketIds();
    if (!exempt.size) return false;
    const base = {
      isDeleted: false,
      status: Order_status.NEW,
      source: Order_source.EXTERNAL,
    };
    const rows = await this.orderRepo.find({
      where: [
        { ...base, external_batch_token: In(list) },
        { ...base, qr_code_token: In(list) },
      ],
      select: { id: true, market_id: true },
    });
    if (!rows.length) return false;
    return rows.every((row) => exempt.has(String(row.market_id)));
  }
}
