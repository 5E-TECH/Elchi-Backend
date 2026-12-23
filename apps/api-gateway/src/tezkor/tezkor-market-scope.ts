import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  GatewayTimeoutException,
} from '@nestjs/common';
import type { ClientProxy } from '@nestjs/microservices';
import { firstValueFrom, timeout, TimeoutError } from 'rxjs';
import { RMQ_GATEWAY_TIMEOUT, Roles } from '@app/common';
import {
  OPERATOR_MARKET_AMBIGUOUS_MESSAGE,
  OPERATOR_MARKET_FOREIGN_MESSAGE,
  canonicalMarketId,
  operatorReadMarkets,
  operatorReadMarketsPayload,
  pickOperatorMarket,
  resolveOperatorMarketScope,
} from '../auth/market-operator-market';
import {
  mapOrderCreateInProgress,
  readOrderCreateIdempotencyKey,
  resolveOrderCreateRequestId,
} from '../order-create/order-create-idempotency';

/** Elchi Tezkor do'kon kabineti rollari (M-*). */
export const TEZKOR_MARKET_ROLES = [
  Roles.MARKET,
  Roles.MARKET_OPERATOR,
] as const;

export interface TezkorJwtUser {
  sub: string;
  roles?: string[];
}

export const TEZKOR_IDEMPOTENCY_KEY_REQUIRED_MESSAGE =
  'Idempotency-Key sarlavhasi majburiy (1-255 belgi)';

/**
 * Elchi Tezkor (BE-02 PR-B) — do'kon doirasi. `market_id` HECH QACHON
 * tanadan olinmaydi: MARKET — token `sub`; MARKET_OPERATOR — faol a'zolik
 * (`?market_id=` faqat 2+ marketli operatorning doira ICHIDAN tanlovi).
 */
export async function tezkorWriteMarket(
  identityClient: Pick<ClientProxy, 'send'>,
  user: TezkorJwtUser,
  requested?: unknown,
): Promise<string> {
  const roles = Array.isArray(user?.roles) ? user.roles : [];
  if (roles.includes(Roles.MARKET)) {
    const id = canonicalMarketId(user?.sub);
    if (!id) throw new ForbiddenException('Market aniqlanmadi');
    return id;
  }
  if (!roles.includes(Roles.MARKET_OPERATOR)) {
    throw new ForbiddenException('Faqat do‘kon yoki uning operatori');
  }
  const pick = pickOperatorMarket(
    await resolveOperatorMarketScope(identityClient, user?.sub),
    requested,
    { ignoreRequestedWhenSingle: true },
  );
  if (pick.ok) return pick.marketId;
  if (pick.reason === 'unassigned') {
    throw new ForbiddenException(
      'Operator hech qaysi marketga biriktirilmagan',
    );
  }
  if (pick.reason === 'foreign') {
    throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
  }
  throw new BadRequestException(OPERATOR_MARKET_AMBIGUOUS_MESSAGE);
}

/** O'qish doirasi: `{ market_id }` yoki (2+ marketli operator) `{ market_ids }`. */
export async function tezkorReadMarkets(
  identityClient: Pick<ClientProxy, 'send'>,
  user: TezkorJwtUser,
  requested?: unknown,
): Promise<{ market_id: string } | { market_ids: string[] }> {
  const roles = Array.isArray(user?.roles) ? user.roles : [];
  if (roles.includes(Roles.MARKET)) {
    const id = canonicalMarketId(user?.sub);
    if (!id) throw new ForbiddenException('Market aniqlanmadi');
    return { market_id: id };
  }
  if (!roles.includes(Roles.MARKET_OPERATOR)) {
    throw new ForbiddenException('Faqat do‘kon yoki uning operatori');
  }
  const read = operatorReadMarkets(
    await resolveOperatorMarketScope(identityClient, user?.sub),
    requested,
  );
  if (read.ok) return operatorReadMarketsPayload(read);
  if (read.reason === 'foreign') {
    throw new ForbiddenException(OPERATOR_MARKET_FOREIGN_MESSAGE);
  }
  throw new ForbiddenException('Operator hech qaysi marketga biriktirilmagan');
}

/** Pul/status o'zgartiruvchi amal: `Idempotency-Key` majburiy → `idem:<user>:<sha256>`. */
export function tezkorRequestId(user: TezkorJwtUser, rawKey: unknown): string {
  const key = readOrderCreateIdempotencyKey(rawKey);
  if (!key) {
    throw new BadRequestException(TEZKOR_IDEMPOTENCY_KEY_REQUIRED_MESSAGE);
  }
  return resolveOrderCreateRequestId(user?.sub, key);
}

/** RMQ yuborish: timeout → 504, `in_progress` → aniq 409. */
export async function tezkorSend(
  client: Pick<ClientProxy, 'send'>,
  cmd: string,
  payload: object,
  serviceLabel = 'Buyurtma',
): Promise<unknown> {
  try {
    return await firstValueFrom(
      client.send({ cmd }, payload).pipe(timeout(RMQ_GATEWAY_TIMEOUT)),
    );
  } catch (error: unknown) {
    if (error instanceof TimeoutError) {
      throw new GatewayTimeoutException(
        `${serviceLabel} xizmati vaqtida javob bermadi (timeout)`,
      );
    }
    const mapped = mapOrderCreateInProgress(error);
    if (mapped instanceof ConflictException) throw mapped;
    throw error;
  }
}
