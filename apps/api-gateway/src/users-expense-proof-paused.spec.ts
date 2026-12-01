import { Logger } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { of } from 'rxjs';
import { EXPENSE_PROOF_POLICY } from '@app/common';
import { ApiGatewayController } from './api-gateway.controller';
import { RealtimeGateway } from './realtime/realtime.gateway';

/**
 * 2026-12-02 — `GET /users/:id` (market): `expense_proof_paused`.
 * Rasm/video isbot global kaliti o'chiq bo'lsa (`EXPENSE_PROOF_POLICY`)
 * `true`. Saqlangan `expense_proof_conditions` o'zgarmasdan qaytadi (market
 * sahifasidagi kalitlar shu qiymatni ko'rsatadi). Boshqa rollarda maydon yo'q.
 */
type Row = Record<string, unknown>;
type Pattern = { cmd: string };

const SUPERADMIN = {
  user: { sub: '1', username: 'sa', roles: ['superadmin'] },
};

const rows: Row[] = [
  {
    id: '37',
    role: 'market',
    name: 'TEST Claude Market',
    expense_proof_conditions: ['sell_any', 'partly_sell'],
  },
  { id: '25', role: 'courier', name: 'TEST kuryer' },
];

describe('2026-12-02 — GET /users/:id: expense_proof_paused', () => {
  let controller: ApiGatewayController;
  let before = EXPENSE_PROOF_POLICY.enforced;

  beforeEach(async () => {
    before = EXPENSE_PROOF_POLICY.enforced;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const identityClient = {
      send: jest.fn((pattern: Pattern, payload: Row) => {
        if (pattern.cmd === 'identity.user.find_by_id') {
          const found = rows.find((row) => row.id === String(payload.id));
          return of({ statusCode: 200, data: found ? { ...found } : null });
        }
        return of({ data: { items: [] } });
      }),
    };
    const app: TestingModule = await Test.createTestingModule({
      controllers: [ApiGatewayController],
      providers: [
        { provide: 'IDENTITY', useValue: identityClient },
        { provide: 'FINANCE', useValue: { send: jest.fn() } },
        {
          provide: 'BRANCH',
          useValue: { send: jest.fn(() => of({ data: [] })) },
        },
        { provide: RealtimeGateway, useValue: { isPresent: () => false } },
      ],
    }).compile();
    controller = app.get(ApiGatewayController);
  });

  afterEach(() => {
    EXPENSE_PROOF_POLICY.enforced = before;
    jest.restoreAllMocks();
  });

  const getUser = (id: string) =>
    controller.getUserById(id, SUPERADMIN) as Promise<{
      data: Row;
    }>;

  it('⭐ sukut (o‘chiq): market — `expense_proof_paused: true`, saqlangan shartlar o‘zgarmagan', async () => {
    expect(EXPENSE_PROOF_POLICY.enforced).toBe(false);
    const res = await getUser('37');
    expect(res.data).toMatchObject({
      expense_proof_paused: true,
      expense_proof_conditions: ['sell_any', 'partly_sell'],
    });
  });

  it('qayta yoqilsa — `expense_proof_paused: false`', async () => {
    EXPENSE_PROOF_POLICY.enforced = true;
    const res = await getUser('37');
    expect(res.data.expense_proof_paused).toBe(false);
  });

  it('market bo‘lmagan foydalanuvchida maydon yo‘q', async () => {
    const res = await getUser('25');
    expect(res.data).not.toHaveProperty('expense_proof_paused');
  });
});
