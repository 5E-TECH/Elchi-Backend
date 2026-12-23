import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import {
  DISPATCH_SETTINGS_DEFAULTS,
  parseDispatchSettings,
  type DispatchSettings,
} from '@app/common';
import { DispatchSettingsVersion } from '../entities/dispatch-settings.entity';
import { quoteTablePath } from './dispatch-fail';

const CACHE_MS = 30_000;

/**
 * Elchi Tezkor (BE-03 PR-A) — amaldagi `dispatch_settings` (versiyali):
 * `is_active AND effective_from <= now()` ichida eng katta `version`.
 * Qator yo'q yoki o'qib bo'lmadi — `DISPATCH_SETTINGS_DEFAULTS`.
 * 30 s keshlanadi.
 */
@Injectable()
export class DispatchSettingsService {
  private readonly logger = new Logger(DispatchSettingsService.name);
  private cache: { at: number; value: DispatchSettings } | null = null;
  now = () => Date.now();

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  async current(): Promise<DispatchSettings> {
    const now = this.now();
    if (this.cache && now - this.cache.at < CACHE_MS) return this.cache.value;
    try {
      const table = quoteTablePath(
        this.dataSource.getMetadata(DispatchSettingsVersion).tablePath,
      );
      const rows = await this.dataSource.query<Array<{ payload: unknown }>>(
        `SELECT "payload" FROM ${table}
          WHERE "is_active" AND "effective_from" <= now()
          ORDER BY "version" DESC LIMIT 1`,
      );
      const value = parseDispatchSettings(rows[0]?.payload ?? {});
      this.cache = { at: now, value };
      return value;
    } catch (error) {
      this.logger.warn(
        `dispatch_settings o'qilmadi: ${(error as Error)?.message ?? error}`,
      );
      return this.cache?.value ?? { ...DISPATCH_SETTINGS_DEFAULTS };
    }
  }
}
