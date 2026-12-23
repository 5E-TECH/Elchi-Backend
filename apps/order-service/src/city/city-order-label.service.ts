import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  CITY_LABEL_BULK_MAX,
  CITY_RECIPIENT_LOOKUP_DAYS,
  CITY_RECIPIENT_LOOKUP_LIMIT,
  TEZKOR_CITY_ORDER_ERROR_CODES,
  cityLabelQrPayload,
  cityOrderNumber,
  type CityLabelData,
  type CityRecipientLookupItem,
} from '@app/common';
import { successRes } from '../../../../libs/common/helpers/response';
import { quoteTablePath } from '../cancel-return/cancel-return-waiting';
import { CityOrder } from '../entities/city-order.entity';
import { PickupPoint } from '../entities/pickup-point.entity';
import { cityBadInput, cityFail, cityId, cityPhone } from './city-order-input';
import { CityOrderService } from './city-order.service';
import type { CityScopePayload } from './city-order.types';

export interface CityLabelPayload extends CityScopePayload {
  /** Bitta (`/orders/:id/label`) yoki ro'yxat (`/orders/labels?ids=`). */
  ids?: unknown;
}

export interface CityRecipientLookupPayload extends CityScopePayload {
  phone?: unknown;
}

interface LabelRow {
  order_id: string;
  market_id: string;
  market_order_ref: string | null;
  recipient_name: string;
  dropoff_address: string;
  dropoff_district_id: string | null;
  size_class: string;
  service_level: string;
  cod_amount: string | number;
  created_at: Date;
  label_qr_token: string | null;
  pickup_name: string | null;
  pickup_address: string | null;
}

/**
 * Elchi Tezkor (BE-02 PR-C) — yorliq ma'lumoti (M-15) va do'konning
 * oldingi oluvchisi (M-03). Ikkalasi ham faqat so'ragan do'kon(lar)
 * buyurtmalaridan: begona id — 404 (mavjudligi oshkor qilinmaydi).
 */
@Injectable()
export class CityOrderLabelService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly orders: CityOrderService,
  ) {}

  async labelData(payload: CityLabelPayload) {
    const marketIds = this.orders.readMarkets(payload);
    const raw = payload?.ids;
    if (!Array.isArray(raw) || !raw.length) cityBadInput('ids');
    if (raw.length > CITY_LABEL_BULK_MAX) {
      cityBadInput('ids', `ids: ko‘pi bilan ${CITY_LABEL_BULK_MAX} ta`);
    }
    const ids = [...new Set(raw.map((id) => cityId(id, 'ids')))];

    const manager = this.dataSource.manager;
    const cityTable = quoteTablePath(
      manager.connection.getMetadata(CityOrder).tablePath,
    );
    const pointTable = quoteTablePath(
      manager.connection.getMetadata(PickupPoint).tablePath,
    );
    const rows = await manager.query<LabelRow[]>(
      `SELECT co.order_id::text AS order_id, co.market_id::text AS market_id,
              co.market_order_ref, co.recipient_name, co.dropoff_address,
              co.dropoff_district_id::text AS dropoff_district_id,
              co.size_class, co.service_level, co.cod_amount, co.created_at,
              co.label_qr_token, pp.name AS pickup_name, pp.address AS pickup_address
         FROM ${cityTable} co
         LEFT JOIN ${pointTable} pp ON pp.id = co.pickup_point_id
        WHERE co.order_id = ANY($1::bigint[])
          AND co.market_id = ANY($2::bigint[])`,
      [ids, marketIds],
    );
    // Bittasi ham topilmasa (yoki begona bo'lsa) — butun so'rov 404:
    // yarim yorliqlar to'plami jim chop etilmasin.
    if (rows.length !== ids.length) {
      const found = new Set(rows.map((row) => row.order_id));
      cityFail(404, 'Tezkor buyurtma topilmadi', {
        code: TEZKOR_CITY_ORDER_ERROR_CODES.NOT_FOUND,
        order_ids: ids.filter((id) => !found.has(id)),
      });
    }
    const byId = new Map(rows.map((row) => [row.order_id, row]));
    const data: CityLabelData[] = ids.map((id) => {
      const row = byId.get(id)!;
      return {
        order_id: row.order_id,
        order_number: cityOrderNumber(row.order_id),
        // Eski (PR-C dan oldingi) qatorda token yo'q — QR buyurtma raqami bilan.
        qr_payload: row.label_qr_token
          ? cityLabelQrPayload(row.label_qr_token)
          : cityOrderNumber(row.order_id),
        market_id: row.market_id,
        market_order_ref: row.market_order_ref,
        recipient_name: row.recipient_name,
        dropoff_address: row.dropoff_address,
        dropoff_district_id: row.dropoff_district_id,
        pickup_name: row.pickup_name,
        pickup_address: row.pickup_address,
        size_class: row.size_class,
        service_level: row.service_level,
        cod_amount: Number(row.cod_amount) || 0,
        created_at: new Date(row.created_at).toISOString(),
      };
    });
    return successRes(data, 200, 'Elchi Tezkor yorliqlari');
  }

  /**
   * Telefon bo'yicha shu do'kon(lar)ning oldingi oluvchilari: oxirgi
   * `CITY_RECIPIENT_LOOKUP_LIMIT` ta HAR XIL (ism + manzil) juftlik,
   * eng yangisi birinchi, `CITY_RECIPIENT_LOOKUP_DAYS` kun ichida.
   * Telefonning o'zi qaytarilmaydi (so'rovchi allaqachon biladi).
   */
  async recipientsLookup(payload: CityRecipientLookupPayload) {
    const marketIds = this.orders.readMarkets(payload);
    const phone = cityPhone(payload?.phone, 'phone');
    const manager = this.dataSource.manager;
    const cityTable = quoteTablePath(
      manager.connection.getMetadata(CityOrder).tablePath,
    );
    const rows = await manager.query<
      Array<CityRecipientLookupItem & { last_order_at: Date }>
    >(
      `SELECT recipient_name, recipient_lang, dropoff_address, dropoff_landmark,
              entrance, floor, apartment, intercom,
              dropoff_lat::float8 AS dropoff_lat, dropoff_lng::float8 AS dropoff_lng,
              dropoff_district_id::text AS dropoff_district_id, last_order_at
         FROM (
           SELECT DISTINCT ON (lower(recipient_name), lower(dropoff_address))
                  recipient_name, recipient_lang, dropoff_address, dropoff_landmark,
                  entrance, floor, apartment, intercom, dropoff_lat, dropoff_lng,
                  dropoff_district_id, created_at AS last_order_at
             FROM ${cityTable}
            WHERE market_id = ANY($1::bigint[])
              AND (recipient_phone = $2 OR recipient_phone2 = $2)
              AND created_at >= now() - make_interval(days => $3)
            ORDER BY lower(recipient_name), lower(dropoff_address), created_at DESC
         ) recent
        ORDER BY last_order_at DESC
        LIMIT $4`,
      [
        marketIds,
        phone,
        CITY_RECIPIENT_LOOKUP_DAYS,
        CITY_RECIPIENT_LOOKUP_LIMIT,
      ],
    );
    const items: CityRecipientLookupItem[] = rows.map((row) => ({
      recipient_name: row.recipient_name,
      recipient_lang: row.recipient_lang,
      dropoff_address: row.dropoff_address,
      dropoff_landmark: row.dropoff_landmark,
      entrance: row.entrance,
      floor: row.floor,
      apartment: row.apartment,
      intercom: row.intercom,
      dropoff_lat: row.dropoff_lat === null ? null : Number(row.dropoff_lat),
      dropoff_lng: row.dropoff_lng === null ? null : Number(row.dropoff_lng),
      dropoff_district_id: row.dropoff_district_id,
      last_order_at: new Date(row.last_order_at).toISOString(),
    }));
    return successRes(
      { found: items.length > 0, items },
      200,
      'Oldingi oluvchilar',
    );
  }
}
