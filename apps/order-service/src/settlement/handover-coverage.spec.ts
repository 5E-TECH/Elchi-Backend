import {
  coverageIdentityHolds,
  simulateCarryCoverage,
  type HandoverLedgerRow,
} from './handover-coverage';

/**
 * «Topshirish» holati — FIFO qoplash simulyatsiyasi (sof). Haqiqiy FIFO bilan
 * moslik: `order-service.handover-coverage.pg.spec.ts`.
 */
const row = (
  id: number,
  leg: number,
  minute = id,
): HandoverLedgerRow => ({
  id: String(id),
  order_id: String(7000 + id),
  createdAt: new Date(Date.UTC(2026, 11, 7, 10, minute)),
  leg,
});
const states = (coverage: ReturnType<typeof simulateCarryCoverage>) =>
  coverage.rows.map((item) => [item.id, item.state, item.covered, item.open]);

describe('simulateCarryCoverage', () => {
  it('qoldiq yo`q — hamma qator ochiq, jami = Σ oyoq', () => {
    const res = simulateCarryCoverage([row(1, 200000), row(2, 100000)], 0);
    expect(states(res)).toEqual([
      ['1', 'open', 0, 200000],
      ['2', 'open', 0, 100000],
    ]);
    expect(res).toMatchObject({ total: 300000, leftover: 0, debt: 0 });
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('⭐ kuryer 500 000 dan 300 000 topshirdi: 1-si to`liq, 2-si qisman 100 000, 3-si ochiq', () => {
    // FIFO 200 000 li 1-qatorni yopgan, qolgan 100 000 — qoldiq.
    const res = simulateCarryCoverage([row(2, 200000), row(3, 100000)], 100000);
    expect(states(res)).toEqual([
      ['2', 'partial', 100000, 100000],
      ['3', 'open', 0, 100000],
    ]);
    expect(res.total).toBe(200000);
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('oldinga sakramaydi: kichik keyingi qator qoplanmaydi', () => {
    const res = simulateCarryCoverage([row(1, 200000), row(2, 50000)], 100000);
    expect(states(res)).toEqual([
      ['1', 'partial', 100000, 100000],
      ['2', 'open', 0, 50000],
    ]);
  });

  it('qoldiq yetadi (rollback krediti) — qatorlar qoplangan, ortiqcha qoladi', () => {
    const res = simulateCarryCoverage([row(1, 220000)], 300000);
    expect(states(res)).toEqual([['1', 'covered', 220000, 0]]);
    expect(res).toMatchObject({ total: -80000, leftover: 80000, debt: 0 });
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('kredit (−E) faqat navbatdagi qator sig`masa tortiladi, eng eskisidan', () => {
    // 1: 100 000, 2: 100 000, kreditlar: 3: −30 000, 4: −20 000; qoldiq 80 000.
    const res = simulateCarryCoverage(
      [row(1, 100000), row(2, 100000), row(3, -30000), row(4, -20000)],
      80000,
    );
    // 1-qator: 100 000 > 80 000 → −30 000 tortiladi → 110 000 ≥ 100 000 → yopiladi (10 000 qoladi).
    // 2-qator: 100 000 > 10 000 → −20 000 tortiladi → 30 000 < 100 000 → sig'maydi,
    // −20 000 sarflanmaydi; 2-qator qisman 10 000.
    expect(states(res)).toEqual([
      ['1', 'covered', 100000, 0],
      ['2', 'partial', 10000, 90000],
      ['3', 'credit_used', 0, 0],
      ['4', 'credit_open', 0, -20000],
    ]);
    expect(res.total).toBe(70000);
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('manfiy qoldiq (T6 qarzi) — hech narsa qoplanmaydi, qarz jamiga qo`shiladi', () => {
    const res = simulateCarryCoverage([row(1, 50000)], -40000);
    expect(states(res)).toEqual([['1', 'open', 0, 50000]]);
    expect(res).toMatchObject({ total: 90000, debt: 40000, leftover: 0 });
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('0 so`mlik oyoq bepul o`tadi (manfiy qoldiqda ham), kredit qarzni yopadi', () => {
    const res = simulateCarryCoverage([row(1, 0), row(2, -5000)], -10000);
    expect(states(res)).toEqual([
      ['1', 'zero', 0, 0],
      ['2', 'credit_used', 0, 0],
    ]);
    expect(res).toMatchObject({ total: 5000, debt: 5000 });
    expect(coverageIdentityHolds(res)).toBe(true);
  });

  it('tartib createdAt, keyin id (BigInt) — kirish tartibi ahamiyatsiz', () => {
    const a = row(10, 100000, 5);
    const b = row(9, 100000, 5);
    const c = row(2, 100000, 6);
    const res = simulateCarryCoverage([c, a, b], 150000);
    expect(res.rows.map((item) => [item.id, item.state])).toEqual([
      ['9', 'covered'],
      ['10', 'partial'],
      ['2', 'open'],
    ]);
  });

  it('tiyinda aniq (suzuvchi nuqta yo`q)', () => {
    const res = simulateCarryCoverage(
      [row(1, 0.1), row(2, 0.2), row(3, 92786.8)],
      0.3,
    );
    expect(states(res).slice(0, 2)).toEqual([
      ['1', 'covered', 0.1, 0],
      ['2', 'covered', 0.2, 0],
    ]);
    expect(res.total).toBe(92786.8);
  });

  it('⭐ 2000 tasodifiy holat: ayniyat, qoplangan qatorlar FIFO prefiksi, ko`pi bilan bitta qisman', () => {
    let seed = 12345;
    const rand = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return seed / 2147483648;
    };
    for (let n = 0; n < 2000; n += 1) {
      const count = Math.floor(rand() * 8);
      const rows: HandoverLedgerRow[] = [];
      for (let i = 0; i < count; i += 1) {
        const kind = rand();
        const leg =
          kind < 0.15
            ? 0
            : kind < 0.35
              ? -Math.round(rand() * 5000000) / 100
              : Math.round(rand() * 30000000) / 100;
        rows.push(row(i + 1, leg, Math.floor(rand() * 4)));
      }
      const carry = Math.round((rand() * 2 - 0.4) * 40000000) / 100;
      const res = simulateCarryCoverage(rows, carry);
      expect(coverageIdentityHolds(res)).toBe(true);
      const positives = res.rows.filter((item) => item.leg > 0);
      const partials = res.rows.filter((item) => item.state === 'partial');
      expect(partials.length).toBeLessThanOrEqual(1);
      // Qoplangan musbat qatorlar — FIFO prefiksi (ochiqdan keyin qoplangan yo'q).
      let seenOpen = false;
      for (const item of positives) {
        if (item.state === 'covered') expect(seenOpen).toBe(false);
        else seenOpen = true;
        expect(item.covered).toBeGreaterThanOrEqual(0);
        expect(item.covered).toBeLessThanOrEqual(item.leg);
      }
      expect(res.leftover).toBeGreaterThanOrEqual(0);
      expect(res.debt).toBeGreaterThanOrEqual(0);
      expect(res.leftover * res.debt).toBe(0);
    }
  });
});
