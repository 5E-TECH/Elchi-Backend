import { crmList, crmText } from './crm-adapter';
import type { CrmInboundDealEvent, CrmProvider } from './crm.types';

/**
 * CRM XABARINI O'QISH — amoCRM va Bitrix24 webhooklari
 * `application/x-www-form-urlencoded` (PHP uslubidagi kalitlar:
 * `leads[status][0][id]=…`), ba'zi proksi/sinovlar esa JSON yuboradi.
 * Ikkalasi ham bir xil ichma-ich obyektga keltiriladi.
 *
 * ⚠️ Prototip ifloslanishi: `__proto__` / `constructor` / `prototype`
 * kalitlari tashlanadi, natija obyektlari `Object.create(null)` emas, lekin
 * faqat o'z kalitlari bilan to'ldiriladi. Juftlar soni va chuqurlik
 * cheklangan (katta xabar — gateway'da 64 KB chegara bor).
 */

const MAX_PAIRS = 5000;
const MAX_DEPTH = 8;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
/** Bitta xabardan ko'pi bilan shuncha bitim olinadi. */
export const CRM_MAX_DEALS_PER_WEBHOOK = 100;

/** `a[b][0][c]` → `['a','b','0','c']`; noto'g'ri kalit → `null`. */
function splitBracketKey(key: string): string[] | null {
  const head = /^([^[\]]+)/.exec(key);
  if (!head) return null;
  const parts = [head[1]];
  const rest = key.slice(head[1].length);
  const re = /\[([^[\]]*)\]/g;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(rest))) {
    if (m.index !== consumed) return null;
    consumed = m.index + m[0].length;
    parts.push(m[1]);
  }
  if (consumed !== rest.length) return null;
  return parts;
}

export function parseFormBody(text: string): Record<string, unknown> {
  const root: Record<string, unknown> = {};
  const params = new URLSearchParams(text);
  let count = 0;
  for (const [key, value] of params) {
    if (++count > MAX_PAIRS) break;
    const parts = splitBracketKey(key);
    if (!parts || parts.length > MAX_DEPTH) continue;
    if (parts.some((p) => FORBIDDEN_KEYS.has(p))) continue;
    let node: Record<string, unknown> = root;
    for (let i = 0; i < parts.length; i++) {
      // Bo'sh kalit (`a[]`) — massivga qo'shish: navbatdagi raqam.
      const part =
        parts[i] === '' ? String(Object.keys(node).length) : parts[i];
      if (i === parts.length - 1) {
        node[part] = value;
        break;
      }
      const next = node[part];
      if (!next || typeof next !== 'object') {
        node[part] = {};
      }
      node = node[part] as Record<string, unknown>;
    }
  }
  return root;
}

/**
 * Xom tana → obyekt yoki `null` (o'qib bo'lmadi). JSON — `Content-Type`
 * JSON bo'lsa yoki tana `{`/`[` bilan boshlansa; qolgani — form.
 */
export function parseCrmWebhookBody(
  raw: Buffer | string,
  contentType?: string | null,
): Record<string, unknown> | null {
  const text = (Buffer.isBuffer(raw) ? raw.toString('utf8') : raw).trim();
  if (!text) return null;
  const looksJson =
    /json/i.test(contentType ?? '') ||
    text.startsWith('{') ||
    text.startsWith('[');
  if (looksJson) {
    try {
      const parsed: unknown = JSON.parse(text);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  const parsed = parseFormBody(text);
  return Object.keys(parsed).length ? parsed : null;
}

export interface ParsedCrmWebhook {
  events: CrmInboundDealEvent[];
  /** amoCRM `account[subdomain]` — sozlangan akkauntga mosligini tekshirish. */
  amo_subdomain?: string | null;
  /** Bitrix24 `auth[application_token]` / `auth[domain]`. */
  bitrix_application_token?: string | null;
  bitrix_domain?: string | null;
}

/**
 * amoCRM: `leads[add|status|update][i]` → bitim hodisalari. Bir xabarda
 * bitta bitim bir necha marta kelsa — oxirgisi (eng yangi holat) qoladi.
 */
function extractAmo(body: Record<string, unknown>): ParsedCrmWebhook {
  const leads = (body.leads ?? null) as Record<string, unknown> | null;
  const byDeal = new Map<string, CrmInboundDealEvent>();
  if (leads && typeof leads === 'object') {
    for (const kind of ['add', 'update', 'status'] as const) {
      for (const item of crmList(leads[kind])) {
        const row = item as Record<string, unknown> | null;
        const dealId = crmText(row?.id);
        if (!dealId || !/^\d{1,20}$/.test(dealId)) continue;
        byDeal.set(dealId, {
          deal_id: dealId,
          event: kind,
          stage_id: crmText(row?.status_id),
          pipeline_id: crmText(row?.pipeline_id),
        });
      }
    }
  }
  const account = body.account as Record<string, unknown> | undefined;
  return {
    events: [...byDeal.values()].slice(0, CRM_MAX_DEALS_PER_WEBHOOK),
    amo_subdomain: crmText(account?.subdomain),
  };
}

/** Bitrix24: `event=ONCRMDEALADD|ONCRMDEALUPDATE&data[FIELDS][ID]=…`. */
function extractBitrix(body: Record<string, unknown>): ParsedCrmWebhook {
  const auth = (body.auth ?? null) as Record<string, unknown> | null;
  const eventName = (crmText(body.event) ?? '').toUpperCase();
  const data = (body.data ?? null) as Record<string, unknown> | null;
  const fields = (data?.FIELDS ?? null) as Record<string, unknown> | null;
  const dealId = crmText(fields?.ID);
  const event =
    eventName === 'ONCRMDEALADD'
      ? 'add'
      : eventName === 'ONCRMDEALUPDATE'
        ? 'update'
        : null;
  return {
    events:
      event && dealId && /^\d{1,20}$/.test(dealId)
        ? [{ deal_id: dealId, event }]
        : [],
    bitrix_application_token: crmText(auth?.application_token),
    bitrix_domain: crmText(auth?.domain),
  };
}

export function extractCrmWebhookEvents(
  provider: CrmProvider,
  body: Record<string, unknown>,
): ParsedCrmWebhook {
  return provider === 'amocrm' ? extractAmo(body) : extractBitrix(body);
}
