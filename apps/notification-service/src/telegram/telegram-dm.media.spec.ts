import { rmqSend } from '@app/common';
import { BotTransportService } from '../bot/bot-transport.service';
import { TelegramDmService } from './telegram-dm.service';

jest.mock('@app/common', () => ({
  ...jest.requireActual<typeof import('@app/common')>('@app/common'),
  rmqSend: jest.fn(),
}));

/**
 * Isbot videosi 80 MB gacha va bitta so'rovda 5 ta: fayllarni butunlay o'qish
 * notification-service xotirasini tugatardi (bitta 80 MB fayl +700 MB).
 */
const MB = 1024 * 1024;
const rmqSendMock = rmqSend as jest.Mock;
type Read = { key: string; offset: number; length: number; etag?: string };
type Stored = { mime: string; size: number; body?: Buffer; fail?: boolean };

const flush = async (until: () => boolean) => {
  for (let i = 0; i < 500 && !until(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
};

const setup = (stored: Record<string, Stored>) => {
  const reads: Read[] = [];
  rmqSendMock.mockImplementation((_client, pattern, data: Read) => {
    expect(pattern).toEqual({ cmd: 'file.read' });
    reads.push(data);
    const file = stored[data.key];
    if (file.fail && data.offset > 0) {
      return Promise.reject(new Error('Fayl yangilandi — qaytadan oching'));
    }
    const size = Math.min(data.length, file.size - data.offset);
    const bytes =
      file.body?.subarray(data.offset, data.offset + size) ??
      Buffer.alloc(size);
    return Promise.resolve({
      data: {
        body_base64: bytes.toString('base64'),
        mime_type: file.mime,
        total_size: file.size,
        etag: `"${data.key}"`,
      },
    });
  });
  const requests: Array<{ url: string; form: FormData; done: () => void }> = [];
  const transport = new BotTransportService({
    get: (key: string) => (key === 'TELEGRAM_BOT_TOKEN' ? 'x:y' : undefined),
  } as never);
  Object.assign(transport, {
    throttle: () => Promise.resolve(),
    fetchImpl: (url: string, init: { body: FormData }) =>
      new Promise((resolve) =>
        requests.push({
          url,
          form: init.body,
          done: () =>
            resolve(Response.json({ ok: true, result: { message_id: 5 } })),
        }),
      ),
  });
  const texts: string[] = [];
  const dm = new TelegramDmService(
    {} as never,
    {} as never,
    {} as never,
    {
      sendDirectToGroup: (input: { message: string }) => {
        texts.push(input.message);
        return Promise.resolve({ status: 'sent', result: { message_id: 9 } });
      },
    } as never,
    { get: () => '' } as never,
    {} as never,
    {} as never,
    undefined,
    transport,
    {} as never,
  );
  const send = (chat: string, keys: string[]) =>
    (
      dm as unknown as {
        sendWithMedia: (...args: unknown[]) => Promise<string>;
      }
    ).sendWithMedia(chat, 'Xarajat', { telegram_media: keys }, null, '1');
  return { reads, requests, texts, send };
};

const video = (size: number, extra: Partial<Stored> = {}): Stored => ({
  mime: 'video/mp4',
  size,
  ...extra,
});

describe('Telegram isbot fayllari — xotira chegarasi', () => {
  it("80 MB video: faqat boshi o'qiladi, matn ilovaga yo'naltiradi", async () => {
    const { reads, requests, texts, send } = setup({ a: video(80 * MB) });
    await send('1', ['a']);
    expect(reads).toEqual([
      { key: 'a', offset: 0, length: MB, etag: undefined },
    ]);
    expect(requests).toHaveLength(0);
    expect(texts).toEqual([
      "Xarajat\n\n📎 1 ta fayl bu yerga sig'madi — uni ilovada oching.",
    ]);
  });

  it("jami 49 MB: sig'magani o'qilmaydi, keyingi kichigi ketadi", async () => {
    const { reads, requests, send } = setup({
      a: video(30 * MB),
      b: video(30 * MB),
      c: { mime: 'image/jpeg', size: 1000 },
    });
    const sent = send('1', ['a', 'b', 'c']);
    await flush(() => requests.length > 0);
    requests[0].done();
    await sent;
    expect(reads.filter((read) => read.key === 'b')).toHaveLength(1);
    const { form } = requests[0];
    expect((form.get('file0') as File).size).toBe(30 * MB);
    expect((form.get('file1') as File).size).toBe(1000);
    expect(form.has('file2')).toBe(false);
    const media = JSON.parse(form.get('media') as string) as Array<{
      caption?: string;
    }>;
    expect(media[0].caption).toContain("1 ta fayl bu yerga sig'madi");
  });

  it('10 MB dan katta rasm butun albomni yiqitmaydi', async () => {
    const { requests, send } = setup({
      a: { mime: 'image/jpeg', size: 11 * MB },
      b: { mime: 'image/jpeg', size: 1000 },
    });
    const sent = send('1', ['a', 'b']);
    await flush(() => requests.length > 0);
    requests[0].done();
    await sent;
    expect(requests[0].url).toContain('/sendPhoto');
    expect((requests[0].form.get('photo') as File).size).toBe(1000);
  });

  it("bo'laklab o'qilgan video baytma-bayt butun ketadi", async () => {
    const body = Buffer.alloc(6 * MB + 123, 'elchi-0123456789-video');
    const { reads, requests, send } = setup({
      a: video(body.length, { body }),
    });
    const sent = send('1', ['a']);
    await flush(() => requests.length > 0);
    requests[0].done();
    await sent;
    expect(reads.map(({ offset, etag }) => [offset, etag])).toEqual([
      [0, undefined],
      [MB, '"a"'],
      [5 * MB, '"a"'],
    ]);
    const file = requests[0].form.get('video') as File;
    expect(file.type).toBe('video/mp4');
    expect(Buffer.from(await file.arrayBuffer()).equals(body)).toBe(true);
  });

  it('katta fayllar bittadan, kichigi navbat kutmaydi', async () => {
    const { reads, requests, send } = setup({
      a: video(5 * MB),
      b: video(5 * MB),
      c: { mime: 'image/jpeg', size: 1000 },
    });
    const first = send('1', ['a']);
    await flush(() => requests.length > 0);
    const second = send('2', ['b']);
    const small = send('3', ['c']);
    await flush(() => requests.length > 1);
    expect(requests[1].form.get('chat_id')).toBe('3');
    requests[1].done();
    await small;
    // Birinchisi ketmaguncha ikkinchisining faqat boshi o'qilgan.
    expect(reads.filter((read) => read.key === 'b')).toHaveLength(1);
    requests[0].done();
    await first;
    await flush(() => requests.length > 2);
    expect(requests[2].form.get('chat_id')).toBe('2');
    requests[2].done();
    await second;
  });

  it("navbat to'la bo'lsa kutmaydi — matn ketadi, keyin yana qabul qiladi", async () => {
    const { requests, texts, send } = setup({ a: video(5 * MB) });
    const queued = [1, 2, 3, 4, 5].map((chat) => send(String(chat), ['a']));
    await flush(() => requests.length > 0);
    await send('6', ['a']);
    expect(texts).toEqual([
      "Xarajat\n\n📎 1 ta fayl bu yerga sig'madi — uni ilovada oching.",
    ]);
    for (let i = 0; i < 5; i++) {
      await flush(() => requests.length > i);
      requests[i].done();
    }
    await Promise.all(queued);
    const next = send('7', ['a']);
    await flush(() => requests.length > 5);
    requests[5].done();
    await next;
    expect(requests.map(({ form }) => form.get('chat_id'))).toEqual([
      '1',
      '2',
      '3',
      '4',
      '5',
      '7',
    ]);
  });

  it("o'qish o'rtasida fayl almashsa: matn ketadi, navbat qotmaydi", async () => {
    const { requests, texts, send } = setup({
      a: video(5 * MB, { fail: true }),
      b: video(5 * MB),
    });
    await send('1', ['a']);
    expect(texts[0]).toContain("1 ta fayl bu yerga sig'madi");
    const next = send('2', ['b']);
    await flush(() => requests.length > 0);
    requests[0].done();
    await expect(next).resolves.toBe('sent');
  });
});
