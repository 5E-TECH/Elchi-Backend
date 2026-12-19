/** Navbatda kutish muddati tugadi — ish boshlanmagan, hech narsa yozilmagan. */
export class GateTimeoutError extends Error {
  constructor(key: string) {
    super(`gate wait timed out: ${key}`);
    this.name = 'GateTimeoutError';
  }
}

interface GateEntry {
  key: string;
  start: () => void;
}

/**
 * Jarayon ichidagi navbat: bitta kalit — bir vaqtda bitta ish, hammasi birga —
 * ko'pi bilan `maxActive` ta.
 *
 * Nega kerak: Postgres advisory qulfini kutayotgan har so'rov bitta DB ulanish
 * ushlaydi, ish esa yana ulanish so'raydi. Kechqurun 10 ta kuryer birga
 * jo'natsa (yoki bittasi 10 marta bossa) pool (10) to'lib, hammasi bir-birini
 * kutib qolardi. Shu navbat tufayli kutayotganlar ulanish olmaydi; bir nechta
 * nusxa (replica) orasida esa advisory qulf himoya qiladi.
 */
export class KeyedGate {
  private readonly busyKeys = new Set<string>();
  private readonly queue: GateEntry[] = [];

  constructor(private readonly maxActive: number) {}

  async run<T>(
    key: string,
    maxWaitMs: number,
    work: () => Promise<T>,
  ): Promise<T> {
    await this.enter(key, maxWaitMs);
    try {
      return await work();
    } finally {
      this.busyKeys.delete(key);
      this.pump();
    }
  }

  private enter(key: string, maxWaitMs: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const entry: GateEntry = {
        key,
        start: () => {
          clearTimeout(timer);
          resolve();
        },
      };
      const timer = setTimeout(() => {
        const index = this.queue.indexOf(entry);
        if (index === -1) return;
        this.queue.splice(index, 1);
        reject(new GateTimeoutError(key));
      }, maxWaitMs);
      this.queue.push(entry);
      this.pump();
    });
  }

  private pump(): void {
    let index = 0;
    while (index < this.queue.length && this.busyKeys.size < this.maxActive) {
      const entry = this.queue[index];
      if (this.busyKeys.has(entry.key)) {
        index += 1;
        continue;
      }
      this.queue.splice(index, 1);
      this.busyKeys.add(entry.key);
      entry.start();
    }
  }
}
