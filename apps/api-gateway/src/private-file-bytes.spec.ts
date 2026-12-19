import { randomBytes } from 'crypto';
import express from 'express';
import type { AddressInfo } from 'net';
import { of, throwError } from 'rxjs';
import { sendPrivateFileBytes } from './private-file-bytes';

/** Katta video gateway'dan HAQIQIY HTTP ulanishi orqali bo'laklab o'tadi. */
describe('sendPrivateFileBytes', () => {
  const MB = 1024 * 1024;

  const open = async (send: jest.Mock) => {
    const app = express();
    app.get('/', (_req, res, next) => {
      sendPrivateFileBytes({ send } as never, 'proof-1-u-v.mp4', res).catch(
        next,
      );
    });
    const server = app.listen(0);
    const { port } = server.address() as AddressInfo;
    try {
      const response = await fetch(`http://127.0.0.1:${port}/`);
      return {
        length: response.headers.get('content-length'),
        type: response.headers.get('content-type'),
        body: await response
          .arrayBuffer()
          .then((bytes) => Buffer.from(bytes))
          .catch(() => null),
      };
    } finally {
      server.closeAllConnections();
      server.close();
    }
  };

  const store = (data: Buffer, failAt = Infinity) =>
    jest.fn((_pattern, { offset, length }) =>
      offset >= failAt
        ? throwError(() => ({ statusCode: 409 }))
        : of({
            data: {
              mime_type: 'video/mp4',
              total_size: data.length,
              etag: '"e1"',
              body_base64: data
                .subarray(offset, offset + length)
                .toString('base64'),
            },
          }),
    );

  it('⭐ 9 MB video — uch bo‘lakda, baytma-bayt o‘sha', async () => {
    const data = randomBytes(9 * MB);
    const send = store(data);
    const result = await open(send);
    expect(result.type).toContain('video/mp4');
    expect(result.length).toBe(String(data.length));
    expect(result.body?.equals(data)).toBe(true);
    expect(send.mock.calls.map(([, p]) => [p.offset, p.etag])).toEqual([
      [0, undefined],
      [4 * MB, '"e1"'],
      [8 * MB, '"e1"'],
    ]);
  });

  it('kichik fayl va eski file-service (hajmsiz javob) — bitta so‘rov', async () => {
    const data = randomBytes(MB);
    expect((await open(store(data))).body?.equals(data)).toBe(true);
    const old = jest.fn(() =>
      of({
        data: { mime_type: 'image/png', body_base64: data.toString('base64') },
      }),
    );
    expect((await open(old)).body?.equals(data)).toBe(true);
    expect(old).toHaveBeenCalledTimes(1);
  });

  it('o‘rtada xato — ulanish uziladi, chala fayl butun bo‘lib ko‘rinmaydi', async () => {
    const result = await open(store(randomBytes(9 * MB), 4 * MB));
    expect(result.body).toBeNull();
  });
});
