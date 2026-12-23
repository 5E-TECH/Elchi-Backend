import type { RmqContext } from '@nestjs/microservices';
import {
  dispatchValidationSchema,
  gatewayValidationSchema,
  type RmqService,
} from '@app/common';
import { DispatchServiceController } from './dispatch-service.controller';

/**
 * Elchi Tezkor BE-01 PR-2 — dispatch-service skeleti: `dispatch.health` va
 * env sukutlari (mavjud `.env.production` ga yangi kalit qo'shmasdan ko'tariladi).
 */
describe('DispatchServiceController', () => {
  const makeController = () => {
    const ack = jest.fn();
    const nackForError = jest.fn();
    const rmq = { ack, nackForError } as unknown as RmqService;
    const context = {
      getPattern: () => JSON.stringify({ cmd: 'dispatch.health' }),
    } as unknown as RmqContext;
    return {
      controller: new DispatchServiceController(rmq),
      ack,
      nackForError,
      context,
    };
  };

  it('dispatch.health: status ok, xabar bir marta ACK qilinadi', async () => {
    const { controller, ack, nackForError, context } = makeController();

    const reply = await controller.health(context);

    expect(reply).toEqual({
      service: 'dispatch-service',
      status: 'ok',
      timestamp: expect.any(String) as unknown,
    });
    expect(Number.isNaN(Date.parse(reply.timestamp))).toBe(false);
    expect(ack).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledWith(context);
    expect(nackForError).not.toHaveBeenCalled();
  });

  it('BE-02 PR-B: dispatch.city_order.created/cancelled qabul qilinadi va ACK (outbox poison bo`lmaydi)', async () => {
    const { controller, ack, nackForError, context } = makeController();

    await expect(
      controller.cityOrderCreated({ order_id: '42' }, context),
    ).resolves.toEqual({ accepted: true, order_id: '42' });
    await expect(
      controller.cityOrderCancelled({ order_id: 7 }, context),
    ).resolves.toEqual({ accepted: true, order_id: '7' });
    await expect(controller.cityOrderCreated(null, context)).resolves.toEqual({
      accepted: true,
      order_id: null,
    });
    expect(ack).toHaveBeenCalledTimes(3);
    expect(nackForError).not.toHaveBeenCalled();
  });
});

describe('dispatchValidationSchema', () => {
  const base = {
    POSTGRES_URI: 'postgres://u:p@127.0.0.1:5432/db',
    RABBITMQ_URI: 'amqp://u:p@127.0.0.1:5672',
  };
  const validate = (env: Record<string, string>) =>
    dispatchValidationSchema.validate(env) as {
      error?: Error;
      value: Record<string, unknown>;
    };

  it('faqat umumiy kalitlar bilan o`tadi: sxema dispatch_schema, navbat dispatch_queue', () => {
    const { error, value } = validate(base);

    expect(error).toBeUndefined();
    expect(value).toMatchObject({
      DB_SCHEMA: 'dispatch_schema',
      RABBITMQ_DISPATCH_QUEUE: 'dispatch_queue',
    });
  });

  it('bo`sh RABBITMQ_DISPATCH_QUEUE= sukutga tushadi (boot yiqilmaydi)', () => {
    const { error, value } = validate({
      ...base,
      RABBITMQ_DISPATCH_QUEUE: '',
    });

    expect(error).toBeUndefined();
    expect(value.RABBITMQ_DISPATCH_QUEUE).toBe('dispatch_queue');
  });

  it('env qiymati sukutdan ustun', () => {
    const { value } = validate({
      ...base,
      RABBITMQ_DISPATCH_QUEUE: 'stg_dispatch_queue',
      DB_SCHEMA: 'other_schema',
    });

    expect(value).toMatchObject({
      RABBITMQ_DISPATCH_QUEUE: 'stg_dispatch_queue',
      DB_SCHEMA: 'other_schema',
    });
  });

  it.each(['POSTGRES_URI', 'RABBITMQ_URI'])('%s majburiy', (key) => {
    const env: Record<string, string> = { ...base };
    delete env[key];

    expect(validate(env).error?.message).toContain(key);
  });

  it('gateway ham kalitsiz ko`tariladi: RABBITMQ_DISPATCH_QUEUE sukuti dispatch_queue', () => {
    const schema = gatewayValidationSchema.extract('RABBITMQ_DISPATCH_QUEUE');

    expect(schema.validate(undefined).value).toBe('dispatch_queue');
    expect(schema.validate('').value).toBe('dispatch_queue');
    expect(schema.validate('x_queue').value).toBe('x_queue');
  });
});
