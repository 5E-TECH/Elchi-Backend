#!/usr/bin/env node
/**
 * tests/jest/shard-timings.json ni CI'dagi haqiqiy spec vaqtlaridan yangilaydi
 * (tests/jest/balanced-shard-sequencer.js shu fayl bo'yicha shard'larni
 * vaqt bo'yicha teng bo'ladi).
 *
 * CI'dagi har `unit-tests` shard'i Jest `--json` natijasini `jest-timings-<N>`
 * artefakti sifatida yuklaydi (14 kun saqlanadi). Yangilash:
 *
 *   gh run download <run-id> -R 5E-TECH/Elchi-Backend -p 'jest-timings-*' -D /tmp/jest-timings
 *   node scripts/ci/update-shard-timings.mjs /tmp/jest-timings
 *
 * Argumentlar: Jest `--json` fayllari yoki ularni o'z ichiga olgan papkalar.
 * `--check` — faylni yozmaydi, faqat bashorat qilingan shard yuklamasini chiqaradi.
 *
 * Qoida: >= 1 s spec'lar alohida yoziladi, qolganlari (yuzlab tez spec)
 * bitta o'rtacha `defaultSeconds` bilan — fayl kichik va diff'lar tinch.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = join(ROOT, 'tests', 'jest', 'shard-timings.json');
const MIN_LISTED_SECONDS = 1;

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const inputs = args.filter((a) => a !== '--check');
if (inputs.length === 0) {
  console.error(
    'Foydalanish: node scripts/ci/update-shard-timings.mjs [--check] <jest-json fayl|papka>...',
  );
  process.exit(2);
}

function collectJsonFiles(p, acc = []) {
  if (statSync(p).isDirectory()) {
    for (const name of readdirSync(p)) collectJsonFiles(join(p, name), acc);
  } else if (p.endsWith('.json')) {
    acc.push(p);
  }
  return acc;
}

// Absolyut runner yo'li (/home/runner/work/…/apps/x.spec.ts) → apps/x.spec.ts
const toRepoPath = (name) => {
  const m = /(?:^|\/)((?:apps|libs)\/.+)$/.exec(name.split('\\').join('/'));
  return m ? m[1] : null;
};

const seconds = new Map();
for (const file of inputs.flatMap((p) => collectJsonFiles(resolve(p)))) {
  const report = JSON.parse(readFileSync(file, 'utf8'));
  for (const r of report.testResults ?? []) {
    const rel = toRepoPath(r.name ?? '');
    const start = Number(r.startTime ?? r.perfStats?.start);
    const end = Number(r.endTime ?? r.perfStats?.end);
    if (!rel || !Number.isFinite(start) || !Number.isFinite(end) || end < start)
      continue;
    seconds.set(rel, Math.max(seconds.get(rel) ?? 0, (end - start) / 1000));
  }
}
if (seconds.size === 0) {
  console.error('Spec vaqtlari topilmadi — Jest `--json` natijasini bering.');
  process.exit(1);
}

const round1 = (n) => Math.round(n * 10) / 10;
const listed = {};
let restSum = 0;
let restCount = 0;
for (const [rel, s] of [...seconds].sort(([a], [b]) => (a < b ? -1 : 1))) {
  if (s >= MIN_LISTED_SECONDS) listed[rel] = round1(s);
  else {
    restSum += s;
    restCount += 1;
  }
}
const defaultSeconds = restCount
  ? Math.round((restSum / restCount) * 100) / 100
  : 0.5;

// Bashorat: sequencer bilan bir xil LPT.
function predict(shardCount) {
  const items = [...seconds.keys()]
    .map((rel) => ({ rel, s: listed[rel] ?? defaultSeconds }))
    .sort((a, b) => b.s - a.s || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  const loads = new Array(shardCount).fill(0);
  for (const it of items) loads[loads.indexOf(Math.min(...loads))] += it.s;
  return loads.map((l) => Math.round(l));
}

const total = [...seconds.values()].reduce((a, b) => a + b, 0);
console.log(
  `spec: ${seconds.size}, jami ${Math.round(total)} s; alohida yozilgan: ${Object.keys(listed).length}, qolganlari o'rtacha ${defaultSeconds} s`,
);
for (const n of [2, 3, 4, 5])
  console.log(`  ${n} shard → ${predict(n).join(' / ')} s`);

if (!checkOnly) {
  const out = {
    _readme:
      "tests/jest/balanced-shard-sequencer.js uchun spec vaqtlari (soniya, CI runner). Qo'lda tahrirlamang — scripts/ci/update-shard-timings.mjs bilan yangilang.",
    defaultSeconds,
    files: listed,
  };
  writeFileSync(OUT, `${JSON.stringify(out, null, 2)}\n`);
  console.log(`yozildi: ${OUT}`);
}
