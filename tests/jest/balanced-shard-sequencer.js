'use strict';
/**
 * Jest test sequencer: `--shard=i/n` spec fayllarini SONI bo'yicha emas,
 * VAQTI bo'yicha teng bo'ladi.
 *
 * NEGA: Jest'ning standart `shard()` i fayllarni yo'l xeshi bo'yicha teng
 * SONLI bo'laklarga ajratadi. CI'da (2026-12-17) bitta og'ir spec
 * (`libs/common/src/ops-bot-alert.zDUUxyH2.spec.ts`, ~207 s — bash skriptni
 * o'nlab marta yurgizadi) 3/3-shard'ga tushib, u 371 s, qolganlari ~230 s
 * edi — PR CI eng sekin shard'ni kutadi.
 *
 * QANDAY: `shard-timings.json` dagi oxirgi o'lchangan vaqtlar (soniya) bo'yicha
 * LPT (eng uzunidan boshlab, eng yengil shard'ga) taqsimlanadi. Ro'yxatda
 * yo'q (yangi yoki tez) spec — `defaultSeconds`. Natija deterministik: har
 * shard bir xil ro'yxatni bir xil tartibda ko'radi (vaqt, keyin yo'l), shuning
 * uchun har spec AYNAN BITTA shard'da yuradi — hech biri tushib qolmaydi.
 * Shard ichidagi tartib (`sort`) Jest'ning standarti bilan qoladi.
 *
 * Vaqtlarni yangilash: scripts/ci/update-shard-timings.mjs (CI artefaktidan).
 * Eskirgan vaqtlar xato emas — faqat muvozanat biroz yomonlashadi.
 */
const path = require('path');
const Sequencer = require('@jest/test-sequencer').default;

const TIMINGS_FILE = path.join(__dirname, 'shard-timings.json');

function loadTimings() {
  try {
    const raw = require(TIMINGS_FILE);
    const files = raw && typeof raw.files === 'object' ? raw.files : {};
    const fallback = Number(raw && raw.defaultSeconds);
    return {
      files,
      defaultSeconds:
        Number.isFinite(fallback) && fallback > 0 ? fallback : 0.5,
    };
  } catch {
    // Fayl yo'q/buzuq — hamma spec bir xil og'irlikda (son bo'yicha teng).
    return { files: {}, defaultSeconds: 0.5 };
  }
}

const toPosix = (p) => p.split(path.sep).join('/');

class BalancedShardSequencer extends Sequencer {
  shard(tests, { shardIndex, shardCount }) {
    const { files, defaultSeconds } = loadTimings();
    const items = tests.map((test) => {
      const rel = toPosix(
        path.relative(test.context.config.rootDir, test.path),
      );
      const known = Number(files[rel]);
      return {
        test,
        rel,
        seconds: Number.isFinite(known) && known >= 0 ? known : defaultSeconds,
      };
    });
    items.sort(
      (a, b) =>
        b.seconds - a.seconds || (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0),
    );

    const loads = new Array(shardCount).fill(0);
    const picked = [];
    for (const item of items) {
      let lightest = 0;
      for (let i = 1; i < shardCount; i++) {
        if (loads[i] < loads[lightest]) lightest = i;
      }
      loads[lightest] += item.seconds;
      if (lightest === shardIndex - 1) picked.push(item.test);
    }
    return picked;
  }
}

module.exports = BalancedShardSequencer;
