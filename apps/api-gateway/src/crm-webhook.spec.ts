import express from 'express';
import request from 'supertest';
import { of } from 'rxjs';
import {
  applyCrmWebhookBodyParser,
  CRM_WEBHOOK_BODY_LIMIT_BYTES,
} from './crm-webhook-body';
import { WebhookGatewayController } from './webhook-gateway.controller';

/**
 * `POST /webhooks/crm/:slug/:token` — amoCRM / Bitrix24 xabarlari.
 *
 *  - tana XOM (Buffer) olinadi: ommaviy o'zgarishdagi 1000+ form juftlari
 *    Express `parameterLimit` ga urilib 413 bo'lmasin;
 *  - 64 KB dan katta tana — 413;
 *  - integration-service'ga xom tana base64 + `Content-Type` bilan boradi,
 *    javob kodi o'zgarishsiz qaytadi.
 */

function makeApp() {
  const app = express();
  applyCrmWebhookBodyParser(app as never);
  app.use(express.json());
  app.use(express.urlencoded({ extended: true }));
  app.post('/webhooks/crm/:slug/:token', (req, res) => {
    res.json({
      raw: Buffer.isBuffer(req.body),
      length: Buffer.isBuffer(req.body) ? req.body.length : null,
    });
  });
  app.post('/webhooks/:slug', (req, res) => {
    res.json({ raw: Buffer.isBuffer(req.body), body: req.body });
  });
  return app;
}

describe('CRM webhook tanasi', () => {
  it('1500 juftli form tana — xom Buffer (parameterLimit 413 emas)', async () => {
    const pairs = Array.from(
      { length: 1500 },
      (_, i) => `leads[status][${i}][id]=${i + 1}`,
    ).join('&');
    const res = await request(makeApp())
      .post('/webhooks/crm/mebel-amo/tok123')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(pairs);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ raw: true, length: Buffer.byteLength(pairs) });
  });

  it('64 KB dan katta — 413', async () => {
    const res = await request(makeApp())
      .post('/webhooks/crm/mebel-amo/tok123')
      .set('Content-Type', 'application/x-www-form-urlencoded')
      .send(`a=${'x'.repeat(CRM_WEBHOOK_BODY_LIMIT_BYTES + 10)}`);
    expect(res.status).toBe(413);
  });

  it('`crm` nomli oddiy ulanish (`/webhooks/crm`, HMAC) umumiy parserda qoladi', async () => {
    const res = await request(makeApp()).post('/webhooks/crm').send({ a: 1 });
    expect(res.body).toEqual({ raw: false, body: { a: 1 } });
  });
});

describe('WebhookGatewayController.receiveCrm', () => {
  it('xom tana base64 + Content-Type bilan uzatiladi, kod qaytadi', async () => {
    const send = jest.fn(() =>
      of({ ok: true, code: 200, accepted: 2, reason: null }),
    );
    const controller = new WebhookGatewayController({ send } as never);
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const body = Buffer.from('leads[status][0][id]=20431');
    await controller.receiveCrm(
      'mebel-amo',
      'tok123',
      {
        body,
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
      } as never,
      { status } as never,
    );
    expect(send).toHaveBeenCalledWith(
      { cmd: 'integration.crm.webhook.receive' },
      {
        slug: 'mebel-amo',
        token: 'tok123',
        raw_body_base64: body.toString('base64'),
        content_type: 'application/x-www-form-urlencoded',
      },
    );
    expect(status).toHaveBeenCalledWith(200);
    expect(json).toHaveBeenCalledWith({ ok: true, accepted: 2, reason: null });
  });

  it('noto`g`ri kalit — integration-service 404 si o`zgarishsiz', async () => {
    const send = jest.fn(() =>
      of({ ok: false, code: 404, accepted: 0, reason: 'not_found' }),
    );
    const controller = new WebhookGatewayController({ send } as never);
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    await controller.receiveCrm(
      'mebel-amo',
      'bad',
      { body: Buffer.from('x=1'), headers: {} } as never,
      { status } as never,
    );
    expect(status).toHaveBeenCalledWith(404);
  });
});
