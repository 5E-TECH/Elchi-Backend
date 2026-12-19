import 'reflect-metadata';
import {
  ExecutionContext,
  INestApplication,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import { JwtAuthGuard } from './auth/jwt-auth.guard';
import { RolesGuard } from './auth/roles.guard';
import {
  SmsGatewayController,
  SmsPublicGatewayController,
} from './sms-gateway.controller';
import { WebhookGatewayController } from './webhook-gateway.controller';

describe('SMS gateway routes', () => {
  let app: INestApplication;
  const send = jest.fn();
  const integrationSend = jest.fn();
  let roles: string[] = ['superadmin'];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        WebhookGatewayController,
        SmsPublicGatewayController,
        SmsGatewayController,
      ],
      providers: [
        { provide: 'NOTIFICATION', useValue: { send } },
        { provide: 'INTEGRATION', useValue: { send: integrationSend } },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest<{ user?: unknown }>().user = {
            sub: '1',
            roles,
          };
          return true;
        },
      })
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    roles = ['superadmin'];
    send.mockReset().mockReturnValue(of({ ok: true }));
    integrationSend.mockReset().mockReturnValue(of({ ok: true }));
  });

  const http = () => app.getHttpServer() as Parameters<typeof request>[0];

  it('DLR /webhooks/sms/eskiz goes to notification (NOT the integration /webhooks/:slug)', async () => {
    const res = await request(http())
      .post('/webhooks/sms/eskiz?cmid=notif-1&token=abc')
      .send({ status: 'DELIVRD' });
    expect(res.status).toBe(200);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'notification.sms.dlr' },
      {
        provider: 'eskiz',
        query: { cmid: 'notif-1', token: 'abc' },
        body: { status: 'DELIVRD' },
      },
    );
    expect(integrationSend).not.toHaveBeenCalled();
  });

  it('2026-12-19 BE-11: havolani OCHISH obunadan chiqarmaydi — tekshiradi va tugmali sahifa', async () => {
    const page = await request(http()).get('/sms/stop/AbCdEfGhIjKlMnOpQrStUv');
    expect(page.status).toBe(200);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'notification.sms.opt_out' },
      { token: 'AbCdEfGhIjKlMnOpQrStUv', dry_run: true },
    );
    expect(page.text).toContain(
      '<form method="post" action="/sms/stop/AbCdEfGhIjKlMnOpQrStUv">',
    );
    expect(page.text).toContain('Obunani bekor qilish');
    expect(page.text).not.toContain('Obuna bekor qilindi');
    expect(page.text).toContain('noindex');
  });

  it('BE-11: tugma (POST) — obunadan chiqaradi; noto‘g‘ri token — 404', async () => {
    const ok = await request(http()).post('/sms/stop/AbCdEfGhIjKlMnOpQrStUv');
    expect(ok.status).toBe(200);
    expect(send).toHaveBeenCalledWith(
      { cmd: 'notification.sms.opt_out' },
      { token: 'AbCdEfGhIjKlMnOpQrStUv', dry_run: false },
    );
    expect(ok.text).toContain('Obuna bekor qilindi');
    send.mockReturnValue(throwError(() => ({ statusCode: 404 })));
    const badGet = await request(http()).get('/sms/stop/bad');
    expect(badGet.status).toBe(404);
    expect(badGet.text).not.toContain('<form');
    const badPost = await request(http()).post('/sms/stop/bad');
    expect(badPost.status).toBe(404);
  });

  it('BE-11: token sahifaga HTML sifatida tushmaydi (action URL kodlangan)', async () => {
    const page = await request(http()).get(
      `/sms/stop/${encodeURIComponent('"><script>x</script>')}`,
    );
    expect(page.text).not.toContain('<script>x</script>');
  });

  it('2026-12-19 BE-21: tizim shablonlari (otp.login, user.temp_password, security) — admin 403, superadmin o‘tadi', async () => {
    roles = ['admin'];
    for (const body of [
      {
        code: 'otp.login',
        message_class: 'security',
        lang: 'uz',
        text: 'Kod: {{code}}',
      },
      {
        code: 'user.temp_password',
        message_class: 'transactional',
        lang: 'uz',
        text: 'Parol',
      },
      { code: 'my.new', message_class: 'security', lang: 'uz', text: 'x' },
    ]) {
      await request(http())
        .post('/notifications/sms/templates')
        .send(body)
        .expect(403);
    }
    expect(send).not.toHaveBeenCalled();
    // Oddiy shablon — admin ham o'zgartiradi.
    await request(http())
      .post('/notifications/sms/templates')
      .send({
        code: 'order.sold',
        message_class: 'transactional',
        lang: 'uz',
        text: 'x',
      })
      .expect(201);
    roles = ['superadmin'];
    await request(http())
      .post('/notifications/sms/templates')
      .send({
        code: 'otp.login',
        message_class: 'security',
        lang: 'uz',
        text: 'Kod: {{code}}',
      })
      .expect(201);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('campaign send forwards the Idempotency-Key and the requester', async () => {
    await request(http())
      .post('/notifications/sms/campaigns')
      .set('Idempotency-Key', 'k-1')
      .send({
        message_class: 'promo',
        text: 'Chegirma',
        segment: { phones: ['+998901111111'] },
      })
      .expect(201);
    expect(send.mock.calls[0][0]).toEqual({
      cmd: 'notification.sms.campaign.send',
    });
    expect(send.mock.calls[0][1]).toMatchObject({
      idempotency_key: 'k-1',
      requester_id: '1',
    });
  });

  it("(sVByLMnt) campaign is promo-only: 'transactional'/'security' → 400 before the service (preview and send)", async () => {
    for (const messageClass of ['transactional', 'security']) {
      const body = {
        message_class: messageClass,
        text: 'Kuzgi chegirma 20%',
        segment: { phones: ['+998901111111'] },
      };
      const preview = await request(http())
        .post('/notifications/sms/campaigns/preview')
        .send(body)
        .expect(400);
      expect(JSON.stringify(preview.body)).toContain('promo');
      await request(http())
        .post('/notifications/sms/campaigns')
        .set('Idempotency-Key', `k-${messageClass}`)
        .send(body)
        .expect(400);
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('validation: unknown provider / extra fields are rejected before reaching the service', async () => {
    await request(http())
      .put('/notifications/sms/accounts')
      .send({
        provider: 'twilio',
        sender_profile: 'default',
        login: 'a',
        password: 'b',
        sender: 'X',
      })
      .expect(400);
    await request(http())
      .post('/notifications/sms/templates')
      .send({
        code: 'a.b',
        message_class: 'promo',
        lang: 'uz',
        text: 'x',
        hacker: 1,
      })
      .expect(400);
    expect(send).not.toHaveBeenCalled();
  });
});
