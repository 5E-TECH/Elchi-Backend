import { Logger } from '@nestjs/common';
import { ServerRMQ } from '@nestjs/microservices';
import { ExpiredEventServer } from './expired-event.server';

const message = (
  input: {
    cmd?: string;
    reason?: string;
    replyTo?: string;
    content?: string;
  } = {},
) => ({
  content: Buffer.from(
    input.content ??
      JSON.stringify({
        pattern: { cmd: input.cmd ?? 'notification.dispatch' },
        data: {},
      }),
  ),
  properties: {
    replyTo: input.replyTo,
    headers: { 'x-death': [{ reason: input.reason ?? 'expired' }] },
  },
});

describe('ExpiredEventServer — qaysi xabar qayta bajariladi', () => {
  it.each(['notification.dispatch', 'notification.telegram.order_status'])(
    '%s muddati o`tgan bo`lsa — ha',
    (cmd) => {
      expect(ExpiredEventServer.rescuable(message({ cmd }))).toBe(cmd);
    },
  );

  it.each([
    ['javob kutilgan so`rov', { replyTo: 'amq.rabbitmq.reply-to' }],
    ['rad etilgan', { reason: 'rejected' }],
    ['boshqa buyruq', { cmd: 'notification.send' }],
    ['buzuq mazmun', { content: '{' }],
    ['bo`sh mazmun', { content: 'null' }],
  ])('%s — yo`q: ack, handler ishlamaydi', async (_name, input) => {
    const parent = jest
      .spyOn(ServerRMQ.prototype, 'handleMessage')
      .mockResolvedValue(undefined);
    const channel = { ack: jest.fn() };
    const dead = message(input);
    await new ExpiredEventServer({}).handleMessage(dead, channel);
    expect(channel.ack).toHaveBeenCalledWith(dead);
    expect(parent).not.toHaveBeenCalled();
    parent.mockRestore();
  });

  it('x-death sarlavhasiz xabar ham bajarilmaydi', () => {
    expect(
      ExpiredEventServer.rescuable({
        content: message().content,
        properties: {},
      }),
    ).toBeNull();
  });

  it('⭐ eskirgan hodisa odatdagi handler yo`liga beriladi; log — daqiqada bitta', async () => {
    const parent = jest
      .spyOn(ServerRMQ.prototype, 'handleMessage')
      .mockResolvedValue(undefined);
    const warn = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    const channel = { ack: jest.fn() };
    const server = new ExpiredEventServer({});
    await server.handleMessage(message(), channel);
    await server.handleMessage(message(), channel);
    expect(parent).toHaveBeenCalledTimes(2);
    expect(channel.ack).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    jest.restoreAllMocks();
  });
});
