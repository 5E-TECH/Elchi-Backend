import type { TransferShape } from './payment-correction/payment-correction.rules';

/**
 * (2026-12-17, Dilshod) «Marketga o'tkazma» (`click_to_market`) tafsilotida
 * QARSHI TOMON: filial / kuryer kassasidagi yozuvda pul QAYSI MARKETGA
 * o'tkazilgani, market kassasidagi yozuvda pul KIMDAN tushgani (filial va
 * uning menejeri yoki kuryer). Ilgari oyna filial oyog'ida yozuvni kiritgan
 * xodimni («Qayerga»), market oyog'ida marketning o'zini ko'rsatardi.
 *
 * Bitta o'tkazmaning hamma oyog'i bir `transfer_id` va bir summada
 * (`classifyTransfer` boshqacha guruhni rad etadi) — ikkala oynadagi summa
 * bir xil.
 */
export type MarketTransferVariant =
  'courier_click' | 'courier_click_branch' | 'branch_click_market';

/**
 * Ochilgan yozuv o'tkazmaning qaysi oyog'i:
 *  - `payer` — pulni o'tkazgan kassa (filial kassasi C da, kuryer kassasi);
 *  - `market` — market kassasi;
 *  - `trace` — oraliq iz (MAIN ning +X/−X, A da filialning +X/−X).
 */
export type MarketTransferLeg = 'payer' | 'market' | 'trace';

export interface MarketTransferPerson {
  id: string;
  name: string | null;
  phone_number: string | null;
}

export interface MarketTransferView {
  variant: MarketTransferVariant;
  leg: MarketTransferLeg;
  amount: number;
  /** Pul o'tkazilgan market (market foydalanuvchisi). */
  market: MarketTransferPerson;
  /** Pul kimdan tushdi. */
  from: {
    kind: 'branch' | 'courier';
    id: string;
    name: string | null;
    /** Kuryer telefoni; filialda — filial telefoni (bo'lsa). */
    phone_number: string | null;
    /** Filial menejeri (hozirgi, faol) — faqat `kind: 'branch'`. */
    manager: MarketTransferPerson | null;
    /** A (`courier_click_branch`): pul o'tgan filial; boshqasida `null`. */
    via_branch: { id: string; name: string | null } | null;
  };
}

export interface MarketTransferIds {
  variant: MarketTransferVariant;
  leg: MarketTransferLeg;
  amount: number;
  market_id: string;
  /** Kuryer (kuryer to'lovi) — aks holda `null`. */
  courier_id: string | null;
  /** C — pulni o'tkazgan filial; A — pul o'tgan filial; B da `null`. */
  branch_id: string | null;
}

const MARKET_TRANSFER_VARIANTS: ReadonlySet<string> =
  new Set<MarketTransferVariant>([
    'courier_click',
    'courier_click_branch',
    'branch_click_market',
  ]);

/**
 * Shakl + ochilgan yozuv id si → so'raladigan id lar (qo'shimcha DB
 * so'rovisiz). `click_to_market` bo'lmagan / shakli topilmagan — `null`.
 */
export function marketTransferIds(
  shape: TransferShape | null,
  historyId: string,
): MarketTransferIds | null {
  if (
    !shape ||
    !shape.clickToMarket ||
    !MARKET_TRANSFER_VARIANTS.has(shape.variant) ||
    !shape.marketLeg
  ) {
    return null;
  }
  const variant = shape.variant as MarketTransferVariant;
  const id = String(historyId);
  const payerLeg =
    variant === 'branch_click_market' ? shape.branchLeg : shape.courierLeg;
  const leg: MarketTransferLeg =
    payerLeg && String(payerLeg.id) === id
      ? 'payer'
      : String(shape.marketLeg.id) === id
        ? 'market'
        : 'trace';
  const branchId =
    variant === 'branch_click_market'
      ? (shape.branchLeg?.cashbox?.user_id ?? null)
      : variant === 'courier_click_branch'
        ? (shape.receiverLeg?.cashbox?.user_id ?? null)
        : null;
  const courierId =
    variant === 'branch_click_market'
      ? null
      : (shape.courierLeg?.cashbox?.user_id ?? null);
  return {
    variant,
    leg,
    amount: shape.amount,
    market_id: String(shape.marketLeg.cashbox.user_id),
    courier_id: courierId != null ? String(courierId) : null,
    branch_id: branchId != null ? String(branchId) : null,
  };
}

export interface MarketTransferLookup {
  users: Map<
    string,
    { name?: string | null; phone_number?: string | null } | null
  >;
  /** `branch.contact` javobi (fail-open — `null`). */
  branch: {
    name: string | null;
    phone_number: string | null;
    manager: MarketTransferPerson | null;
  } | null;
}

const text = (value: unknown) =>
  typeof value === 'string' && value.trim() ? value.trim() : null;

/** Id lar + topilgan ism/telefon → `market_transfer` (topilmagani `null`). */
export function buildMarketTransferView(
  ids: MarketTransferIds,
  lookup: MarketTransferLookup,
): MarketTransferView {
  const person = (id: string): MarketTransferPerson => {
    const user = lookup.users.get(id) ?? null;
    return {
      id,
      name: text(user?.name),
      phone_number: text(user?.phone_number),
    };
  };
  const branchName = text(lookup.branch?.name);
  const from: MarketTransferView['from'] =
    ids.variant === 'branch_click_market' && ids.branch_id
      ? {
          kind: 'branch',
          id: ids.branch_id,
          name: branchName,
          phone_number: text(lookup.branch?.phone_number),
          manager: lookup.branch?.manager
            ? {
                id: String(lookup.branch.manager.id),
                name: text(lookup.branch.manager.name),
                phone_number: text(lookup.branch.manager.phone_number),
              }
            : null,
          via_branch: null,
        }
      : {
          kind: 'courier',
          ...person(String(ids.courier_id ?? '')),
          manager: null,
          via_branch:
            ids.variant === 'courier_click_branch' && ids.branch_id
              ? { id: ids.branch_id, name: branchName }
              : null,
        };
  return {
    variant: ids.variant,
    leg: ids.leg,
    amount: ids.amount,
    market: person(ids.market_id),
    from,
  };
}
