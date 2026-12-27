import { findNotificationType } from '@app/common';
import {
  HQ_LEFTOVER_DIGEST_TYPE,
  buildHqLeftoverBody,
  buildHqLeftoverDigestPayload,
  hqLeftoverDigestSlot,
  readHqLeftoverDigestConfig,
} from './hq-leftover-digest';

/**
 * Trello ZQ5cb1KC TC7: ish kuni almashganda Bosh ofis qoldiqlari — BITTA
 * jamlanma (superadmin + Bosh ofis registratorlari), 0 ta — xabar yo'q.
 */
describe('hq-leftover-digest (TC7)', () => {
  // Sukut ish kuni — 00:00 Toshkent (UTC+5): 2026-12-27 kuni 2026-12-26T19:00Z da boshlanadi.
  const dayStart = new Date('2026-12-26T19:00:00.000Z');
  const at = (minutes: number) =>
    new Date(dayStart.getTime() + minutes * 60_000);

  describe('hqLeftoverDigestSlot', () => {
    it('ish kuni boshidan 2 soat ichida — shu kun', () => {
      expect(hqLeftoverDigestSlot(at(0))).toEqual({
        day: '2026-12-27',
        startedAt: dayStart,
      });
      expect(hqLeftoverDigestSlot(at(119))?.day).toBe('2026-12-27');
    });

    it('oynadan keyin va oldin — yo‘q (ertangi kunni kutadi)', () => {
      expect(hqLeftoverDigestSlot(at(120))).toBeNull();
      expect(hqLeftoverDigestSlot(at(-1))).toBeNull();
    });
  });

  it('env: sukut yoqiq, faqat aniq «false/0/off/no» o‘chiradi', () => {
    expect(readHqLeftoverDigestConfig(() => undefined).enabled).toBe(true);
    expect(readHqLeftoverDigestConfig(() => 'xato').enabled).toBe(true);
    expect(readHqLeftoverDigestConfig(() => 'false').enabled).toBe(false);
    expect(readHqLeftoverDigestConfig(() => ' OFF ').enabled).toBe(false);
    expect(readHqLeftoverDigestConfig(() => false).enabled).toBe(false);
  });

  it('reyestrda: ilova + realtime (push yo‘q), superadmin va registrator', () => {
    expect(findNotificationType(HQ_LEFTOVER_DIGEST_TYPE)).toMatchObject({
      key: 'logistics.hq_leftover_daily',
      default_channels: ['in_app', 'realtime'],
      default_audience: ['superadmin', 'registrator'],
    });
  });

  describe('buildHqLeftoverDigestPayload', () => {
    const slot = { day: '2026-12-27', startedAt: dayStart };
    const summary = {
      count: 5,
      posts_count: 2,
      oldest_left_at: '2026-12-23T10:00:00.000Z',
    };

    it('⭐ bitta xabar: «Bosh ofisda N ta buyurtma qolib ketgan», registratorlar + superadmin rol', () => {
      const payload = buildHqLeftoverDigestPayload(
        summary,
        slot,
        ['9', '12', '9', 'x', '0'],
        at(10),
      );
      expect(payload).toMatchObject({
        type: 'logistics.hq_leftover_daily',
        title: 'Bosh ofisda 5 ta buyurtma qolib ketgan',
        body:
          "5 ta buyurtma pochta jo'natilganda Bosh ofisda qoldirilgan (2 ta pochtada). " +
          "Eng eskisi 3 kundan beri turibdi. Ularni topib, keyingi pochta bilan jo'nating.",
        link: '/mails',
        recipient_ids: ['9', '12'],
        roles: ['superadmin'],
        channels: ['in_app', 'realtime'],
        group_key: 'logistics:hq_leftover:2026-12-27',
        data: {
          day: '2026-12-27',
          count: 5,
          posts_count: 2,
          oldest_left_at: '2026-12-23T10:00:00.000Z',
        },
      });
    });

    it('client_request_id kundan barqaror — qayta yugurish ikkinchi xabar bermaydi', () => {
      const first = buildHqLeftoverDigestPayload(summary, slot, ['9'], at(0));
      const again = buildHqLeftoverDigestPayload(
        { ...summary, count: 6 },
        slot,
        [],
        at(50),
      );
      const tomorrow = buildHqLeftoverDigestPayload(
        summary,
        { ...slot, day: '2026-12-28' },
        ['9'],
        at(0),
      );
      expect(first?.client_request_id).toBe(again?.client_request_id);
      expect(first?.client_request_id).not.toBe(tomorrow?.client_request_id);
    });

    it('registrator yo‘q — `recipient_ids` maydoni umuman yo‘q (DTO bo‘sh massivni rad etadi)', () => {
      const payload = buildHqLeftoverDigestPayload(summary, slot, [], at(0));
      expect(payload).not.toHaveProperty('recipient_ids');
      expect(payload?.roles).toEqual(['superadmin']);
    });

    it('N = 0 — xabar yo‘q', () => {
      expect(
        buildHqLeftoverDigestPayload(
          { count: 0, posts_count: 0, oldest_left_at: null },
          slot,
          ['9'],
          at(0),
        ),
      ).toBeNull();
    });
  });

  it('bugun qoldirilgan — «kundan beri» yozilmaydi', () => {
    expect(
      buildHqLeftoverBody(
        { count: 1, posts_count: 1, oldest_left_at: at(-30).toISOString() },
        at(0),
      ),
    ).toBe(
      "1 ta buyurtma pochta jo'natilganda Bosh ofisda qoldirilgan (1 ta pochtada). Ularni topib, keyingi pochta bilan jo'nating.",
    );
  });
});
