import { ChatLanes } from './chat-lanes';
import { makeFetch, makeTransport } from './testing/bot-kit-spec';

/**
 * 2026-12-20 — fon ishchisining chat navbatlari: bitta chatda bir vaqtda bitta
 * ish, band chat boshqalarni to'xtatmaydi, jami parallellik cheklangan.
 */
describe('ChatLanes', () => {
  const never = () => {
    throw new Error('xato kutilmagan');
  };

  it('⭐ bitta chat bir vaqtda ikki marta olinmaydi; boshqa chatlar kutmaydi', async () => {
    const lanes = new ChatLanes(5);
    let release: () => void = () => undefined;
    const done: string[] = [];
    const first = lanes.run(
      ['a', 'b'],
      async (chatId) => {
        if (chatId === 'a') await new Promise<void>((r) => (release = r));
        done.push(chatId);
      },
      never,
    );
    await new Promise((resolve) => setImmediate(resolve));
    expect(done).toEqual(['b']);
    expect(lanes.unavailable()).toEqual(['a']);
    await lanes.run(
      ['a', 'c'],
      (chatId) => {
        done.push(`2:${chatId}`);
        return Promise.resolve();
      },
      never,
    );
    expect(done).toEqual(['b', '2:c']);
    release();
    await first;
    expect(lanes.unavailable()).toEqual([]);
  });

  it('bir vaqtda `limit` tadan ko`p chat ishlamaydi; bitta chat xatosi qolganini to`xtatmaydi', async () => {
    const lanes = new ChatLanes(3);
    let active = 0;
    let peak = 0;
    const done: string[] = [];
    const errors: string[] = [];
    await lanes.run(
      Array.from({ length: 10 }, (_, i) => String(i)),
      async (chatId) => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active -= 1;
        if (chatId === '4') throw new Error('x');
        done.push(chatId);
      },
      (chatId) => errors.push(chatId),
    );
    expect(peak).toBe(3);
    expect(done).toHaveLength(9);
    expect(errors).toEqual(['4']);
  });

  it('pauza vaqti tugagach chat qaytadi', () => {
    let now = 0;
    const lanes = new ChatLanes(1, () => now);
    lanes.pause('a', 3_000);
    expect(lanes.unavailable()).toEqual(['a']);
    now = 3_000;
    expect(lanes.unavailable()).toEqual([]);
  });
});

describe('BotTransportService.backgroundDelayMs', () => {
  it('⭐ fon ishi chegaraning bir qismini odamga javob uchun qoldiradi; o`zi hech narsa band qilmaydi', async () => {
    const transport = makeTransport(makeFetch());
    let clock = Date.now();
    transport.now = () => clock;
    const send = async (kind: 'message' | 'edit') => {
      let count = 0;
      while (transport.backgroundDelayMs('-1007', kind) === 0) {
        await transport.sendMessage('-1007', 'x');
        count += 1;
      }
      return count;
    };
    const edits = await send('edit');
    const messages = await send('message');
    // Tahrirlar to'xtagan joyda xabarlar hali ketadi, keyin ham joy qoladi.
    expect(edits).toBeGreaterThanOrEqual(9);
    expect(messages).toBeGreaterThanOrEqual(4);
    for (let i = 0; i < 3; i += 1)
      await transport.sendMessage('-1007', 'javob');
    expect(transport.sleep).not.toHaveBeenCalled();
    // Boshqa guruhga ta'siri yo'q; vaqt o'tishi bilan joy qaytadi.
    expect(transport.backgroundDelayMs('-1008')).toBe(0);
    clock += 60_000;
    expect(transport.backgroundDelayMs('-1007', 'edit')).toBe(0);
  });
});
