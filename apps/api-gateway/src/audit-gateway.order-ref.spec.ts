import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { of, throwError } from 'rxjs';
import { AuditGatewayController } from './audit-gateway.controller';
import { AuditEnrichmentService } from './audit/audit-enrichment.service';
import { ActivityLogQueryDto } from './dto/activity-log.swagger.dto';

/**
 * Ega 2026-12-07: Faoliyat jurnalida «Buyurtma ID yoki telefon» — gateway
 * order-service'dan bog'liq buyurtma id'larini oladi (`order.activity_refs.resolve`)
 * va HAR servis oyog'iga `order_ids` / `customer_ids` filtrini uzatadi.
 */
describe('AuditGatewayController.list — order_ref (ega 2026-12-07)', () => {
  type Refs = {
    kind: string;
    order_ids: string[];
    customer_ids: string[];
    truncated: boolean;
  };

  function makeController(refs: Refs | Error) {
    // Konstruktor tartibi: identity, order, finance, branch, integration,
    // logistics, catalog, investor, notification.
    const legs = Array.from({ length: 9 }, (_, i) => ({
      send: jest.fn((pattern: { cmd: string }) => {
        if (i === 1 && pattern.cmd === 'order.activity_refs.resolve') {
          return refs instanceof Error ? throwError(() => refs) : of(refs);
        }
        return of({ items: [], meta: { total: 0 } });
      }),
    }));
    const empty = { send: jest.fn(() => of({ data: { items: [] } })) };
    const enrichment = new AuditEnrichmentService(
      empty as never,
      empty as never,
      empty as never,
      empty as never,
      empty as never,
    );
    const controller = new AuditGatewayController(
      ...(legs as never as [
        never,
        never,
        never,
        never,
        never,
        never,
        never,
        never,
        never,
      ]),
      enrichment,
    );
    return { controller, legs };
  }

  it("buyurtma ID — har servisga bog'liq order_ids, javobda meta.related", async () => {
    const { controller, legs } = makeController({
      kind: 'order',
      order_ids: ['7175', '7180'],
      customer_ids: [],
      truncated: false,
    });
    const res = await controller.list({
      order_ref: ' 7175 ',
    });

    expect(legs[1].send).toHaveBeenCalledWith(
      { cmd: 'order.activity_refs.resolve' },
      { query: '7175' },
    );
    for (const leg of legs) {
      expect(leg.send).toHaveBeenCalledWith(
        expect.objectContaining({
          cmd: expect.stringMatching(/\.activity_log\.find_all$/),
        }),
        expect.objectContaining({
          query: expect.objectContaining({
            order_ids: ['7175', '7180'],
            customer_ids: [],
          }),
        }),
      );
    }
    expect(res.data.meta).toEqual(
      expect.objectContaining({
        related: {
          kind: 'order',
          order_ids: ['7175', '7180'],
          order_count: 2,
          truncated: false,
        },
      }),
    );
  });

  it("hech narsa topilmasa — servislarga so'rov yo'q, bo'sh sahifa (butun jurnal emas)", async () => {
    const { controller, legs } = makeController({
      kind: 'phone',
      order_ids: [],
      customer_ids: [],
      truncated: false,
    });
    const res = await controller.list({
      order_ref: '+998 90 000 00 00',
    });
    for (const leg of legs) {
      expect(leg.send).not.toHaveBeenCalledWith(
        expect.objectContaining({
          cmd: expect.stringMatching(/\.activity_log\.find_all$/),
        }),
        expect.anything(),
      );
    }
    expect(res.data.items).toEqual([]);
    expect(res.data.meta.total).toBe(0);
  });

  it("order-service javob bermasa — bo'sh natija va failed_services: ['order']", async () => {
    const { controller } = makeController(new Error('timeout'));
    const res = await controller.list({
      order_ref: '7175',
    });
    expect(res.data.items).toEqual([]);
    expect(res.data.meta).toEqual(
      expect.objectContaining({ failed_services: ['order'] }),
    );
  });

  it("order_ref berilmasa — filtrda order_ids yo'q (avvalgidek)", async () => {
    const { controller, legs } = makeController({
      kind: 'none',
      order_ids: [],
      customer_ids: [],
      truncated: false,
    });
    await controller.list({});
    expect(legs[1].send).not.toHaveBeenCalledWith(
      { cmd: 'order.activity_refs.resolve' },
      expect.anything(),
    );
    const call = legs[2].send.mock.calls[0] as unknown as [
      unknown,
      { query: Record<string, unknown> },
    ];
    expect(call[1].query).not.toHaveProperty('order_ids');
  });

  it('DTO: order_ref 40 belgidan uzun — 400', async () => {
    const dto = plainToInstance(ActivityLogQueryDto, {
      order_ref: '1'.repeat(41),
    });
    const errors = await validate(dto);
    expect(errors.map((e) => e.property)).toContain('order_ref');
  });
});
