import {
  WEB_ROUTES,
  type AiAdvisorCandidate,
  type AiAdvisorCashboxRef,
} from '@app/common';

/** Bo'lim yo'llari — yagona manba `WEB_ROUTES` (FE route-map bilan solishtiriladi). */
const shiftHref = (id: string) =>
  WEB_ROUTES.shiftReport.replace(':id', encodeURIComponent(id));
const cashDetailHref = (ownerId: string) =>
  WEB_ROUTES.cashDetail.replace(':id', encodeURIComponent(ownerId));

/**
 * BE-5 — server matnlari (`title`) va bo'limga havolalar (§5.1, §5.6,
 * §9.3, §10). FE asosan `rule_key + facts` dan i18n bilan quradi; `title`
 * — Telegram/inbox bilan bir xil o'zbekcha zaxira matn.
 *
 * ⚠️ PII yo'q: telefon, chek oluvchi/to'lovchi ismi matnga kirmaydi.
 */

export const TITLE_MAX = 200;
const MINUS = '−';

/** «1 024 000», «−18 000» (guruhlar bo'sh joy bilan, so'mgacha yaxlit). */
export function formatSom(value: number | null | undefined): string {
  const n = Math.round(Number(value ?? 0));
  const abs = Math.abs(n)
    .toString()
    .replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
  return n < 0 ? `${MINUS}${abs}` : abs;
}

/** `YYYY-MM-DD` → «20.10.2026». */
export function formatDay(day: unknown): string {
  const m =
    typeof day === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(day) : null;
  return m ? `${m[3]}.${m[2]}.${m[1]}` : '';
}

/** Koeffitsiyent «3,4». */
export function formatRatio(value: unknown): string {
  const n = Number(value);
  return Number.isFinite(n) ? n.toFixed(1).replace('.', ',') : '';
}

export interface AdvisorLink {
  kind: string;
  href: string;
  entity_id: string | null;
  primary: boolean;
}

const nameOf = (ref: unknown, fallback: string): string => {
  const r = ref as { name?: unknown; id?: unknown } | null | undefined;
  if (r && typeof r.name === 'string' && r.name.trim()) return r.name.trim();
  if (r && (typeof r.id === 'string' || typeof r.id === 'number'))
    return `#${String(r.id)}`;
  return fallback;
};

/** «Samarqand filiali kassasi» → «…kassasida» (§4.2 sarlavha namunasi). */
const inCashbox = (ref: unknown): string => {
  const name = nameOf(ref, '');
  if (!name) return 'Kassada';
  if (/kassa$/i.test(name)) return `${name}da`;
  if (/kassasi$/i.test(name)) return `${name}da`;
  return `${name} kassasida`;
};

const clip = (s: string) =>
  s.length > TITLE_MAX ? `${s.slice(0, TITLE_MAX - 1)}…` : s;

/** Ogohlantirish sarlavhasi (§5.1 `title`). */
export function advisorTitle(c: AiAdvisorCandidate): string {
  const f = c.facts;
  const ruleKey: string = c.rule_key;
  switch (c.rule_key) {
    case 'R1': {
      // §4.2/§7.2: «Samarqand filiali kassasida 3 smena ketma-ket kamomad:
      // −445 000 so'm» / «… smena kamomadi: −120 000 so'm». Ketma-ketlikda
      // N va summa — uzluksiz manfiy qator (birlashgan yakka kamomadlarsiz).
      const where = inCashbox(f.cashbox);
      if (f.trigger === 'consecutive_negative') {
        const n = Number(f.streak_length ?? f.shifts_count);
        const sum = Number(f.streak_total ?? f.total_difference);
        return clip(
          `${where} ${n} smena ketma-ket kamomad: ${formatSom(sum)} so'm`,
        );
      }
      return clip(
        `${where} smena kamomadi: ${formatSom(Number(f.last_difference))} so'm`,
      );
    }
    case 'R3': {
      const where = nameOf(f.branch ?? f.cashbox, 'Kassa');
      const category = nameOf(f.category, 'xarajat');
      const ratio = formatRatio(f.ratio_to_median);
      // scope=category — statistika butun tizim bo'yicha (openapi FactsR3.scope).
      const basis =
        f.scope === 'category' ? "tizim bo'yicha odatdagidan" : 'odatdagidan';
      return clip(
        `${where} · ${category}: ${formatSom(Number(f.amount))} so'm${ratio ? ` — ${basis} ${ratio} barobar` : ''}`,
      );
    }
    case 'R2': {
      const courier = nameOf(f.courier, 'Kuryer');
      return clip(
        f.trigger === 'growth'
          ? `${courier}: ${formatSom(Number(f.balance))} so'm — qarz ${Number(f.growth_days)} kun ketma-ket o'sgan`
          : `${courier}: ${formatSom(Number(f.balance))} so'm, ${Number(f.days_without_handover)} kundan beri topshirilmagan`,
      );
    }
    case 'R4':
      return clip(
        `${nameOf(f.market, 'Market')}: ${Number(f.days_without_payout)} kundan beri to'lov yo'q, qarz ${formatSom(Number(f.debt))} so'm`,
      );
    case 'R5':
      return clip(
        `${nameOf(f.branch, 'Filial')} kassasida ${formatSom(Number(f.balance))} so'm — bosh ofisga ${Number(f.days_without_transfer)} kundan beri o'tkazma yo'q`,
      );
    case 'R7':
      return clip(r7Sentence(f));
    case 'R8':
      return clip(
        `${formatDay(f.from)}–${formatDay(f.to)}: ${Number(f.count)} ta tuzatish${
          f.ratio
            ? ` — 30 kunlik o'rtachadan ${formatRatio(f.ratio)} barobar`
            : ''
        }`,
      );
    case 'R6':
      return clip(
        f.period === 'week'
          ? `${formatDay(f.from)}–${formatDay(f.to)} haftasida sof foyda ${formatSom(Number(f.net))} so'm`
          : `${formatDay(f.from)} kuni sof foyda ${formatSom(Number(f.net))} so'm`,
      );
    default:
      return clip(`Ogohlantirish ${ruleKey}`);
  }
}

const KIND_LABELS: Record<string, string> = {
  manual_expense: 'chek',
  courier_to_hq: "kuryer → bosh ofis o'tkazma cheki",
  branch_to_hq: "filial → bosh ofis o'tkazma cheki",
};

/**
 * R7 matni (sarlavha va bildirishnoma uchun bitta manba, #653 review):
 * - karta: kassir xatosi (AI o'qigan ≠ kiritilgan) yoki haqiqiy farq
 *   (AI o'qigan ≠ tizimdagi), rasm boshqa kartadan — alohida;
 * - chek: valyuta so'm emas — summa solishtirilmaydi; karta farqi chek
 *   turiga qarab (o'tkazma — «Pul HQ kartasiga tushmagan»).
 * PII yo'q: oluvchi/to'lovchi ismi ishlatilmaydi.
 */
export function r7Sentence(f: Record<string, unknown>): string {
  const som = (v: unknown) => `${formatSom(Number(v))} so'm`;
  const mismatch = Array.isArray(f.mismatch) ? (f.mismatch as unknown[]) : [];
  const parts: string[] = [];
  if (f.source === 'card_balance') {
    const head = `${nameOf(f.cashbox, 'Kassa')} · ${nameOf(f.card, 'karta')}`;
    const diff = Number(f.difference ?? 0);
    const sys =
      f.system_difference === null || f.system_difference === undefined
        ? null
        : Number(f.system_difference);
    if (mismatch.includes('amount') && sys !== null) {
      // Haqiqiy farq (ega qarori): AI o'qigan vs tizimdagi; kassir boshqa
      // raqam kiritgan bo'lsa — qo'shimcha.
      parts.push(
        `AI o'qigan ${som(f.read_amount)}, tizimda ${som(f.expected_balance)} (${som(sys)})` +
          (Math.abs(diff) > 1 ? `, kiritilgan ${som(f.entered_amount)}` : ''),
      );
    } else if (mismatch.includes('amount')) {
      parts.push(
        `kiritilgan ${som(f.entered_amount)}, AI o'qigan ${som(f.read_amount)} (${som(diff)})`,
      );
    }
    if (mismatch.includes('card')) parts.push('rasm boshqa kartaniki');
    return `${head}: ${parts.join('; ') || "karta qoldig'ida farq"}`;
  }
  const op = f.operation as { category_name?: unknown } | null | undefined;
  const kind =
    typeof f.receipt_kind === 'string' ? f.receipt_kind : 'manual_expense';
  const label =
    kind === 'manual_expense' &&
    typeof op?.category_name === 'string' &&
    op.category_name
      ? op.category_name
      : (KIND_LABELS[kind] ?? 'chek');
  const head = `${nameOf(f.branch ?? f.cashbox, 'Kassa')} · ${label}`;
  if (mismatch.includes('currency')) {
    const original =
      f.read_amount_original === null || f.read_amount_original === undefined
        ? ''
        : `${formatSom(Number(f.read_amount_original))} `;
    const cur =
      typeof f.read_currency === 'string' && f.read_currency
        ? f.read_currency
        : 'valyuta';
    parts.push(
      `chek so'mda emas (${original}${cur}), kiritilgan ${som(f.entered_amount)}`,
    );
  } else if (mismatch.includes('amount')) {
    const diff =
      f.difference === null || f.difference === undefined
        ? ''
        : ` (${som(f.difference)})`;
    parts.push(
      `kiritilgan ${som(f.entered_amount)}, chekda ${som(f.read_amount)}${diff}`,
    );
  }
  if (mismatch.includes('card')) {
    parts.push(
      kind === 'manual_expense'
        ? "To'lov filial kartasidan emas"
        : 'Pul bosh ofis kartasiga tushmagan',
    );
  }
  return `${head}: ${parts.join('. ') || 'chekda farq bor'}`;
}

/** `operation` havolasi: tarix qatori (FE `?history=`, Q11). */
export function operationHref(
  cashbox: AiAdvisorCashboxRef | undefined,
  historyId: string,
): string {
  if (cashbox?.type === 'branch') {
    return `${cashDetailHref(cashbox.owner_id)}?type=branch&history=${encodeURIComponent(historyId)}`;
  }
  return `${WEB_ROUTES.mainCashbox}?history=${encodeURIComponent(historyId)}`;
}

/** Bo'limga havolalar (§5.6). Bittasi `primary`. Pul amali yo'q. */
export function advisorLinks(c: AiAdvisorCandidate): AdvisorLink[] {
  const f = c.facts;
  switch (c.rule_key) {
    case 'R1': {
      const links: AdvisorLink[] = [];
      const shiftId =
        typeof f.last_shift_id === 'string' ? f.last_shift_id : null;
      if (shiftId) {
        links.push({
          kind: 'shift_report',
          href: shiftHref(shiftId),
          entity_id: shiftId,
          primary: true,
        });
      }
      const cb = f.cashbox as AiAdvisorCashboxRef | undefined;
      if (cb?.type === 'branch') {
        links.push({
          kind: 'branch_cashbox',
          href: `${cashDetailHref(cb.owner_id)}?type=branch`,
          entity_id: cb.owner_id,
          primary: !shiftId,
        });
      } else {
        links.push({
          kind: 'main_cashbox',
          href: WEB_ROUTES.mainCashbox,
          entity_id: null,
          primary: !shiftId,
        });
      }
      return links;
    }
    case 'R2':
    case 'R4':
    case 'R5': {
      const id = c.subject.id;
      if (!id) return [];
      const [kind, type] =
        c.rule_key === 'R2'
          ? ['courier_cashbox', 'courier']
          : c.rule_key === 'R4'
            ? ['market_cashbox', 'market']
            : ['branch_cashbox', 'branch'];
      return [
        {
          kind,
          href: `/payments/cash-detail/${id}?type=${type}`,
          entity_id: id,
          primary: true,
        },
      ];
    }
    case 'R3': {
      const id = typeof f.history_id === 'string' ? f.history_id : '';
      return id
        ? [
            {
              kind: 'operation',
              href: operationHref(
                f.cashbox as AiAdvisorCashboxRef | undefined,
                id,
              ),
              entity_id: id,
              primary: true,
            },
          ]
        : [];
    }
    case 'R7': {
      if (f.source === 'card_balance') {
        const shift = f.shift as { id?: unknown } | null | undefined;
        const id = typeof shift?.id === 'string' ? shift.id : '';
        return id
          ? [
              {
                kind: 'shift_report',
                href: `/payments/shifts/${id}`,
                entity_id: id,
                primary: true,
              },
            ]
          : [];
      }
      const op = f.operation as { history_id?: unknown } | null | undefined;
      const id = typeof op?.history_id === 'string' ? op.history_id : '';
      return id
        ? [
            {
              kind: 'operation',
              href: operationHref(
                f.cashbox as AiAdvisorCashboxRef | undefined,
                id,
              ),
              entity_id: id,
              primary: true,
            },
          ]
        : [];
    }
    case 'R8':
      // Q12: sukut — asosiy kassa sahifasi.
      return [
        {
          kind: 'corrections',
          href: '/payments/main-cashbox',
          entity_id: null,
          primary: true,
        },
      ];
    case 'R6': {
      const from = typeof f.from === 'string' ? f.from : '';
      const to = typeof f.to === 'string' ? f.to : '';
      return [
        {
          kind: 'financial_balance',
          href: `${WEB_ROUTES.financialBalance}?tab=history&financialBalanceHistoryFrom=${from}&financialBalanceHistoryTo=${to}`,
          entity_id: null,
          primary: true,
        },
      ];
    }
    default:
      return [];
  }
}

/** Dalil qatorlariga `href` (finance `null` qaytaradi — yo'l ai-service'da). */
export function withEvidenceHrefs(
  c: AiAdvisorCandidate,
): Record<string, unknown> {
  if (c.rule_key === 'R5') {
    const branchId = c.subject.id ?? '';
    const transfers =
      (c.evidence.transfers as Array<Record<string, unknown>> | undefined) ??
      [];
    return {
      ...c.evidence,
      transfers: transfers.map((r) => ({
        ...r,
        href:
          typeof r.history_id === 'string' && branchId
            ? `/payments/cash-detail/${branchId}?type=branch&history=${r.history_id}`
            : null,
      })),
    };
  }
  if (c.rule_key !== 'R3') return c.evidence;
  const cashbox = c.facts.cashbox as AiAdvisorCashboxRef | undefined;
  const rows =
    (c.evidence.rows as Array<Record<string, unknown>> | undefined) ?? [];
  return {
    ...c.evidence,
    // Har qator O'Z kassasi bilan (finance `cashbox` — ichki, REST'da yo'q).
    rows: rows.map(({ cashbox: own, ...r }) => ({
      ...r,
      href:
        typeof r.history_id === 'string'
          ? operationHref(
              (own as AiAdvisorCashboxRef | undefined) ?? cashbox,
              r.history_id,
            )
          : null,
    })),
  };
}
