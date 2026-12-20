import { Logger } from '@nestjs/common';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import {
  buildCancelDailyDigestPayload,
  cancelDailyDigestSlot,
  readCancelDailyDigestConfig,
} from '../../../order-service/src/cancel-return/cancel-daily-digest';
import { DispatchNotificationDto } from '../dto/dispatch-notification.dto';
import { makeInbox, makeMemoryDedup } from '../testing/inbox-kit-spec';

/**
 * Kunlik bekorlar jamlanmasi — ikki xizmat orasidagi ZANJIR (ega, 2026-12-20:
 * «marketlarga kuniga bir marta»). order-service takrorni o'zi to'xtatmaydi:
 * qayta ishga tushsa yoki ikkinchi replika yugursa, outbox'ga o'sha market va
 * kun uchun YANA yozadi. Bitta xabar bo'lishi — order-service bergan barqaror
 * `client_request_id` va shu yerdagi dedup birga ishlashiga bog'liq.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const CONFIG = readCancelDailyDigestConfig(() => undefined);
const MARKET = '37';

/** order-service'ning haqiqiy payload'i + outbox qo'shadigan `request_id`. */
const digestAt = (iso: string, cancelled: number, requestId: string) => {
  const slot = cancelDailyDigestSlot(new Date(`${iso}+05:00`), CONFIG);
  if (!slot) throw new Error(`yuborish oynasi emas: ${iso}`);
  const payload = buildCancelDailyDigestPayload(
    {
      market_id: MARKET,
      cancelled,
      arrived: 3,
      places: [{ id: '1', name: 'Bosh ofis', waiting: 4 }],
    },
    slot,
  );
  return plainToInstance(DispatchNotificationDto, {
    ...JSON.parse(JSON.stringify(payload)),
    request_id: requestId,
  } as object);
};

describe('kunlik bekorlar jamlanmasi: order-service → notification-service', () => {
  it('payload dispatch DTO tekshiruvidan o‘tadi (400 bo‘lsa marketga hech narsa bormasdi)', () => {
    expect(validateSync(digestAt('2026-12-20T20:03:00', 12, 'r-1'))).toEqual(
      [],
    );
  });

  it('⭐ bir kunda uch marta yetib kelsa ham — bitta o‘qilmagan qator, bitta realtime, guruhga bitta xabar; ertasi — yangisi', async () => {
    const h = makeInbox({ dedup: makeMemoryDedup() });
    const first = digestAt('2026-12-20T20:03:00', 12, 'r-1');
    await h.service.dispatch(first);
    // Xizmat 20:40 da qayta ishga tushdi: yangi outbox yozuvi (boshqa
    // request_id), orada bitta bekor qaytarilgani uchun soni ham boshqa.
    const restarted = (await h.service.dispatch(
      digestAt('2026-12-20T20:43:00', 11, 'r-2'),
    )) as { data: unknown };
    expect(restarted.data).toMatchObject({ dispatched: 0, duplicate: true });
    // Broker birinchisini qayta yetkazdi.
    await h.service.dispatch(first);
    await h.telegramService.relayed();

    const rows = () => [...h.store.values()];
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      recipient_id: MARKET,
      title: 'Bugungi bekorlar: 12 ta',
      is_read: false,
    });
    expect(h.gatewayClient.emit).toHaveBeenCalledTimes(1);
    expect(h.telegramService.sendNotification).toHaveBeenCalledTimes(1);

    await h.service.dispatch(digestAt('2026-12-21T20:03:00', 5, 'r-3'));
    await h.telegramService.relayed();
    expect(rows().map((row) => row.title)).toEqual([
      'Bugungi bekorlar: 12 ta',
      'Bugungi bekorlar: 5 ta',
    ]);
    expect(h.telegramService.sendNotification).toHaveBeenCalledTimes(2);
  });
});
