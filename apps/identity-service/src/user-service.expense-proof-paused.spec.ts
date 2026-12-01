import {
  EXPENSE_PROOF_POLICY,
  ExpenseProofCondition,
  Roles,
  Status,
} from '@app/common';
import { UserServiceService } from './user-service.service';

/**
 * 2026-12-02 (Dilshod, vaqtincha): rasm/video isbot talabi hamma joyda
 * o'chiq (`EXPENSE_PROOF_POLICY.enforced = false`).
 *   - `identity.market.find_by_ids` (buyurtmadagi `order.market`) —
 *     `expense_proof_conditions: []`, shunda frontend va bot isbot so'ramaydi;
 *   - saqlangan qiymat o'zgarmaydi (save chaqirilmaydi). Kalit qayta
 *     yoqilganda (`enforced: true`) saqlangan to'plam avvalgidek qaytadi.
 */
const STORED = [
  ExpenseProofCondition.SELL_ANY,
  ExpenseProofCondition.PARTLY_SELL,
  ExpenseProofCondition.CANCEL_EXTRA_COST,
];

function makeService() {
  const rows = [
    {
      id: '37',
      role: Roles.MARKET,
      name: 'TEST Claude Market',
      status: Status.ACTIVE,
      isDeleted: false,
      password: 'hash',
      expense_proof_conditions: [...STORED],
    },
    {
      id: '38',
      role: Roles.MARKET,
      name: 'TEST Claude Market 2',
      status: Status.ACTIVE,
      isDeleted: false,
      password: 'hash',
      expense_proof_conditions: null,
    },
  ];
  const users = {
    find: jest.fn(() => Promise.resolve(rows.map((r) => ({ ...r })))),
    save: jest.fn(),
  };
  const service = Object.create(
    UserServiceService.prototype,
  ) as UserServiceService & Record<string, unknown>;
  Object.assign(service, { users });
  return { service, users };
}

describe('2026-12-02 — isbot global kaliti: identity.market.find_by_ids', () => {
  let before = EXPENSE_PROOF_POLICY.enforced;
  beforeEach(() => {
    before = EXPENSE_PROOF_POLICY.enforced;
  });
  afterEach(() => {
    EXPENSE_PROOF_POLICY.enforced = before;
  });

  it('⭐ sukut — o‘chiq: shartlar `[]`, null o‘zgarmaydi, parol chiqmaydi, hech narsa yozilmaydi', async () => {
    expect(EXPENSE_PROOF_POLICY.enforced).toBe(false);
    const { service, users } = makeService();

    const res = await service.findMarketsByIds(['37', '38']);

    const [a, b] = res.data as Array<Record<string, unknown>>;
    expect(a.expense_proof_conditions).toEqual([]);
    expect(b.expense_proof_conditions).toBeNull();
    expect(a).not.toHaveProperty('password');
    expect(a.name).toBe('TEST Claude Market');
    expect(users.save).not.toHaveBeenCalled();
  });

  it('qayta yoqilsa (`enforced: true`) — saqlangan to‘plam qaytadi', async () => {
    EXPENSE_PROOF_POLICY.enforced = true;
    const { service } = makeService();

    const res = await service.findMarketsByIds(['37']);

    expect(
      (res.data as Array<Record<string, unknown>>)[0].expense_proof_conditions,
    ).toEqual(STORED);
  });
});
