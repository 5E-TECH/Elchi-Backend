import { Logger } from '@nestjs/common';
import { RpcException } from '@nestjs/microservices';
import { executeAndAck } from './execute-and-ack.helper';
import { RMQ_RETRY_HEADER, RMQ_RETRY_MAX, RmqService } from './rmq.service';

/**
 * Javob kutilmaydigan hodisa vaqtinchalik xato bilan tugasa, DLQ'da qolib
 * ketmasin: `<navbat>_retry` orqali keyinroq yana bajariladi. Haqiqiy broker
 * bilan — `expired-event.rmq.spec.ts`.
 */
const make = (
  properties: { replyTo?: string; headers?: Record<string, unknown> } = {},
  failure: Error | null = null,
) => {
  const rmq = new RmqService({ get: () => undefined } as never);
  (rmq as unknown as { retryQueues: Map<string, unknown> }).retryQueues.set(
    'Q',
    { queue: 'q_retry', options: { durable: true }, dlq: 'q_dlq' },
  );
  const message = { content: Buffer.from('{}'), properties, fields: {} };
  const channel = {
    assertQueue: jest.fn().mockResolvedValue(undefined),
    sendToQueue: jest.fn(
      (
        _queue: string,
        _content: Buffer,
        _options: { headers: Record<string, unknown> },
        done: (error: Error | null) => void,
      ) => done(failure),
    ),
    ack: jest.fn(),
    nack: jest.fn(),
  };
  const context = {
    getMessage: () => message,
    getChannelRef: () => channel,
    getPattern: () => 'p',
  };
  const run = (error: Error, queueId?: string) =>
    executeAndAck(
      rmq,
      context as never,
      () => Promise.reject(error),
      queueId,
    ).catch(() => undefined);
  return { run, channel, message };
};
const rpc = (statusCode: number) =>
  new RpcException({ statusCode, message: 'x' });

describe('RmqService.retryLater', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('⭐ 5xx va kutilmagan xato — qayta urinish navbatiga, keyin ack; urinish soni oshadi', async () => {
    for (const error of [rpc(502), new Error('ECONNRESET')]) {
      const env = make({
        headers: { 'x-trace-id': 't', 'x-death': [{}], [RMQ_RETRY_HEADER]: 4 },
      });
      await env.run(error, 'Q');
      expect(env.channel.sendToQueue).toHaveBeenCalledWith(
        'q_retry',
        env.message.content,
        {
          persistent: true,
          headers: { 'x-trace-id': 't', [RMQ_RETRY_HEADER]: 5 },
        },
        expect.any(Function),
      );
      expect(env.channel.ack).toHaveBeenCalledTimes(1);
      expect(env.channel.nack).not.toHaveBeenCalled();
    }
  });

  it('urinishlar tugadi — DLQ ga (yana aylanmaydi)', async () => {
    const env = make({ headers: { [RMQ_RETRY_HEADER]: RMQ_RETRY_MAX } });
    await env.run(rpc(500), 'Q');
    expect(env.channel.sendToQueue.mock.calls[0][0]).toBe('q_dlq');
    expect(env.channel.ack).toHaveBeenCalledTimes(1);
  });

  it('4xx, javob kutilayotgan so‘rov, navbatsiz handler, broker xatosi — odatdagi yo‘l (nack)', async () => {
    const cases: Array<[ReturnType<typeof make>, Error, string | undefined]> = [
      [make(), rpc(400), 'Q'],
      [make(), new RpcException('matn'), 'Q'],
      [make({ replyTo: 'amq.x' }), rpc(502), 'Q'],
      [make(), rpc(502), undefined],
      [make(), rpc(502), 'BOSHQA'],
      [make({}, new Error('channel closed')), rpc(502), 'Q'],
    ];
    for (const [env, error, queueId] of cases) {
      await env.run(error, queueId);
      expect(env.channel.ack).not.toHaveBeenCalled();
      expect(env.channel.nack).toHaveBeenCalledWith(env.message, false, false);
    }
  });
});
