import { RpcException } from '@nestjs/microservices';
import { DataSource, SelectQueryBuilder } from 'typeorm';
import { Roles } from '@app/common';
import { User } from './entities/user.entity';
import { UserServiceService } from './user-service.service';

/**
 * (ega 2026-12-17) GET /users «Xarajat tasdig'i» filtri
 * (`identity.user.find_all`): `required` — `extra_cost_requires_approval =
 * true`, `not_required` — «Tasdiqsiz». Berilsa FAQAT marketlar; shart
 * `baseQb` da — ro'yxat ham, countsByRole ham filtrdan keyin. Haqiqiy
 * TypeORM SQL'i (bazasiz), yA31z7Rr telegram_linked filtri bilan bir usul.
 */
type Captured = { kind: string; sql: string; params: unknown[] };

describe('(ega 2026-12-17) findAllAdmins extra_cost_approval (SQL)', () => {
  let dataSource: DataSource;
  let captured: Captured[];

  beforeAll(async () => {
    dataSource = new DataSource({ type: 'postgres', entities: [User] });
    await (
      dataSource as unknown as { buildMetadatas(): Promise<void> }
    ).buildMetadatas();
  });

  beforeEach(() => {
    captured = [];
    const capture = (kind: string, result: unknown) =>
      function (this: SelectQueryBuilder<User>) {
        const [sql, params] = this.getQueryAndParameters();
        captured.push({ kind, sql, params });
        return Promise.resolve(result);
      };
    jest
      .spyOn(SelectQueryBuilder.prototype, 'getManyAndCount')
      .mockImplementation(capture('list', [[], 0]) as never);
    jest
      .spyOn(SelectQueryBuilder.prototype, 'getRawMany')
      .mockImplementation(capture('counts', []) as never);
  });

  afterEach(() => jest.restoreAllMocks());

  const makeService = () => {
    const noopClient = { send: jest.fn(), emit: jest.fn() };
    return new UserServiceService(
      dataSource.getRepository(User) as never,
      noopClient as never, // search
      noopClient as never, // catalog
      noopClient as never, // order
      noopClient as never, // logistics
      noopClient as never, // finance
      noopClient as never, // branch
      { encrypt: jest.fn(), compare: jest.fn() } as never,
      { get: jest.fn() } as never,
      { log: jest.fn(), logChange: jest.fn() } as never,
    );
  };

  it.each([
    ['required', true],
    ['not_required', false],
  ])(
    '⭐ extra_cost_approval=%p — ro`yxat va countsByRole: faqat market, ustun = %p',
    async (value, expected) => {
      await makeService().findAllAdmins({
        extra_cost_approval: value,
        status: 'active',
      });

      expect(captured.map((c) => c.kind).sort()).toEqual(['counts', 'list']);
      for (const { sql, params } of captured) {
        expect(sql).toMatch(
          /"admin"\."role" = \$\d+ AND "admin"\."extra_cost_requires_approval" = \$\d+/,
        );
        // Boshqa filtrlar bilan AND.
        expect(sql).toContain('"admin"."status" = $');
        expect(params).toEqual(expect.arrayContaining([Roles.MARKET]));
        expect(params).toContain(expected);
      }
    },
  );

  it.each([undefined, null, ''])(
    'extra_cost_approval=%p — filtr yo`q',
    async (value) => {
      await makeService().findAllAdmins({ extra_cost_approval: value });
      expect(captured).toHaveLength(2);
      for (const { sql } of captured) {
        // SELECT ro'yxatida ustun bor — shart faqat WHERE qismida tekshiriladi.
        expect(sql.slice(sql.indexOf(' WHERE '))).not.toContain(
          'extra_cost_requires_approval',
        );
      }
    },
  );

  it.each(['yes', 'true', 'REQUIRED', 1])(
    'extra_cost_approval=%p — 400, bazaga so`rov yo`q',
    async (value) => {
      const error = await makeService()
        .findAllAdmins({ extra_cost_approval: value as never })
        .then(
          () => null,
          (e: unknown) => e,
        );

      expect(error).toBeInstanceOf(RpcException);
      expect(
        ((error as RpcException).getError() as { statusCode?: number })
          .statusCode,
      ).toBe(400);
      expect(captured).toHaveLength(0);
    },
  );
});
