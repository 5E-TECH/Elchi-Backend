import { BadRequestException } from '@nestjs/common';
import {
  assertExtraCostReason,
  EXTRA_COST_REASON_REQUIRED_MESSAGE,
} from './extra-cost-reason';

/**
 * (ega 2026-12-17) Qo'shimcha xarajat yozilsa sabab (`comment`) majburiy —
 * gateway sotish / bekor / qisman sotish yo'lida, amaldan OLDIN.
 */
describe('assertExtraCostReason', () => {
  const rejects = (dto: Record<string, unknown>) => {
    let error: unknown;
    try {
      assertExtraCostReason(dto);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(BadRequestException);
    expect((error as BadRequestException).message).toBe(
      EXTRA_COST_REASON_REQUIRED_MESSAGE,
    );
  };

  it('⭐ xarajat bor, sabab yo‘q / bo‘sh / juda qisqa — 400', () => {
    rejects({ extraCost: 20000 });
    rejects({ extraCost: 20000, comment: '' });
    rejects({ extraCost: 20000, comment: '   \n ' });
    rejects({ extraCost: 20000, comment: ' a b ' });
    rejects({ extraCost: 20000, comment: 123 });
  });

  it('⭐ multipart: `extraCost` satr bo‘lib keladi — baribir tekshiriladi', () => {
    rejects({ extraCost: '30000', comment: '' });
    expect(() =>
      assertExtraCostReason({ extraCost: '30000', comment: 'Uygacha' }),
    ).not.toThrow();
  });

  it('sabab yozilgan (kamida 3 belgi) — o‘tadi', () => {
    expect(() =>
      assertExtraCostReason({ extraCost: 20000, comment: 'Manzilga chaqirdi' }),
    ).not.toThrow();
    expect(() =>
      assertExtraCostReason({ extraCost: 1, comment: ' a b c ' }),
    ).not.toThrow();
  });

  it('xarajat yo‘q (0, bo‘sh, manfiy, raqam emas) — sabab shart emas', () => {
    for (const extraCost of [undefined, null, 0, '0', '', -5, 'abc', 0.4]) {
      expect(() => assertExtraCostReason({ extraCost })).not.toThrow();
    }
    expect(() => assertExtraCostReason(undefined as never)).not.toThrow();
  });
});
