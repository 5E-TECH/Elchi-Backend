import { Controller, INestMicroservice } from '@nestjs/common';
import {
  ClientProxy,
  ClientProxyFactory,
  Ctx,
  MessagePattern,
  Payload,
  RmqContext,
  RpcException,
  Transport,
} from '@nestjs/microservices';
import { Test, TestingModule } from '@nestjs/testing';
import { RmqService, executeAndAck } from '@app/common';
import * as amqplib from 'amqplib';
import { ExpiredEventServer } from './expired-event.server';

/**
 * Muddati o'tgan bildirishnoma hodisasi HAQIQIY RabbitMQ'da (faqat lokal;
 * o'ziga xos nomli navbatlar yaratiladi va oxirida o'chiriladi):
 *
 *   RMQ_TEST_URI=amqp://127.0.0.1:5672 npx jest expired-event.rmq --runInBand
 */
const uri = process.env.RMQ_TEST_URI;
const local =
  !!uri && ['127.0.0.1', 'localhost'].includes(new URL(uri).hostname);
const QUEUE = `elchi_rescue_test_${process.pid}`;
const handled: string[] = [];
/** Xabar nomi → navbatdagi urinishlar xatosi. */
const failures = new Map<string, number[]>();

@Controller()
class ProbeController {
  constructor(private readonly rmq: RmqService) {}

  @MessagePattern({ cmd: 'notification.dispatch' })
  dispatch(@Payload() data: { n: string }, @Ctx() context: RmqContext) {
    return executeAndAck(
      this.rmq,
      context,
      () => {
        handled.push(`dispatch:${data.n}`);
        const statusCode = failures.get(data.n)?.shift();
        if (statusCode) throw new RpcException({ statusCode, message: 'x' });
      },
      'PROBE',
    );
  }

  @MessagePattern({ cmd: 'notification.send' })
  send(@Payload() data: { n: string }, @Ctx() context: RmqContext) {
    return executeAndAck(this.rmq, context, () => {
      handled.push(`send:${data.n}`);
    });
  }
}

(local ? describe : describe.skip)('ExpiredEventServer — RabbitMQ', () => {
  jest.setTimeout(20_000);
  const env: Record<string, string> = {
    RABBITMQ_URI: uri!,
    RABBITMQ_PROBE_QUEUE: QUEUE,
    RMQ_RPC_TTL_MS: '300',
  };
  const rmq = new RmqService({ get: (key: string) => env[key] } as never);
  let connection: Awaited<ReturnType<typeof amqplib.connect>>;
  let channel: Awaited<ReturnType<typeof connection.createChannel>>;
  let client: ClientProxy;
  let app: INestMicroservice;
  let moduleApp: TestingModule;

  const until = async (ready: () => boolean | Promise<boolean>) => {
    for (let i = 0; i < 100; i += 1) {
      if (await ready()) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('kutilgan holat bo`lmadi');
  };
  const depth = async (queue: string) =>
    (await channel.checkQueue(queue)).messageCount;

  beforeAll(async () => {
    connection = await amqplib.connect(uri!);
    channel = await connection.createChannel();
    await rmq.ensureQueue('PROBE');
    client = ClientProxyFactory.create({
      transport: Transport.RMQ,
      options: { urls: [uri!], queue: QUEUE, noAssert: true },
    });
    await client.connect();
  });

  afterAll(async () => {
    await app?.close();
    await client?.close();
    for (const suffix of ['', '_dlq', '_rescue', '_retry']) {
      await channel?.deleteQueue(`${QUEUE}${suffix}`);
    }
    await channel?.deleteExchange(`${QUEUE}_dlx`);
    await connection?.close();
  });

  it('⭐ servis o`chiq paytda eskirgan hodisa keyin BIR marta bajariladi; so`rov, rad etilgan va eski DLQ xabari — yo`q', async () => {
    // Qutqarish navbati paydo bo'lishidan OLDIN o'lgan xabar — DLQ'da qoladi.
    client.emit({ cmd: 'notification.dispatch' }, { n: 'eski' }).subscribe();
    await until(async () => (await depth(`${QUEUE}_dlq`)) === 1);

    const options = await rmq.setupRescueQueue('PROBE', 300);
    await rmq.setupRescueQueue('PROBE', 300);
    client.emit({ cmd: 'notification.dispatch' }, { n: 'yangi' }).subscribe();
    client.emit({ cmd: 'notification.send' }, { n: 'boshqa' }).subscribe();
    const request = client
      .send({ cmd: 'notification.dispatch' }, { n: 'so`rov' })
      .subscribe();
    await until(async () => (await depth(`${QUEUE}_rescue`)) === 3);

    // Handler rad etgan xabar (muddati o'tmagan).
    client.emit({ cmd: 'notification.dispatch' }, { n: 'rad' }).subscribe();
    await until(async () => {
      const got = await channel.get(QUEUE);
      if (got) channel.nack(got, false, false);
      return !!got;
    });
    await until(async () => (await depth(`${QUEUE}_rescue`)) === 4);
    expect(handled).toEqual([]);

    const moduleRef = await Test.createTestingModule({
      controllers: [ProbeController],
      providers: [{ provide: RmqService, useValue: rmq }],
    }).compile();
    moduleApp = moduleRef;
    app = moduleRef.createNestMicroservice({
      strategy: new ExpiredEventServer(options.options!),
      logger: false,
    });
    await app.listen();
    await until(() => handled.length > 0);
    await until(async () => (await depth(`${QUEUE}_rescue`)) === 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    request.unsubscribe();

    expect(handled).toEqual(['dispatch:yangi']);
    // DLQ o'zgarmaydi: hamma asl nusxa joyida.
    expect(await depth(`${QUEUE}_dlq`)).toBe(5);

    // Ishlab turgan paytda ham.
    client.emit({ cmd: 'notification.dispatch' }, { n: 'jonli' }).subscribe();
    await until(() => handled.length === 2);
    expect(handled[1]).toBe('dispatch:jonli');
  });

  it('⭐ vaqtinchalik xato — keyinroq qayta bajariladi; 4xx va javob kutilayotgani — odatdagidek DLQ', async () => {
    handled.length = 0;
    const dead = await depth(`${QUEUE}_dlq`);
    const consumer = moduleApp.createNestMicroservice({
      ...rmq.getOptions('PROBE'),
      logger: false,
    });
    await consumer.listen();
    try {
      failures.set('tiklandi', [502, 500]);
      failures.set('xato', [400, 400]);
      failures.set('so`rov', [502]);
      client
        .emit({ cmd: 'notification.dispatch' }, { n: 'tiklandi' })
        .subscribe();
      client.emit({ cmd: 'notification.dispatch' }, { n: 'xato' }).subscribe();
      const request = client
        .send({ cmd: 'notification.dispatch' }, { n: 'so`rov' })
        .subscribe({ error: () => undefined });
      await until(
        () =>
          handled.filter((item) => item === 'dispatch:tiklandi').length === 3,
      );
      await new Promise((resolve) => setTimeout(resolve, 700));
      request.unsubscribe();
      expect([...handled].sort()).toEqual([
        'dispatch:so`rov',
        'dispatch:tiklandi',
        'dispatch:tiklandi',
        'dispatch:tiklandi',
        'dispatch:xato',
      ]);
      expect(await depth(`${QUEUE}_dlq`)).toBe(dead + 2);
      expect(await depth(`${QUEUE}_retry`)).toBe(0);
    } finally {
      await consumer.close();
    }
  });

  it('argument mos kelmasa — aniq xato (servis osilib qolmaydi)', async () => {
    env.RABBITMQ_OTHER_QUEUE = `${QUEUE}_x`;
    await channel.assertQueue(`${QUEUE}_x_rescue`, {
      durable: true,
      messageTtl: 1000,
    });
    try {
      await expect(rmq.setupRescueQueue('OTHER')).rejects.toThrow(
        /PRECONDITION/,
      );
    } finally {
      await channel.deleteQueue(`${QUEUE}_x_rescue`);
      await channel.deleteExchange(`${QUEUE}_x_dlx`);
    }
  });
});
