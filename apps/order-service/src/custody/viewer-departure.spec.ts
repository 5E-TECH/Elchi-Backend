import { OrderServiceService } from '../order-service.service';
import {
  findViewerDeparture,
  viewerDepartureMessage,
  type CustodyStep,
} from './viewer-departure';

const mockRmqSend = jest.fn();

jest.mock('@app/common', () => {
  const actual = jest.requireActual('@app/common');
  return {
    ...actual,
    rmqSend: (...args: unknown[]) => mockRmqSend(...args),
  };
});

/**
 * «Bu buyurtma endi sizda emas» (ega 2026-12-22, staging EL-101452): kuryer
 * Bosh ofisga o'tgan buyurtmani ochsa «ruxsat yo'q» o'rniga — qachon, kimga.
 */
let minute = 0;
const step = (partial: Partial<CustodyStep>): CustodyStep => ({
  from_holder_type: null,
  to_holder_type: 'HQ',
  from_branch_id: null,
  to_branch_id: null,
  from_courier_id: null,
  to_courier_id: null,
  changed_by: '1',
  changed_by_role: 'manager',
  created_at: new Date(Date.UTC(2026, 11, 22, 9, minute++)),
  ...partial,
});

beforeEach(() => {
  minute = 0;
});

describe('findViewerDeparture', () => {
  it('⭐ kuryer: o‘zidan Bosh ofisga ketgan — o‘sha qadam', () => {
    const toCourier = step({
      from_holder_type: 'BRANCH',
      from_branch_id: '6',
      to_holder_type: 'COURIER',
      to_branch_id: '6',
      to_courier_id: '721',
    });
    const toHq = step({
      from_holder_type: 'COURIER',
      from_branch_id: '6',
      from_courier_id: '721',
      to_holder_type: 'HQ',
      changed_by: '9',
      changed_by_role: 'registrator',
    });

    expect(findViewerDeparture([toHq, toCourier], { courier_id: '721' })).toBe(
      toHq,
    );
  });

  it('hech qachon ushlamagan — null (begona buyurtma haqida hech narsa yo‘q)', () => {
    const events = [
      step({
        from_holder_type: 'COURIER',
        from_courier_id: '500',
        to_holder_type: 'HQ',
      }),
    ];
    expect(findViewerDeparture(events, { courier_id: '721' })).toBeNull();
    expect(findViewerDeparture(events, { branch_id: '4' })).toBeNull();
    expect(findViewerDeparture([], { courier_id: '721' })).toBeNull();
    expect(findViewerDeparture(events, {})).toBeNull();
  });

  it('qaytib kelib yana ketgan — eng oxirgi ketish; hozir o‘zida bo‘lsa — null', () => {
    const away = step({
      from_holder_type: 'COURIER',
      from_courier_id: '721',
      to_holder_type: 'BRANCH',
      to_branch_id: '6',
    });
    const back = step({
      from_holder_type: 'BRANCH',
      from_branch_id: '6',
      to_holder_type: 'COURIER',
      to_branch_id: '6',
      to_courier_id: '721',
    });
    const awayAgain = step({
      from_holder_type: 'COURIER',
      from_courier_id: '721',
      to_holder_type: 'HQ',
    });

    expect(
      findViewerDeparture([away, back, awayAgain], { courier_id: '721' }),
    ).toBe(awayAgain);
    expect(findViewerDeparture([away, back], { courier_id: '721' })).toBeNull();
  });

  it('⭐ filial: o‘z kuryeri qo‘lida — hali filialniki; kuryerdan Bosh ofisga — ketish', () => {
    const toCourier = step({
      from_holder_type: 'BRANCH',
      from_branch_id: '6',
      to_holder_type: 'COURIER',
      to_branch_id: '6',
      to_courier_id: '721',
    });
    const toHq = step({
      from_holder_type: 'COURIER',
      from_branch_id: '6',
      from_courier_id: '721',
      to_holder_type: 'HQ',
    });

    expect(findViewerDeparture([toCourier, toHq], { branch_id: '6' })).toBe(
      toHq,
    );
    expect(findViewerDeparture([toCourier], { branch_id: '6' })).toBeNull();
  });

  it('filial: boshqa filialga va marketga', () => {
    const toOther = step({
      from_holder_type: 'BRANCH',
      from_branch_id: '6',
      to_holder_type: 'BRANCH',
      to_branch_id: '4',
    });
    const toMarket = step({
      from_holder_type: 'BRANCH',
      from_branch_id: '6',
      to_holder_type: 'MARKET',
    });
    expect(findViewerDeparture([toOther], { branch_id: '6' })).toBe(toOther);
    expect(findViewerDeparture([toMarket], { branch_id: '6' })).toBe(toMarket);
  });

  it('Bosh ofis xodimi: HQ qo‘lidan marketga — ketish; boshqa filial xodimi uchun HQ qadami uniki emas', () => {
    const toMarket = step({
      from_holder_type: 'HQ',
      to_holder_type: 'MARKET',
    });
    expect(
      findViewerDeparture([toMarket], { branch_id: '1', is_hq: true }),
    ).toBe(toMarket);
    expect(findViewerDeparture([toMarket], { branch_id: '6' })).toBeNull();
  });
});

describe('viewerDepartureMessage', () => {
  const at = new Date(Date.UTC(2026, 11, 22, 9, 5));

  it('Bosh ofis / filial / kuryer / market — Toshkent vaqti bilan', () => {
    const base = {
      to_branch_name: null,
      to_courier_name: null,
      current_holder_type: null,
      at,
    };
    expect(viewerDepartureMessage({ ...base, to_type: 'HQ' })).toBe(
      'Bu buyurtma endi sizda emas: 22.12.2026 14:05 da Bosh ofisga topshirilgan.',
    );
    expect(
      viewerDepartureMessage({
        ...base,
        to_type: 'BRANCH',
        to_branch_name: 'Navoiy',
      }),
    ).toContain('«Navoiy» filialiga topshirilgan');
    expect(
      viewerDepartureMessage({
        ...base,
        to_type: 'COURIER',
        to_courier_name: 'Ali',
      }),
    ).toContain('kuryer Aliga topshirilgan');
    expect(
      viewerDepartureMessage({
        ...base,
        to_type: 'HQ',
        current_holder_type: 'MARKET',
      }),
    ).toContain('Bosh ofisga topshirilgan. Hozir marketga qaytarilgan.');
  });
});

describe('OrderServiceService.getViewerDeparture', () => {
  const makeService = (events: CustodyStep[], holder: string | null) => {
    const service = Object.create(
      OrderServiceService.prototype,
    ) as OrderServiceService;
    Object.assign(service as object, {
      orderRepo: {
        findOne: jest.fn(() =>
          Promise.resolve(
            holder === null ? null : { id: '1452', holder_type: holder },
          ),
        ),
      },
      orderCustodyEventRepo: { find: jest.fn(() => Promise.resolve(events)) },
      identityClient: {},
      branchClient: {},
    });
    return service;
  };

  beforeEach(() => {
    mockRmqSend.mockReset();
    mockRmqSend.mockImplementation(
      (_client: unknown, pattern: { cmd: string }, payload: any) =>
        Promise.resolve(
          pattern.cmd === 'identity.user.find_by_ids'
            ? {
                data: (payload.ids as string[]).map((id) => ({
                  id,
                  name: id === '9' ? 'HQ Registrator' : `user-${id}`,
                })),
              }
            : { data: { id: payload.id, name: 'Navoiy' } },
        ),
    );
  });

  it('⭐ kuryerga: Bosh ofisga, kim qabul qildi, hozir kimda', async () => {
    const service = makeService(
      [
        step({
          from_holder_type: 'COURIER',
          from_branch_id: '6',
          from_courier_id: '721',
          to_holder_type: 'HQ',
          changed_by: '9',
          changed_by_role: 'registrator',
        }),
      ],
      'HQ',
    );

    await expect(
      service.getViewerDeparture('1452', { courier_id: '721' }),
    ).resolves.toEqual({
      reason: 'order_left_viewer',
      order_id: '1452',
      to_type: 'HQ',
      to_branch_id: null,
      to_branch_name: null,
      to_courier_id: null,
      to_courier_name: null,
      at: '2026-12-22T09:00:00.000Z',
      by_id: '9',
      by_name: 'HQ Registrator',
      current_holder_type: 'HQ',
      message:
        'Bu buyurtma endi sizda emas: 22.12.2026 14:00 da Bosh ofisga topshirilgan.',
    });
  });

  it('boshqa filialga — filial nomi bilan', async () => {
    const service = makeService(
      [
        step({
          from_holder_type: 'BRANCH',
          from_branch_id: '6',
          to_holder_type: 'BRANCH',
          to_branch_id: '4',
        }),
      ],
      'BRANCH',
    );
    const result = await service.getViewerDeparture('1452', { branch_id: '6' });
    expect(result).toMatchObject({
      to_type: 'BRANCH',
      to_branch_id: '4',
      to_branch_name: 'Navoiy',
    });
  });

  it('ushlamagan / buyurtma yo‘q / noto‘g‘ri id — null, zanjir o‘qilmaydi', async () => {
    const never = makeService(
      [step({ from_holder_type: 'COURIER', from_courier_id: '5' })],
      'HQ',
    );
    await expect(
      never.getViewerDeparture('1452', { courier_id: '721' }),
    ).resolves.toBeNull();
    await expect(
      makeService([], null).getViewerDeparture('1452', { courier_id: '721' }),
    ).resolves.toBeNull();
    await expect(
      never.getViewerDeparture('1;drop', { courier_id: '721' }),
    ).resolves.toBeNull();
    expect(mockRmqSend).not.toHaveBeenCalled();
  });
});
