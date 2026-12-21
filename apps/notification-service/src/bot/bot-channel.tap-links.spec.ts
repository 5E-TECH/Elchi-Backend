import { Logger } from '@nestjs/common';
import {
  ADMIN_TELEGRAM_GROUPS_LINK,
  BotChannelService,
  MARKET_TELEGRAM_GROUPS_LINK,
} from './bot-channel.service';

/**
 * Bildirishnoma bosilganda ochiladigan sahifa: guruh nofaol bo'lsa market —
 * «Profil → Telegram guruhi» (qayta ulash shu yerda), admin / superadmin —
 * «Bildirishnomalar → Telegram guruhlari». Ikkala sahifa ham oluvchi roliga
 * ochiq (FE `ProfilePage`; `canViewNotifications` = superadmin, admin).
 */
describe('BotChannelService — nofaol guruh xabarlari havolasi', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  const make = () => {
    const dispatch = jest.fn().mockResolvedValue({});
    const service = new BotChannelService(
      {} as never,
      {} as never,
      {} as never,
      { get: () => ({ dispatch }) } as never,
    );
    return { dispatch, service: service as unknown as Record<string, any> };
  };
  const rows = [
    { id: '1', market_id: '13' },
    { id: '2', market_id: '14' },
  ];

  it('market egasiga — /profile (Telegram guruhi kartasi)', async () => {
    const { dispatch, service } = make();
    await service.alertMarkets('-100930', 'kicked', rows);
    expect(MARKET_TELEGRAM_GROUPS_LINK).toBe('/profile');
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'telegram.market_channel_inactive',
        recipient_ids: ['13', '14'],
        link: '/profile',
        group_key: 'telegram:market_channel_inactive:-100930',
      }),
    );
  });

  it('admin / superadminga — /notifications/telegram-groups', async () => {
    const { dispatch, service } = make();
    await service.alertAdmins('-100930', 'kicked', rows);
    expect(ADMIN_TELEGRAM_GROUPS_LINK).toBe('/notifications/telegram-groups');
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'telegram.channel_inactive',
        roles: ['admin', 'superadmin'],
        link: '/notifications/telegram-groups',
      }),
    );
  });
});
