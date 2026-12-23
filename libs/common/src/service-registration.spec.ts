import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Har servis HAMMA kerakli joyda ro'yxatdan o'tgan (Elchi Tezkor BE-01 PR-2,
 * dispatch-service qo'shilganda yozildi). Yangi `apps/<svc>` qo'shilib, biror
 * joy unutilsa — masalan deploy `APP_SERVICES` da yo'q (konteyner
 * ko'tarilmaydi, readiness darvozasi esa uni kutadi → rollback) yoki staging
 * override'i yo'q (render yiqiladi) — shu yerda yiqiladi, serverda emas.
 * To'liq ro'yxat: docs/BACKEND_MAP.md §7 «Adding a new service».
 */
const ROOT = join(__dirname, '..', '..', '..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

const APPS = readdirSync(join(ROOT, 'apps')).sort();
const WORKERS = APPS.filter((app) => app !== 'api-gateway');

const nestCli = JSON.parse(read('nest-cli.json')) as {
  projects: Record<string, { type: string; sourceRoot: string }>;
};
const pkg = JSON.parse(read('package.json')) as {
  scripts: Record<string, string>;
};
const prodCompose = read('docker-compose.prod.yml');
const stagingCompose = read('docker-compose.staging.yml');
const gatewayHealth = read('apps/api-gateway/src/health.controller.ts');

/** `VAR="a b c"` qatorlaridagi ro'yxatlar (izoh qatorlari hisobga olinmaydi). */
const quotedLists = (src: string, variable: string): string[][] =>
  src
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => new RegExp(`^\\s*${variable}="([^"]*)"`).exec(line)?.[1])
    .filter((list): list is string => list !== undefined)
    .map((list) => list.split(/\s+/).filter(Boolean).sort());

/** Compose faylidagi bitta servis bloki (`  name:` dan keyingi servisgacha). */
const composeBlock = (compose: string, name: string): string | null => {
  const lines = compose.split('\n');
  const start = lines.indexOf(`  ${name}:`);
  if (start < 0) return null;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => /^( {2})?\S/.test(l) && !/^ {2}#/.test(l));
  return rest.slice(0, end < 0 ? undefined : end).join('\n');
};

const listenPort = (app: string): number | null => {
  const m = /app\.listen\((\d+)\)/.exec(read(`apps/${app}/src/main.ts`));
  return m ? Number(m[1]) : null;
};

/** `dispatch-service` → `DISPATCH` (RMQ / readiness tokeni). */
const tokenOf = (app: string) =>
  app
    .replace(/-service$/, '')
    .toUpperCase()
    .replace(/-/g, '_');

describe('servislar hamma joyda ro`yxatdan o`tgan', () => {
  it('apps/ ro`yxati soxta emas', () => {
    expect(APPS).toContain('api-gateway');
    expect(APPS).toContain('dispatch-service');
  });

  it.each(APPS)('%s: nest-cli.json va package.json', (app) => {
    expect(nestCli.projects[app]).toMatchObject({
      type: 'application',
      sourceRoot: `apps/${app}/src`,
    });
    expect(pkg.scripts['build:all'].split(' && ')).toContain(
      `nest build ${app}`,
    );
    expect(Object.values(pkg.scripts)).toContain(
      `node dist/apps/${app}/main.js`,
    );
  });

  it('deploy.yml APP_SERVICES (production + staging) = apps/', () => {
    const lists = quotedLists(
      read('.github/workflows/deploy.yml'),
      'APP_SERVICES',
    );
    expect(lists).toHaveLength(2);
    for (const list of lists) expect(list).toEqual(APPS);
  });

  it('rotate-datastore-secrets.sh APP_SERVICES = apps/', () => {
    expect(
      quotedLists(read('scripts/rotate-datastore-secrets.sh'), 'APP_SERVICES'),
    ).toEqual([APPS]);
  });

  it.each(APPS)('%s: prod va staging compose', (app) => {
    const prod = composeBlock(prodCompose, app);
    expect(prod).not.toBeNull();
    expect(prod).toContain(`dockerfile: apps/${app}/Dockerfile`);
    expect(prod).toMatch(/<<: \*(hot-)?svc-limits/);
    const staging = composeBlock(stagingCompose, app);
    expect(staging).not.toBeNull();
    expect(staging).toMatch(/env_file: !override/);
  });

  it.each(WORKERS)(
    '%s: o`z porti, compose healthcheck shu portda, gateway readiness tokeni',
    (app) => {
      const port = listenPort(app);
      expect(port).not.toBeNull();
      expect(composeBlock(prodCompose, app)).toContain(
        `http://127.0.0.1:${port}/health`,
      );
      expect(gatewayHealth).toContain(`{ token: '${tokenOf(app)}', cmd: `);
    },
  );

  it('ishchi servislarning portlari takrorlanmaydi', () => {
    const ports = WORKERS.map(listenPort);
    expect(new Set(ports).size).toBe(ports.length);
  });
});
