import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { UpdateBranchRequestDto } from './branch.swagger.dto';

/**
 * (2026-12-11) `PATCH /branches/:id` — «Market pulini tasdiqlash muddati»
 * (`sale_confirm_hours`): 0..720 butun soat; `null` / '' — sukut (48);
 * formadan kelgan raqamli satr songa o'tadi.
 */
describe('UpdateBranchRequestDto.sale_confirm_hours', () => {
  const check = async (value: unknown) => {
    const dto = plainToInstance(UpdateBranchRequestDto, {
      sale_confirm_hours: value,
    });
    const errors = await validate(dto, {
      whitelist: true,
      forbidNonWhitelisted: true,
    });
    return { dto, errors };
  };

  it.each([
    [72, 72],
    [0, 0],
    [720, 720],
    ['24', 24],
    [' 48 ', 48],
    [null, null],
    ['', null],
  ])('%p → %p (o`tadi)', async (input, expected) => {
    const { dto, errors } = await check(input);
    expect(errors).toEqual([]);
    expect(dto.sale_confirm_hours).toBe(expected);
  });

  it.each([[-1], [721], [1.5], ['abc'], ['12h'], [true]])(
    '%p — rad etiladi',
    async (input) => {
      const { errors } = await check(input);
      expect(errors).toHaveLength(1);
      expect(errors[0].property).toBe('sale_confirm_hours');
    },
  );

  it('berilmasa — tegilmaydi', async () => {
    const dto = plainToInstance(UpdateBranchRequestDto, { name: 'Xorazm' });
    expect(await validate(dto)).toEqual([]);
    expect(dto.sale_confirm_hours).toBeUndefined();
  });
});
