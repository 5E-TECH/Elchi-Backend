import { BadRequestException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { of } from 'rxjs';
import { ApiGatewayController } from './api-gateway.controller';

/**
 * (ega 2026-12-17) GET /users?extra_cost_approval=required|not_required:
 * gateway qiymatni tekshiradi va `identity.user.find_all` ga uzatadi (filtr
 * identity SO'ROVIDA). Noto'g'ri qiymat — 400, identity'ga so'rov yo'q.
 */
type Row = Record<string, unknown>;
type Pattern = { cmd: string };

const SUPERADMIN = {
  user: { sub: '1', username: 'sa', roles: ['superadmin'] },
};

describe('(ega 2026-12-17) GET /users extra_cost_approval', () => {
  let controller: ApiGatewayController;
  let identityClient: { send: jest.Mock };

  beforeEach(async () => {
    identityClient = {
      send: jest.fn(() =>
        of({
          statusCode: 200,
          data: { items: [], meta: { page: 1, limit: 10, total: 0 } },
        }),
      ),
    };
    const app: TestingModule = await Test.createTestingModule({
      controllers: [ApiGatewayController],
      providers: [
        { provide: 'IDENTITY', useValue: identityClient },
        { provide: 'FINANCE', useValue: { send: jest.fn() } },
        { provide: 'BRANCH', useValue: { send: jest.fn(() => of({})) } },
      ],
    }).compile();
    controller = app.get(ApiGatewayController);
  });

  const listUsers = (extraCostApproval?: string) =>
    controller.getUsers(
      undefined,
      'market',
      undefined,
      undefined,
      undefined,
      '1',
      '10',
      SUPERADMIN as never,
      undefined,
      extraCostApproval,
    );

  const identityQuery = () =>
    (identityClient.send.mock.calls[0] as [Pattern, { query: Row }])[1].query;

  it.each([
    ['required', 'required'],
    ['not_required', 'not_required'],
    [' NOT_REQUIRED ', 'not_required'],
  ])(
    '⭐ ?extra_cost_approval=%p → identity query.extra_cost_approval=%p',
    async (raw, expected) => {
      await listUsers(raw);
      expect(identityQuery()).toMatchObject({
        role: 'market',
        extra_cost_approval: expected,
      });
    },
  );

  it.each([undefined, ''])(
    '?extra_cost_approval=%p — filtr yo`q',
    async (raw) => {
      await listUsers(raw);
      expect(identityQuery().extra_cost_approval).toBeUndefined();
    },
  );

  it.each(['yes', 'true', 'off'])(
    '?extra_cost_approval=%p — 400, identity`ga so`rov yo`q',
    async (raw) => {
      await expect(listUsers(raw)).rejects.toBeInstanceOf(BadRequestException);
      expect(identityClient.send).not.toHaveBeenCalled();
    },
  );
});
