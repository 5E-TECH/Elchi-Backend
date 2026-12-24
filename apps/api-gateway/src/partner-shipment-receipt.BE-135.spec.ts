/// <reference types="jest" />
import { BadRequestException, Logger, type Type } from '@nestjs/common';
import {
  CreatePartnerShipmentRequestDto,
  UpdatePartnerShipmentRequestDto,
} from './dto/partner-shipment.swagger.dto';
import { UzValidationPipe } from './validation/uz-validation.pipe';

/**
 * BE-135 (1-qism) — hamkor posilkasida fiskal chek maydonlari, HAQIQIY gateway
 * pipe'i (`main.ts` dagi sozlama) bilan: ilgari `price` / `fiscal` /
 * `delivery_price` «should not exist» 400 olardi.
 */
const pipe = new UzValidationPipe({
  whitelist: true,
  forbidNonWhitelisted: true,
  transform: true,
});

const FISCAL = {
  name: 'Quloqchin',
  mxik_code: '06402001001000000',
  package_code: '1505012',
  commitent_tin: '301234567',
  commission: true,
};
const item = (over: Record<string, unknown> = {}) => ({
  name: 'Quloqchin #12',
  quantity: 1,
  external_product_id: '12',
  weight_kg: 0.4,
  price: 425_000,
  fiscal: FISCAL,
  ...over,
});
const body = (over: Record<string, unknown> = {}) => ({
  external_order_id: 'ORD-1',
  elchi_market_id: '121',
  customer: { name: 'Ali', phone: '+998901234567' },
  district_id: '173',
  items: [item()],
  delivery_price: 25_000,
  cod_amount: 450_000,
  ...over,
});

const run = (
  value: unknown,
  metatype: Type = CreatePartnerShipmentRequestDto,
): Promise<unknown> => pipe.transform(value, { type: 'body', metatype });

const rejection = async (value: unknown, metatype?: Type): Promise<string> => {
  const error: unknown = await run(value, metatype).then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(BadRequestException);
  const { message } = (error as BadRequestException).getResponse() as {
    message: string[];
  };
  return message.join('; ');
};

describe('BE-135 — chek maydonlari gateway DTO`sida', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  });
  afterEach(() => warn.mockRestore());

  it('⭐ marketplace shakli qabul qilinadi va qiymatlar o`zgarmay o`tadi', async () => {
    await expect(run(body())).resolves.toEqual(body());
    expect(warn).not.toHaveBeenCalled();
  });

  it('⭐ TC3: chek maydonlarisiz eski tana — aynan o`zi', async () => {
    const old = body({
      items: [{ name: 'Kitob', quantity: 1, external_product_id: 'p' }],
    });
    delete (old as Record<string, unknown>).delivery_price;
    // RMQ'ga JSON ketadi: qo'shimcha kalit yo'q.
    expect(JSON.parse(JSON.stringify(await run(old)))).toStrictEqual(old);
  });

  it('PATCH ham shu maydonlarni qabul qiladi', async () => {
    const patch = {
      items: [item()],
      delivery_price: 0,
      cod_amount: 425_000,
    };
    await expect(run(patch, UpdatePartnerShipmentRequestDto)).resolves.toEqual(
      patch,
    );
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['MXIK 16 raqam', { mxik_code: '1'.repeat(16) }, /mxik_code 17 ta raqam/],
    ['MXIK harfli', { mxik_code: `${'1'.repeat(16)}a` }, /mxik_code 17 ta/],
    ['MXIK son (satr emas)', { mxik_code: 6402001001000000 }, /mxik_code 17/],
    ['STIR 8 raqam', { commitent_tin: '30123456' }, /STIR\) 9 ta raqam/],
    ['STIR 14 raqam', { commitent_tin: '3'.repeat(14) }, /STIR\) 9 ta raqam/],
    ['qadoq kodi harfli', { package_code: 'A1' }, /package_code 1–20 ta/],
    ['qadoq kodi 21 raqam', { package_code: '1'.repeat(21) }, /package_code/],
    ['nom bo`sh', { name: '   ' }, /chekdagi nom/],
    ['nom 256 belgi', { name: 'x'.repeat(256) }, /255 belgidan oshmasligi/],
    ['commission false', { commission: false }, /commission true/],
    ['commission yo`q', { commission: undefined }, /commission true/],
    ['ortiqcha maydon', { vat: 12 }, /property vat should not exist/],
  ])('fiscal: %s — 400', async (_name, broken, pattern) => {
    const reason = await rejection(
      body({ items: [item({ fiscal: { ...FISCAL, ...broken } })] }),
    );
    expect(reason).toMatch(pattern);
    expect(reason).toContain('items.0.fiscal.');
  });

  it.each<[string, Record<string, unknown>, RegExp]>([
    ['kasr narx', { items: [item({ price: 10.5 })] }, /price butun so'm/],
    ['manfiy narx', { items: [item({ price: -1 })] }, /price manfiy/],
    ['satr narx', { items: [item({ price: '425000' })] }, /price butun so'm/],
    ['fiscal satr', { items: [item({ fiscal: 'x' })] }, /fiscal obyekt/],
    ['kasr yetkazish', { delivery_price: 0.5 }, /delivery_price butun/],
    ['manfiy yetkazish', { delivery_price: -1 }, /delivery_price manfiy/],
  ])('%s — 400', async (_name, over, pattern) => {
    expect(await rejection(body(over))).toMatch(pattern);
  });

  it('⭐ rad sababi LOGDA, lekin STIR va telefon qiymati yo`q', async () => {
    await rejection(
      body({ items: [item({ fiscal: { ...FISCAL, mxik_code: '123' } })] }),
    );
    expect(warn).toHaveBeenCalledTimes(1);
    const text = String(warn.mock.calls[0][0]);
    expect(text).toContain('external_order_id="ORD-1"');
    expect(text).toContain('mxik_code 17 ta raqam');
    expect(text).not.toMatch(/301234567|901234567/);
  });
});
