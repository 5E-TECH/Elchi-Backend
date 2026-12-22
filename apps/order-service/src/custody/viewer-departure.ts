import { formatTashkentDateTime } from '@app/common';

/**
 * «Bu buyurtma endi sizda emas» (ega 2026-12-22): kuryer yoki filial xodimi
 * ilgari o'zida bo'lgan buyurtmani ochganda «ruxsat yo'q» o'rniga sabab —
 * buyurtma qachon, kimga ketgani. Manba — saqlash zanjiri
 * (`order_custody_events`). Ko'ruvchi buyurtmani HECH QACHON ushlamagan
 * bo'lsa — `null` (begona buyurtma haqida hech narsa aytilmaydi).
 */

export type CustodyHolderType = 'HQ' | 'BRANCH' | 'COURIER' | 'MARKET';

/** Ko'ruvchi: kuryer (`courier_id`) yoki filial xodimi (`branch_id`). */
export interface DepartureViewer {
  courier_id?: string | null;
  branch_id?: string | null;
  /** Filial xodimi Bosh ofisga biriktirilgan (HQ qo'lidagisi ham uniki). */
  is_hq?: boolean;
}

export interface CustodyStep {
  from_holder_type: CustodyHolderType | null;
  to_holder_type: CustodyHolderType;
  from_branch_id: string | null;
  to_branch_id: string | null;
  from_courier_id: string | null;
  to_courier_id: string | null;
  changed_by: string;
  changed_by_role: string;
  created_at: Date;
}

const id = (value: unknown): string =>
  typeof value === 'string' || typeof value === 'number'
    ? String(value).trim()
    : '';

/**
 * Ushlovchi ko'ruvchiga tegishlimi. Kuryer — faqat o'zi. Filial xodimi —
 * o'z filiali (filial yoki shu filial kuryeri qo'lida: kuryer ushlaganda ham
 * `branch_id` filialniki), HQ xodimi — HQ qo'lidagisi ham.
 */
function isViewerHolder(
  type: CustodyHolderType | null,
  branchId: string | null,
  courierId: string | null,
  viewer: DepartureViewer,
): boolean {
  const viewerCourier = id(viewer.courier_id);
  if (viewerCourier) {
    return type === 'COURIER' && id(courierId) === viewerCourier;
  }
  const viewerBranch = id(viewer.branch_id);
  if (!viewerBranch || !type || type === 'MARKET') return false;
  if (type === 'HQ') return viewer.is_hq === true;
  return id(branchId) === viewerBranch;
}

/**
 * Ko'ruvchidan OXIRGI ketish: `from` — ko'ruvchi, `to` — boshqa. Buyurtma
 * qaytib kelib yana ketgan bo'lsa — eng oxirgisi. Topilmasa — `null`.
 */
export function findViewerDeparture(
  events: CustodyStep[],
  viewer: DepartureViewer,
): CustodyStep | null {
  const ordered = [...events].sort(
    (a, b) => a.created_at.getTime() - b.created_at.getTime(),
  );
  let departure: CustodyStep | null = null;
  for (const event of ordered) {
    const fromViewer = isViewerHolder(
      event.from_holder_type,
      event.from_branch_id,
      event.from_courier_id,
      viewer,
    );
    const toViewer = isViewerHolder(
      event.to_holder_type,
      event.to_branch_id,
      event.to_courier_id,
      viewer,
    );
    if (fromViewer && !toViewer) departure = event;
    if (toViewer) departure = null;
  }
  return departure;
}

export interface ViewerDeparture {
  reason: 'order_left_viewer';
  order_id: string;
  /** Qayerga ketdi: HQ — Bosh ofis, BRANCH — boshqa filial, COURIER, MARKET. */
  to_type: CustodyHolderType;
  to_branch_id: string | null;
  to_branch_name: string | null;
  to_courier_id: string | null;
  to_courier_name: string | null;
  /** Ketgan lahza (ISO, UTC). */
  at: string;
  /** Kim topshirdi / qabul qildi (amal egasi). */
  by_id: string | null;
  by_name: string | null;
  /** Buyurtma hozir kimda (keyin yana o'tgan bo'lishi mumkin). */
  current_holder_type: CustodyHolderType | null;
  message: string;
}

/** Foydalanuvchiga matn (frontend o'z tilida `details` dan quradi; bu — zaxira). */
export function viewerDepartureMessage(
  departure: Pick<
    ViewerDeparture,
    'to_type' | 'to_branch_name' | 'to_courier_name' | 'current_holder_type'
  > & { at: Date },
): string {
  const where =
    departure.to_type === 'HQ'
      ? 'Bosh ofisga topshirilgan'
      : departure.to_type === 'MARKET'
        ? 'marketga topshirilgan'
        : departure.to_type === 'COURIER'
          ? departure.to_courier_name
            ? `kuryer ${departure.to_courier_name}ga topshirilgan`
            : 'boshqa kuryerga topshirilgan'
          : departure.to_branch_name
            ? `«${departure.to_branch_name}» filialiga topshirilgan`
            : 'boshqa filialga topshirilgan';
  const now =
    departure.current_holder_type === 'MARKET' && departure.to_type !== 'MARKET'
      ? ' Hozir marketga qaytarilgan.'
      : '';
  return `Bu buyurtma endi sizda emas: ${formatTashkentDateTime(departure.at)} da ${where}.${now}`;
}
