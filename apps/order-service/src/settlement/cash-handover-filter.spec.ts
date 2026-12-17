import {
  cashHandoverGroupOf,
  cashHandoverHandedSql,
  normalizeCashHandoverFilter,
} from './cash-handover-filter';

/** «Pul holati» filtri — sof qismlar (to'liq tekshiruv: `.pg.spec.ts`). */
describe('cash-handover-filter', () => {
  it('belgi bosqichi → guruh (FE rangi bilan bir xil)', () => {
    expect(cashHandoverGroupOf('open')).toBe('open');
    expect(cashHandoverGroupOf('at_courier')).toBe('open');
    expect(cashHandoverGroupOf('partial')).toBe('partial');
    expect(cashHandoverGroupOf('covered')).toBe('partial');
    expect(cashHandoverGroupOf('handed')).toBe('handed');
    expect(cashHandoverGroupOf('nothing_due')).toBeNull();
    expect(cashHandoverGroupOf(undefined)).toBeNull();
  });

  it('normalize: doirasiz yoki noto‘g‘ri — null (fail-closed)', () => {
    expect(
      normalizeCashHandoverFilter({
        stage: 'OPEN',
        viewer: { role: 'courier', id: 26 },
      }),
    ).toEqual({ stage: 'open', viewer: { role: 'courier', id: '26' } });
    expect(
      normalizeCashHandoverFilter({
        stage: 'handed',
        viewer: { role: 'manager', branch_id: '13' },
      }),
    ).toEqual({
      stage: 'handed',
      viewer: { role: 'manager', branch_id: '13' },
    });
    for (const raw of [
      null,
      'open',
      { stage: 'paid', viewer: { role: 'admin' } },
      { stage: 'open', viewer: { role: 'courier' } },
      { stage: 'open', viewer: { role: 'manager', branch_id: '1 OR 1=1' } },
      { stage: 'open', viewer: { role: 'market', id: '1' } },
    ]) {
      expect(normalizeCashHandoverFilter(raw)).toBeNull();
    }
  });

  it('handed SQL: id / filial — parametr, matnga qo‘shilmaydi', () => {
    const courier = cashHandoverHandedSql(
      { stage: 'handed', viewer: { role: 'courier', id: '26' } },
      '"s"."order_settlement"',
    );
    expect(courier.sql).toContain(':cashHandoverCourierId');
    expect(courier.sql).not.toContain("'26'");
    expect(courier.params).toEqual({ cashHandoverCourierId: '26' });
    const admin = cashHandoverHandedSql(
      { stage: 'handed', viewer: { role: 'admin' } },
      '"s"."order_settlement"',
    );
    expect(admin.sql).toContain('"cash_sale"."branch_id" IS NULL');
    expect(admin.params).toEqual({});
  });
});
