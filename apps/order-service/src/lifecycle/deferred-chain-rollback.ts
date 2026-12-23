import { SettlementStatus } from '@app/common';

/**
 * Ega 2026-12-23 («Ha, tuzat»): kechiktirilgan qo'shimcha xarajat (E) zanjiri
 * ishlatilgan bo'lsa ham buyurtmani qaytarish mumkin.
 *
 * Market E ni tasdiqlagach `extra_cost_chain` qatori yoziladi (kuryer −E_k,
 * filial −E_f, market 0). Bu kredit: kuryer filialga, filial bosh ofisga
 * shuncha kam topshiradi. FIFO kreditni BOSHQA buyurtmalar topshirig'ida
 * ishlatadi, ya'ni qator boshlang'ich holatidan o'tib ketadi.
 *
 * Ilgari bunday buyurtmani qaytarish 400 berardi («krediti boshqa buyurtma
 * hisob-kitobida ishlatilgan»). Endi zanjir qatori boshqa E qatorlari bilan
 * birga o'chiriladi, uning ishlatilgan qismi esa qoldiqqa (carry) teskari
 * yoziladi. Bu D2 settled yo'lidagi sotuv qatori bilan bir xil:
 *  • kuryer bo'g'inidan o'tgan (PENDING → COURIER_SETTLED va undan keyin):
 *    kuryer qoldig'iga `courier_amount` (−E_k), ya'ni QARZ. Kuryer E_k ni
 *    kam topshirgan, keyingi topshirishda shuncha ko'p beradi;
 *  • filial bo'g'inidan o'tgan (COURIER_SETTLED → BRANCH_SETTLED va undan
 *    keyin, faqat filial qatori — HQ kuryerida filial bo'g'ini yo'q):
 *    filial qoldig'iga `branch_amount` (−E_f), ya'ni filial bosh ofisga
 *    qarzdor bo'ladi;
 *  • market bo'g'ini: zanjirda market oyog'i 0, shuning uchun teskari yozuv
 *    yo'q. Market qatori alohida (`consumedMarketRows`).
 * Naqd ko'chmaydi, faqat daftar qoldiqlari o'zgaradi. Kassa tarafida esa
 * rollback E ni kuryer (xarajat egasi) kassasiga +E qaytaradi, shuning uchun
 * kassa = daftar saqlanadi.
 */

/** Kuryer qoldig'iga (`courier_to_branch`) yoziladigan qarz. */
export interface DeferredChainCourierDebit {
  courierId: string;
  /** Qarz yopiladigan filial; `''` — HQ kuryeri (qoldiq `branch_id` NULL). */
  branchId: string;
  /** Qoldiqqa qo'shiladigan summa, so'm — manfiy (qarz). */
  amount: number;
}

/** Filial qoldig'iga (`branch_to_hq`) yoziladigan qarz. */
export interface DeferredChainBranchDebit {
  branchId: string;
  /** Qoldiqqa qo'shiladigan summa, so'm — manfiy (qarz). */
  amount: number;
}

export interface DeferredChainLedger {
  courierDebits: DeferredChainCourierDebit[];
  branchDebits: DeferredChainBranchDebit[];
}

/** Zanjir qatori uchun kerakli maydonlar. */
export interface DeferredChainRowView {
  status: string;
  courier_id?: string | number | null;
  branch_id?: string | number | null;
  courier_amount?: string | number | null;
  branch_amount?: string | number | null;
}

const STATUS_RANK: Record<string, number> = {
  [SettlementStatus.PENDING]: 0,
  [SettlementStatus.COURIER_SETTLED]: 1,
  [SettlementStatus.BRANCH_SETTLED]: 2,
  [SettlementStatus.MARKET_SETTLED]: 3,
};

const toTiyin = (value: unknown): number =>
  Math.round((Number(value ?? 0) || 0) * 100);

const norm = (value: unknown): string => {
  const raw =
    typeof value === 'string' ||
    typeof value === 'number' ||
    typeof value === 'bigint'
      ? String(value).trim()
      : '';
  return /^\d+$/.test(raw) ? String(BigInt(raw)) : raw;
};

/**
 * Bitta zanjir qatorining teskari yozuvi. `null` — qatorni avtomatik teskari
 * yozib bo'lmaydi (holat boshlang'ichdan orqada, noma'lum holat, musbat
 * oyoq yoki kuryersiz kuryer oyog'i).
 */
export function deferredChainRowDebits(
  row: DeferredChainRowView,
  startStatus: string,
): {
  courier: DeferredChainCourierDebit | null;
  branch: DeferredChainBranchDebit | null;
} | null {
  const start = STATUS_RANK[String(startStatus)];
  const status = STATUS_RANK[String(row.status)];
  if (start === undefined || status === undefined || status < start) {
    return null;
  }
  const courierTiyin = toTiyin(row.courier_amount);
  const branchTiyin = toTiyin(row.branch_amount);
  // Zanjir qatori faqat kredit (−E) — musbat oyoq bu yerda kutilmaydi.
  if (courierTiyin > 0 || branchTiyin > 0) return null;
  const courierId = norm(row.courier_id);
  const branchId = norm(row.branch_id);

  let courier: DeferredChainCourierDebit | null = null;
  if (start === 0 && status >= 1 && courierTiyin !== 0) {
    if (!courierId) return null;
    courier = { courierId, branchId, amount: courierTiyin / 100 };
  }
  let branch: DeferredChainBranchDebit | null = null;
  if (start <= 1 && status >= 2 && branchId && branchTiyin !== 0) {
    branch = { branchId, amount: branchTiyin / 100 };
  }
  return { courier, branch };
}

/** Qatorlar bo'yicha qarzlarni (kuryer + filial) jamlaydi, tiyinda. */
export function sumDeferredChainLedger(
  parts: Array<{
    courier: DeferredChainCourierDebit | null;
    branch: DeferredChainBranchDebit | null;
  }>,
): DeferredChainLedger {
  const couriers = new Map<string, DeferredChainCourierDebit>();
  const branches = new Map<string, number>();
  for (const part of parts) {
    if (part.courier) {
      const key = `${part.courier.courierId}|${part.courier.branchId}`;
      const prev = couriers.get(key);
      couriers.set(key, {
        ...part.courier,
        amount:
          (toTiyin(prev?.amount ?? 0) + toTiyin(part.courier.amount)) / 100,
      });
    }
    if (part.branch) {
      branches.set(
        part.branch.branchId,
        (toTiyin(branches.get(part.branch.branchId) ?? 0) +
          toTiyin(part.branch.amount)) /
          100,
      );
    }
  }
  return {
    courierDebits: [...couriers.values()].filter(
      (debit) => toTiyin(debit.amount) !== 0,
    ),
    branchDebits: [...branches.entries()]
      .filter(([, amount]) => toTiyin(amount) !== 0)
      .map(([branchId, amount]) => ({ branchId, amount })),
  };
}

/**
 * Kuryer qarzini yozish xavfsizmi. `null` — xavfsiz, aks holda sabab.
 * Shartlar `remittedCreditBlocker` / `hqCourierCreditBlocker` bilan bir xil:
 * qarz shu filialda (HQ kuryeri — HQ'da) yopilishi kerak, kuryerning boshqa
 * filialga bog'langan noldan farqli qoldig'i bilan aralashmaydi. Eligibility
 * ham, endpoint ham shu funksiyani chaqiradi. Matnda market to'lovi
 * tilga olinmaydi (kuryer va menejer ham ko'radi).
 */
export function deferredChainDebitBlocker(params: {
  debits: DeferredChainCourierDebit[];
  /** Kuryerning hozirgi filiali (`null` — biriktirilmagan / o'qilmagan). */
  courierBranchOf: (courierId: string) => string | null | undefined;
  /** Kuryerning hozirgi `courier_to_branch` qoldig'i. */
  courierCarryOf: (
    courierId: string,
  ) => { branchId: string | null; amount: number } | null | undefined;
  hqBranchId: string | null;
  carryTablePresent: boolean;
}): string | null {
  for (const debit of params.debits) {
    if (!params.carryTablePresent) {
      return (
        "Hisob-kitob qoldig'i jadvali topilmadi — qo'shimcha xarajat qarzini " +
        "yozib bo'lmaydi, rollback bajarilmadi"
      );
    }
    const hq = norm(params.hqBranchId);
    const current = norm(params.courierBranchOf(debit.courierId));
    if (!debit.branchId) {
      if (!hq || current !== hq) {
        return (
          "Kuryer endi bosh ofis kuryeri emas — qo'shimcha xarajat qarzini " +
          "uning hisobiga yozib bo'lmaydi, rollback bajarilmadi"
        );
      }
    } else {
      if (hq && debit.branchId === hq) {
        return (
          "Qo'shimcha xarajat qatori bosh ofisga yozilgan — kuryer qarzini " +
          "avtomatik yozib bo'lmaydi, rollback bajarilmadi"
        );
      }
      if (current !== debit.branchId) {
        return (
          'Kuryer endi boshqa filialda (yoki filialga biriktirilmagan) — ' +
          "qo'shimcha xarajat qarzini uning hisobiga yozib bo'lmaydi, " +
          'rollback bajarilmadi'
        );
      }
    }
    const carry = params.courierCarryOf(debit.courierId);
    if (
      carry &&
      toTiyin(carry.amount) !== 0 &&
      norm(carry.branchId) !== debit.branchId
    ) {
      return 'Kuryerda boshqa filialga tegishli qoldiq bor — rollback bajarilmadi';
    }
  }
  return null;
}
