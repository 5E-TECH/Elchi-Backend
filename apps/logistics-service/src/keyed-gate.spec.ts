import { GateTimeoutError, KeyedGate } from './keyed-gate';

const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe('KeyedGate', () => {
  it('bitta kalit — navbat bilan, boshqa kalit — kutmaydi', async () => {
    const gate = new KeyedGate(5);
    const first = deferred();
    const log: string[] = [];
    const a1 = gate.run('a', 1_000, async () => {
      log.push('a1');
      await first.promise;
    });
    const a2 = gate.run('a', 1_000, () => {
      log.push('a2');
      return Promise.resolve();
    });
    await gate.run('b', 1_000, () => {
      log.push('b');
      return Promise.resolve();
    });

    expect(log).toEqual(['a1', 'b']);
    first.resolve();
    await Promise.all([a1, a2]);
    expect(log).toEqual(['a1', 'b', 'a2']);
  });

  it('hammasi birga `maxActive` dan oshmaydi', async () => {
    const gate = new KeyedGate(2);
    const hold = deferred();
    let active = 0;
    let peak = 0;
    const runs = ['a', 'b', 'c', 'd'].map((key) =>
      gate.run(key, 1_000, async () => {
        active += 1;
        peak = Math.max(peak, active);
        await hold.promise;
        active -= 1;
      }),
    );
    await flush();
    expect(active).toBe(2);
    hold.resolve();
    await Promise.all(runs);
    expect(peak).toBe(2);
  });

  it('muddat tugasa — GateTimeoutError, ish boshlanmaydi va navbat buzilmaydi', async () => {
    const gate = new KeyedGate(1);
    const hold = deferred();
    const first = gate.run('a', 1_000, () => hold.promise);
    const late = jest.fn(() => Promise.resolve());

    await expect(gate.run('a', 10, late)).rejects.toBeInstanceOf(
      GateTimeoutError,
    );
    hold.resolve();
    await first;
    await expect(gate.run('a', 10, () => Promise.resolve('ok'))).resolves.toBe(
      'ok',
    );
    expect(late).not.toHaveBeenCalled();
  });

  it('ish yiqilsa ham kalit bo‘shaydi', async () => {
    const gate = new KeyedGate(1);
    await expect(
      gate.run('a', 10, () => Promise.reject(new Error('x'))),
    ).rejects.toThrow('x');
    await expect(gate.run('a', 10, () => Promise.resolve(1))).resolves.toBe(1);
  });
});
