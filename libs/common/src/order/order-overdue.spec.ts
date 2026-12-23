import {
  ORDER_OVERDUE_DEFAULT_HOURS,
  canViewOrderOverdue,
  parseOrderOverdueHolders,
  parseOrderOverdueHours,
} from './order-overdue';
import { COURIER_HOLD_DEADLINE_HOURS } from './courier-hold';

describe('«Limitdan oshganlar» qoidalari', () => {
  it('sukut muddati — kuryer muddati (48 soat)', () => {
    expect(ORDER_OVERDUE_DEFAULT_HOURS).toBe(COURIER_HOLD_DEADLINE_HOURS);
    expect(ORDER_OVERDUE_DEFAULT_HOURS).toBe(48);
  });

  it('soat: 24 / 48 / 72 (h qo`shimchasi, massiv — birinchisi); boshqasi invalid', () => {
    expect(parseOrderOverdueHours('24')).toEqual({ hours: 24, invalid: false });
    expect(parseOrderOverdueHours(' 72H ')).toEqual({
      hours: 72,
      invalid: false,
    });
    expect(parseOrderOverdueHours(['48', '24'])).toEqual({
      hours: 48,
      invalid: false,
    });
    expect(parseOrderOverdueHours(48)).toEqual({ hours: 48, invalid: false });
    expect(parseOrderOverdueHours(undefined)).toEqual({
      hours: null,
      invalid: false,
    });
    expect(parseOrderOverdueHours('')).toEqual({ hours: null, invalid: false });
    for (const bad of ['36', '0', '-24', '48.0', 'abc', '1e2']) {
      expect(parseOrderOverdueHours(bad)).toEqual({
        hours: null,
        invalid: true,
      });
    }
  });

  it('joy: COURIER / BRANCH / HQ, vergul, takrorsiz; noma`lumi alohida', () => {
    expect(parseOrderOverdueHolders(undefined)).toEqual({
      holders: [],
      invalid: [],
    });
    expect(parseOrderOverdueHolders('courier, hq,courier')).toEqual({
      holders: ['COURIER', 'HQ'],
      invalid: [],
    });
    expect(parseOrderOverdueHolders(['BRANCH', 'MARKET'])).toEqual({
      holders: ['BRANCH'],
      invalid: ['MARKET'],
    });
  });

  it('rollar: SA, admin, menejer, logist, kuryer, market — ha; qolgani yo`q', () => {
    for (const role of [
      'superadmin',
      'admin',
      'manager',
      'logist',
      'courier',
      'Market',
    ]) {
      expect(canViewOrderOverdue([role])).toBe(true);
    }
    for (const role of [
      'registrator',
      'market_operator',
      'operator',
      'investor',
    ]) {
      expect(canViewOrderOverdue([role])).toBe(false);
    }
    expect(canViewOrderOverdue(undefined)).toBe(false);
  });
});
