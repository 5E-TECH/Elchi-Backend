import type { RmqContext } from '@nestjs/microservices';
import {
  dispatchValidationSchema,
  gatewayValidationSchema,
  type RmqService,
} from '@app/common';
import { DispatchServiceController } from './dispatch-service.controller';
import type { DispatchJobService } from './offers/dispatch-job.service';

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
    const jobs = {
      createFromEvent: jest.fn((payload: { order_id: unknown }) =>
        Promise.resolve({
          created: true,
          order_id: String(payload.order_id),
        }),
      ),
      cancelFromEvent: jest.fn(() =>
        Promise.resolve({
          cancelled: false,
          order_id: '7',
          status: null,
        }),
      ),
    };
    return {
      controller: new DispatchServiceController(
        rmq,
        jobs as unknown as DispatchJobService,
      ),
      ack,
      nackForError,
      context,
      jobs,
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

  it('BE-03 PR-B: created → ish ochiladi, cancelled → ish yopiladi; noto‘g‘ri payload — ACK (poison emas)', async () => {
    const { controller, ack, nackForError, context, jobs } = makeController();

    await expect(
      controller.cityOrderCreated({ order_id: '42' }, context),
    ).resolves.toEqual({
      accepted: true,
      order_id: '42',
      applied: true,
      reason: null,
    });
    expect(jobs.createFromEvent).toHaveBeenCalledWith({ order_id: '42' });
    await expect(
      controller.cityOrderCancelled({ order_id: 7 }, context),
    ).resolves.toEqual({
      accepted: true,
      order_id: '7',
      applied: false,
      reason: 'no_job',
    });
    await expect(controller.cityOrderCreated(null, context)).resolves.toEqual({
      accepted: true,
      order_id: null,
      applied: false,
      reason: 'invalid_payload',
    });
    expect(jobs.createFromEvent).toHaveBeenCalledTimes(1);
    expect(ack).toHaveBeenCalledTimes(3);
    expect(nackForError).not.toHaveBeenCalled();
  });

  it('dispatchValidationSchema: PR-B kalitlari ixtiyoriy (bo‘sh ham)', () => {
    const { error } = dispatchValidationSchema.validate({
      POSTGRES_URI: 'postgres://u:p@127.0.0.1:5432/db',
      RABBITMQ_URI: 'amqp://u:p@127.0.0.1:5672',
      DISPATCH_TICK: '',
      RABBITMQ_GATEWAY_QUEUE: '',
      YANDEX_ROUTER_API_KEY: '',
    });
    expect(error).toBeUndefined();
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
