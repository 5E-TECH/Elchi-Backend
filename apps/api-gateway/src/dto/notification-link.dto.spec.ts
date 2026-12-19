import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { DispatchNotificationRequestDto } from './notification.swagger.dto';
import { CreateNotificationCampaignRequestDto } from './notification-campaign.swagger.dto';

// 2026-12-19 tekshiruv FE-8: qo'lda yuboriladigan bildirishnoma havolasi — faqat ilova ichidagi
// yo'l. `https://…` yoki `orders/1` qo'ng'iroqcha/qutidan 404 yoki begona sayt ochardi.
describe('FE-8 — bildirishnoma havolasi faqat ilova yo‘li', () => {
  const linkErrors = async (
    cls: typeof DispatchNotificationRequestDto,
    link: unknown,
  ) => {
    const dto = plainToInstance(cls, { link });
    const errors = (await validate(dto)).filter((e) => e.property === 'link');
    return { dto, errors };
  };

  describe.each([
    ['dispatch', DispatchNotificationRequestDto],
    ['kampaniya', CreateNotificationCampaignRequestDto],
  ] as const)('%s', (_name, cls) => {
    it.each([['/orders/edit/1'], ['/ai-assistant?tab=alerts&alert=5']])(
      '%s — o‘tadi',
      async (link) => {
        expect((await linkErrors(cls, link)).errors).toHaveLength(0);
      },
    );

    it.each([
      ['https://evil.example'],
      ['//evil.example'],
      ['/\\evil.example'],
      ['orders/1'],
      ['/orders/ 1'],
    ])('%s — rad', async (link) => {
      const { errors } = await linkErrors(cls, link);
      expect(errors).toHaveLength(1);
      expect(JSON.stringify(errors[0].constraints)).toContain(
        "ilova ichidagi yo'l",
      );
    });

    it.each([[''], ['  '], [undefined]])(
      '%p — havolasiz (400 emas)',
      async (link) => {
        const { dto, errors } = await linkErrors(cls, link);
        expect(errors).toHaveLength(0);
        expect(dto.link).toBeUndefined();
      },
    );
  });
});
