import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import {
  NOTIFICATION_TYPES,
  findNotificationType,
  isKnownNotificationType,
} from '@app/common';

/**
 * 2026-12-19 audit (BE-3, BE-13): katalog va haqiqiy yuboruvchilar o'rtasidagi
 * tafovut. Ilgari ai-service `ai.wallet.*` turlarini yuborardi, katalogda yo'q
 * edi — dispatch 400 qaytarardi va xabar hech kimga yetmasdi (notifier faqat
 * logga yozardi). Bu test `notification.dispatch` chaqiradigan har bir fayldagi
 * `type: '<domen>.<hodisa>'` literalini katalog bilan solishtiradi.
 *
 * Cheklov: faqat literal satrlar ko'rinadi (o'zgaruvchidan olingan tur — masalan
 * order-service xaritasi — o'z spec'ida tekshiriladi).
 */
const ROOT = join(__dirname, '..', '..', '..', '..');

function walk(dir: string, out: string[]): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist' || name === 'test') continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) walk(path, out);
    else if (name.endsWith('.ts') && !name.endsWith('.spec.ts')) out.push(path);
  }
  return out;
}

const DOMAINS = [
  ...new Set(NOTIFICATION_TYPES.map((entry) => entry.key.split('.')[0])),
];
const TYPE_LITERAL = new RegExp(
  `\\btype:\\s*'((?:${DOMAINS.join('|')})\\.[a-z0-9_]+)'`,
  'g',
);

function producedTypes(): Map<string, string[]> {
  const found = new Map<string, string[]>();
  const files = [
    ...walk(join(ROOT, 'apps'), []),
    ...walk(join(ROOT, 'libs'), []),
  ];
  for (const file of files) {
    const source = readFileSync(file, 'utf8');
    if (!source.includes('notification.dispatch')) continue;
    for (const match of source.matchAll(TYPE_LITERAL)) {
      const list = found.get(match[1]) ?? [];
      list.push(relative(ROOT, file));
      found.set(match[1], list);
    }
  }
  return found;
}

describe('Bildirishnoma turlari: yuboruvchilar ↔ katalog (2026-12-19 audit)', () => {
  const produced = producedTypes();

  it('skaner haqiqatan turlarni topadi (bo‘sh natija — regex buzilgan)', () => {
    expect(produced.size).toBeGreaterThan(5);
    expect(produced.has('ai.wallet_topup')).toBe(true);
  });

  it('kodda yuboriladigan har bir tur katalogda bor', () => {
    const missing = [...produced.entries()]
      .filter(([key]) => !isKnownNotificationType(key))
      .map(([key, files]) => `${key} (${files.join(', ')})`);
    expect(missing).toEqual([]);
  });

  it('`planned` turni hech kim yubormaydi — yuborilsa bayroqni olib tashlang', () => {
    const stale = [...produced.keys()].filter(
      (key) => findNotificationType(key)?.planned,
    );
    expect(stale).toEqual([]);
  });

  it('AI hamyon turlari katalogda va `finance` kategoriyasida', () => {
    for (const key of [
      'ai.wallet_topup',
      'ai.wallet_low_balance',
      'ai.wallet_empty',
      'ai.wallet_mode',
      'ai.wallet_legacy_cutoff',
      'ai.wallet_digest',
    ]) {
      expect(findNotificationType(key)?.category).toBe('finance');
      expect(findNotificationType(key)?.planned).toBeUndefined();
    }
  });
});

/**
 * (ega 2026-12-20) Ustuvorlik va kanallar — FAQAT katalogda. Dispatch'dagi
 * qiymat katalogdan ustun: yuboruvchi `priority: HIGH` yoki
 * `channels: ['in_app', …]` ni qattiq yozsa, katalog o'zgarganda u eskisida
 * qolib ketadi (push shu sabab hech bir turda yo'q edi).
 *
 * Kanal/ustuvorlikni ATAYLAB o'zi tanlaydiganlar — pastdagi ro'yxatda, sababi
 * bilan. Ro'yxatdagi fayl tuzatilsa test yiqiladi — yozuvni olib tashlang.
 */
describe('Yuboruvchilarda qattiq yozilgan priority / kanal yo‘q (ega 2026-12-20)', () => {
  /** Qabul qiluvchi tomon (dispatch dvigateli, kampaniya, sozlama) — yuboruvchi emas. */
  const ENGINE =
    /^apps\/(?:api-gateway|notification-service\/src\/(?:audience|campaign|channels|entities|history|preferences|push|templates|testing|dto|notification-inbox\.service\.ts))/;
  const EXCEPTIONS: Record<string, string> = {
    'apps/ai-service/src/advisor/advisor-notify.ts':
      'kanallar — superadmin sozlamasi (docs §9.2)',
    'apps/finance-service/src/notification/finance-notification.service.ts':
      'finance.shift_late kanallari — «Kun tartibi» sozlamasi',
    'apps/finance-service/src/shift-report/shift-report.service.ts':
      'smena hisoboti kanallari — hisobot sozlamasi',
    'apps/order-service/src/courier-hold/courier-hold.ts':
      'market — kuzatuvchi: shu turning o‘zi kuryerga HIGH, marketga NORMAL',
  };
  const HARD_PRIORITY =
    /\bpriority:\s*(?:NotificationPriority\.[A-Z]+|['"](?:low|normal|high|critical)['"])/;
  const HARD_CHANNELS =
    /\bchannels(?:\s*[:=]|\.push\()[^;]{0,80}?(?:NotificationChannel\.(?:IN_APP|REALTIME|SMS)|['"](?:in_app|realtime|push|sms)['"])/;

  const offenders = walk(join(ROOT, 'apps'), [])
    .map((file) => ({
      path: relative(ROOT, file).split('\\').join('/'),
      source: readFileSync(file, 'utf8'),
    }))
    .filter(({ path }) => !ENGINE.test(path) && !path.endsWith('-spec.ts'))
    .filter(
      ({ source }) => HARD_PRIORITY.test(source) || HARD_CHANNELS.test(source),
    )
    .map(({ path }) => path)
    .sort();

  it('namuna: qoida qattiq yozilgan qiymatni taniydi', () => {
    expect(HARD_PRIORITY.test('priority: NotificationPriority.HIGH,')).toBe(
      true,
    );
    expect(HARD_CHANNELS.test("channels: ['in_app', 'telegram'],")).toBe(true);
    expect(HARD_PRIORITY.test('priority: entry.priority,')).toBe(false);
    expect(HARD_CHANNELS.test('channels: [...entry.default_channels],')).toBe(
      false,
    );
  });

  it('faqat ochiq istisnolar ro‘yxatidagi fayllar', () => {
    expect(offenders).toEqual(Object.keys(EXCEPTIONS).sort());
  });
});
