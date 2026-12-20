import { createECDH, randomBytes } from 'node:crypto';
import { AddressInfo, createServer, Server } from 'node:net';
import { Logger } from '@nestjs/common';
import { generateVAPIDKeys } from 'web-push';
import { WebPushService } from './web-push.service';

/**
 * HAQIQIY `web-push` kutubxonasi bilan (mock emas): server o'zi yaratgan kalit
 * qabul qilinadi, xabar shifrlanadi, lekin nomi ichki manzilga qaraydigan
 * endpointga ULANILMAYDI — obunadan keyin nom ko'chirilsa ham.
 */
describe('WebPushService — haqiqiy kutubxona', () => {
  let server: Server;
  let connections = 0;

  beforeAll(async () => {
    server = createServer((socket) => {
      connections += 1;
      socket.destroy();
    });
    await new Promise<void>((resolve) =>
      server.listen(0, '127.0.0.1', () => resolve()),
    );
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
  });

  afterAll(async () => {
    jest.restoreAllMocks();
    await new Promise((resolve) => server.close(resolve));
  });

  it('ichki manzilga qaraydigan nomga ulanmaydi, xato obunaga yoziladi', async () => {
    const repo = {
      update: jest.fn().mockResolvedValue({ affected: 1 }),
      delete: jest.fn(),
    };
    const service = new WebPushService(
      {
        load: () =>
          Promise.resolve({
            status: 'ready',
            keys: {
              ...generateVAPIDKeys(),
              subject: 'mailto:admin@elchipochta.uz',
            },
          }),
      } as never,
      repo as never,
    );
    await service.onModuleInit();
    expect(service.enabled).toBe(true);

    const device = createECDH('prime256v1');
    device.generateKeys();
    const { port } = server.address() as AddressInfo;
    const result = await service.sendToSubscriptions(
      [
        {
          id: '1',
          user_id: '42',
          endpoint: `https://localhost:${port}/push`,
          p256dh: device.getPublicKey('base64url'),
          auth: randomBytes(16).toString('base64url'),
          vapid_key_fp: service.keyFingerprint,
        } as never,
      ],
      {
        id: '1',
        title: 'Sinov',
        body: null,
        link: null,
        type: 'order.new',
        priority: 'normal',
        tag: 'n-1',
      },
    );

    expect(result).toMatchObject({ sent: 0, failed: 1 });
    // Xato aynan manzil himoyasidan (kalit yoki shifrlash xatosi emas).
    expect(result.error).toMatch(/127\.0\.0\.1|::1|private|ichki|SSRF/i);
    expect(connections).toBe(0);
    expect(repo.delete).not.toHaveBeenCalled();
  });
});
