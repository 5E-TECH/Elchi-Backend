import { Roles as RoleEnum } from '@app/common';
import {
  projectOrderTrackingForRoles,
  trackingAudienceForRoles,
} from './order-tracking-projection';

/** Ega 2026-12-07: buyurtma tarixidagi `audit` bloki kimga qanday. */
describe('order tracking audit — rollar (ega 2026-12-07)', () => {
  it('admin/superadmin — full (IP/qurilma), xodimlar — staff, market/logist — external', () => {
    expect(trackingAudienceForRoles([RoleEnum.SUPERADMIN])).toBe('full');
    expect(trackingAudienceForRoles([RoleEnum.ADMIN])).toBe('full');
    expect(trackingAudienceForRoles([RoleEnum.MANAGER])).toBe('staff');
    expect(trackingAudienceForRoles([RoleEnum.COURIER])).toBe('staff');
    expect(trackingAudienceForRoles([RoleEnum.BRANCH])).toBe('staff');
    expect(trackingAudienceForRoles([RoleEnum.REGISTRATOR])).toBe('staff');
    expect(trackingAudienceForRoles([RoleEnum.MARKET])).toBe('external');
    expect(trackingAudienceForRoles([RoleEnum.LOGIST])).toBe('external');
    expect(trackingAudienceForRoles(undefined)).toBe('external');
  });

  it("kuryer/menejer — audit.changes dan operator/market telefoni o'zgarishi olib tashlanadi", () => {
    const response = {
      data: [
        {
          id: 'audit:1',
          actor: { id: '2', name: 'A', role: 'registrator' },
          audit: {
            changes: [
              {
                field: 'operator_phone',
                old: '+998901112233',
                new: '+998909998877',
              },
              { field: 'address', old: 'eski', new: 'yangi' },
            ],
          },
        },
      ],
    };
    const projected = projectOrderTrackingForRoles(
      [RoleEnum.COURIER],
      response,
    ) as { data: Array<{ audit: { changes: Array<{ field: string }> } }> };
    expect(projected.data[0].audit.changes.map((c) => c.field)).toEqual([
      'address',
    ]);
    // Admin — o'zgarishsiz.
    expect(projectOrderTrackingForRoles([RoleEnum.ADMIN], response)).toBe(
      response,
    );
  });
});
