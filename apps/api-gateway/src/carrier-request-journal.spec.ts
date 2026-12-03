/**
 * CARRIER SO'ROVLAR JURNALI — gateway (2026-12-03).
 *
 * Akkaunti aniqlangan har Carrier API so'rovi tugagach BITTA fire-and-forget
 * `emit`; jurnal so'rovni hech qachon sekinlashtirmaydi va yiqitmaydi;
 * tana / telefon / QR / kalit yozilmaydi; noma'lum kalit — hech narsa.
 */
import { EventEmitter } from 'events';
import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { ClientProxy } from '@nestjs/microservices';
import { from, lastValueFrom, of, throwError } from 'rxjs';
import { CARRIER_REQUEST_LOG_EVENT } from '@app/common';
import { CarrierApiKeyGuard } from './auth/carrier-api-key.guard';
import {
  CarrierAuthGatewayController,
  CARRIER_AUTH_INVALID_MESSAGE,
} from './carrier-auth-gateway.controller';
import {
  CarrierRequestJournal,
  CarrierRequestJournalInterceptor,
  describeCarrierError,
  failCarrierRequest,
  noteCarrierRequest,
} from './carrier-request-journal';

class FakeRes extends EventEmitter {
  statusCode = 200;
  writableFinished = false;
  finish(status = this.statusCode) {
    this.statusCode = status;
    this.writableFinished = true;
    this.emit('finish');
    this.emit('close');
  }
}

const makeReq = (over: Record<string, unknown> = {}) => {
  const res = new FakeRes();
  const req: Record<string, unknown> = {
    method: 'POST',
    route: { path: '/orderstatus/update' },
    headers: {
      authorization: 'Bearer secret.token.value',
      'x-api-key': 'elc_secret',
    },
    body: { order_id: 5, status: 12, phone: '+998901234567', name: 'Ali' },
    res,
    ...over,
  };
  return { req, res };
};

const makeJournal = (emitImpl?: () => unknown) => {
  const emit = jest.fn(emitImpl ?? (() => of(undefined)));
  const journal = new CarrierRequestJournal({ emit } as unknown as ClientProxy);
  return { journal, emit };
};

const emitted = (emit: jest.Mock) =>
  emit.mock.calls.map(([pattern, payload]) => ({ pattern, payload }));

describe('CarrierRequestJournal — yozish', () => {
  it('⭐ begin + javob tugadi → BITTA emit, faqat qisqa ma’lumot (tana/telefon/kalit yo‘q)', () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq();
    journal.begin(req, '7');
    noteCarrierRequest(req, '12 → sold (#5)');
    res.finish(200);

    expect(emit).toHaveBeenCalledTimes(1);
    const [{ pattern, payload }] = emitted(emit);
    expect(pattern).toEqual({ cmd: CARRIER_REQUEST_LOG_EVENT });
    expect(payload).toMatchObject({
      carrier_account_id: '7',
      kind: 'status',
      method: 'POST',
      path: '/orderstatus/update',
      status_code: 200,
      error_code: null,
      message: '12 → sold (#5)',
    });
    expect(typeof payload.duration_ms).toBe('number');
    expect(Number.isNaN(Date.parse(payload.at))).toBe(false);
    const serialized = JSON.stringify(payload);
    for (const secret of [
      '998901234567',
      'Ali',
      'elc_secret',
      'secret.token',
      'order_id',
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it('finish + close — bitta yozuv; begin ikki marta — bitta tinglovchi', () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq();
    journal.begin(req, '7');
    journal.begin(req, '7');
    res.finish();
    res.emit('close');
    expect(emit).toHaveBeenCalledTimes(1);
    expect(res.listenerCount('finish')).toBe(0);
  });

  it('⭐ akkaunt aniqlanmagan (begin yo‘q / id yaroqsiz) — hech narsa yuborilmaydi', () => {
    const { journal, emit } = makeJournal();
    const a = makeReq();
    failCarrierRequest(a.req, new ForbiddenException('x'));
    a.res.finish(401);
    const b = makeReq();
    journal.begin(b.req, 'abc');
    journal.begin(b.req, '');
    b.res.finish(401);
    expect(emit).not.toHaveBeenCalled();
  });

  it('⭐ emit sinxron throw qilsa ham, observable xato bersa ham — so‘rov buzilmaydi', () => {
    const throwing = makeJournal(() => {
      throw new Error('rmq down');
    });
    const a = makeReq();
    throwing.journal.begin(a.req, '7');
    expect(() => a.res.finish()).not.toThrow();

    const failing = makeJournal(() => throwError(() => new Error('rmq down')));
    const b = makeReq();
    failing.journal.begin(b.req, '7');
    expect(() => b.res.finish()).not.toThrow();
    expect(failing.emit).toHaveBeenCalledTimes(1);
  });

  it('mijoz ulanishni uzdi (faqat close) — 499', () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq();
    journal.begin(req, '7');
    res.emit('close');
    expect(emitted(emit)[0].payload).toMatchObject({ status_code: 499 });
  });

  it('route yo‘q — raqamli segment `:id`, query tashlanadi', () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq({
      route: undefined,
      method: 'post',
      path: '/carrier/orders/58301/status',
    });
    journal.begin(req, '7');
    res.finish();
    expect(emitted(emit)[0].payload).toMatchObject({
      method: 'POST',
      path: '/carrier/orders/:id/status',
      kind: 'status',
    });
  });
});

describe('CarrierRequestJournalInterceptor', () => {
  const run = async (req: unknown, handler: () => unknown) => {
    const interceptor = new CarrierRequestJournalInterceptor();
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    const next: CallHandler = { handle: () => handler() as never };
    return lastValueFrom(interceptor.intercept(context, next));
  };

  it('⭐ Olcha yo‘li: HTTP 200 ichidagi 400 — jurnalga MANTIQIY 400 va sabab; xato o‘zgarmay qayta otiladi', async () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq();
    journal.begin(req, '7');
    const error = new BadRequestException(
      "status qiymati noma'lum: delivered (12 — kuryer yetkazdi)",
    );
    await expect(run(req, () => throwError(() => error))).rejects.toBe(error);
    // CarrierOlchaExceptionFilter 400 ni HTTP 200 da qaytaradi.
    res.finish(200);
    expect(emitted(emit)[0].payload).toMatchObject({
      status_code: 400,
      message: "status qiymati noma'lum: delivered (12 — kuryer yetkazdi)",
    });
  });

  it('muvaffaqiyat — xato belgilanmaydi', async () => {
    const { journal, emit } = makeJournal();
    const { req, res } = makeReq();
    journal.begin(req, '7');
    await expect(run(req, () => of({ success: true }))).resolves.toEqual({
      success: true,
    });
    res.finish(200);
    expect(emitted(emit)[0].payload).toMatchObject({
      status_code: 200,
      error_code: null,
    });
  });
});

describe('describeCarrierError', () => {
  it('HttpException kodi, RPC obyekti (data.reason), timeout, noma’lum', () => {
    expect(
      describeCarrierError(
        new ForbiddenException({
          statusCode: 403,
          message: 'Bog‘langan kurier faol emas',
          code: 'CARRIER_COURIER_INACTIVE',
        }),
      ),
    ).toEqual({
      status: 403,
      code: 'CARRIER_COURIER_INACTIVE',
      message: 'Bog‘langan kurier faol emas',
    });
    expect(
      describeCarrierError({
        statusCode: 404,
        message: 'Order not found',
        data: { reason: 'order_not_found' },
      }),
    ).toEqual({
      status: 404,
      code: 'order_not_found',
      message: 'Order not found',
    });
    const timeout = new Error('Timeout has occurred');
    timeout.name = 'TimeoutError';
    expect(describeCarrierError(timeout).status).toBe(504);
    expect(describeCarrierError('boom')).toEqual({
      status: 500,
      code: null,
      message: null,
    });
  });
});

describe('CarrierApiKeyGuard + jurnal', () => {
  const valid = {
    id: '3',
    name: 'BTS',
    is_active: true,
    ip_allowlist: null,
    courier_user_id: '55',
    courier_active: true,
  };
  const contextOf = (req: unknown) =>
    ({
      switchToHttp: () => ({ getRequest: () => req }),
    }) as unknown as ExecutionContext;

  it('⭐ noma’lum kalit — begin YO‘Q (401, jurnal bo‘sh)', async () => {
    const { journal, emit } = makeJournal();
    const begin = jest.spyOn(journal, 'begin');
    const guard = new CarrierApiKeyGuard(
      { send: jest.fn(() => of(null)) } as unknown as ClientProxy,
      undefined,
      journal,
    );
    const { req, res } = makeReq({ headers: { 'x-api-key': 'elc_bad' } });
    await expect(guard.canActivate(contextOf(req))).rejects.toThrow();
    res.finish(401);
    expect(begin).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('⭐ akkaunt topildi, lekin faol emas — 403 jurnalda (sabab bilan)', async () => {
    const { journal, emit } = makeJournal();
    const guard = new CarrierApiKeyGuard(
      {
        send: jest.fn(() => of({ ...valid, is_active: false })),
      } as unknown as ClientProxy,
      undefined,
      journal,
    );
    const { req, res } = makeReq({ headers: { 'x-api-key': 'elc_ok' } });
    await expect(guard.canActivate(contextOf(req))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    res.finish(403);
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emitted(emit)[0].payload).toMatchObject({
      carrier_account_id: '3',
      status_code: 403,
      message: 'Carrier akkaunt faol emas',
    });
  });

  it('muvaffaqiyatli kalit — begin akkaunt id bilan', async () => {
    const { journal, emit } = makeJournal();
    const guard = new CarrierApiKeyGuard(
      { send: jest.fn(() => of(valid)) } as unknown as ClientProxy,
      undefined,
      journal,
    );
    const { req, res } = makeReq({ headers: { 'x-api-key': 'elc_ok' } });
    await expect(guard.canActivate(contextOf(req))).resolves.toBe(true);
    res.finish(200);
    expect(emitted(emit)[0].payload).toMatchObject({
      carrier_account_id: '3',
      status_code: 200,
    });
  });
});

describe('/auth/token + jurnal', () => {
  it('⭐ username (akkaunt ID) bor, parol xato — shu akkaunt jurnalida 401; parol yozilmaydi', async () => {
    const { journal, emit } = makeJournal();
    const keys = {
      resolveByKey: jest.fn(() => Promise.resolve(null)),
      admit: jest.fn(),
    };
    const controller = new CarrierAuthGatewayController(
      keys as never,
      { issue: jest.fn() } as never,
      journal,
    );
    const { req, res } = makeReq({ route: { path: '/auth/token' } });
    const interceptor = new CarrierRequestJournalInterceptor();
    const context = {
      switchToHttp: () => ({ getRequest: () => req }),
    } as unknown as ExecutionContext;
    await expect(
      lastValueFrom(
        interceptor.intercept(context, {
          handle: () =>
            from(
              controller.token(
                { username: '9', password: 'elc_wrong_pw' },
                req as never,
              ),
            ),
        }),
      ),
    ).rejects.toThrow(CARRIER_AUTH_INVALID_MESSAGE);
    res.finish(401);
    expect(emit).toHaveBeenCalledTimes(1);
    const payload = emitted(emit)[0].payload;
    expect(payload).toMatchObject({
      carrier_account_id: '9',
      kind: 'token',
      status_code: 401,
      message: CARRIER_AUTH_INVALID_MESSAGE,
    });
    expect(JSON.stringify(payload)).not.toContain('elc_wrong_pw');
  });

  it('username raqam emas — jurnal yo‘q', async () => {
    const { journal, emit } = makeJournal();
    const controller = new CarrierAuthGatewayController(
      { resolveByKey: jest.fn(() => Promise.resolve(null)) } as never,
      { issue: jest.fn() } as never,
      journal,
    );
    const { req, res } = makeReq({ route: { path: '/auth/token' } });
    await expect(
      controller.token({ username: 'admin', password: 'x' }, req as never),
    ).rejects.toThrow();
    res.finish(401);
    expect(emit).not.toHaveBeenCalled();
  });
});
