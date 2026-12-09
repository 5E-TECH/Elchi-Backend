import 'reflect-metadata';
import { readdirSync } from 'fs';
import { join } from 'path';
import { MODULE_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PATTERN_METADATA } from '@nestjs/microservices/constants';
import { SALARY_PATTERNS } from '@app/common';
import { SalaryController } from './salary.controller';

type Ctor = { prototype: Record<string, unknown>; name: string };

/**
 * Modul fayli import paytida `ConfigModule.forRoot` env tekshiruvini
 * yurgizadi — majburiy kalitlar (qiymati ahamiyatsiz) o'rnatilgach yuklanadi.
 */
const loadModule = (): unknown => {
  process.env.POSTGRES_URI ??= 'postgres://spec@127.0.0.1:5432/spec';
  process.env.RABBITMQ_URI ??= 'amqp://spec@127.0.0.1:5672';
  process.env.RABBITMQ_FINANCE_QUEUE ??= 'spec_finance';
  process.env.RABBITMQ_IDENTITY_QUEUE ??= 'spec_identity';
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return (require('../finance-service.module') as Record<string, unknown>)
    .FinanceServiceModule;
};

const registeredControllers = (): Ctor[] =>
  (Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, loadModule() as object) ??
    []) as Ctor[];

const patternsOf = (controller: Ctor): string[] => {
  const proto = controller.prototype;
  const cmds: string[] = [];
  for (const name of Object.getOwnPropertyNames(proto)) {
    const handler = proto[name];
    if (typeof handler !== 'function') continue;
    const meta = Reflect.getMetadata(PATTERN_METADATA, handler) as
      Array<{ cmd?: string }> | undefined;
    for (const pattern of meta ?? []) {
      if (pattern?.cmd) cmds.push(pattern.cmd);
    }
  }
  return cmds;
};

/** finance-service/src ichidagi `*.controller.ts` fayllari (spec'siz). */
const controllerFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return controllerFiles(path);
    return entry.name.endsWith('.controller.ts') ? [path] : [];
  });

/**
 * (2026-12-09) Staging: `GET /finance/salaries/:id` → 500. Sabab —
 * `SalaryController` modulga import qilingan, lekin `controllers` ro'yxatiga
 * qo'shilmagan edi: finance'da `finance.salary.*` naqshlariga handler yo'q,
 * RMQ «no matching message handler» qaytaradi, gateway uni 500 qiladi
 * (xodim sahifasidagi «Maosh hisobi», «Maosh to'lash» ro'yxati va to'lovi).
 */
describe('FinanceServiceModule — maosh RMQ naqshlari ulangan', () => {
  it('SalaryController controllers ro`yxatida', () => {
    expect(registeredControllers()).toContain(SalaryController);
  });

  it('har `finance.salary.*` naqshini ro`yxatdagi controller tinglaydi', () => {
    const served = new Set(registeredControllers().flatMap(patternsOf));
    const financeSalary = Object.values(SALARY_PATTERNS).filter((cmd) =>
      cmd.startsWith('finance.'),
    );
    expect(financeSalary).toEqual(
      expect.arrayContaining([
        SALARY_PATTERNS.LIST,
        SALARY_PATTERNS.ACCOUNT,
        SALARY_PATTERNS.PAY,
        SALARY_PATTERNS.REVERSE,
        SALARY_PATTERNS.ADJUST,
        SALARY_PATTERNS.ACCRUE_NOW,
      ]),
    );
    expect(financeSalary.filter((cmd) => !served.has(cmd))).toEqual([]);
  });

  it('finance-service ichidagi hamma @Controller modulga ulangan', () => {
    const registered = new Set<unknown>(registeredControllers());
    const orphans: string[] = [];
    for (const file of controllerFiles(join(__dirname, '..'))) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const exported = require(file) as Record<string, unknown>;
      for (const value of Object.values(exported)) {
        if (typeof value !== 'function') continue;
        if (Reflect.getMetadata(PATH_METADATA, value) === undefined) continue;
        if (!registered.has(value)) orphans.push((value as Ctor).name);
      }
    }
    expect(orphans).toEqual([]);
  });
});
