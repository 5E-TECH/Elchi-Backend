import { ADVISOR_EXPLAIN_SCHEMA } from './advisor/advisor-explain.service';
import { BALANCE_SCREENSHOT_SCHEMA } from './balance-screenshot/balance-screenshot.service';
import {
  CASH_INTENT_MAX_UNION_PARAMS,
  CASH_INTENT_SCHEMA,
} from './cash-intent/cash-intent.service';
import { DISTRICT_PICK_SCHEMA } from './prompts/district-pick.schema';
import { ORDER_EXTRACT_SCHEMA } from './prompts/order-extract.schema';
import { PRODUCT_DISAMBIG_SCHEMA } from './prompts/product-disambiguate.schema';
import { RECEIPT_EXTRACT_SCHEMA } from './receipt-extract/receipt-extract.service';

/**
 * Anthropic structured outputs sxemada union (`anyOf` yoki `type: [...]`) li
 * parametrlarni 16 tagacha qabul qiladi — ko'pi HAR so'rovda 400
 * («Schemas contains too many parameters with union types»). 2026-12-16
 * staging'da bot kassir sxemasi 18 ta edi va hech qachon ishlamagan —
 * unit testlar API'ni mock qilgani uchun ko'rinmadi. Bu spec yangi yoki
 * o'zgargan sxemani API'ga chiqmasdan oldin ushlaydi.
 */
const countUnionParams = (node: unknown): number => {
  if (Array.isArray(node)) {
    return node.reduce<number>((sum, item) => sum + countUnionParams(item), 0);
  }
  if (!node || typeof node !== 'object') return 0;
  const record = node as Record<string, unknown>;
  const self =
    Array.isArray(record.anyOf) || Array.isArray(record.type) ? 1 : 0;
  return Object.values(record).reduce<number>(
    (sum, value) => sum + countUnionParams(value),
    self,
  );
};

describe('structured outputs — union parametrlar chegarasi (≤ 16)', () => {
  it('hisoblagich: anyOf va type massivi sanaladi, ichma-ich ham', () => {
    expect(
      countUnionParams({
        type: 'object',
        properties: {
          a: { anyOf: [{ type: 'string' }, { type: 'null' }] },
          b: { type: ['number', 'null'] },
          c: { type: 'string' },
          d: {
            type: 'object',
            properties: {
              e: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
            },
          },
        },
      }),
    ).toBe(3);
  });

  it.each([
    ['cash_intent (bot kassir)', CASH_INTENT_SCHEMA],
    ['buyurtma ajratish (ORDER_EXTRACT_SCHEMA)', ORDER_EXTRACT_SCHEMA],
    ['receipt_extract', RECEIPT_EXTRACT_SCHEMA],
    ['balance_screenshot', BALANCE_SCREENSHOT_SCHEMA],
    ['district_pick', DISTRICT_PICK_SCHEMA],
    ['product_disambiguate', PRODUCT_DISAMBIG_SCHEMA],
    ['advisor_explain', ADVISOR_EXPLAIN_SCHEMA],
  ])('%s', (_name, schema) => {
    expect(countUnionParams(schema)).toBeLessThanOrEqual(
      CASH_INTENT_MAX_UNION_PARAMS,
    );
  });
});
