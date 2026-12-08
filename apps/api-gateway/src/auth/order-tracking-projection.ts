import { Roles as RoleEnum } from '@app/common';
import {
  HIDDEN_MARKET_CONTACT_FIELDS,
  HIDDEN_OPERATOR_PHONE_FIELDS,
  projectOrderContactsForRoles,
  shouldHideMarketContacts,
} from './order-contact-projection';

/**
 * (Ho5qcDn4 TC9) Market o'z buyurtmasining tarixini (`GET /orders/:id/tracking`)
 * ko'radi. Tarixdagi `actor` — Elchi xodimi (superadmin, menejer, kuryer):
 * order-service unga `username` va `phone_number` ni ham qo'shadi. Tashqi
 * market akkauntiga xodimning login va shaxsiy raqami kerak emas — unga faqat
 * KIM (ism) va qaysi ROLDA ekani qoladi. Ichki rollar (admin, filial, kuryer)
 * javobni avvalgidek oladi.
 */
export const MARKET_TRACKING_ACTOR_FIELDS: readonly string[] = [
  'id',
  'name',
  'role',
];

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);

const MARKET_ROLES: readonly string[] = [
  RoleEnum.MARKET,
  RoleEnum.MARKET_OPERATOR,
];
const STAFF_ROLES: readonly string[] = [
  RoleEnum.SUPERADMIN,
  RoleEnum.ADMIN,
  RoleEnum.MANAGER,
  RoleEnum.BRANCH,
  RoleEnum.REGISTRATOR,
  RoleEnum.COURIER,
];

const isMarketOnly = (roles?: string[]): boolean => {
  const normalized = (roles ?? []).map((role) =>
    String(role).trim().toLowerCase(),
  );
  return (
    normalized.some((role) => MARKET_ROLES.includes(role)) &&
    !normalized.some((role) => STAFF_ROLES.includes(role))
  );
};

const projectActor = (actor: unknown): unknown => {
  if (!isRecord(actor)) return actor;
  return Object.fromEntries(
    MARKET_TRACKING_ACTOR_FIELDS.filter((key) => key in actor).map((key) => [
      key,
      actor[key],
    ]),
  );
};

/**
 * Ega 2026-12-07: buyurtma tarixida jurnal bloki (`audit`: kim, eski→yangi,
 * IP/qurilma) kimga. `full` — admin/superadmin (IP va qurilma bilan);
 * `staff` — menejer, filial, registrator, kuryer (IP'siz); `external` —
 * market/logist yoki rol noma'lum (jurnal yo'q, avvalgi javob).
 */
export function trackingAudienceForRoles(
  roles: string[] | undefined,
): 'full' | 'staff' | 'external' {
  const normalized = (roles ?? []).map((role) =>
    String(role).trim().toLowerCase(),
  );
  if (
    normalized.includes(RoleEnum.SUPERADMIN) ||
    normalized.includes(RoleEnum.ADMIN)
  ) {
    return 'full';
  }
  if (isMarketOnly(roles) || normalized.includes(RoleEnum.LOGIST)) {
    return 'external';
  }
  return normalized.some((role) => STAFF_ROLES.includes(role))
    ? 'staff'
    : 'external';
}

/**
 * `order.tracking` javobi (`{ data: event[], meta }` yoki xom massiv) — market
 * rolida har hodisaning `actor` i qisqartiriladi. Boshqa rollarda va tanilmagan
 * shaklda javob o'zgarmaydi (asl obyekt mutatsiya qilinmaydi).
 */
export function projectOrderTrackingForRoles(
  roles: string[] | undefined,
  response: unknown,
): unknown {
  // T7 (QPq2C1co, B3): kuryer / menejer / filial — market va operator
  // aktyorlari `{id, name, role}`, hodisalarda operator telefonlari yo'q.
  if (shouldHideMarketContacts(roles)) {
    return stripHiddenAuditChanges(
      projectMarketSideActors(projectOrderContactsForRoles(roles, response)),
    );
  }
  if (!isMarketOnly(roles)) return response;
  return mapTrackingEvents(response, () => true);
}

const isMarketSideActor = (actor: unknown): boolean =>
  isRecord(actor) &&
  typeof actor.role === 'string' &&
  MARKET_ROLES.includes(actor.role.toLowerCase());

const projectMarketSideActors = (response: unknown): unknown =>
  mapTrackingEvents(response, isMarketSideActor);

/** `actor` i `shouldProject` ga mos hodisalarda aktyor qisqartiriladi. */
function mapTrackingEvents(
  response: unknown,
  shouldProject: (actor: unknown) => boolean,
): unknown {
  const projectEvents = (events: unknown[]) =>
    events.map((event) =>
      isRecord(event) && 'actor' in event && shouldProject(event.actor)
        ? { ...event, actor: projectActor(event.actor) }
        : event,
    );
  if (Array.isArray(response)) return projectEvents(response);
  if (isRecord(response) && Array.isArray(response.data)) {
    return { ...response, data: projectEvents(response.data) };
  }
  return response;
}

const HIDDEN_AUDIT_FIELDS: ReadonlySet<string> = new Set([
  ...HIDDEN_OPERATOR_PHONE_FIELDS,
  ...HIDDEN_MARKET_CONTACT_FIELDS,
]);

/**
 * Ega 2026-12-08: o'zgarishdagi id kartasi (`old_ref` / `new_ref`) market
 * tomoniga tegishli bo'lsa (market yoki uning operatori) — telefon va login
 * maydonlarisiz (kontakt proyeksiyasi bilan bir qoida).
 */
const isMarketSideRef = (ref: Record<string, unknown>): boolean =>
  ref.kind === 'market' ||
  (typeof ref.role === 'string' &&
    MARKET_ROLES.includes(ref.role.toLowerCase()));

const projectAuditRef = (ref: unknown): unknown =>
  isRecord(ref) && isMarketSideRef(ref)
    ? Object.fromEntries(
        Object.entries(ref).filter(([key]) => !HIDDEN_AUDIT_FIELDS.has(key)),
      )
    : ref;

const projectAuditChange = (change: unknown): unknown => {
  if (!isRecord(change) || !(change.old_ref || change.new_ref)) return change;
  return {
    ...change,
    ...(change.old_ref ? { old_ref: projectAuditRef(change.old_ref) } : {}),
    ...(change.new_ref ? { new_ref: projectAuditRef(change.new_ref) } : {}),
  };
};

/**
 * Tarixdagi `audit.changes` — `{ field, old, new }` qatorlari. Kontakt
 * proyeksiyasi KALIT nomi bo'yicha o'chiradi, bu yerda esa maydon nomi
 * qiymatda — operator/market telefoni o'zgarishi alohida olib tashlanadi;
 * market tomonidagi id kartalari kontaktsiz qoladi.
 */
function stripHiddenAuditChanges(response: unknown): unknown {
  const strip = (events: unknown[]) =>
    events.map((event) => {
      if (!isRecord(event) || !isRecord(event.audit)) return event;
      const changes = event.audit.changes;
      if (!Array.isArray(changes)) return event;
      return {
        ...event,
        audit: {
          ...event.audit,
          changes: changes
            .filter(
              (c) => !(isRecord(c) && HIDDEN_AUDIT_FIELDS.has(String(c.field))),
            )
            .map(projectAuditChange),
        },
      };
    });
  if (Array.isArray(response)) return strip(response);
  if (isRecord(response) && Array.isArray(response.data)) {
    return { ...response, data: strip(response.data) };
  }
  return response;
}
