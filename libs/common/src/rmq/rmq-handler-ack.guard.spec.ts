import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';

/**
 * Har bir RMQ handler xabarni ACK qiladi (2026-12-19, reliz oldi tekshiruvi).
 *
 * ⚠️ MUAMMO. Barcha navbatlar `noAck=false`, prefetch 20 bilan ishlaydi
 * (`RmqService.getOptions`). Nest `ServerRMQ` muvaffaqiyatli javobdan keyin
 * xabarni O'ZI ack qilmaydi. Handler `executeAndAck(context, …)` (yoki
 * `context` ni oladigan boshqa yordamchi) chaqirmasa, xabar unacked qoladi:
 * 20 tasi to'plansa servis iste'molchisi yangi xabar olmaydi, 30 daqiqadan
 * keyin broker kanalni `consumer_timeout` bilan uzadi. 12-18 da
 * `order.sold_for_courier.notify` shunday yozilgan edi.
 *
 * Bu test `apps/<app>/src` dagi barcha `.ts` manbalarni (spec'lardan
 * tashqari) statik skanerlaydi: qator boshidagi `@MessagePattern(...)` /
 * `@EventPattern(...)` bilan belgilangan har bir metod
 *   1. parametrlarida `@Ctx() <nom>` bo'lishi va
 *   2. tanasida o'sha `<nom>` ishlatilishi SHART.
 *
 * Tuzatish: `@Ctx() context: RmqContext` qo'shing va
 * `return this.executeAndAck(context, () => …)` qiling.
 */

const REPO_ROOT = join(__dirname, '..', '..', '..', '..');
const APPS_DIR = join(REPO_ROOT, 'apps');

interface Violation {
  line: number;
  method: string;
  reason: string;
}

/** Index just past the bracket that closes the one opened at `open`. */
const matchBracket = (src: string, open: number): number => {
  const pairs: Record<string, string> = { '(': ')', '[': ']', '{': '}' };
  const stack: string[] = [pairs[src[open]]];
  let i = open + 1;
  while (i < src.length && stack.length) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      i += 1;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') i += 1;
        i += 1;
      }
    } else if (c === '/' && src[i + 1] === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
    } else if (c === '/' && src[i + 1] === '*') {
      const end = src.indexOf('*/', i + 2);
      i = end < 0 ? src.length : end + 1;
    } else if (pairs[c]) {
      stack.push(pairs[c]);
    } else if (c === stack[stack.length - 1]) {
      stack.pop();
    }
    i += 1;
  }
  return i;
};

const lineOf = (src: string, idx: number): number =>
  src.slice(0, idx).split('\n').length;

/**
 * Index of the `{` that opens the method body, skipping a return type
 * annotation such as `: { online: string[] }` or `: Promise<{ a: B }>`.
 */
const bodyStart = (src: string, from: number): number => {
  let i = from;
  let angle = 0;
  let prev = ')';
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c)) {
      i += 1;
      continue;
    }
    if (c === '<') angle += 1;
    else if (c === '>' && src[i - 1] !== '=') angle -= 1;
    else if (c === '(' || c === '[') {
      i = matchBracket(src, i);
      prev = ')';
      continue;
    } else if (c === '{') {
      if (angle > 0 || ':|&<,'.includes(prev)) {
        i = matchBracket(src, i);
        prev = '}';
        continue;
      }
      return i;
    }
    prev = c;
    i += 1;
  }
  return -1;
};

export const findUnackedHandlers = (src: string): Violation[] => {
  const out: Violation[] = [];
  const deco = /^[ \t]*@(MessagePattern|EventPattern)\(/gm;
  let m: RegExpExecArray | null;
  while ((m = deco.exec(src))) {
    const start = m.index;
    // Skip this decorator's arguments, then any further decorators.
    let i = matchBracket(src, deco.lastIndex - 1);
    for (;;) {
      const rest = /^\s*@[A-Za-z0-9_.]+\s*\(/.exec(src.slice(i));
      if (!rest) break;
      i = matchBracket(src, i + rest[0].length - 1);
    }
    const head =
      /^\s*(?:public\s+|private\s+|protected\s+)?(?:async\s+)?([A-Za-z0-9_$]+)\s*(?:<[^>]*>)?\s*\(/.exec(
        src.slice(i),
      );
    if (!head) {
      out.push({
        line: lineOf(src, start),
        method: '?',
        reason: 'metod topilmadi',
      });
      continue;
    }
    const method = head[1];
    const paramsOpen = i + head[0].length - 1;
    const paramsEnd = matchBracket(src, paramsOpen);
    const params = src.slice(paramsOpen, paramsEnd);
    const ctx = /@Ctx\(\)\s*([A-Za-z0-9_$]+)/.exec(params);
    if (!ctx) {
      out.push({ line: lineOf(src, start), method, reason: "@Ctx() yo'q" });
      continue;
    }
    const bodyOpen = bodyStart(src, paramsEnd);
    if (bodyOpen < 0) {
      out.push({
        line: lineOf(src, start),
        method,
        reason: 'metod tanasi topilmadi',
      });
      continue;
    }
    const body = src.slice(bodyOpen, matchBracket(src, bodyOpen));
    if (!new RegExp(`\\b${ctx[1]}\\b`).test(body)) {
      out.push({
        line: lineOf(src, start),
        method,
        reason: `@Ctx() ${ctx[1]} tanada ishlatilmaydi (ack yo'q)`,
      });
    }
  }
  return out;
};

const walk = (dir: string, acc: string[] = []): string[] => {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'dist') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (
      p.endsWith('.ts') &&
      !p.endsWith('.spec.ts') &&
      !p.endsWith('.d.ts')
    )
      acc.push(p);
  }
  return acc;
};

describe('RMQ handler ack guard', () => {
  it("skaner o'zi ishlaydi: @Ctx yo'q va ishlatilmagan context ushlanadi", () => {
    const src = [
      'class C {',
      "  @MessagePattern({ cmd: 'a.ok' })",
      '  ok(@Payload() d: X, @Ctx() context: RmqContext) {',
      '    return this.executeAndAck(context, () => this.s.run(d));',
      '  }',
      "  @MessagePattern({ cmd: 'a.no_ctx' })",
      '  noCtx(@Payload() d: { a: Array<{ b: string }> }) {',
      '    return this.s.run(d);',
      '  }',
      "  @EventPattern('a.unused')",
      '  @UseGuards(G)',
      '  async unused(@Payload() d: X, @Ctx() ctx: RmqContext): Promise<void> {',
      '    await this.s.run(d);',
      '  }',
      "  @MessagePattern({ cmd: 'a.typed' })",
      '  typed(@Ctx() context: RmqContext): { online: string[] } | { x: Promise<{ y: 1 }> } {',
      '    try { return { online: [] }; } finally { context.getChannelRef().ack(context.getMessage()); }',
      '  }',
      "  @MessagePattern({ cmd: 'a.typed_unused' })",
      '  typedUnused(@Ctx() context: RmqContext): Promise<{ n: number }> {',
      '    return this.s.count();',
      '  }',
      '}',
    ].join('\n');
    expect(findUnackedHandlers(src).map((v) => v.method)).toEqual([
      'noCtx',
      'unused',
      'typedUnused',
    ]);
  });

  it('apps/* dagi har bir @MessagePattern/@EventPattern handler context bilan ack qiladi', () => {
    const files = walk(APPS_DIR);
    let handlers = 0;
    const violations: string[] = [];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      if (!/@(MessagePattern|EventPattern)\(/.test(src)) continue;
      handlers += (src.match(/^[ \t]*@(MessagePattern|EventPattern)\(/gm) ?? [])
        .length;
      for (const v of findUnackedHandlers(src)) {
        violations.push(
          `${relative(REPO_ROOT, file)}:${v.line} ${v.method} — ${v.reason}`,
        );
      }
    }
    expect(handlers).toBeGreaterThan(500);
    expect(violations).toEqual([]);
  });
});
