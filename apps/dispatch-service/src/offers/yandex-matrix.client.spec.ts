import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import {
  YandexMatrixClient,
  parseYandexMatrixDurations,
} from './yandex-matrix.client';

const KEY = 'spec-secret-key';
const config = (key: string) =>
  ({ get: () => key }) as unknown as ConfigService;
const ok = (body: unknown) =>
  ({
    ok: true,
    status: 200,
    json: () => Promise.resolve(body),
  }) as unknown as Response;
const PICKUP = { lat: 41.3, lng: 69.25 };
const A = { lat: 41.31, lng: 69.25 };
const B = { lat: 41.32, lng: 69.26 };

describe('YandexMatrixClient (BE-03 PR-B)', () => {
  let warn: jest.SpyInstance;
  beforeEach(() => {
    warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('javobni o‘qiydi: OK — soniya, boshqasi — null; shakl noto‘g‘ri — null', () => {
    expect(
      parseYandexMatrixDurations(
        {
          rows: [
            { elements: [{ status: 'OK', duration: { value: 301.6 } }] },
            { elements: [{ status: 'FAIL' }] },
          ],
        },
        2,
      ),
    ).toEqual([302, null]);
    expect(parseYandexMatrixDurations({ rows: [] }, 1)).toBeNull();
    expect(parseYandexMatrixDurations(null, 1)).toBeNull();
  });

  it('kalit yo‘q — so‘rov yo‘q, null (to‘g‘ri chiziq)', async () => {
    const client = new YandexMatrixClient(config(''));
    client.fetchImpl = jest.fn();
    expect(await client.etaSeconds([A], PICKUP)).toBeNull();
    expect(client.fetchImpl).not.toHaveBeenCalled();
    expect(client.isConfigured()).toBe(false);
  });

  it('60 s kesh: takroriy nuqta qayta so‘ralmaydi; faqat yetishmaganlari so‘raladi', async () => {
    const client = new YandexMatrixClient(config(KEY));
    let now = 1_000_000;
    client.now = () => now;
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(
        ok({
          rows: [{ elements: [{ status: 'OK', duration: { value: 120 } }] }],
        }),
      )
      .mockResolvedValueOnce(
        ok({
          rows: [{ elements: [{ status: 'OK', duration: { value: 240 } }] }],
        }),
      );
    client.fetchImpl = fetchImpl;
    expect(await client.etaSeconds([A], PICKUP)).toEqual([120]);
    expect(await client.etaSeconds([A, B], PICKUP)).toEqual([120, 240]);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const second = new URL(String((fetchImpl.mock.calls[1] as unknown[])[0]));
    expect(second.searchParams.get('origins')).toBe(`${B.lat},${B.lng}`);

    now += 61_000;
    fetchImpl.mockResolvedValueOnce(
      ok({
        rows: [{ elements: [{ status: 'OK', duration: { value: 130 } }] }],
      }),
    );
    expect(await client.etaSeconds([A], PICKUP)).toEqual([130]);
  });

  it('HTTP xato / tarmoq xatosi — null; kalit logga tushmaydi', async () => {
    const client = new YandexMatrixClient(config(KEY));
    client.fetchImpl = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 403 })
      .mockRejectedValueOnce(new Error(`boom https://x?apikey=${KEY}`));
    expect(await client.etaSeconds([A], PICKUP)).toBeNull();
    expect(await client.etaSeconds([A], PICKUP)).toBeNull();
    for (const [message] of warn.mock.calls) {
      expect(String(message)).not.toContain(KEY);
    }
  });
});
