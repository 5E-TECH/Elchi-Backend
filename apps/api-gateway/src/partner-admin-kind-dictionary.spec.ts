import 'reflect-metadata';
import { ExecutionContext, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { of } from 'rxjs';
import { PartnerAdminGatewayController } from './partner-admin-gateway.controller';
import { RolesGuard } from './auth/roles.guard';
import { LinkPartnerMarketRequestDto } from './dto/partner-market-admin.swagger.dto';
import {
  CreatePartnerRequestDto,
  UpdatePartnerRequestDto,
} from './dto/partner.swagger.dto';

/**
 * Integratsiyalar qayta dizayni, 3-bosqich (2026-12-03) — admin hamkor
 * marshrutlari: `?kind=`, `GET :id`, `GET :id/balance`, `POST :id/markets`
 * `mode: 'create'`, `kind` / `status_map` DTO'lari.
 */
describe('PartnerAdminGatewayController — tur, lug‘at, balans', () => {
  const guard = new RolesGuard(new Reflector());
  const ctxFor = (handler: (...args: unknown[]) => unknown, roles: string[]) =>
    ({
      getHandler: () => handler,
      getClass: () => PartnerAdminGatewayController,
      switchToHttp: () => ({
        getRequest: () => ({ user: { sub: '1', username: 'u', roles } }),
      }),
    }) as unknown as ExecutionContext;
  const proto = PartnerAdminGatewayController.prototype as unknown as Record<
    string,
    (...args: unknown[]) => unknown
  >;

  it.each(['getOne', 'balance', 'list'])(
    '%s: faqat superadmin / admin',
    (name) => {
      for (const roles of [['registrator'], ['manager'], ['market']]) {
        expect(guard.canActivate(ctxFor(proto[name], roles))).toBe(false);
      }
      for (const roles of [['superadmin'], ['admin']]) {
        expect(guard.canActivate(ctxFor(proto[name], roles))).toBe(true);
      }
    },
  );

  it('RMQ: list kind / get / balance / link mode=create payloadlari', async () => {
    const send = jest.fn(() => of({ statusCode: 200, data: {} }));
    const controller = new PartnerAdminGatewayController({ send } as never);
    const req = { user: { sub: '1', roles: ['admin'] } };

    await controller.list('marketplace');
    await controller.list();
    await controller.getOne('3');
    await controller.balance('3');
    await controller.linkMarket(
      '3',
      {
        mode: 'create',
        external_seller_id: 'seller_1240',
        name: 'Uy jihozlari (EM)',
        phone: '+998903001212',
        tariff_home: 25000,
      },
      req,
    );

    expect(send.mock.calls).toEqual([
      [{ cmd: 'integration.partner.list' }, { kind: 'marketplace' }],
      [{ cmd: 'integration.partner.list' }, { kind: null }],
      [{ cmd: 'integration.partner.get' }, { id: '3' }],
      [{ cmd: 'integration.partner.balance' }, { partner_id: '3' }],
      [
        { cmd: 'integration.partner.markets.link' },
        {
          partner_id: '3',
          mode: 'create',
          external_seller_id: 'seller_1240',
          name: 'Uy jihozlari (EM)',
          phone: '+998903001212',
          tariff_home: 25000,
          tariff_center: undefined,
          requester: { id: '1', roles: ['admin'] },
        },
      ],
    ]);
  });

  const pipe = new ValidationPipe({
    whitelist: true,
    forbidNonWhitelisted: true,
    transform: true,
  });
  const validate = <T>(metatype: new () => T, body: unknown) =>
    pipe.transform(body, { type: 'body', metatype }) as Promise<T>;

  it('link DTO: create rejimi — nom/telefon majburiy, elchi_market_id taqiqlangan', async () => {
    await expect(
      validate(LinkPartnerMarketRequestDto, {
        mode: 'create',
        external_seller_id: ' seller_1240 ',
        name: ' Uy jihozlari ',
        phone: '+998903001212',
        tariff_home: 25000,
        tariff_center: 0,
      }),
    ).resolves.toEqual(
      expect.objectContaining({
        mode: 'create',
        external_seller_id: 'seller_1240',
        name: 'Uy jihozlari',
        tariff_home: 25000,
      }),
    );
    for (const body of [
      { mode: 'create', external_seller_id: 's', phone: '+998903001212' },
      { mode: 'create', external_seller_id: 's', name: 'X' },
      {
        mode: 'create',
        external_seller_id: 's',
        name: 'X',
        phone: '+998903001212',
        elchi_market_id: '500',
      },
      {
        mode: 'create',
        external_seller_id: 's',
        name: 'X',
        phone: '+998903001212',
        tariff_home: -1,
      },
      // link rejimida create maydonlari — 400
      { external_seller_id: 's', elchi_market_id: '500', name: 'X' },
      { mode: 'link', external_seller_id: 's' },
      { mode: 'merge', external_seller_id: 's', elchi_market_id: '1' },
    ]) {
      await expect(
        validate(LinkPartnerMarketRequestDto, body),
      ).rejects.toBeDefined();
    }
  });

  it('create/update DTO: kind faqat ikki qiymat; status_map obyekt yoki null', async () => {
    await expect(
      validate(CreatePartnerRequestDto, { name: 'EM', kind: 'marketplace' }),
    ).resolves.toEqual(
      expect.objectContaining({ name: 'EM', kind: 'marketplace' }),
    );
    // sekretsiz yaratish — DTO o'tkazadi (servis avto yaratadi)
    await expect(
      validate(CreatePartnerRequestDto, {
        name: 'Beepost',
        webhook_url: 'https://api.beepost.uz/elchi/webhook',
      }),
    ).resolves.toBeDefined();
    await expect(
      validate(CreatePartnerRequestDto, { name: 'EM', kind: 'bank' }),
    ).rejects.toBeDefined();

    await expect(
      validate(UpdatePartnerRequestDto, {
        status_map: { sold: '5', cancelled: 7 },
        kind: 'delivery_service',
      }),
    ).resolves.toEqual(
      expect.objectContaining({ status_map: { sold: '5', cancelled: 7 } }),
    );
    await expect(
      validate(UpdatePartnerRequestDto, { status_map: null }),
    ).resolves.toBeDefined();
    for (const body of [{ status_map: 'sold=5' }, { kind: 'x' }]) {
      await expect(
        validate(UpdatePartnerRequestDto, body),
      ).rejects.toBeDefined();
    }
  });
});
