import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ClientErrorGatewayController,
  ClientErrorReportDto,
  ClientNetworkReportDto,
} from './client-error-gateway.controller';
import { IS_PUBLIC_KEY } from './auth/public.decorator';

/**
 * QKCeGZ3N (4-band) — frontend xato chegarasi hisoboti: faqat kirgan foydalanuvchi, tuzilgan `client_error` jurnal
 * qatori, bazaga yozilmaydi; noto'g'ri yoki ortiqcha maydon — 400 (ValidationPipe whitelist + forbidNonWhitelisted).
 */
describe('ClientErrorGatewayController (QKCeGZ3N)', () => {
  const valid = {
    code: 'ERR-7F3A',
    message: 'r.forEach is not a function',
    path: '/orders?status=waiting',
    stack:
      'TypeError: r.forEach is not a function\n    at Hx (index-Bq3x.js:1:2345)',
    component_stack: '\n    at Orders',
    release: '2026-10-25',
    scope: 'page',
  };

  afterEach(() => jest.restoreAllMocks());

  it('⭐ logs one structured client_error line with the user and the report', () => {
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const controller = new ClientErrorGatewayController();

    const result = controller.report(
      {
        user: { sub: 42, roles: ['manager'] },
        headers: { 'user-agent': 'Mozilla/5.0 (Android)' },
      },
      valid as ClientErrorReportDto,
    );

    expect(result).toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(warn.mock.calls[0][0]))).toEqual({
      type: 'client_error',
      code: 'ERR-7F3A',
      message: 'r.forEach is not a function',
      path: '/orders?status=waiting',
      scope: 'page',
      release: '2026-10-25',
      user_id: '42',
      roles: ['manager'],
      user_agent: 'Mozilla/5.0 (Android)',
      stack: valid.stack,
      component_stack: valid.component_stack,
    });
  });

  it('route requires authentication (not @Public) and has its own 10/min throttle', () => {
    const handler = Object.getOwnPropertyDescriptor(
      ClientErrorGatewayController.prototype,
      'report',
    )?.value;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(
      Reflect.getMetadata(IS_PUBLIC_KEY, ClientErrorGatewayController),
    ).toBeUndefined();
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(10);
  });

  it('valid report passes validation', async () => {
    expect(
      await validate(plainToInstance(ClientErrorReportDto, valid)),
    ).toEqual([]);
  });

  it.each([
    ['bad code', { ...valid, code: 'DROP TABLE' }],
    ['message too long', { ...valid, message: 'x'.repeat(501) }],
    ['path too long', { ...valid, path: '/'.repeat(301) }],
    ['stack too long', { ...valid, stack: 's'.repeat(4001) }],
    ['unknown scope', { ...valid, scope: 'everything' }],
    ['missing path', { code: valid.code, message: valid.message }],
  ])('%s → rejected', async (_name, body) => {
    expect(
      (await validate(plainToInstance(ClientErrorReportDto, body))).length,
    ).toBeGreaterThan(0);
  });
});

/** Sekin internet rejasi 0-qadam (2026-12-19) — telefondagi uzilishlar to'plami: bitta `client_network` qatori. */
describe('ClientErrorGatewayController.reportNetwork', () => {
  const event = {
    kind: 'network',
    method: 'get',
    route: 'orders/:id/tracking',
    result: 'recovered',
    attempts: 3,
    ms: 4200,
    ago_s: 60,
    conn: '3g',
  };
  const errorsOf = async (body: object) =>
    validate(plainToInstance(ClientNetworkReportDto, body), {
      whitelist: true,
      forbidNonWhitelisted: true,
    });

  afterEach(() => jest.restoreAllMocks());

  it('⭐ logs one structured client_network line for the whole batch', () => {
    const log = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);

    const result = new ClientErrorGatewayController().reportNetwork(
      {
        user: { sub: 7, roles: ['courier'] },
        headers: { 'user-agent': 'Mozilla/5.0 (Android)' },
      },
      { events: [event, event], dropped: 4 } as ClientNetworkReportDto,
    );

    expect(result).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
      type: 'client_network',
      user_id: '7',
      roles: ['courier'],
      user_agent: 'Mozilla/5.0 (Android)',
      dropped: 4,
      events: [event, event],
    });
  });

  it('requires authentication and has its own 6/min throttle', () => {
    const handler = Object.getOwnPropertyDescriptor(
      ClientErrorGatewayController.prototype,
      'reportNetwork',
    )?.value;
    expect(Reflect.getMetadata(IS_PUBLIC_KEY, handler)).toBeUndefined();
    expect(Reflect.getMetadata('THROTTLER:LIMITdefault', handler)).toBe(6);
  });

  it('valid batch passes validation', async () => {
    expect(await errorsOf({ events: [event], dropped: 0 })).toEqual([]);
    expect(
      await errorsOf({ events: [{ ...event, route: 'orders/export.xlsx' }] }),
    ).toEqual([]);
  });

  it.each([
    ['no events', { events: [] }],
    ['too many events', { events: Array.from({ length: 31 }, () => event) }],
    [
      'phone number in the route',
      { events: [{ ...event, route: 'orders/998901234567' }] },
    ],
    [
      'query string in the route',
      { events: [{ ...event, route: 'orders?search=Ali' }] },
    ],
    ['raw id in the route', { events: [{ ...event, route: 'orders/10064' }] }],
    ['unknown kind', { events: [{ ...event, kind: 'other' }] }],
    ['extra field', { events: [{ ...event, token: 'abc' }] }],
  ])('%s → rejected', async (_name, body) => {
    expect((await errorsOf(body)).length).toBeGreaterThan(0);
  });
});
