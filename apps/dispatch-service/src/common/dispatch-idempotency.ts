import type { RmqContext } from '@nestjs/microservices';
import { createHash } from 'node:crypto';
import {
  executeAndAck,
  executeIdempotent,
  type IdempotencyService,
  type RmqService,
} from '@app/common';

/** Gateway `Idempotency-Key` shakli (`tezkorRequestId`). */
export const DISPATCH_CLIENT_REQUEST_ID_RE = /^idem:\d{1,19}:[0-9a-f]{64}$/;
/** Lease gateway 8 s timeout'idan uzun — ishlayotgan takrorni egallamaydi. */
export const DISPATCH_OP_LEASE_MS = 30_000;

/** So'rov tanasining barmoq izi (kalit boshqa tana bilan — 422). */
export function dispatchPayloadFingerprint(payload: unknown): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.keys(value as Record<string, unknown>)
          .filter(
            (key) =>
              key !== 'request_id' && key !== 'requester' && key !== 'trace_id',
          )
          .sort()
          .map((key) => [key, stable((value as Record<string, unknown>)[key])]),
      );
    }
    return value ?? null;
  };
  return createHash('sha256')
    .update(JSON.stringify(stable(payload ?? null)))
    .digest('hex')
    .slice(0, 32);
}

/**
 * Elchi Tezkor (BE-03 PR-A) — status o'zgartiradigan dispatch RPC'lari
 * (smena, tanaffus, pauza): `request_id` (`idem:<user>:<sha256>`) bo'lsa —
 * `executeIdempotent` (takror — keshdagi javob, ishlayotgani — 409, boshqa
 * tana — 422); bo'lmasa — oddiy `executeAndAck`.
 */
export function runDispatchIdempotent<T>(
  rmqService: RmqService,
  idempotency: IdempotencyService,
  context: RmqContext,
  pattern: string,
  payload: { request_id?: unknown; courier_id?: unknown; id?: unknown },
  handler: () => Promise<T> | T,
): Promise<T> {
  const requestId = payload?.request_id;
  if (
    typeof requestId !== 'string' ||
    !DISPATCH_CLIENT_REQUEST_ID_RE.test(requestId)
  ) {
    return executeAndAck(rmqService, context, handler);
  }
  const rawSubject = payload?.id ?? payload?.courier_id;
  const subject =
    typeof rawSubject === 'string' || typeof rawSubject === 'number'
      ? String(rawSubject)
      : '';
  return executeIdempotent(
    rmqService,
    idempotency,
    context,
    {
      requestId,
      pattern,
      keyPrefix: 'tezkor',
      binding: `${pattern}:${subject}:${dispatchPayloadFingerprint(
        payload,
      )}`.slice(0, 128),
      reclaimFailed: true,
      markReplay: true,
      inProgressConflict: true,
      ackOnFailure: true,
      leaseMs: DISPATCH_OP_LEASE_MS,
    },
    handler,
  );
}
