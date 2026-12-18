import { spawnSync } from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

/**
 * scripts/docker-gc.sh — soxta `docker` bilan.
 *
 * 2026-12-18 staging: rollback `up --build` o'zgarmagan kodni qayta build
 * qildi → containerd store'da teg yangi image id'ga ko'chdi, compose
 * konteynerni recreate qilmadi (`.Image` eski id'da qoldi), gc esa in-use'ni
 * faqat `.Image` bo'yicha hisoblab tegli image'ni o'chirdi: 11 servis
 * image'siz, qo'lda `up --no-build` → «No such image».
 */
const ROOT = join(__dirname, '..', '..', '..');
const SCRIPT = join(ROOT, 'scripts', 'docker-gc.sh');

const FAKE_DOCKER = `#!/usr/bin/env bash
echo "docker $*" >> "$FAKE_LOG"
case "$1" in
  ps) awk '{print $1}' "$FAKE_DIR/containers" ;;
  inspect)
    fmt="$3"; shift 3
    for c in "$@"; do
      line="$(grep "^$c " "$FAKE_DIR/containers")"
      case "$fmt" in
        *Config.Image*) printf '%s\\n' "$line" | awk '{print $3}' ;;
        *) printf '%s\\n' "$line" | awk '{print $2}' ;;
      esac
    done ;;
  image)
    ref="\${@: -1}"
    id="$(awk -v r="$ref" '$1==r{print $2}' "$FAKE_DIR/tags")"
    [ -n "$id" ] || { echo "Error response from daemon: No such image: $ref" >&2; exit 1; }
    echo "$id" ;;
  images) cat "$FAKE_DIR/images" ;;
esac
exit 0
`;

interface Gc {
  status: number | null;
  out: string;
  err: string;
  calls: string[];
}

/**
 * @param containers `cid .Image .Config.Image` qatorlari
 * @param tags `teg id` — `docker image inspect` nimani ko'rsatadi
 * @param images `docker images` dagi hamma id
 */
function gc(
  containers: string[],
  tags: string[],
  images: string[],
  env: Record<string, string> = {},
): Gc {
  const dir = mkdtempSync(join(tmpdir(), 'docker-gc-'));
  try {
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'bin', 'docker'), FAKE_DOCKER);
    chmodSync(join(dir, 'bin', 'docker'), 0o755);
    writeFileSync(join(dir, 'containers'), containers.join('\n') + '\n');
    writeFileSync(join(dir, 'tags'), tags.join('\n') + '\n');
    writeFileSync(join(dir, 'images'), images.join('\n') + '\n');
    writeFileSync(join(dir, 'calls.log'), '');
    const r = spawnSync('bash', [SCRIPT], {
      cwd: dir,
      encoding: 'utf8',
      env: {
        PATH: `${join(dir, 'bin')}:/usr/bin:/bin`,
        HOME: dir,
        FAKE_LOG: join(dir, 'calls.log'),
        FAKE_DIR: dir,
        ...env,
      },
    });
    return {
      status: r.status,
      out: r.stdout,
      err: r.stderr,
      calls: readFileSync(join(dir, 'calls.log'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const rmis = (r: Gc) =>
  r.calls.filter((c) => c.startsWith('docker rmi ')).map((c) => c.slice(14));

const OLD = 'sha256:old705263';
const NEW = 'sha256:new87f0d7';
const STALE = 'sha256:stale0001';

describe('scripts/docker-gc.sh', () => {
  it('skript mavjud va sintaksisi to`g`ri', () => {
    expect(existsSync(SCRIPT)).toBe(true);
    expect(spawnSync('bash', ['-n', SCRIPT]).status).toBe(0);
  });

  it('⭐ staging holati: konteyner eski id`da, teg yangisida — tegli image o`chirilmaydi', () => {
    const r = gc(
      ['c-ai ' + OLD + ' elchi-staging-ai-service'],
      ['elchi-staging-ai-service ' + NEW],
      [NEW, STALE],
    );
    expect(r.status).toBe(0);
    expect(rmis(r)).toEqual([STALE]);
    expect(r.out).toContain('images_removed=1');
    expect(r.out).toContain('images_kept_by_tag=1');
  });

  it('konteyner .Image bilan teg bir xil — kept_by_tag hisoblanmaydi', () => {
    const r = gc(
      ['c-order ' + NEW + ' elchi-staging-order-service'],
      ['elchi-staging-order-service ' + NEW],
      [NEW, STALE],
    );
    expect(rmis(r)).toEqual([STALE]);
    expect(r.out).toContain('images_kept_by_tag=0');
  });

  it('teg yo`q (image inspect yiqiladi) — xato emas, jim o`tkaziladi', () => {
    const r = gc(
      ['c-ai ' + OLD + ' elchi-staging-ai-service'],
      [],
      [OLD, STALE],
    );
    expect(r.status).toBe(0);
    expect(r.err).not.toContain('No such image');
    // .Image bo'yicha in-use avvalgidek saqlanadi, tegsiz eskisi ketadi.
    expect(rmis(r)).toEqual([STALE]);
    expect(r.out).toContain('images_kept_by_tag=0');
  });

  it('tegsiz eski image`lar avvalgidek tozalanadi (bir nechta servis)', () => {
    const r = gc(
      [
        'c-ai ' + OLD + ' elchi-staging-ai-service',
        'c-gw sha256:gw2 elchi-staging-api-gateway',
        'c-pg sha256:pg15 postgres:15',
      ],
      [
        'elchi-staging-ai-service ' + NEW,
        'elchi-staging-api-gateway sha256:gw2',
        'postgres:15 sha256:pg15',
      ],
      [NEW, 'sha256:gw2', 'sha256:gw1', 'sha256:pg15', STALE],
    );
    expect(rmis(r).sort()).toEqual(['sha256:gw1', STALE].sort());
    expect(r.out).toContain('images_removed=2');
    expect(r.out).toContain('images_kept_by_tag=1');
  });

  it('to`xtatilgan konteynerning (rollback nishoni) image`i ham saqlanadi', () => {
    const r = gc(
      ['c-stopped sha256:prev elchi-staging-order-service'],
      ['elchi-staging-order-service ' + NEW],
      ['sha256:prev', NEW, STALE],
    );
    expect(r.calls).toContain('docker ps -aq');
    expect(rmis(r)).toEqual([STALE]);
  });

  it('DRY_RUN=1: hech narsa o`chirilmaydi, ro`yxat va hisob chiqadi', () => {
    const r = gc(
      ['c-ai ' + OLD + ' elchi-staging-ai-service'],
      ['elchi-staging-ai-service ' + NEW],
      [NEW, STALE],
      { DRY_RUN: '1' },
    );
    expect(r.status).toBe(0);
    expect(rmis(r)).toEqual([]);
    expect(r.calls.some((c) => c.startsWith('docker builder'))).toBe(false);
    expect(r.out).toContain(`docker-gc: would remove ${STALE}`);
    expect(r.out).not.toContain(`would remove ${NEW}`);
    expect(r.out).toMatch(
      /docker-gc: DRY_RUN images_removed=1 images_kept_by_tag=1 /,
    );
  });

  it('sukut (DRY_RUN yo`q): build cache tozalanadi', () => {
    const r = gc([], [], [STALE]);
    expect(r.status).toBe(0);
    expect(rmis(r)).toEqual([STALE]);
    expect(r.calls.some((c) => c.startsWith('docker builder prune -f'))).toBe(
      true,
    );
    expect(r.out).not.toContain('DRY_RUN');
  });

  it('deploy.yml: prod va staging bir xil chaqiradi', () => {
    const deploy = readFileSync(
      join(ROOT, '.github', 'workflows', 'deploy.yml'),
      'utf8',
    );
    const calls = deploy
      .split('\n')
      .filter((l) => l.includes('scripts/docker-gc.sh'))
      .map((l) => l.trim());
    expect(calls).toEqual([
      'bash scripts/docker-gc.sh || true',
      'bash scripts/docker-gc.sh || true',
    ]);
  });
});
