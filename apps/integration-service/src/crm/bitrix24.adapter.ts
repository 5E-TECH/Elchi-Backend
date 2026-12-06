import { CrmApiError, CrmHttpClient } from './crm-http';
import { type CrmAdapter, crmList, crmText } from './crm-adapter';
import type {
  CrmDeal,
  CrmField,
  CrmPipeline,
  CrmValue,
} from './crm.types';

/**
 * Bitrix24 adapteri — do'kon bergan KIRUVCHI webhook havolasi orqali
 * (`https://<portal>/rest/<user>/<kalit>/<usul>.json`, `crm` ruxsati bilan).
 *
 * Havolalar (`field_map` qiymatlari):
 *   `deal.TITLE`, `deal.OPPORTUNITY`, `deal.COMMENTS`, `deal.UF_CRM_…`,
 *   `contact.NAME`, `contact.LAST_NAME`, `contact.FULL_NAME` (ism + familiya),
 *   `contact.PHONE` (birinchi), `contact.PHONE.2`, `contact.ADDRESS`,
 *   `contact.UF_CRM_…`, `products` (bitim mahsulot qatorlari).
 * Ro'yxat (`enumeration`) maydonida bitim faqat variant ID'sini saqlaydi —
 * `values` da variant MATNI, `raw` da ID (maydonlar ro'yxati 10 daqiqa
 * keshlanadi).
 *
 * ⚠️ Chiquvchi webhook (ONCRMDEALADD/UPDATE) API orqali o'rnatilmaydi —
 * Bitrix24 buni faqat UI'da qo'lda qilishga ruxsat beradi
 * (`installWebhook` → `false`, yo'riqnoma `CRM_GUIDE.md`).
 *
 * Tezlik: Bitrix24 ~2 so'rov/soniya — `CrmHttpClient` 500 ms oraliq bilan.
 */

type BitrixFieldMeta = Record<
  string,
  {
    type?: string;
    title?: string;
    formLabel?: string;
    listLabel?: string;
    items?: Array<{ ID?: unknown; VALUE?: unknown }>;
    isMultiple?: boolean;
  }
>;

const FIELDS_CACHE_TTL_MS = 10 * 60 * 1000;
const fieldsCache = new Map<string, { at: number; meta: BitrixFieldMeta }>();

/** Testlar uchun. */
export function resetBitrixFieldsCache(): void {
  fieldsCache.clear();
}

const DEAL_STANDARD_FIELDS: Array<[string, string]> = [
  ['TITLE', 'Bitim nomi'],
  ['OPPORTUNITY', 'Summa'],
  ['COMMENTS', 'Izoh'],
  ['SOURCE_DESCRIPTION', "Manba haqida qo'shimcha"],
];

const CONTACT_STANDARD_FIELDS: Array<[string, string]> = [
  ['FULL_NAME', 'Ism va familiya'],
  ['NAME', 'Ism'],
  ['LAST_NAME', 'Familiya'],
  ['PHONE', 'Telefon'],
  ['PHONE.2', 'Telefon (ikkinchi)'],
  ['ADDRESS', 'Manzil'],
  ['ADDRESS_CITY', 'Shahar'],
  ['ADDRESS_REGION', 'Tuman (manzil)'],
  ['ADDRESS_PROVINCE', 'Viloyat (manzil)'],
  ['COMMENTS', 'Izoh'],
];

export class Bitrix24Adapter implements CrmAdapter {
  readonly provider = 'bitrix24' as const;
  private readonly portal: string;

  constructor(
    private readonly webhookUrl: string,
    private readonly http: CrmHttpClient,
  ) {
    this.portal = new URL(webhookUrl).host;
  }

  private async call(method: string, params: unknown = {}): Promise<unknown> {
    const res = await this.http.request({
      method: 'POST',
      url: `${this.webhookUrl}${method}.json`,
      body: params,
    });
    const data = res.data as { result?: unknown; error?: unknown } | null;
    if (data && typeof data === 'object' && 'error' in data && data.error) {
      const d = data as { error?: unknown; error_description?: unknown };
      throw new CrmApiError(
        crmText(d.error_description) ?? crmText(d.error) ?? 'Bitrix24 xatosi',
        res.status,
        crmText(d.error),
        null,
      );
    }
    return data?.result ?? null;
  }

  async getAccount(): Promise<{ name: string }> {
    // `profile` — havola ishlashini va kalit tirikligini tekshiradi.
    await this.call('profile');
    return { name: this.portal };
  }

  async listPipelines(): Promise<CrmPipeline[]> {
    let categories: Array<{ id: string; name: string; sort: number }> = [];
    try {
      const result = (await this.call('crm.category.list', {
        entityTypeId: 2,
      })) as { categories?: unknown } | null;
      categories = crmList(result?.categories)
        .map((c) => c as Record<string, any>)
        .map((c) => ({
          id: String(c.id),
          name: crmText(c.name) ?? String(c.id),
          sort: Number(c.sort ?? 0),
        }));
    } catch (error) {
      // Eski portal (yangi `crm.category.*` yo'q) — eski usul.
      if (!(error instanceof CrmApiError) || error.status === 401) throw error;
      const result = await this.call('crm.dealcategory.list', {});
      categories = crmList(result)
        .map((c) => c as Record<string, any>)
        .map((c) => ({
          id: String(c.ID),
          name: crmText(c.NAME) ?? String(c.ID),
          sort: Number(c.SORT ?? 0),
        }));
    }
    if (!categories.some((c) => c.id === '0')) {
      categories.unshift({ id: '0', name: "Umumiy yo'nalish", sort: -1 });
    }
    categories.sort((a, b) => a.sort - b.sort);

    const pipelines: CrmPipeline[] = [];
    for (const category of categories) {
      const entityId =
        category.id === '0' ? 'DEAL_STAGE' : `DEAL_STAGE_${category.id}`;
      const stages = crmList(
        await this.call('crm.status.list', {
          filter: { ENTITY_ID: entityId },
          order: { SORT: 'ASC' },
        }),
      )
        .map((s) => s as Record<string, any>)
        .map((s) => ({
          id: String(s.STATUS_ID),
          name: crmText(s.NAME) ?? String(s.STATUS_ID),
          sort: Number(s.SORT ?? 0),
        }))
        .sort((a, b) => a.sort - b.sort);
      pipelines.push({ id: category.id, name: category.name, stages });
    }
    return pipelines;
  }

  private async fieldMeta(
    entity: 'deal' | 'contact',
  ): Promise<BitrixFieldMeta> {
    const key = `${this.portal}:${entity}`;
    const cached = fieldsCache.get(key);
    if (cached && Date.now() - cached.at < FIELDS_CACHE_TTL_MS) {
      return cached.meta;
    }
    const meta = ((await this.call(`crm.${entity}.fields`)) ??
      {}) as BitrixFieldMeta;
    fieldsCache.set(key, { at: Date.now(), meta });
    return meta;
  }

  async listFields(): Promise<CrmField[]> {
    const dealMeta = await this.fieldMeta('deal');
    const contactMeta = await this.fieldMeta('contact');
    const label = (code: string, meta: BitrixFieldMeta[string] | undefined) =>
      crmText(meta?.formLabel) ??
      crmText(meta?.listLabel) ??
      crmText(meta?.title) ??
      code;
    const enumsOf = (meta: BitrixFieldMeta[string] | undefined) => {
      const items = crmList(meta?.items)
        .map((i) => i as { ID?: unknown; VALUE?: unknown })
        .map((i) => ({ id: crmText(i.ID) ?? '', value: crmText(i.VALUE) ?? '' }))
        .filter((i) => i.id && i.value);
      return items.length ? { enums: items } : {};
    };
    const userFields = (meta: BitrixFieldMeta) =>
      Object.keys(meta).filter((code) => code.startsWith('UF_CRM_'));

    return [
      ...DEAL_STANDARD_FIELDS.map(([code, name]) => ({
        ref: `deal.${code}`,
        name,
        entity: 'deal' as const,
        type: crmText(dealMeta[code]?.type) ?? 'string',
      })),
      ...userFields(dealMeta).map((code) => ({
        ref: `deal.${code}`,
        name: label(code, dealMeta[code]),
        entity: 'deal' as const,
        type: crmText(dealMeta[code]?.type) ?? 'string',
        ...enumsOf(dealMeta[code]),
      })),
      ...CONTACT_STANDARD_FIELDS.map(([code, name]) => ({
        ref: `contact.${code}`,
        name,
        entity: 'contact' as const,
        type: code.startsWith('PHONE') ? 'crm_multifield' : 'string',
      })),
      ...userFields(contactMeta).map((code) => ({
        ref: `contact.${code}`,
        name: label(code, contactMeta[code]),
        entity: 'contact' as const,
        type: crmText(contactMeta[code]?.type) ?? 'string',
        ...enumsOf(contactMeta[code]),
      })),
      {
        ref: 'products',
        name: 'Bitim mahsulotlari',
        entity: 'products' as const,
        type: 'products',
      },
    ];
  }

  async getDeal(dealId: string): Promise<CrmDeal> {
    let deal: Record<string, any> | null;
    try {
      deal = (await this.call('crm.deal.get', { id: dealId })) as Record<
        string,
        any
      > | null;
    } catch (error) {
      // Bitrix24 yo'q bitimga 400 + «Not found» qaytaradi.
      if (
        error instanceof CrmApiError &&
        /not\s*found/i.test(error.message)
      ) {
        throw new CrmApiError(
          "Bitim CRM'da topilmadi",
          404,
          'NOT_FOUND',
        );
      }
      throw error;
    }
    if (!deal?.ID) {
      throw new CrmApiError("Bitim CRM'da topilmadi", 404, 'NOT_FOUND');
    }
    const dealMeta = await this.fieldMeta('deal');
    const values: Record<string, CrmValue> = {};
    const raw: Record<string, CrmValue> = {};
    readEntity('deal', deal, dealMeta, values, raw);

    const contactId =
      deal.CONTACT_ID != null && String(deal.CONTACT_ID) !== '0'
        ? String(deal.CONTACT_ID)
        : null;
    if (contactId) {
      const contact = (await this.call('crm.contact.get', {
        id: contactId,
      })) as Record<string, any> | null;
      if (contact) {
        const contactMeta = await this.fieldMeta('contact');
        readEntity('contact', contact, contactMeta, values, raw);
        const phones = crmList(contact.PHONE)
          .map((p) => crmText((p as { VALUE?: unknown })?.VALUE))
          .filter((p): p is string => Boolean(p));
        values['contact.PHONE'] = raw['contact.PHONE'] = phones[0] ?? null;
        values['contact.PHONE.2'] = raw['contact.PHONE.2'] = phones[1] ?? null;
        const fullName = [crmText(contact.NAME), crmText(contact.LAST_NAME)]
          .filter(Boolean)
          .join(' ');
        values['contact.FULL_NAME'] = raw['contact.FULL_NAME'] =
          fullName || null;
      }
    }

    let products: CrmDeal['products'] = [];
    try {
      products = crmList(
        await this.call('crm.deal.productrows.get', { id: dealId }),
      )
        .map((r) => r as Record<string, any>)
        .map((r) => {
          const qty = Number(r.QUANTITY);
          const price = Number(r.PRICE);
          return {
            name: crmText(r.PRODUCT_NAME) ?? '',
            quantity: qty > 0 ? qty : 1,
            price: Number.isFinite(price) ? price : null,
          };
        })
        .filter((r) => r.name);
    } catch {
      // Mahsulot qatorlari ixtiyoriy — bitim ularsiz ham ishlanadi.
    }

    const price = Number(deal.OPPORTUNITY);
    return {
      id: String(deal.ID),
      name: crmText(deal.TITLE),
      pipeline_id: deal.CATEGORY_ID != null ? String(deal.CATEGORY_ID) : '0',
      stage_id: crmText(deal.STAGE_ID),
      price: Number.isFinite(price) ? price : null,
      contact_id: contactId,
      values,
      raw,
      products,
      url: `https://${this.portal}/crm/deal/details/${String(deal.ID)}/`,
    };
  }

  async findLatestDealId(
    pipelineId: string | null,
    stageId: string,
  ): Promise<string | null> {
    const result = await this.call('crm.deal.list', {
      filter: {
        STAGE_ID: stageId,
        ...(pipelineId !== null ? { CATEGORY_ID: pipelineId } : {}),
      },
      order: { DATE_MODIFY: 'DESC' },
      select: ['ID'],
    });
    const first = crmList(result)[0] as { ID?: unknown } | undefined;
    return crmText(first?.ID);
  }

  async moveDeal(dealId: string, stageId: string): Promise<void> {
    await this.call('crm.deal.update', {
      id: dealId,
      fields: { STAGE_ID: stageId },
    });
  }

  async addNote(dealId: string, text: string): Promise<void> {
    await this.call('crm.timeline.comment.add', {
      fields: { ENTITY_ID: Number(dealId), ENTITY_TYPE: 'deal', COMMENT: text },
    });
  }

  installWebhook(): Promise<boolean> {
    return Promise.resolve(false);
  }

  uninstallWebhook(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/**
 * Bitim / kontakt maydonlari → `<prefix>.<KOD>`. Ro'yxat maydoni: matn
 * `values` ga, ID `raw` ga. Manzil (`address`) turidagi qiymat
 * `matn|kenglik;uzunlik|id` — faqat matn olinadi; pul (`money`) —
 * `250000|UZS` → son.
 */
function readEntity(
  prefix: 'deal' | 'contact',
  entity: Record<string, any>,
  meta: BitrixFieldMeta,
  values: Record<string, CrmValue>,
  raw: Record<string, CrmValue>,
): void {
  for (const [code, value] of Object.entries(entity)) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      continue;
    }
    const ref = `${prefix}.${code}`;
    const fieldMeta = meta[code];
    const type = crmText(fieldMeta?.type);
    const list = Array.isArray(value) ? value : [value];
    if (list.some((v) => v !== null && typeof v === 'object')) continue;
    const rawFirst = crmText(list[0]);
    if (type === 'enumeration') {
      const items = crmList(fieldMeta?.items).map(
        (i) => i as { ID?: unknown; VALUE?: unknown },
      );
      const texts = list
        .map((id) => items.find((i) => crmText(i.ID) === crmText(id)))
        .map((i) => crmText(i?.VALUE))
        .filter((t): t is string => Boolean(t));
      values[ref] = texts.length ? texts.join(', ') : null;
      raw[ref] = rawFirst;
      continue;
    }
    let text = list
      .map((v) => crmText(v))
      .filter((t): t is string => Boolean(t))
      .join(', ');
    if (type === 'address' || type === 'money') {
      text = text.split('|')[0].trim();
    }
    values[ref] = text || null;
    raw[ref] = rawFirst;
  }
}
