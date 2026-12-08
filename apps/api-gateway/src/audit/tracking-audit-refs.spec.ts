import { of, throwError } from 'rxjs';
import { Roles as RoleEnum } from '@app/common';
import { attachTrackingAuditRefs } from './tracking-audit-refs';
import { projectOrderTrackingForRoles } from '../auth/order-tracking-projection';

/** Ega 2026-12-08: tarixdagi id'lar — ochiladigan karta (market, mijoz, pochta…). */
describe('attachTrackingAuditRefs', () => {
  const tracking = () => ({
    data: [
      {
        id: 'audit:1',
        audit: {
          changes: [
            { field: 'market_id', old: null, new: '55' },
            { field: 'customer_id', old: '7', new: '8' },
            { field: 'post_id', old: null, new: 512 },
            { field: 'branch_id', old: '10', new: '11' },
            { field: 'district_id', old: 3, new: 4 },
            { field: 'courier_id', old: null, new: '44' },
            { field: 'total_price', old: 120000, new: 100000 },
          ],
        },
      },
      { id: 'tracking-2', audit: null },
    ],
    total: 2,
  });

  const clients = () => {
    const identity = {
      send: jest.fn((p: { cmd: string }, payload: { ids: string[] }) => {
        if (p.cmd === 'identity.market.find_by_ids')
          return of({
            data: [
              {
                id: '55',
                name: 'Mars Market',
                role: 'market',
                status: 'active',
                phone_number: '+998901112233',
                username: 'mars',
                password: 'hash',
                address: 'Chilonzor 1',
                district_id: '3',
                region_id: '1',
              },
            ],
          });
        if (p.cmd === 'identity.customer.find_by_ids')
          return of({
            data: [{ id: '8', name: 'Ali', phone_number: '+998935554433' }],
          });
        if (p.cmd === 'identity.user.find_by_ids')
          return of({
            data: payload.ids.map((id) => ({
              id,
              name: id === '44' ? 'Kuryer Vali' : 'Kuryer G‘ani',
              role: 'courier',
              status: 'active',
              phone_number: `+99890000${id}`,
            })),
          });
        return of({ data: [] });
      }),
    };
    const logistics = {
      send: jest.fn((p: { cmd: string }) => {
        if (p.cmd === 'logistics.post.find_by_ids')
          return of({
            data: [
              {
                id: '512',
                status: 'sent',
                order_quantity: 12,
                post_total_price: '1500000.00',
                courier_id: '45',
                region_id: '2',
                qr_code_token: 'SECRET',
              },
            ],
          });
        if (p.cmd === 'logistics.district.find_by_ids')
          return of({
            data: [
              {
                id: '3',
                name: 'Chilonzor',
                region: { id: '1', name: 'Toshkent sh.' },
              },
              {
                id: '4',
                name: 'Yunusobod',
                region: { id: '1', name: 'Toshkent sh.' },
              },
            ],
          });
        if (p.cmd === 'logistics.region.find_by_ids')
          return of({
            data: [
              { id: '1', name: 'Toshkent sh.' },
              { id: '2', name: 'Samarqand' },
            ],
          });
        return of({ data: [] });
      }),
    };
    const branch = {
      send: jest.fn((_p: { cmd: string }, payload: { id: string }) =>
        of({
          data: {
            id: payload.id,
            name: payload.id === '10' ? 'Bosh ofis' : 'Samarqand filiali',
            code: `B${payload.id}`,
            type: 'BRANCH',
            phone_number: '+998712000000',
            region_id: '2',
          },
        }),
      ),
    };
    return { identity, logistics, branch };
  };

  it("market, mijoz, pochta, filial, tuman va kuryer id'lariga karta qo'shiladi", async () => {
    const c = clients();
    const result = (await attachTrackingAuditRefs(tracking(), c as any)) as any;
    const changes = result.data[0].audit.changes;
    const byField = Object.fromEntries(changes.map((x: any) => [x.field, x]));

    expect(byField.market_id.old_ref).toBeUndefined();
    expect(byField.market_id.new_ref).toEqual(
      expect.objectContaining({
        kind: 'market',
        id: '55',
        name: 'Mars Market',
        phone_number: '+998901112233',
        address: 'Chilonzor 1',
        district_name: 'Chilonzor',
        region_name: 'Toshkent sh.',
      }),
    );
    expect(byField.market_id.new_ref).not.toHaveProperty('password');
    // Topilmagan mijoz (7) — kartasiz, xom id qoladi.
    expect(byField.customer_id.old_ref).toBeUndefined();
    expect(byField.customer_id.new_ref).toEqual(
      expect.objectContaining({ kind: 'customer', name: 'Ali' }),
    );
    expect(byField.post_id.new_ref).toEqual(
      expect.objectContaining({
        kind: 'post',
        id: '512',
        status: 'sent',
        order_quantity: 12,
        post_total_price: 1500000,
        courier_id: '45',
        courier_name: 'Kuryer G‘ani',
        region_name: 'Samarqand',
      }),
    );
    expect(byField.post_id.new_ref).not.toHaveProperty('qr_code_token');
    expect(byField.branch_id.old_ref).toEqual(
      expect.objectContaining({
        kind: 'branch',
        name: 'Bosh ofis',
        code: 'B10',
      }),
    );
    expect(byField.branch_id.new_ref.region_name).toBe('Samarqand');
    expect(byField.district_id.new_ref).toEqual({
      kind: 'district',
      id: '4',
      name: 'Yunusobod',
      region_name: 'Toshkent sh.',
    });
    expect(byField.courier_id.new_ref).toEqual(
      expect.objectContaining({ kind: 'courier', name: 'Kuryer Vali' }),
    );
    expect(byField.total_price).toEqual({
      field: 'total_price',
      old: 120000,
      new: 100000,
    });
    // Jurnalsiz hodisa va meta — o'zgarishsiz.
    expect(result.data[1]).toEqual({ id: 'tracking-2', audit: null });
    expect(result.total).toBe(2);
    // Har tur — bitta batch.
    const cmds = c.identity.send.mock.calls.map((x: any) => x[0].cmd);
    expect(
      cmds.filter((x: string) => x === 'identity.user.find_by_ids'),
    ).toHaveLength(1);
  });

  it("ochiladigan id bo'lmasa — ASL javob, servis chaqirilmaydi", async () => {
    const c = clients();
    const response = {
      data: [
        {
          id: 'audit:2',
          audit: { changes: [{ field: 'address', old: 'a', new: 'b' }] },
        },
      ],
    };
    await expect(attachTrackingAuditRefs(response, c as any)).resolves.toBe(
      response,
    );
    expect(c.identity.send).not.toHaveBeenCalled();
  });

  it('servislar javob bermasa — ASL javob', async () => {
    const failing = {
      send: jest.fn(() => throwError(() => new Error('down'))),
    };
    const response = tracking();
    await expect(
      attachTrackingAuditRefs(response, {
        identity: failing as any,
        logistics: failing as any,
        branch: failing as any,
      }),
    ).resolves.toBe(response);
  });

  it('kuryer/menejerga market kartasi telefonsiz, mijoz kartasi — telefon bilan', async () => {
    const withRefs = await attachTrackingAuditRefs(
      tracking(),
      clients() as any,
    );
    const projected = projectOrderTrackingForRoles(
      [RoleEnum.COURIER],
      withRefs,
    ) as any;
    const byField = Object.fromEntries(
      projected.data[0].audit.changes.map((x: any) => [x.field, x]),
    );
    expect(byField.market_id.new_ref.name).toBe('Mars Market');
    expect(byField.market_id.new_ref).not.toHaveProperty('phone_number');
    expect(byField.market_id.new_ref).not.toHaveProperty('username');
    expect(byField.customer_id.new_ref.phone_number).toBe('+998935554433');
    // Admin — o'zgarishsiz.
    expect(projectOrderTrackingForRoles([RoleEnum.ADMIN], withRefs)).toBe(
      withRefs,
    );
  });
});
