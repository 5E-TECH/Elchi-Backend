/**
 * «TOPSHIRISH» HOLATI — qaysi buyurtma puli bo'g'inning keyingi tomoniga
 * (kuryer → filial / HQ, filial → HQ) yetib borgan, qaysi biri qisman,
 * qaysi biri hali yo'q. FAQAT O'QISH, pulga tegmaydi (ega, 2026-12-07).
 *
 * Daftar qatorlari to'liq yopiladi (qisman yopilmaydi): `runFifoSettlement`
 * topshirilgan summani ENG ESKI ochiq qatordan boshlab yopadi, sig'magan
 * qismi bo'g'inning qoldig'iga (`order_settlement_carry`) yoziladi. Demak
 * «qisman topshirilgan» buyurtma — qoldiq qisman qoplab turgan navbatdagi
 * qator. Bu modul aynan o'sha FIFO'ni (lump-sum = 0, ya'ni «hozir yangi
 * pul kelmasa») butun tiyinda takrorlaydi:
 *
 *   • qatorlar `createdAt, id` tartibida (FIFO bilan AYNI);
 *   • manfiy oyoq — KREDIT: faqat navbatdagi qator sig'masa, eng eskisidan
 *     boshlab tortiladi; tortilgan, lekin qator baribir sig'magan kredit
 *     sarflanmaydi;
 *   • oyog'i sig'magan birinchi musbat qatorda to'xtaydi (oldinga sakramaydi);
 *     0 so'mlik oyoq bepul o'tadi.
 *
 * Moslik `order-service.handover-coverage.pg.spec.ts` da HAQIQIY FIFO bilan
 * solishtiriladi (tasodifiy holatlar).
 *
 * Asosiy ayniyat (`coverageIdentityHolds`, har natijada tekshiriladi):
 *   jami qarz = Σ oyoqlar − qoldiq
 *             = Σ ochiq qism (qoplanmagan) + Σ sarflanmagan kreditlar
 *               + qarz (manfiy qoldiq) − ortiqcha
 */

/** Bitta daftar qatori (bo'g'in nuqtai nazaridan oyog'i bilan). */
export interface HandoverLedgerRow {
  /** `order_settlement.id`. */
  id: string;
  order_id: string;
  /** FIFO tartibi uchun. */
  createdAt: Date | string;
  /** Bu bo'g'indagi oyoq (so'm, ishorali): kuryer — `courier_amount`, filial — `branchToHqLeg`. */
  leg: number;
}

export type HandoverRowState =
  /** Oyoq to'liq qoplangan: oldindan topshirilgan qoldiq yetadi (keyingi to'lovda yopiladi). */
  | 'covered'
  /** Qoldiq qisman qoplaydi — FIFO navbatidagi birinchi sig'magan qator. */
  | 'partial'
  /** Hali hech narsa topshirilmagan. */
  | 'open'
  /** 0 so'mlik oyoq — topshiriladigan pul yo'q. */
  | 'zero'
  /** Manfiy oyoq (kredit) — qoplangan qatorlar uchun tortilgan. */
  | 'credit_used'
  /** Manfiy oyoq (kredit) — hali tortilmagan (qarzni kamaytirib turibdi). */
  | 'credit_open';

export interface HandoverRowCoverage {
  id: string;
  order_id: string;
  /** Oyoq, so'm. */
  leg: number;
  /** Qoldiq qoplagan qism, so'm (musbat qatorlarda 0…leg; kreditlarda 0). */
  covered: number;
  /** Hali topshirilishi kerak bo'lgan qism, so'm (`leg − covered`; tortilgan kreditda 0). */
  open: number;
  state: HandoverRowState;
  /**
   * FIFO hozir (yangi pulsiz) shu qatorni yopadimi: qoplangan, tortilgan kredit
   * va navbat to'xtagan joydan OLDINGI 0 so'mlik qator. To'xtagan joydan
   * keyingi 0 so'mlik qator ochiq qoladi (FIFO `break` qiladi).
   */
  settles: boolean;
}

export interface HandoverCoverage {
  rows: HandoverRowCoverage[];
  /** Kirish qoldig'i (ishorali): musbat — oldindan topshirilgan, manfiy — qarz. */
  carry: number;
  /** Barcha musbat qatorlar qoplangandan keyin ortib qolgan qoldiq (≥ 0). */
  leftover: number;
  /** Manfiy qoldiqning (qarz) kreditlar bilan ham yopilmagan qismi (≥ 0). */
  debt: number;
  /** Jami topshirilishi kerak: Σ oyoqlar − qoldiq. */
  total: number;
}

const tiyin = (value: unknown): number =>
  Math.round((Number(value ?? 0) || 0) * 100);
const som = (value: number): number => value / 100;

const createdAtMs = (value: Date | string): number => {
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
};

/** FIFO tartibi: `createdAt ASC, id ASC` (id — son satri, BigInt bilan solishtiriladi). */
export function compareFifo(
  a: Pick<HandoverLedgerRow, 'createdAt' | 'id'>,
  b: Pick<HandoverLedgerRow, 'createdAt' | 'id'>,
): number {
  const byTime = createdAtMs(a.createdAt) - createdAtMs(b.createdAt);
  if (byTime !== 0) return byTime;
  const ida = /^\d+$/.test(a.id) ? BigInt(a.id) : null;
  const idb = /^\d+$/.test(b.id) ? BigInt(b.id) : null;
  if (ida !== null && idb !== null) return ida < idb ? -1 : ida > idb ? 1 : 0;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * Qoldiq (`carry`) qaysi qatorlarni qoplashini hisoblaydi — `runFifoSettlement`
 * ning lump-sum = 0 dagi aynan takrori (yuqoridagi izoh). Kiruvchi tartib
 * muhim emas — ichida FIFO tartibiga saralanadi.
 */
export function simulateCarryCoverage(
  input: readonly HandoverLedgerRow[],
  carry: number,
): HandoverCoverage {
  const rows = [...input].sort(compareFifo);
  const credits = rows.filter((row) => tiyin(row.leg) < 0);
  const payables = rows.filter((row) => tiyin(row.leg) >= 0);
  const result = new Map<string, HandoverRowCoverage>();
  const put = (
    row: HandoverLedgerRow,
    coveredTiyin: number,
    state: HandoverRowState,
    settles = false,
  ) => {
    const legTiyin = tiyin(row.leg);
    result.set(row.id, {
      id: row.id,
      order_id: row.order_id,
      leg: som(legTiyin),
      covered: som(coveredTiyin),
      open: som(
        state === 'credit_used'
          ? 0
          : state === 'credit_open'
            ? legTiyin
            : legTiyin - coveredTiyin,
      ),
      state,
      settles,
    });
  };

  const carryTiyin = tiyin(carry);
  let remaining = carryTiyin;
  let stoppedAt = -1;
  for (let index = 0; index < payables.length; index += 1) {
    const row = payables[index];
    const leg = tiyin(row.leg);
    const pulled: HandoverLedgerRow[] = [];
    while (leg > remaining && credits.length) {
      const credit = credits.shift() as HandoverLedgerRow;
      pulled.push(credit);
      remaining -= tiyin(credit.leg);
    }
    if (leg > remaining && leg > 0) {
      // FIFO: tortilgan kreditlar YOZILMAYDI — ular ochiq qoladi.
      for (const credit of pulled.reverse()) {
        credits.unshift(credit);
        remaining += tiyin(credit.leg);
      }
      stoppedAt = index;
      break;
    }
    for (const credit of pulled) put(credit, 0, 'credit_used', true);
    put(row, leg, leg === 0 ? 'zero' : 'covered', true);
    remaining -= leg;
  }

  if (stoppedAt >= 0) {
    // Navbatdagi qatorni qoldiq qisman qoplaydi (musbat bo'lsa).
    const row = payables[stoppedAt];
    const partial = Math.max(remaining, 0);
    put(row, partial, partial > 0 ? 'partial' : 'open');
    for (const rest of payables.slice(stoppedAt + 1)) {
      const leg = tiyin(rest.leg);
      put(rest, 0, leg === 0 ? 'zero' : 'open');
    }
  }
  for (const credit of credits) put(credit, 0, 'credit_open');

  const legsTiyin = rows.reduce((sum, row) => sum + tiyin(row.leg), 0);
  // To'xtagan bo'lsa musbat qoldiq qisman qatorga ketgan — ortiqcha yo'q.
  const leftoverTiyin = stoppedAt >= 0 ? 0 : Math.max(remaining, 0);
  // Manfiy qoldiq (T6 qarzi) — kreditlar bilan ham yopilmagan qismi.
  const debtTiyin = Math.max(-remaining, 0);
  return {
    rows: rows.map((row) => result.get(row.id) as HandoverRowCoverage),
    carry: som(carryTiyin),
    leftover: som(leftoverTiyin),
    debt: som(debtTiyin),
    total: som(legsTiyin - carryTiyin),
  };
}

/**
 * Asosiy ayniyat (testlar va javobdan oldin tekshiruv uchun), tiyinda:
 *   total = Σ open + debt − leftover
 * (`open` — musbat qatorlarning qoplanmagan qismi va sarflanmagan kreditlar).
 */
export function coverageIdentityHolds(coverage: HandoverCoverage): boolean {
  const openTiyin = coverage.rows.reduce(
    (sum, row) => sum + tiyin(row.open),
    0,
  );
  return (
    tiyin(coverage.total) ===
    openTiyin + tiyin(coverage.debt) - tiyin(coverage.leftover)
  );
}
