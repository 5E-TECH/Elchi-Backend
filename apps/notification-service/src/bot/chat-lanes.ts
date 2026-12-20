/**
 * Fon ishchisi uchun chat bo'yicha ajratilgan navbat: har chatda bir vaqtda
 * bitta ish, turli chatlar esa parallel. Telegram guruhga daqiqasiga 20 ta
 * xabar qabul qiladi — band guruh o'z navbatini kutadi, boshqalarni EMAS.
 */
export class ChatLanes {
  private readonly running = new Set<string>();
  private readonly pausedUntil = new Map<string, number>();
  private workers = 0;

  constructor(
    /** Bir vaqtda ishlaydigan chatlar (hamma chaqiruvlar bo'yicha jami). */
    private readonly limit: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Hozir olinmaydigan chatlar: ishlayapti yoki kutish vaqti tugamagan. */
  unavailable(): string[] {
    const now = this.now();
    for (const [chatId, until] of this.pausedUntil) {
      if (until <= now) this.pausedUntil.delete(chatId);
    }
    return [...new Set([...this.running, ...this.pausedUntil.keys()])];
  }

  /** Shu chatga `ms` davomida tegilmaydi (chegara to'lgan, 429, xato). */
  pause(chatId: string, ms: number): void {
    this.pausedUntil.set(chatId, this.now() + Math.max(0, ms));
  }

  /**
   * Chatlarni ishga tushiradi va shu chaqiruvdagilar tugashini kutadi.
   * `work` o'zi xatoni yutishi shart emas — bitta chat xatosi qolganlarini
   * to'xtatmaydi.
   */
  async run(
    chatIds: string[],
    work: (chatId: string) => Promise<void>,
    onError: (chatId: string, error: unknown) => void,
  ): Promise<void> {
    const taken = new Set(this.unavailable());
    const queue = [...new Set(chatIds)].filter((chatId) => !taken.has(chatId));
    const free = Math.min(this.limit - this.workers, queue.length);
    if (free <= 0) return;
    for (const chatId of queue) this.running.add(chatId);
    const worker = async () => {
      this.workers += 1;
      try {
        for (;;) {
          const chatId = queue.shift();
          if (chatId === undefined) return;
          try {
            await work(chatId);
          } catch (error) {
            onError(chatId, error);
          } finally {
            this.running.delete(chatId);
          }
        }
      } finally {
        this.workers -= 1;
      }
    };
    await Promise.all(Array.from({ length: free }, worker));
  }
}
