/**
 * CRM ULAGICHI — YETKAZISH NATIJASI BITIMGA (amoCRM / Bitrix24, 2026-12-06).
 *
 * Status navbati (`enqueueSync` → `processQueueItem`) CRM ulanishida HTTP
 * shablon (`buildStatusUpdateRequest`) o'rniga `CrmService.sendResult` ni
 * chaqiradi: bitim `result_stage_map[action]` bosqichiga o'tadi, `add_note`
 * bo'lsa izoh yoziladi. Qoidalar saytlar bilan AYNI: «To'landi» yuborilmaydi,
 * ketma-ket takror (bekor bir marta) yuborilmaydi, xato — qayta urinish.
 * Qo'shimcha: bosqich tanlanmagan va izoh o'chiq — `no_stage`.
 *
 * Harness `integration-service.site-status-rules.spec.ts` bilan bir uslub.
 */
import { IntegrationServiceService } from './integration-service.service';
import { CrmApiError } from './crm/crm-http';

type Row = Record<string, any>;

const CRM: Row = {
  id: '42',
  slug: 'mebel-amo',
  name: 'Mebel · amoCRM',
  isDeleted: false,
  is_active: true,
  api_url: 'https://mebelsavdo.amocrm.ru',
  status_mapping: null,
  status_sync_config: null,
  crm_config: {
    provider: 'amocrm',
    base_url: 'https://mebelsavdo.amocrm.ru',
    token: 'enc:x:y',
    pipeline_id: '7482913',
    create_stage_id: '61234502',
    result_stage_map: {
      sold: '142',
      canceled: '143',
      rollback: null,
      waiting: null,
    },
    add_note: false,
  },
};

function makeService(over: Row = {}, lastQueueRow: Row | null = null) {
  const integration: Row = { ...CRM, ...over };
  const svc = Object.create(IntegrationServiceService.prototype) as Row;
  svc.logger = { log: jest.fn(), warn: jest.fn(), error: jest.fn() };
  svc.tokenCache = new Map();
  svc.integrationRepo = {
    findOne: jest.fn(() => Promise.resolve(integration)),
    save: jest.fn((row: Row) => Promise.resolve(row)),
  };
  svc.syncQueueRepo = {
    findOne: jest.fn(() => Promise.resolve(lastQueueRow)),
    find: jest.fn(() => Promise.resolve([])),
    create: jest.fn((row: Row) => row),
    save: jest.fn((row: Row) =>
      Promise.resolve({ id: row.id ?? 'q1', ...row }),
    ),
  };
  svc.activityLog = { log: jest.fn().mockResolvedValue(undefined) };
  svc.writeSyncHistoryAttempt = jest.fn().mockResolvedValue(undefined);
  svc.notifyAdminsAboutPermanentFailure = jest
    .fn()
    .mockResolvedValue(undefined);
  svc.executeExternalRequest = jest.fn();
  svc.crmService = {
    sendResult: jest.fn().mockResolvedValue({
      statusCode: 200,
      data: { provider: 'amocrm', deal_id: '20431', stage_id: '142' },
    }),
  };
  return { svc, integration };
}

function queueRow(over: Row = {}): Row {
  return {
    id: 'q1',
    integration_id: '42',
    order_id: '58420',
    external_order_id: '20431',
    action: 'sold',
    new_status: 'sold',
    status: 'pending',
    attempts: 0,
    retry_count: 0,
    max_attempts: 4,
    payload: {},
    ...over,
  };
}

describe("CRM natijasi: navbatga qo'ymaslik sabablari", () => {
  const reason = (svc: Row, integration: Row, action: string) =>
    svc.syncSkipReason(integration, action, '58420');

  it('manzil shabloni shart EMAS (adapter yuboradi)', async () => {
    const { svc, integration } = makeService();
    await expect(reason(svc, integration, 'sold')).resolves.toBeNull();
  });

  it("⭐ «To'landi» CRM'ga ham yuborilmaydi", async () => {
    const { svc, integration } = makeService({
      crm_config: { ...CRM.crm_config, add_note: true },
    });
    await expect(reason(svc, integration, 'paid')).resolves.toBe('not_sent');
  });

  it("bosqich «o'zgartirmaslik» va izoh o'chiq — `no_stage`; izoh yoqilsa yuboriladi", async () => {
    const off = makeService();
    await expect(reason(off.svc, off.integration, 'waiting')).resolves.toBe(
      'no_stage',
    );
    const note = makeService({
      crm_config: { ...CRM.crm_config, add_note: true },
    });
    await expect(
      reason(note.svc, note.integration, 'waiting'),
    ).resolves.toBeNull();
  });

  it('ketma-ket takror (bekor bir marta) va o`chirilgan status yuborilmaydi', async () => {
    const dup = makeService({}, { action: 'canceled' });
    await expect(reason(dup.svc, dup.integration, 'canceled')).resolves.toBe(
      'duplicate',
    );
    const off = makeService({ status_sync_config: { skip_actions: ['sold'] } });
    await expect(reason(off.svc, off.integration, 'sold')).resolves.toBe(
      'action_off',
    );
    const disabled = makeService({ status_sync_config: { enabled: false } });
    await expect(
      reason(disabled.svc, disabled.integration, 'sold'),
    ).resolves.toBe('disabled');
  });
});

describe('CRM natijasi: navbat qatorini yuborish', () => {
  it('⭐ adapter chaqiriladi, HTTP shablon (`buildStatusUpdateRequest`) ishlatilmaydi', async () => {
    const { svc, integration } = makeService();
    const build = jest.spyOn(
      IntegrationServiceService.prototype as any,
      'buildStatusUpdateRequest',
    );
    const queue = await svc.processQueueItem(queueRow());
    expect(svc.crmService.sendResult).toHaveBeenCalledWith(
      integration,
      expect.objectContaining({ external_order_id: '20431', action: 'sold' }),
    );
    expect(build).not.toHaveBeenCalled();
    expect(svc.executeExternalRequest).not.toHaveBeenCalled();
    expect(queue).toMatchObject({
      status: 'completed',
      external_status: '142',
    });
    expect(svc.writeSyncHistoryAttempt).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'success' }),
    );
    build.mockRestore();
  });

  it('CRM xatosi — qayta urinish (`pending`, keyingi vaqt), sabab saqlanadi', async () => {
    const { svc } = makeService();
    svc.crmService.sendResult.mockRejectedValueOnce(
      new CrmApiError('Unauthorized', 401, null, { title: 'Unauthorized' }),
    );
    const queue = await svc.processQueueItem(queueRow());
    expect(queue.status).toBe('pending');
    expect(queue.next_retry_at).toBeInstanceOf(Date);
    expect(queue.last_error).toBe('HTTP 401: Unauthorized');
  });

  it('oddiy sayt ulanishi o`zgarmadi — HTTP yo`li ishlaydi', async () => {
    const { svc } = makeService({
      crm_config: null,
      status_sync_config: {
        external_update: { endpoint: '/orders/{id}/status', method: 'PUT' },
      },
    });
    svc.executeExternalRequest.mockResolvedValue({
      data: { raw: { success: true } },
    });
    const queue = await svc.processQueueItem(queueRow());
    expect(svc.crmService.sendResult).not.toHaveBeenCalled();
    expect(svc.executeExternalRequest).toHaveBeenCalledTimes(1);
    expect(queue.status).toBe('completed');
  });
});
