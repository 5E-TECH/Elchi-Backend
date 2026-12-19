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
