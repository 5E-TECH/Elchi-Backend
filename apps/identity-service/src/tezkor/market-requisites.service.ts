import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../entities/user.entity';

/** `admins.legal_form` (migratsiya 1716000000305). */
export type MarketLegalForm = 'yatt' | 'legal' | 'individual';

export interface MarketTezkorRequisites {
  market_id: string;
  name: string;
  status: string;
  legal_form: MarketLegalForm | null;
  inn: string | null;
}

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon rekvizitlari (huquqiy shakl, STIR).
 *
 * `legal_form` / `inn` ustunlari `admins` da bor (305), lekin `User`
 * entity'siga kiritilmagan (login/ro'yxat so'rovlariga tegmaslik uchun) —
 * shu sabab tor xom so'rov. Faqat order-service chaqiradi (T-01 guard:
 * «rekvizitlar to'liq»); gateway'da HTTP yo'q.
 */
@Injectable()
export class MarketRequisitesService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  async get(payload: { market_id?: unknown }): Promise<MarketTezkorRequisites> {
    const raw = payload?.market_id;
    const marketId =
      typeof raw === 'string' || typeof raw === 'number'
        ? String(raw).trim()
        : '';
    if (!/^[1-9]\d{0,18}$/.test(marketId)) {
      throw new RpcException({
        statusCode: 400,
        message: "market_id noto'g'ri",
        data: null,
      });
    }
    const table = this.users.metadata.tablePath
      .split('.')
      .map((part) => `"${part.replace(/"/g, '""')}"`)
      .join('.');
    const rows: Array<{
      id: string;
      name: string;
      status: string;
      legal_form: MarketLegalForm | null;
      inn: string | null;
    }> = await this.users.query(
      `SELECT "id"::text AS id, "name", "status"::text AS status,
              "legal_form", "inn"
         FROM ${table}
        WHERE "id" = $1 AND "role" = 'market' AND "is_deleted" = false`,
      [marketId],
    );
    const row = rows[0];
    if (!row) {
      throw new RpcException({
        statusCode: 404,
        message: "Do'kon topilmadi",
        data: null,
      });
    }
    return {
      market_id: row.id,
      name: row.name,
      status: row.status,
      legal_form: row.legal_form ?? null,
      inn: row.inn ?? null,
    };
  }
}
