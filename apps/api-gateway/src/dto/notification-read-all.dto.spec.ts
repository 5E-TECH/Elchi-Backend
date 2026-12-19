import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MarkAllReadQueryDto } from './notification.swagger.dto';

// 2026-12-19 tekshiruv FE-19: «Barchasini o'qilgan» joriy kategoriya tabi bo'yicha.
describe('FE-19 — PATCH /notifications/inbox/read-all?category=', () => {
  const errors = async (query: object) =>
    validate(plainToInstance(MarkAllReadQueryDto, query));

  it('kategoriyasiz va ma’lum kategoriya bilan — o‘tadi', async () => {
    expect(await errors({})).toHaveLength(0);
    expect(await errors({ category: 'finance' })).toHaveLength(0);
  });

  it('noma’lum kategoriya — rad', async () => {
    expect(await errors({ category: 'orders' })).toHaveLength(1);
  });
});
