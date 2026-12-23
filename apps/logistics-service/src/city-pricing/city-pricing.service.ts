import { Injectable } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  CITY_SIZE_CLASSES,
  CITY_SERVICE_LEVELS,
  TEZKOR_CITY_ORDER_ERROR_CODES as CODES,
  computeCityFee,
  geoJsonContainsPoint,
  haversineMeters,
  parseCityTariffParams,
  type CityPoint,
  type CityPriceSource,
  type CityQuoteRequest,
  type CityQuoteResult,
} from '@app/common';
import { CityTariffVersion } from '../entities/city-tariff-version.entity';
import { CityFallbackDistance } from '../entities/city-fallback-distance.entity';
import { ServiceArea } from '../entities/service-area.entity';
import { District } from '../entities/district.entity';
import { YandexRouterClient } from './yandex-router.client';

function fail(
  statusCode: number,
  message: string,
  extra: Record<string, unknown> = {},
): never {
  throw new RpcException({ statusCode, message, data: null, ...extra });
}

const badInput = (field: string): never =>
  fail(400, `${field} noto'g'ri`, { field });

function readPoint(value: unknown, field: string): CityPoint {
  const point = value as { lat?: unknown; lng?: unknown } | null;
  const lat = Number(point?.lat);
  const lng = Number(point?.lng);
  if (
    !Number.isFinite(lat) ||
    !Number.isFinite(lng) ||
    Math.abs(lat) > 90 ||
    Math.abs(lng) > 180
  ) {
    return badInput(field);
  }
  return { lat, lng };
}

interface DistrictShape {
  id: string;
  region_id: string;
  polygon: Record<string, unknown> | null;
}

/**
 * Elchi Tezkor (BE-02 PR-B) — `logistics.city.quote`: faol tarif, xizmat
 * hududi va masofa (Yandex → `city_fallback_distance` → to'g'ri chiziq ×
 * koeffitsient). KESH YO'Q — har so'rov DB'dan o'qiydi.
 *
 * Faqat order-service chaqiradi (do'kon egaligi, olish nuqtasi u yerda
 * tekshiriladi); gateway'da to'g'ridan-to'g'ri HTTP yo'q.
 */
@Injectable()
export class CityPricingService {
  constructor(
    @InjectRepository(CityTariffVersion)
    private readonly tariffRepo: Repository<CityTariffVersion>,
    @InjectRepository(CityFallbackDistance)
    private readonly fallbackRepo: Repository<CityFallbackDistance>,
    @InjectRepository(ServiceArea)
    private readonly areaRepo: Repository<ServiceArea>,
    @InjectRepository(District)
    private readonly districtRepo: Repository<District>,
    private readonly router: YandexRouterClient,
  ) {}

  /** Amaldagi tarif: `approved` va `effective_from ≤ now()`, eng so'nggisi. */
  async activeTariff(now = new Date()): Promise<CityTariffVersion | null> {
    return this.tariffRepo
      .createQueryBuilder('tariff')
      .where('tariff.status = :status', { status: 'approved' })
      .andWhere('tariff.effective_from <= :now', { now })
      .orderBy('tariff.effective_from', 'DESC')
      .addOrderBy('tariff.id', 'DESC')
      .getOne();
  }

  async quote(payload: CityQuoteRequest): Promise<CityQuoteResult> {
    const pickup = readPoint(payload?.pickup, 'pickup');
    const dropoff = readPoint(payload?.dropoff, 'dropoff');
    const sizeClass = payload?.size_class;
    if (!(CITY_SIZE_CLASSES as readonly string[]).includes(sizeClass)) {
      badInput('size_class');
    }
    const serviceLevel = payload?.service_level;
    if (!(CITY_SERVICE_LEVELS as readonly string[]).includes(serviceLevel)) {
      badInput('service_level');
    }
    const codBase = Number(payload?.cod_commission_base ?? 0);
    if (!Number.isFinite(codBase) || codBase < 0) {
      badInput('cod_commission_base');
    }

    const tariffRow = await this.activeTariff();
    if (!tariffRow) {
      fail(409, 'Elchi Tezkor tarifi hali tasdiqlanmagan', {
        code: CODES.TARIFF_NOT_CONFIGURED,
        field: 'tariff',
      });
    }
    const parsed = parseCityTariffParams(tariffRow.params);
    if (!parsed.ok) {
      fail(409, `Elchi Tezkor tarifi to'liq emas: ${parsed.message}`, {
        code: CODES.TARIFF_NOT_CONFIGURED,
        field: parsed.field,
      });
    }
    const tariff = parsed.value;

    const areas = await this.areaRepo.find({ where: { is_active: true } });
    if (!areas.length) {
      fail(409, 'Elchi Tezkor xizmat hududi sozlanmagan', {
        code: CODES.SERVICE_AREA_NOT_CONFIGURED,
      });
    }
    const dropoffArea = areas.find((area) =>
      geoJsonContainsPoint(area.polygon, dropoff),
    );
    if (!dropoffArea) {
      fail(409, 'Yetkazish manzili xizmat hududidan tashqarida', {
        code: CODES.OUTSIDE_SERVICE_AREA,
        field: 'dropoff',
      });
    }
    if (!areas.some((area) => geoJsonContainsPoint(area.polygon, pickup))) {
      fail(409, 'Olish nuqtasi xizmat hududidan tashqarida', {
        code: CODES.OUTSIDE_SERVICE_AREA,
        field: 'pickup',
      });
    }

    const districts = await this.districtsWithPolygon();
    const pickupDistrict = this.districtOf(districts, pickup);
    const dropoffDistrict = this.districtOf(districts, dropoff);

    const { distanceM, priceSource } = await this.distance(
      pickup,
      dropoff,
      pickupDistrict?.id ?? null,
      dropoffDistrict?.id ?? null,
      tariff.straight_line_coefficient,
    );

    const areaLimitKm =
      dropoffArea.max_distance_km === null ||
      dropoffArea.max_distance_km === undefined
        ? null
        : Number(dropoffArea.max_distance_km);
    const maxKm =
      areaLimitKm !== null && Number.isFinite(areaLimitKm)
        ? Math.min(tariff.max_distance_km, areaLimitKm)
        : tariff.max_distance_km;
    if (distanceM > maxKm * 1000) {
      fail(409, 'Masofa Elchi Tezkor chegarasidan uzun', {
        code: CODES.DISTANCE_TOO_LONG,
        distance_m: distanceM,
        max_distance_km: maxKm,
      });
    }

    const breakdown = computeCityFee(tariff, {
      tariffVersionId: String(tariffRow.id),
      tariffVersion: tariffRow.version,
      distanceM,
      priceSource,
      sizeClass: sizeClass,
      serviceLevel: serviceLevel,
      codCommissionBase: codBase,
    });
    return {
      distance_m: breakdown.distance_m,
      price_source: priceSource,
      price_needs_review: priceSource !== 'yandex',
      tariff_version_id: String(tariffRow.id),
      tariff_version: tariffRow.version,
      fee: breakdown.total,
      breakdown,
      pickup_district_id: pickupDistrict?.id ?? null,
      dropoff_district_id: dropoffDistrict?.id ?? null,
      dropoff_region_id: dropoffDistrict?.region_id ?? null,
      service_area_id: String(dropoffArea.id),
    };
  }

  private async distance(
    pickup: CityPoint,
    dropoff: CityPoint,
    fromDistrict: string | null,
    toDistrict: string | null,
    coefficient: number,
  ): Promise<{ distanceM: number; priceSource: CityPriceSource }> {
    const routed = await this.router.distanceMeters(pickup, dropoff);
    if (routed !== null) return { distanceM: routed, priceSource: 'yandex' };
    if (fromDistrict && toDistrict) {
      const row = await this.fallbackRepo.findOne({
        where: { from_district_id: fromDistrict, to_district_id: toDistrict },
      });
      if (row && row.distance_m > 0) {
        return { distanceM: row.distance_m, priceSource: 'fallback_table' };
      }
    }
    return {
      distanceM: Math.round(haversineMeters(pickup, dropoff) * coefficient),
      priceSource: 'straight_line',
    };
  }

  private async districtsWithPolygon(): Promise<DistrictShape[]> {
    const rows = await this.districtRepo
      .createQueryBuilder('district')
      .select(['district.id', 'district.region_id'])
      .addSelect('district.polygon')
      .where('district.polygon IS NOT NULL')
      .getMany();
    return rows.map((row) => ({
      id: String(row.id),
      region_id: String(row.region_id),
      polygon: row.polygon ?? null,
    }));
  }

  private districtOf(
    districts: DistrictShape[],
    point: CityPoint,
  ): DistrictShape | null {
    return (
      districts.find((district) =>
        geoJsonContainsPoint(district.polygon, point),
      ) ?? null
    );
  }
}
