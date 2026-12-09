import { Logger } from '@nestjs/common';
import type { BotActor } from '../bot-actor.service';
import {
  callbackUpdate,
  courierActor,
  makeRouter,
  shownTexts,
} from '../testing/bot-kit-spec';
import { GROUP_CONFIRM_ACTIONS } from './group-card';
import {
  GROUP_CONFIRM_DONE_TEXT,
  GROUP_CONFIRM_FAILED_TEXT,
  GROUP_CONFIRM_MISSING_TEXT,
  GROUP_CONFIRM_ONLY_MARKET_TEXT,
  GroupConfirmActions,
} from './group-confirm.actions';

/**
 * Ega 2026-12-09 (BeePost kabi): bot buyurtmasi market guruhida
 * tasdiqlanguncha `created`. Guruh kartasidagi «✅ Tasdiqlash» /
 * «❌ Bekor qilish» — faqat botga ulangan market egasi yoki operatori
 * (bosgan odamning o'z JWT'si bilan `POST /orders/market-confirm`; market
 * doirasi serverda). Barcha ma'lumot soxta.
 */
beforeEach(() => {
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

const GROUP = -1005;
const marketActor: BotActor = {
  user_id: '5',
  role: 'market',
  status: 'active',
  market_id: '5',
  region_id: null,
};
const operatorActor: BotActor = {
  user_id: '77',
  role: 'market_operator',
  status: 'active',
  market_id: '5',
  region_id: null,
};

const results = (row: Record<string, unknown>) => ({
  status: 200,
  body: { statusCode: 200, data: { results: [{ order_id: '81', ...row }] } },
});

function setup(
  actor: BotActor | null,
  gatewayImpl: () => Promise<unknown> = () =>
    Promise.resolve(results({ ok: true })),
) {
  const gateway = jest.fn(gatewayImpl);
  const resync = jest.fn(() =>
    Promise.resolve({ sent: 0, edited: 1, revoked: 0 }),
  );
  let router: ReturnType<typeof makeRouter> | null = null;
  // Transport router ichida yaratiladi — handler unga havola orqali.
  const transport = {
    editMessage: (...args: unknown[]) =>
      (router!.transport.editMessage as jest.Mock)(...args),
  };
  const actions = new GroupConfirmActions(
    { request: gateway } as never,
    transport as never,
    { resync } as never,
  );
  router = makeRouter({ actor, gateway, actionHandlers: actions.handlers });
  return { ctx: router, gateway, resync };
}

const press = async (
  ctx: ReturnType<typeof makeRouter>,
  action: string,
  fromId = 5,
) => {
  const data = await ctx.actions.create({
    chatId: String(GROUP),
    action,
    orderId: '81',
    payload: { order_id: '81' },
    oneShot: false,
  });
  await ctx.router.dispatch(
    'elchi',
    callbackUpdate(data, { chatId: GROUP, fromId, chatType: 'group' }),
  );
};

describe('guruhda tasdiq — «✅ Tasdiqlash» / «❌ Bekor qilish»', () => {
  it('⭐ market egasi tasdiqlaydi — o‘z JWT’si bilan market-confirm, karta qayta sinxron', async () => {
    const { ctx, gateway, resync } = setup(marketActor);
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm);

    expect(gateway).toHaveBeenCalledWith(
      '5',
      'POST',
      '/orders/market-confirm',
      { order_ids: ['81'], decision: 'confirm' },
      { timeoutMs: 30_000 },
    );
    expect(resync).toHaveBeenCalledWith('81');
    expect(ctx.transport.editMessage).not.toHaveBeenCalled();
  });

  it('⭐ market operatori bekor qiladi — karta «bekor qilindi», tugmalarsiz', async () => {
    const { ctx, gateway, resync } = setup(operatorActor);
    await press(ctx, GROUP_CONFIRM_ACTIONS.cancel, 77);

    expect(gateway).toHaveBeenCalledWith(
      '77',
      'POST',
      '/orders/market-confirm',
      { order_ids: ['81'], decision: 'cancel' },
      { timeoutMs: 30_000 },
    );
    expect(resync).not.toHaveBeenCalled();
    expect(ctx.transport.editMessage).toHaveBeenCalledWith(
      String(GROUP),
      '9',
      expect.objectContaining({
        text: expect.stringContaining('market bekor qildi') as string,
        reply_markup: { inline_keyboard: [] },
      }),
    );
  });

  it('⭐ guruhdagi kuryer (market xodimi emas) — rad, so‘rov ketmaydi', async () => {
    const { ctx, gateway, resync } = setup(courierActor('26'));
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm, 26);

    expect(gateway).not.toHaveBeenCalled();
    expect(resync).not.toHaveBeenCalled();
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_ONLY_MARKET_TEXT);
  });

  it('⭐ botga ulanmagan odam — rad, so‘rov ketmaydi', async () => {
    const { ctx, gateway } = setup(null);
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm, 999);

    expect(gateway).not.toHaveBeenCalled();
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_ONLY_MARKET_TEXT);
  });

  it('boshqa marketning operatori (server 403) — rad matni', async () => {
    const { ctx, resync } = setup(operatorActor, () =>
      Promise.resolve({ status: 403, body: { message: 'forbidden' } }),
    );
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm, 77);

    expect(resync).not.toHaveBeenCalled();
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_ONLY_MARKET_TEXT);
  });

  it('allaqachon tasdiqlangan (kabinetda) — karta yangilanadi, izoh', async () => {
    const { ctx, resync } = setup(marketActor, () =>
      Promise.resolve(
        results({ ok: false, code: 'not_pending', status: 'new' }),
      ),
    );
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm);

    expect(resync).toHaveBeenCalledWith('81');
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_DONE_TEXT);
  });

  it('topilmadi (bekor qilingan / begona) — izoh, karta tegilmaydi', async () => {
    const { ctx, resync } = setup(marketActor, () =>
      Promise.resolve(results({ ok: false, code: 'not_found' })),
    );
    await press(ctx, GROUP_CONFIRM_ACTIONS.cancel);

    expect(resync).not.toHaveBeenCalled();
    expect(ctx.transport.editMessage).not.toHaveBeenCalled();
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_MISSING_TEXT);
  });

  it('aloqa xatosi — «qayta urinib ko‘ring», tugma ochiq qoladi', async () => {
    const { ctx, resync } = setup(marketActor, () =>
      Promise.reject(new Error('timeout')),
    );
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm);

    expect(resync).not.toHaveBeenCalled();
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_FAILED_TEXT);
    // `oneShot: false` — qayta bosish mumkin.
    await press(ctx, GROUP_CONFIRM_ACTIONS.confirm);
    expect(shownTexts(ctx).at(-1)).toBe(GROUP_CONFIRM_FAILED_TEXT);
  });
});
