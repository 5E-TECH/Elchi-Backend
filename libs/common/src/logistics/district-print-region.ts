import {
  effectiveDistrictRegionId,
  type CoverageDistrict,
} from './district-coverage';

/**
 * Chek / yorliqdagi VILOYAT NOMI — tuman boshqa viloyatga o'tkazilgan bo'lsa
 * o'tkazilgan (XIZMAT) viloyat (ega talabi, 2026-12-06).
 *
 * Masalan, To'rtko'l (geografik — Qoraqalpog'iston, 14) Xorazmga (9)
 * o'tkazilgan: chekda «Qoraqalpog'iston» chiqsa, xodim posilkani eski
 * viloyatga jo'natardi, holbuki uni endi Xorazm filiali yetkazadi. Buyurtma
 * `region_id` si O'ZGARMAYDI (ega qarori) — faqat chop etiladigan yozuv.
 *
 * `logistics.district.find_by_ids` qatori (`region` va `assignedToRegion`
 * relation'lari bilan) kutiladi.
 */
export interface PrintDistrictRow extends CoverageDistrict {
  assignedToRegion?: { id?: unknown; name?: unknown } | null;
}

/**
 * Tuman o'z (geografik) viloyatidan boshqa viloyatga o'tkazilgan bo'lsa —
 * o'sha xizmat viloyatining nomi; o'tkazilmagan, tuman yo'q yoki nomi
 * kelmagan bo'lsa — `null` (chaqiruvchi avvalgi nomni ishlatadi).
 */
export function movedDistrictServiceRegionName(
  district: PrintDistrictRow | null | undefined,
): string | null {
  if (!district) return null;
  const serviceRegionId = effectiveDistrictRegionId(district);
  const ownRegionId = effectiveDistrictRegionId({
    region_id: district.region_id,
    region: district.region,
  });
  if (!serviceRegionId || !ownRegionId || serviceRegionId === ownRegionId) {
    return null;
  }
  const name = district.assignedToRegion?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : null;
}

/**
 * Chekdagi viloyat nomi: tuman o'tkazilgan bo'lsa — xizmat viloyati, aks
 * holda berilgan nom (odatda buyurtma `region_id` sining nomi — avvalgidek).
 */
export function printRegionName(
  district: PrintDistrictRow | null | undefined,
  fallbackRegionName: string | null | undefined,
): string {
  return movedDistrictServiceRegionName(district) ?? fallbackRegionName ?? '';
}
