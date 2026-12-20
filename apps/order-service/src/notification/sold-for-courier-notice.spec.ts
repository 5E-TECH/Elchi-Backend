import { NotificationChannel, findNotificationType } from '@app/common';
import {
  ORDER_SOLD_FOR_COURIER_TYPE,
  SOLD_FOR_COURIER_LIST_LINK,
  buildSoldForCourierPayload,
} from './sold-for-courier-notice';

/**
 * Ega 2026-12-18 (qaytarish/topshirish 3-bosqich): menejer kuryer nomidan
 * sotsa — kuryerga ilova + shaxsiy Telegram xabari.
 */
describe('order.sold_for_courier — kuryerga xabar', () => {
  const base = {
    courier_id: '501',
    manager_id: '40',
    manager_name: 'Aziz',
    dedupe_key: 'sell:81:req:abc',
  };

  it('katalogda: kuryerga, ilova + realtime + push + Telegram (guruh nishonisiz → shaxsiy chat)', () => {
    const entry = findNotificationType(ORDER_SOLD_FOR_COURIER_TYPE);
    expect(entry).toBeDefined();
    expect(entry?.default_channels).toEqual([
      NotificationChannel.IN_APP,
      NotificationChannel.REALTIME,
      NotificationChannel.PUSH,
      NotificationChannel.TELEGRAM,
    ]);
    expect(entry?.default_audience).toEqual(['courier']);
  });

  it('⭐ yakka sotuv: kim sotdi, qaysi buyurtma, naqd summa; havola — buyurtma tafsiloti', () => {
    const payload = buildSoldForCourierPayload({
      ...base,
      orders: [{ id: '81', amount: 1250000 }],
    });
    expect(payload).not.toBeNull();
    expect(payload).toMatchObject({
      type: 'order.sold_for_courier',
      title: '💵 Buyurtma siz nomingizdan sotildi',
      recipient_ids: ['501'],
      link: '/orders/edit/81',
      channels: ['in_app', 'realtime', 'push', 'telegram'],
    });
    expect(payload?.body).toBe(
      'Menejer Aziz EL-100081 buyurtmani sizning nomingizdan sotdi.\n' +
        "Naqd: 1 250 000 so'm — kassangiz orqali hisoblandi, topshirishingiz kerak.\n" +
        "Xato bo'lsa, menejerga murojaat qiling.",
    );
    expect(payload?.data).toMatchObject({
      courier_id: '501',
      manager_id: '40',
      count: 1,
      order_ids: ['81'],
      order_numbers: ['EL-100081'],
      total: 1250000,
      telegram_cabinet_link: true,
    });
    // Guruh nishoni YO'Q — notification-service shaxsiy chatga yuboradi.
    expect(payload).not.toHaveProperty('telegram');
  });

  it('⭐ «Tezkor amal»: bitta jamlangan xabar — soni, jami naqd, raqamlar; havola — ro`yxat', () => {
    const payload = buildSoldForCourierPayload({
      ...base,
      orders: [
        { id: '83', amount: 50000 },
        { id: '81', amount: 120000 },
        { id: '83', amount: 50000 },
      ],
    });
    expect(payload?.title).toBe('💵 2 ta buyurtma siz nomingizdan sotildi');
    expect(payload?.body).toBe(
      'Menejer Aziz 2 ta buyurtmani sizning nomingizdan sotdi.\n' +
        "Naqd jami: 170 000 so'm — kassangiz orqali hisoblandi, topshirishingiz kerak.\n" +
        'Buyurtmalar: EL-100081, EL-100083\n' +
        "Xato bo'lsa, menejerga murojaat qiling.",
    );
    expect(payload?.link).toBe(SOLD_FOR_COURIER_LIST_LINK);
    expect(payload?.data).toMatchObject({ count: 2, order_ids: ['81', '83'] });
  });

  it('onlayn to`langan (naqd 0) va menejer ismi yo`q', () => {
    const payload = buildSoldForCourierPayload({
      ...base,
      manager_name: '  ',
      orders: [{ id: '81', amount: 0 }],
    });
    expect(payload?.body).toBe(
      'Menejer EL-100081 buyurtmani sizning nomingizdan sotdi.\n' +
        "Naqd pul yo'q (mijoz onlayn to'lagan).\n" +
        "Xato bo'lsa, menejerga murojaat qiling.",
    );
  });

  it('client_request_id barqaror: ayni kalit — ayni; boshqa sotuv — boshqa', () => {
    const one = buildSoldForCourierPayload({
      ...base,
      orders: [{ id: '81', amount: 1 }],
    });
    const again = buildSoldForCourierPayload({
      ...base,
      orders: [{ id: '81', amount: 1 }],
    });
    const resold = buildSoldForCourierPayload({
      ...base,
      dedupe_key: 'sell:81:req:other',
      orders: [{ id: '81', amount: 1 }],
    });
    expect(one?.client_request_id).toBe(again?.client_request_id);
    expect(resold?.client_request_id).not.toBe(one?.client_request_id);
  });

  it('kuryer yoki buyurtma yo`q — xabar yo`q', () => {
    expect(
      buildSoldForCourierPayload({
        ...base,
        courier_id: '0',
        orders: [{ id: '81', amount: 1 }],
      }),
    ).toBeNull();
    expect(
      buildSoldForCourierPayload({
        ...base,
        orders: [{ id: 'x', amount: 1 }],
      }),
    ).toBeNull();
  });
});
