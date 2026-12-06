import { CrmApiError, CrmHttpClient } from './crm-http';
import { type CrmAdapter, crmList, crmText } from './crm-adapter';
import type { CrmDeal, CrmField, CrmPipeline, CrmValue } from './crm.types';

/**
 * amoCRM / Kommo adapteri (API v4, shaxsiy integratsiyaning uzoq muddatli
 * kaliti — `Authorization: Bearer`).
 *
 * Havolalar (`field_map` qiymatlari):
 *   `lead.name`, `lead.price`, `lead.cf.<field_id>`,
 *   `contact.name`, `contact.first_name`, `contact.last_name`,
 *   `contact.PHONE` (birinchi telefon), `contact.PHONE.2` (ikkinchisi),
 *   `contact.EMAIL`, `contact.cf.<field_id>`, `products` (katalog).
 * Ro'yxat maydonida qiymat — tanlangan variant MATNI (`values`), id'si
 * esa `raw` da (tuman moslash ikkalasini ham sinaydi).
 *
 * Tezlik: amoCRM 7 so'rov/soniya — `CrmHttpClient` 150 ms oraliq bilan.
 */
export class AmoCrmAdapter implements CrmAdapter {
  readonly provider = 'amocrm' as const;

  constructor(
    private readonly baseUrl: string,
    private readonly token: string,
    private readonly http: CrmHttpClient,
  ) {}

  private async call(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<unknown> {
    const res = await this.http.request({
      method,
      url: `${this.baseUrl}${path}`,
      headers: { Authorization: `Bearer ${this.token}` },
      body,
    });
    // amoCRM bo'sh natijani 204 bilan qaytaradi (ro'yxat bo'sh / topilmadi).
    return res.status === 204 ? null : res.data;
  }

  async getAccount(): Promise<{ name: string }> {
    const data = (await this.call('GET', '/api/v4/account')) as {
      name?: unknown;
      subdomain?: unknown;
    } | null;
    return {
      name:
        crmText(data?.name) ??
        crmText(data?.subdomain) ??
        new URL(this.baseUrl).hostname,
    };
  }

  async listPipelines(): Promise<CrmPipeline[]> {
    const data = (await this.call('GET', '/api/v4/leads/pipelines')) as {
      _embedded?: { pipelines?: unknown };
    } | null;
    return crmList(data?._embedded?.pipelines)
      .map((p) => p as Record<string, any>)
      .sort((a, b) => Number(a.sort ?? 0) - Number(b.sort ?? 0))
      .map((p) => ({
        id: String(p.id),
        name: crmText(p.name) ?? String(p.id),
        stages: crmList(p._embedded?.statuses)
          .map((s) => s as Record<string, any>)
          .map((s) => ({
            id: String(s.id),
            name: crmText(s.name) ?? String(s.id),
            sort: Number(s.sort ?? 0),
          }))
          .sort((a, b) => a.sort - b.sort),
      }));
  }

  /** Sahifalab (250 tadan, ko'pi bilan 10 sahifa) maxsus maydonlar. */
  private async customFields(
    entity: 'leads' | 'contacts',
  ): Promise<Array<Record<string, any>>> {
    const rows: Array<Record<string, any>> = [];
    for (let page = 1; page <= 10; page++) {
      const data = (await this.call(
        'GET',
        `/api/v4/${entity}/custom_fields?limit=250&page=${page}`,
      )) as {
        _embedded?: { custom_fields?: unknown };
        _links?: { next?: unknown };
      } | null;
      const chunk = crmList(data?._embedded?.custom_fields).map(
        (f) => f as Record<string, any>,
      );
      rows.push(...chunk);
      if (!data?._links?.next || !chunk.length) break;
    }
    return rows;
  }

  async listFields(): Promise<CrmField[]> {
    const [leadFields, contactFields] = await Promise.all([
      this.customFields('leads'),
      this.customFields('contacts'),
    ]);
    const toField = (
      prefix: 'lead' | 'contact',
      f: Record<string, any>,
    ): CrmField => {
      const enums = crmList(f.enums)
        .map((e) => e as Record<string, any>)
        .map((e) => ({ id: String(e.id), value: crmText(e.value) ?? '' }))
        .filter((e) => e.value);
      return {
        ref: `${prefix}.cf.${f.id}`,
        name: crmText(f.name) ?? String(f.id),
        entity: prefix === 'lead' ? 'deal' : 'contact',
        type: crmText(f.type) ?? 'text',
        ...(enums.length ? { enums } : {}),
      };
    };
    return [
      { ref: 'lead.name', name: 'Bitim nomi', entity: 'deal', type: 'text' },
      { ref: 'lead.price', name: 'Byudjet', entity: 'deal', type: 'numeric' },
      ...leadFields.map((f) => toField('lead', f)),
      { ref: 'contact.name', name: 'Ism', entity: 'contact', type: 'text' },
      {
        ref: 'contact.first_name',
        name: 'Ism (alohida)',
        entity: 'contact',
        type: 'text',
      },
      {
        ref: 'contact.last_name',
        name: 'Familiya',
        entity: 'contact',
        type: 'text',
      },
      {
        ref: 'contact.PHONE',
        name: 'Telefon',
        entity: 'contact',
        type: 'multitext',
      },
      {
        ref: 'contact.PHONE.2',
        name: 'Telefon (ikkinchi)',
        entity: 'contact',
        type: 'multitext',
      },
      ...contactFields
        .filter((f) => !['PHONE', 'EMAIL'].includes(String(f.code ?? '')))
        .map((f) => toField('contact', f)),
      {
        ref: 'products',
        name: 'Mahsulotlar katalogi',
        entity: 'products',
        type: 'products',
      },
    ];
  }

  async getDeal(dealId: string): Promise<CrmDeal> {
    const id = encodeURIComponent(dealId);
    const lead = (await this.call(
      'GET',
      `/api/v4/leads/${id}?with=contacts,catalog_elements`,
    )) as Record<string, any> | null;
    if (!lead?.id) {
      throw new CrmApiError("Bitim CRM'da topilmadi", 404, 'NOT_FOUND');
    }
    const values: Record<string, CrmValue> = {
      'lead.id': String(lead.id),
      'lead.name': crmText(lead.name),
      'lead.price':
        typeof lead.price === 'number' ? lead.price : crmText(lead.price),
    };
    const raw: Record<string, CrmValue> = { ...values };
    readCustomFields('lead', lead.custom_fields_values, values, raw);

    const contacts = crmList(lead._embedded?.contacts).map(
      (c) => c as Record<string, any>,
    );
    const mainContact = contacts.find((c) => c.is_main) ?? contacts[0];
    const contactId = mainContact?.id ? String(mainContact.id) : null;
    if (contactId) {
      const contact = (await this.call(
        'GET',
        `/api/v4/contacts/${encodeURIComponent(contactId)}`,
      )) as Record<string, any> | null;
      if (contact) {
        values['contact.name'] = crmText(contact.name);
        values['contact.first_name'] = crmText(contact.first_name);
        values['contact.last_name'] = crmText(contact.last_name);
        Object.assign(raw, {
          'contact.name': values['contact.name'],
          'contact.first_name': values['contact.first_name'],
          'contact.last_name': values['contact.last_name'],
        });
        readCustomFields('contact', contact.custom_fields_values, values, raw);
      }
    }

    return {
      id: String(lead.id),
      name: crmText(lead.name),
      pipeline_id: lead.pipeline_id != null ? String(lead.pipeline_id) : null,
      stage_id: lead.status_id != null ? String(lead.status_id) : null,
      price: typeof lead.price === 'number' ? lead.price : null,
      contact_id: contactId,
      values,
      raw,
      products: await this.readProducts(lead),
      url: `${this.baseUrl}/leads/detail/${String(lead.id)}`,
    };
  }

  /**
   * Bitimdagi katalog elementlari: bitimda faqat id va soni bor, nomi
   * katalogdan olinadi (katalog boshiga bitta so'rov). ⚠️ Yiqilsa bitim
   * mahsulotsiz qaytadi — mahsulot qatorlari ixtiyoriy, buyurtma to'xtamasin.
   */
  private async readProducts(
    lead: Record<string, any>,
  ): Promise<CrmDeal['products']> {
    const elements = crmList(lead._embedded?.catalog_elements).map(
      (e) => e as Record<string, any>,
    );
    if (!elements.length) return [];
    const byCatalog = new Map<string, Array<Record<string, any>>>();
    for (const el of elements) {
      const catalogId = el.metadata?.catalog_id;
      if (catalogId == null || el.id == null) continue;
      const list = byCatalog.get(String(catalogId)) ?? [];
      list.push(el);
      byCatalog.set(String(catalogId), list);
    }
    const products: CrmDeal['products'] = [];
    for (const [catalogId, list] of byCatalog) {
      try {
        const query = list
          .slice(0, 50)
          .map((el) => `filter[id][]=${encodeURIComponent(String(el.id))}`)
          .join('&');
        const data = (await this.call(
          'GET',
          `/api/v4/catalogs/${encodeURIComponent(catalogId)}/elements?${query}`,
        )) as { _embedded?: { elements?: unknown } } | null;
        const byId = new Map(
          crmList(data?._embedded?.elements)
            .map((e) => e as Record<string, any>)
            .map((e) => [String(e.id), e]),
        );
        for (const el of list) {
          const found = byId.get(String(el.id));
          const name = crmText(found?.name);
          if (!name) continue;
          const priceCf = crmList(found?.custom_fields_values)
            .map((f) => f as Record<string, any>)
            .find((f) => f.field_code === 'PRICE');
          const priceValue = (
            crmList(priceCf?.values)[0] as { value?: unknown } | undefined
          )?.value;
          const price =
            priceValue === undefined || priceValue === null
              ? NaN
              : Number(priceValue);
          const quantity = Number(el.metadata?.quantity);
          products.push({
            name,
            quantity: quantity > 0 ? quantity : 1,
            price: Number.isFinite(price) ? price : null,
          });
        }
      } catch {
        // Mahsulotlarsiz davom etamiz (yuqoridagi izoh).
      }
    }
    return products;
  }

  async findLatestDealId(
    pipelineId: string | null,
    stageId: string,
  ): Promise<string | null> {
    const params = [
      `filter[statuses][0][status_id]=${encodeURIComponent(stageId)}`,
      ...(pipelineId
        ? [`filter[statuses][0][pipeline_id]=${encodeURIComponent(pipelineId)}`]
        : []),
      'order[updated_at]=desc',
      'limit=1',
    ];
    const data = (await this.call(
      'GET',
      `/api/v4/leads?${params.join('&')}`,
    )) as { _embedded?: { leads?: unknown } } | null;
    const first = crmList(data?._embedded?.leads)[0] as
      Record<string, any> | undefined;
    return first?.id != null ? String(first.id) : null;
  }

  async moveDeal(
    dealId: string,
    stageId: string,
    pipelineId: string | null,
  ): Promise<void> {
    await this.call('PATCH', `/api/v4/leads/${encodeURIComponent(dealId)}`, {
      status_id: Number(stageId),
      ...(pipelineId ? { pipeline_id: Number(pipelineId) } : {}),
    });
  }

  async addNote(dealId: string, text: string): Promise<void> {
    await this.call(
      'POST',
      `/api/v4/leads/${encodeURIComponent(dealId)}/notes`,
      [{ note_type: 'common', params: { text } }],
    );
  }

  async installWebhook(destination: string): Promise<boolean> {
    await this.call('POST', '/api/v4/webhooks', {
      destination,
      settings: ['add_lead', 'status_lead'],
    });
    return true;
  }

  async uninstallWebhook(destination: string): Promise<boolean> {
    await this.call('DELETE', '/api/v4/webhooks', { destination });
    return true;
  }
}

/**
 * `custom_fields_values` → `<prefix>.cf.<id>` (+ `field_code` bo'yicha:
 * `contact.PHONE`, `contact.PHONE.2`, `contact.EMAIL`).
 */
function readCustomFields(
  prefix: 'lead' | 'contact',
  list: unknown,
  values: Record<string, CrmValue>,
  raw: Record<string, CrmValue>,
): void {
  for (const item of crmList(list)) {
    const f = item as Record<string, any>;
    if (f?.field_id == null) continue;
    const entries = crmList(f.values).map((v) => v as Record<string, any>);
    const texts = entries
      .map((v) => crmText(v?.value))
      .filter((t): t is string => Boolean(t));
    const ref = `${prefix}.cf.${f.field_id}`;
    values[ref] = texts.length ? texts.join(', ') : null;
    const first = entries[0];
    raw[ref] =
      first?.enum_id != null ? String(first.enum_id) : (texts[0] ?? null);
    const code = crmText(f.field_code);
    if (prefix === 'contact' && (code === 'PHONE' || code === 'EMAIL')) {
      values[`contact.${code}`] = texts[0] ?? null;
      raw[`contact.${code}`] = texts[0] ?? null;
      values[`contact.${code}.2`] = texts[1] ?? null;
      raw[`contact.${code}.2`] = texts[1] ?? null;
    }
  }
}
