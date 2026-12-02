import { of } from 'rxjs';
import { CatalogServiceService } from './catalog-service.service';

/**
 * Bitta operator — bir nechta market, 3b (ega D5): «Mahsulotlarim» — 2+ faol
 * marketli operatorga hamma marketlari mahsulotlari birga (`user_ids`,
 * gateway a'zoliklardan qo'yadi). `user_id` ustun; bo'sh / yaroqsiz
 * ro'yxat — hech narsa (fail-closed).
 */
const make = () => {
  const andWhere = jest.fn().mockReturnThis();
  const qb = {
    select: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere,
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    skip: jest.fn().mockReturnThis(),
    take: jest.fn().mockReturnThis(),
    getManyAndCount: jest.fn(() => Promise.resolve([[], 0])),
  };
  const svc = new CatalogServiceService(
    { createQueryBuilder: jest.fn(() => qb) } as never,
    { send: jest.fn(() => of({})) } as never,
    { send: jest.fn(() => of({ success: true, data: [] })) } as never,
    { log: jest.fn(), logChange: jest.fn() } as never,
  );
  const clauses = () => andWhere.mock.calls.map((call: unknown[]) => call[0]);
  return { svc, andWhere, clauses };
};

describe('catalog findAll — operator market to`plami (3b)', () => {
  it('user_ids — hamma marketlar (takrorsiz, yaroqsizlari tashlanadi)', async () => {
    const { svc, andWhere, clauses } = make();
    await svc.findAll({ user_ids: ['20', '10', '20', "1' OR '1'='1"] });
    expect(andWhere).toHaveBeenCalledWith('product.user_id IN (:...userIds)', {
      userIds: ['20', '10'],
    });
    expect(clauses()).not.toContain('product.user_id = :user_id');
  });

  it('user_id berilsa — user_ids e`tiborsiz (avvalgi xatti-harakat)', async () => {
    const { svc, andWhere, clauses } = make();
    await svc.findAll({ user_id: '10', user_ids: ['20'] });
    expect(andWhere).toHaveBeenCalledWith('product.user_id = :user_id', {
      user_id: '10',
    });
    expect(clauses()).not.toContain('product.user_id IN (:...userIds)');
  });

  it('bo`sh / yaroqsiz user_ids — hech narsa (fail-closed)', async () => {
    for (const user_ids of [[], ['x']]) {
      const { svc, andWhere } = make();
      await svc.findAll({ user_ids });
      expect(andWhere).toHaveBeenCalledWith('1 = 0');
    }
  });
});
