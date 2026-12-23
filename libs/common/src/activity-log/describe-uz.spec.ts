import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Cashbox_type, Order_status, PaymentMethod, Roles } from '../../enums';
import { UZ_PHONE_RE } from '../pii/mask-phones';
import {
  ActivityDescribeUz,
  moneyUz,
  orderStatusUz,
  roleUz,
} from './describe-uz';

/**
 * 2WRzdWpZ — jurnal gaplari (description) va o'zbekcha yordamchilar.
 */
describe('o`zbekcha yordamchilar (2WRzdWpZ)', () => {
  it('orderStatusUz — har bir Order_status uchun yorliq bor, kod qaytmaydi', () => {
    for (const code of Object.values(Order_status)) {
      expect(orderStatusUz(code)).not.toBe(code);
    }
    expect(orderStatusUz(Order_status.CANCELLED)).toBe('Bekor qilindi');
    expect(orderStatusUz('mystery')).toBe('mystery');
    expect(orderStatusUz(null)).toBe('-');
  });

  it('roleUz — har bir Roles uchun yorliq bor', () => {
    for (const code of Object.values(Roles)) {
      expect(roleUz(code)).not.toBe(code);
    }
    expect(roleUz(Roles.CUSTOMER)).toBe('Mijoz');
  });

  it('TC4 moneyUz — ming ajratgichi bilan, so`m', () => {
    expect(moneyUz(150000)).toBe("150 000 so'm");
    expect(moneyUz(1500000)).toBe("1 500 000 so'm");
    expect(moneyUz('250000.00')).toBe("250 000 so'm"); // Postgres numeric
    expect(moneyUz(999)).toBe("999 so'm");
    expect(moneyUz(-5000)).toBe("-5 000 so'm");
    expect(moneyUz(1500.5)).toBe("1 500,50 so'm");
    expect(moneyUz(0)).toBe("0 so'm");
    expect(moneyUz(undefined)).toBe('-');
    expect(moneyUz('abc')).toBe('-');
  });
});

describe('ActivityDescribeUz — gaplar (2WRzdWpZ)', () => {
  it('TC3 bekor qilish: o`zbekcha gap + buyurtma raqami', () => {
    expect(ActivityDescribeUz.orderCancelled('100439')).toBe(
      'Buyurtma #100439 bekor qilindi',
    );
  });

  it('status o`zgarishi o`zbekcha yorliqlar bilan', () => {
    expect(
      ActivityDescribeUz.orderStatusChanged(
        12,
        Order_status.NEW,
        Order_status.RECEIVED,
      ),
    ).toBe('Buyurtma #12 holati: Yangi → Qabul qilindi');
    // Bekor qilishga o'tish ham "bekor" so'zini o'z ichiga oladi (TC7 qidiruvi).
    expect(
      ActivityDescribeUz.orderStatusChanged(
        12,
        Order_status.WAITING,
        Order_status.CANCELLED,
      ).toLowerCase(),
    ).toContain('bekor');
  });

  it('yaratish va sotish — summa bilan', () => {
    expect(ActivityDescribeUz.orderCreated('7', 150000)).toBe(
      "Buyurtma #7 yaratildi — 150 000 so'm",
    );
    expect(ActivityDescribeUz.orderCreated('7', 0)).toBe(
      'Buyurtma #7 yaratildi',
    );
    expect(ActivityDescribeUz.orderSold('7', 250000)).toBe(
      "Buyurtma #7 sotildi — 250 000 so'm",
    );
  });

  it('TC4 kassa chiqimi: summa ming ajratgichi bilan', () => {
    expect(
      ActivityDescribeUz.cashboxExpense(
        1250000,
        Cashbox_type.MAIN,
        PaymentMethod.CASH,
      ),
    ).toBe("Kassadan chiqim: 1 250 000 so'm (Asosiy kassa, naqd)");
    expect(ActivityDescribeUz.cashboxIncome(50000, Cashbox_type.BRANCH)).toBe(
      "Kassaga kirim: 50 000 so'm (Filial kassasi)",
    );
  });

  it('Elchi Pochta №1: kassa chiqimi xarajat kategoriyasi bilan; bo`sh nom — qo`shimchasiz', () => {
    expect(
      ActivityDescribeUz.cashboxExpense(
        150000,
        Cashbox_type.BRANCH,
        PaymentMethod.CASH,
        "Yoqilg'i",
      ),
    ).toBe("Kassadan chiqim: 150 000 so'm (Filial kassasi, naqd) — Yoqilg'i");
    for (const empty of [null, undefined, '  ']) {
      expect(
        ActivityDescribeUz.cashboxExpense(
          150000,
          Cashbox_type.MAIN,
          PaymentMethod.CASH,
          empty,
        ),
      ).toBe("Kassadan chiqim: 150 000 so'm (Asosiy kassa, naqd)");
    }
  });

  it('TC5 login: "<Ism> tizimga kirdi"', () => {
    expect(
      ActivityDescribeUz.login({ name: 'Ali Valiyev', role: Roles.ADMIN }),
    ).toBe('Ali Valiyev tizimga kirdi');
    expect(
      ActivityDescribeUz.login({
        name: 'Ali Valiyev',
        role: Roles.MARKET,
        method: 'otp',
      }),
    ).toBe('Ali Valiyev tizimga kirdi (SMS kod)');
  });

  it('TC6 login: MIJOZ ismi gapga tushmaydi — rol yoziladi', () => {
    const text = ActivityDescribeUz.login({
      name: 'Dilnoza Karimova',
      role: Roles.CUSTOMER,
      method: 'otp',
    });
    expect(text).toBe('Mijoz tizimga kirdi (SMS kod)');
    expect(text).not.toContain('Dilnoza');
  });

  it('auth_failure: sabab o`zbekcha, telefon yo`q', () => {
    expect(ActivityDescribeUz.authFailure('bad_password')).toBe(
      "Kirish urinishi muvaffaqiyatsiz: noto'g'ri parol",
    );
  });

  it('(Elchi Pochta #3) egasi boshqa sessiyalarini yopdi — faqat son, qurilma/IP yo`q', () => {
    expect(ActivityDescribeUz.sessionsRevokedByOwner('session', 1)).toBe(
      'Boshqa qurilmadagi sessiya yopildi',
    );
    expect(ActivityDescribeUz.sessionsRevokedByOwner('others', 3)).toBe(
      'Boshqa sessiyalardan chiqildi: 3 ta',
    );
    expect(ActivityDescribeUz.sessionsRevokedByOwner('others', 0)).toBe(
      'Boshqa sessiyalardan chiqildi: 0 ta',
    );
  });

  it('(Elchi Pochta #3) parol almashtirildi — sessiyalar yopildi (faqat son)', () => {
    expect(
      ActivityDescribeUz.sessionsRevokedByPasswordChange('current', 2),
    ).toBe('Parol almashtirildi — boshqa sessiyalar yopildi: 2 ta');
    expect(ActivityDescribeUz.sessionsRevokedByPasswordChange('none', 3)).toBe(
      'Parol almashtirildi — barcha sessiyalar yopildi: 3 ta',
    );
    expect(
      ActivityDescribeUz.sessionsRevokedByPasswordChange('none', -1.5),
    ).toBe('Parol almashtirildi — barcha sessiyalar yopildi: 0 ta');
  });

  it('(DAqXPeSy) yetkazish tarifi versiyasi va sozlamalari — kod va summa', () => {
    expect(
      ActivityDescribeUz.deliveryTariffVersionCreated(
        'center',
        40000,
        '4000.00',
      ),
    ).toBe(
      "Yetkazish tarifi «center» — yangi versiya: 40 000 so'm + 4 000 so'm/kg",
    );
    expect(
      ActivityDescribeUz.deliveryTariffVersionCancelled(
        'center',
        '45000.00',
        4500,
      ),
    ).toBe(
      "Yetkazish tarifi «center» — rejalashtirilgan versiya bekor qilindi: 45 000 so'm + 4 500 so'm/kg",
    );
    expect(ActivityDescribeUz.deliveryPricingSettingsUpdated(2)).toBe(
      "Yetkazish narxi sozlamalari o'zgartirildi: 2 ta maydon",
    );
    expect(ActivityDescribeUz.deliveryPricingSettingsUpdated(-3)).toBe(
      "Yetkazish narxi sozlamalari o'zgartirildi: 0 ta maydon",
    );
  });

  it('(XtcEyQjb) market operatori ombor ruxsati — faqat ID va holat', () => {
    expect(
      ActivityDescribeUz.marketOperatorWarehouseAccessChanged('50', true),
    ).toBe("Operator #50 ga ombor qoldig'ini ko'rish ruxsati berildi");
    expect(
      ActivityDescribeUz.marketOperatorWarehouseAccessChanged('50', false),
    ).toBe("Operator #50 dan ombor qoldig'ini ko'rish ruxsati olindi");
  });

  it('(mFkrqvMi) market operatori holati — faqat ID va holat', () => {
    expect(ActivityDescribeUz.marketOperatorStatusChanged('50', false)).toBe(
      'Operator #50 nofaol qilindi',
    );
    expect(ActivityDescribeUz.marketOperatorStatusChanged('50', true)).toBe(
      'Operator #50 qayta faollashtirildi',
    );
  });

  it('filiallararo jo`natma', () => {
    expect(
      ActivityDescribeUz.branchTransferCreated({
        batchId: '12',
        fromBranchId: '3',
        toBranchId: '5',
        orderCount: 4,
      }),
    ).toBe("Jo'natma #12 yaratildi: Filial #3 → Filial #5, 4 ta buyurtma");
  });

  /**
   * TC6 QULF: quruvchilarning HECH BIRI telefon/ism/manzil qabul qilmaydi —
   * har biriga eng "yomon" kirish (ID o'rnida telefon emas, balki odatiy ID)
   * beriladi va natijada telefon nomzodi ham, manzil ham yo'qligi tekshiriladi.
   * Yangi quruvchi qo'shilsa, u shu ro'yxatga tushadi (Object.keys).
   */
  it('TC6 hech bir gapda telefon nomzodi yoki manzil yo`q', () => {
    const outputs: Record<string, string> = {
      orderCreated: ActivityDescribeUz.orderCreated('100439', 150000),
      orderStatusChanged: ActivityDescribeUz.orderStatusChanged(
        '100439',
        Order_status.ON_THE_ROAD,
        Order_status.WAITING_CUSTOMER,
      ),
      orderCancelled: ActivityDescribeUz.orderCancelled('100439'),
      orderSold: ActivityDescribeUz.orderSold('100439', 150000),
      orderPartlySold: ActivityDescribeUz.orderPartlySold('100439', 90000),
      orderRolledBack: ActivityDescribeUz.orderRolledBack(
        '100439',
        'sold',
        'waiting',
        820000,
      ),
      orderUpdated: ActivityDescribeUz.orderUpdated('100439'),
      cashboxIncome: ActivityDescribeUz.cashboxIncome(150000, 'main', 'cash'),
      cashboxExpense: ActivityDescribeUz.cashboxExpense(150000, 'main', 'cash'),
      courierPayment: ActivityDescribeUz.courierPayment('301', 150000, 'cash'),
      branchToMainPayment: ActivityDescribeUz.branchToMainPayment(
        '77',
        150000,
        'cash',
      ),
      branchToMarketPayment: ActivityDescribeUz.branchToMarketPayment(
        '77',
        '501',
        150000,
      ),
      marketPayment: ActivityDescribeUz.marketPayment('501', 150000, 'click'),
      operatorPayment: ActivityDescribeUz.operatorPayment('42', 150000),
      operatorPaymentRecorded: ActivityDescribeUz.operatorPaymentRecorded(
        '42',
        150000,
      ),
      operatorPaymentCancelled: ActivityDescribeUz.operatorPaymentCancelled(
        '42',
        150000,
      ),
      branchTransferCreated: ActivityDescribeUz.branchTransferCreated({
        batchId: '12',
        fromBranchId: '3',
        toBranchId: '5',
        orderCount: 4,
      }),
      branchReturnCreated: ActivityDescribeUz.branchReturnCreated({
        batchId: '12',
        fromBranchId: '3',
        orderCount: 4,
      }),
      courierTransferred: ActivityDescribeUz.courierTransferred(
        '301',
        '3',
        '5',
      ),
      login: ActivityDescribeUz.login({ name: 'Ali', role: Roles.ADMIN }),
      authFailure: ActivityDescribeUz.authFailure('user_not_found'),
      sessionsRevokedByOwner: ActivityDescribeUz.sessionsRevokedByOwner(
        'others',
        3,
      ),
      sessionsRevokedByPasswordChange:
        ActivityDescribeUz.sessionsRevokedByPasswordChange('current', 3),
      deliveryTariffVersionCreated:
        ActivityDescribeUz.deliveryTariffVersionCreated('address', 60000, 5000),
      deliveryTariffVersionCancelled:
        ActivityDescribeUz.deliveryTariffVersionCancelled(
          'address',
          60000,
          5000,
        ),
      deliveryPricingSettingsUpdated:
        ActivityDescribeUz.deliveryPricingSettingsUpdated(2),
      marketOperatorWarehouseAccessChanged:
        ActivityDescribeUz.marketOperatorWarehouseAccessChanged('50', true),
      marketOperatorStatusChanged:
        ActivityDescribeUz.marketOperatorStatusChanged('50', false),
      tezkorApprovalChanged: ActivityDescribeUz.tezkorApprovalChanged(
        '12',
        'settings_change',
        'approved',
      ),
      tezkorSettingsActivated: ActivityDescribeUz.tezkorSettingsActivated(
        'pilot',
        2,
        '12',
      ),
      tezkorTariffDecided: ActivityDescribeUz.tezkorTariffDecided(
        3,
        'approved',
        '12',
      ),
      tezkorServiceAreaChanged: ActivityDescribeUz.tezkorServiceAreaChanged(
        'Toshkent',
        2,
      ),
      tezkorFallbackDistancesChanged:
        ActivityDescribeUz.tezkorFallbackDistancesChanged(12),
    };
    // Har bir quruvchi qamralgan — yangisi qo'shilsa test uni ham talab qiladi.
    expect(Object.keys(outputs).sort()).toEqual(
      Object.keys(ActivityDescribeUz).sort(),
    );
    for (const [name, text] of Object.entries(outputs)) {
      expect({ name, phone: UZ_PHONE_RE.test(text) }).toEqual({
        name,
        phone: false,
      });
      expect(text).not.toMatch(/ko'cha|ko‘cha|mahalla|uy\s*\d|kv\.|manzil/i);
      // Qisqa va barqaror shakl.
      expect(text.length).toBeLessThan(120);
    }
  });

  it('TC6 quruvchilar PII parametrini qabul QILMAYDI (imzo darajasida)', () => {
    // Funksiya parametrlari — faqat ID, summa, status, rol, usul. `phone`,
    // `address`, `customer`, `comment` kabi nomlar umuman yo'q.
    const src = readFileSync(join(__dirname, 'describe-uz.ts'), 'utf8');
    const builderBlock = src.slice(
      src.indexOf('export const ActivityDescribeUz'),
    );
    expect(builderBlock).not.toMatch(
      /\b(phone\w*|address\w*|customer\w*|comment\w*|note\w*)\??\s*:/i,
    );
  });
});

/**
 * TC9: yorliq jadvallari va `orderStatusUz`/`moneyUz`/`roleUz` FAQAT
 * libs/common da. Servislarda qayta e'lon qilinsa — test yiqiladi.
 */
describe('TC9 yordamchilar bitta joyda (servislarda takrorlanmagan)', () => {
  const appsDir = join(__dirname, '..', '..', '..', '..', 'apps');

  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) {
        return name === 'node_modules' ? [] : walk(full);
      }
      return full.endsWith('.ts') && !full.endsWith('.spec.ts') ? [full] : [];
    });

  it('apps/ da orderStatusUz/moneyUz/roleUz ning o`z ta`rifi yo`q', () => {
    const files = walk(appsDir);
    expect(files.length).toBeGreaterThan(100); // test soxta emas
    const offenders = files.filter((file) =>
      /(?:function|const)\s+(?:orderStatusUz|moneyUz|roleUz|ORDER_STATUS_UZ|ROLE_UZ)\b/.test(
        readFileSync(file, 'utf8'),
      ),
    );
    expect(offenders).toEqual([]);
  });
});

describe('ActivityDescribeUz — qaytarish va qisman sotuv (ega 2026-12-07, #7175)', () => {
  it('qaytarish: holat va bekor qilingan sotuv summasi', () => {
    expect(
      ActivityDescribeUz.orderRolledBack('7175', 'sold', 'waiting', 820000),
    ).toBe(
      "Buyurtma #7175 qaytarildi: Sotildi → Kutilmoqda (820 000 so'mlik sotuv bekor qilindi)",
    );
    expect(ActivityDescribeUz.orderRolledBack('7175', 'sold', 'waiting')).toBe(
      'Buyurtma #7175 qaytarildi: Sotildi → Kutilmoqda',
    );
  });

  it('qisman sotuv: eski narx berilsa «eski → yangi»', () => {
    expect(ActivityDescribeUz.orderPartlySold('7175', 420000, 820000)).toBe(
      "Buyurtma #7175 qisman sotildi — 820 000 so'm → 420 000 so'm",
    );
    expect(ActivityDescribeUz.orderPartlySold('7175', 420000, 420000)).toBe(
      "Buyurtma #7175 qisman sotildi — 420 000 so'm",
    );
  });
});

describe('ActivityDescribeUz — Elchi Tezkor (BE-01)', () => {
  it('tasdiq so‘rovi: tur va holat o‘zbekcha, sabab matni kirmaydi', () => {
    expect(
      ActivityDescribeUz.tezkorApprovalChanged(
        '12',
        'settings_change',
        'approved',
      ),
    ).toBe("Tasdiq so'rovi #12 (Sozlama o‘zgarishi) — tasdiqlandi");
    expect(
      ActivityDescribeUz.tezkorApprovalChanged('13', 'mystery', 'pending'),
    ).toBe("Tasdiq so'rovi #13 (mystery) — yaratildi");
  });

  it('sozlama versiyasi kuchga kirdi', () => {
    expect(ActivityDescribeUz.tezkorSettingsActivated('pilot', 2, '12')).toBe(
      'Tezkor sozlamasi «pilot» — 2-versiya kuchga kirdi (tasdiq #12)',
    );
  });
});
