/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access */
import 'reflect-metadata';
import {
  ExecutionContext,
  INestApplication,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { of, throwError } from 'rxjs';
import request from 'supertest';
import {
  AllExceptionsFilter,
  TEZKOR_APPROVAL_CMD,
  TEZKOR_SETTINGS_CMD,
} from '@app/common';
import { AuditEnrichmentService } from '../audit/audit-enrichment.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { collectRouteRoles } from '../auth/route-roles';
import { TezkorApprovalsGatewayController } from './tezkor-approvals-gateway.controller';
import { isTezkorEnabled } from './tezkor-enabled.guard';
import { TezkorSettingsGatewayController } from './tezkor-settings-gateway.controller';

/**
 * Elchi Tezkor (BE-01) — gateway: `TEZKOR_ENABLED=false` bo'lsa BARCHA
 * `/tezkor/*` 404 (servisga hech narsa ketmaydi); yoqilganda rollar,
 * so'rovchi uzatilishi va finance xato kodlari (APPROVAL_SAME_USER → 403).
 */
const approvalRow = (patch: Record<string, unknown> = {}) => ({
  id: '12',
  kind: 'settings_change',
  entity_type: 'tezkor_settings',
  entity_id: 'pilot',
  payload: { group: 'pilot', payload: { hq_couriers_only: false } },
  reason: 'Pilot kengayadi',
  status: 'pending',
  requested_by: '7',
  requested_at: '2026-12-22T09:00:00.000Z',
  approved_by: null,
  approved_at: null,
  reject_reason: null,
  decided_by: null,
  decided_at: null,
  ...patch,
});

describe('Tezkor BE-01 — gateway /tezkor/*', () => {
  let app: INestApplication;
  let enabled = false;
  const financeSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === TEZKOR_APPROVAL_CMD.list) {
      return of({
        statusCode: 200,
        data: {
          items: [approvalRow()],
          pagination: { total: 1, page: 1, limit: 20, totalPages: 1 },
        },
      });
    }
    return of({
      statusCode: 200,
      data: approvalRow({ id: String(payload?.id ?? '12') }),
    });
  });
  const orderSend = jest.fn((pattern: { cmd: string }, payload: any) => {
    if (pattern.cmd === TEZKOR_SETTINGS_CMD.propose) {
      return of({ statusCode: 201, data: approvalRow() });
    }
    if (pattern.cmd === TEZKOR_SETTINGS_CMD.get) {
      return of({
        statusCode: 200,
        data: { group: payload.group, active: {}, versions: [] },
      });
    }
    return of({ statusCode: 200, data: { items: [] } });
  });
  const resolveUserNames = jest.fn((ids: Iterable<unknown>) =>
    Promise.resolve(
      new Map<string, string | null>(
        [...ids]
          .filter(
            (id): id is string | number =>
              typeof id === 'string' || typeof id === 'number',
          )
          .map((id) => [String(id), `User ${String(id)}`]),
      ),
    ),
  );
  const http = () => app.getHttpServer() as Parameters<typeof request>[0];

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      controllers: [
        TezkorApprovalsGatewayController,
        TezkorSettingsGatewayController,
      ],
      providers: [
        { provide: 'FINANCE', useValue: { send: financeSend } },
        { provide: 'ORDER', useValue: { send: orderSend } },
        { provide: AuditEnrichmentService, useValue: { resolveUserNames } },
        {
          provide: ConfigService,
          useValue: {
            get: (key: string) =>
              key === 'TEZKOR_ENABLED' ? enabled : undefined,
          },
        },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest<{
            headers: Record<string, string | undefined>;
            user?: unknown;
          }>();
          const role = req.headers['x-test-role'];
          if (!role) throw new UnauthorizedException();
          req.user = {
            sub: req.headers['x-test-user'] ?? '8',
            username: 'u',
            roles: [role],
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.init();
  });

  afterAll(async () => {
    if (app) await app.close();
  });

  beforeEach(() => {
    financeSend.mockClear();
    orderSend.mockClear();
    resolveUserNames.mockClear();
  });

  describe('TEZKOR_ENABLED=false (sukut)', () => {
    beforeAll(() => {
      enabled = false;
    });

    it.each([
      ['get', '/tezkor/approvals'],
      ['get', '/tezkor/approvals/12'],
      ['post', '/tezkor/approvals/12/approve'],
      ['post', '/tezkor/approvals/12/reject'],
      ['post', '/tezkor/approvals/12/cancel'],
      ['get', '/tezkor/admin/settings'],
      ['get', '/tezkor/admin/settings/pilot'],
      ['post', '/tezkor/admin/settings/pilot'],
    ] as const)(
      '⭐ %s %s — 404 (superadmin uchun ham), servisga hech narsa ketmaydi',
      async (method, path) => {
        const res = await request(http())
          [method](path)
          .set('x-test-role', 'superadmin')
          .send({ reason: 'sabab bor', payload: { hq_couriers_only: true } });
        expect(res.status).toBe(404);
        expect(res.body.message).toBe(`Cannot ${method.toUpperCase()} ${path}`);
        expect(financeSend).not.toHaveBeenCalled();
        expect(orderSend).not.toHaveBeenCalled();
      },
    );
  });

  describe('TEZKOR_ENABLED=true', () => {
    beforeAll(() => {
      enabled = true;
    });

    it('ro‘yxat: filtr uzatiladi, ismlar qo‘shiladi (senior_dispatcher ham ko‘radi)', async () => {
      const res = await request(http())
        .get('/tezkor/approvals?status=pending&kind=settings_change&limit=5')
        .set('x-test-role', 'senior_dispatcher');
      expect(res.status).toBe(200);
      expect(financeSend).toHaveBeenCalledWith(
        { cmd: TEZKOR_APPROVAL_CMD.list },
        { status: 'pending', kind: 'settings_change', limit: 5 },
      );
      expect(res.body.data.items[0]).toMatchObject({
        requested_by: '7',
        requested_by_name: 'User 7',
        approved_by_name: null,
      });
    });

    it.each(['courier', 'dispatcher', 'support', 'market', 'manager'])(
      '%s — /tezkor/approvals 403',
      async (role) => {
        const res = await request(http())
          .get('/tezkor/approvals')
          .set('x-test-role', role);
        expect(res.status).toBe(403);
        expect(financeSend).not.toHaveBeenCalled();
      },
    );

    it('noto‘g‘ri filtr — 400 (finance’ga ketmaydi)', async () => {
      const res = await request(http())
        .get('/tezkor/approvals?status=done')
        .set('x-test-role', 'admin');
      expect(res.status).toBe(400);
      expect(financeSend).not.toHaveBeenCalled();
    });

    it('⭐ approve: so‘rovchi (id, rollar) finance’ga uzatiladi, 200', async () => {
      const res = await request(http())
        .post('/tezkor/approvals/12/approve')
        .set('x-test-role', 'admin')
        .set('x-test-user', '8');
      expect(res.status).toBe(200);
      expect(financeSend).toHaveBeenCalledWith(
        { cmd: TEZKOR_APPROVAL_CMD.approve },
        { id: '12', requester: { id: '8', roles: ['admin'] } },
      );
    });

    it('⭐ finance APPROVAL_SAME_USER → HTTP 403, kod javobda', async () => {
      financeSend.mockImplementationOnce(() =>
        throwError(() => ({
          statusCode: 403,
          message: "O'z so'rovingizni tasdiqlay olmaysiz",
          code: 'APPROVAL_SAME_USER',
        })),
      );
      const res = await request(http())
        .post('/tezkor/approvals/12/approve')
        .set('x-test-role', 'admin')
        .set('x-test-user', '7');
      expect(res.status).toBe(403);
      expect(res.body).toMatchObject({ code: 'APPROVAL_SAME_USER' });
    });

    it('finance APPROVAL_NOT_PENDING → 409 + status', async () => {
      financeSend.mockImplementationOnce(() =>
        throwError(() => ({
          statusCode: 409,
          message: 'yakunlangan',
          code: 'APPROVAL_NOT_PENDING',
          status: 'approved',
        })),
      );
      const res = await request(http())
        .post('/tezkor/approvals/12/cancel')
        .set('x-test-role', 'admin');
      expect(res.status).toBe(409);
      expect(res.body).toMatchObject({
        code: 'APPROVAL_NOT_PENDING',
        status: 'approved',
      });
    });

    it('reject: sabab majburiy (400), bor bo‘lsa uzatiladi', async () => {
      const bad = await request(http())
        .post('/tezkor/approvals/12/reject')
        .set('x-test-role', 'finance')
        .send({});
      expect(bad.status).toBe(400);
      expect(financeSend).not.toHaveBeenCalled();

      const ok = await request(http())
        .post('/tezkor/approvals/12/reject')
        .set('x-test-role', 'finance')
        .set('x-test-user', '9')
        .send({ reason: 'Hujjat yetishmaydi' });
      expect(ok.status).toBe(200);
      expect(financeSend).toHaveBeenCalledWith(
        { cmd: TEZKOR_APPROVAL_CMD.reject },
        {
          id: '12',
          reason: 'Hujjat yetishmaydi',
          requester: { id: '9', roles: ['finance'] },
        },
      );
    });

    it('id raqam emas — 400', async () => {
      const res = await request(http())
        .post('/tezkor/approvals/abc/approve')
        .set('x-test-role', 'admin');
      expect(res.status).toBe(400);
    });

    it('⭐ sozlama taklifi (admin) → order propose, 201 + tasdiq so‘rovi', async () => {
      const res = await request(http())
        .post('/tezkor/admin/settings/pilot')
        .set('x-test-role', 'admin')
        .set('x-test-user', '7')
        .send({
          payload: { hq_couriers_only: false },
          reason: 'Kengaytiramiz',
        });
      expect(res.status).toBe(201);
      expect(res.body.data).toMatchObject({ id: '12', status: 'pending' });
      expect(orderSend).toHaveBeenCalledWith(
        { cmd: TEZKOR_SETTINGS_CMD.propose },
        {
          group: 'pilot',
          payload: { hq_couriers_only: false },
          reason: 'Kengaytiramiz',
          requester: { id: '7', roles: ['admin'] },
        },
      );
    });

    it('sozlama: moliya faqat o‘qiydi (POST 403), sabab yo‘q — 400, noma’lum guruh — 400', async () => {
      const finance = await request(http())
        .post('/tezkor/admin/settings/pilot')
        .set('x-test-role', 'finance')
        .send({
          payload: { hq_couriers_only: false },
          reason: 'Kengaytiramiz',
        });
      expect(finance.status).toBe(403);

      const noReason = await request(http())
        .post('/tezkor/admin/settings/pilot')
        .set('x-test-role', 'admin')
        .send({ payload: { hq_couriers_only: false } });
      expect(noReason.status).toBe(400);

      const badGroup = await request(http())
        .get('/tezkor/admin/settings/boss')
        .set('x-test-role', 'finance');
      expect(badGroup.status).toBe(400);
      expect(badGroup.body.code).toBe('TEZKOR_SETTINGS_GROUP_INVALID');
      expect(orderSend).not.toHaveBeenCalled();
    });

    it('guruh sahifasi: ochiq so‘rov qo‘shiladi; finance javob bermasa — pending null', async () => {
      const res = await request(http())
        .get('/tezkor/admin/settings/pilot')
        .set('x-test-role', 'finance');
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        group: 'pilot',
        pending: { id: '12', status: 'pending' },
      });
      expect(financeSend).toHaveBeenCalledWith(
        { cmd: TEZKOR_APPROVAL_CMD.list },
        expect.objectContaining({
          status: 'pending',
          kind: 'settings_change',
          entity_type: 'tezkor_settings',
          entity_id: 'pilot',
        }),
      );

      financeSend.mockImplementationOnce(() =>
        throwError(() => new Error('finance down')),
      );
      const degraded = await request(http())
        .get('/tezkor/admin/settings/pilot')
        .set('x-test-role', 'admin');
      expect(degraded.status).toBe(200);
      expect(degraded.body.data.pending).toBeNull();
    });
  });

  it('openapi x-roles: tasdiq — 4 rol, sozlama yozish — faqat admin/superadmin', () => {
    const roles = collectRouteRoles([
      TezkorApprovalsGatewayController,
      TezkorSettingsGatewayController,
    ]);
    expect(
      roles.get('TezkorApprovalsGatewayController_approve')?.sort(),
    ).toEqual(['admin', 'finance', 'senior_dispatcher', 'superadmin'].sort());
    expect(
      roles.get('TezkorSettingsGatewayController_propose')?.sort(),
    ).toEqual(['admin', 'superadmin'].sort());
    expect(roles.get('TezkorSettingsGatewayController_list')?.sort()).toEqual(
      ['admin', 'finance', 'superadmin'].sort(),
    );
  });

  it('isTezkorEnabled: faqat true / "true" / "1" / "yes"', () => {
    expect(isTezkorEnabled(true)).toBe(true);
    expect(isTezkorEnabled(' YES ')).toBe(true);
    expect(isTezkorEnabled('1')).toBe(true);
    for (const value of [false, undefined, null, '', 'false', '0', 'on', 1]) {
      expect(isTezkorEnabled(value)).toBe(false);
    }
  });
});
