import type { FastifyReply, FastifyRequest } from 'fastify';
import { BusyError } from '../errors.js';

/**
 * #1410 OR19 — a fixed-window request budget per key, held in this app
 * instance's memory.
 *
 * Hand-rolled rather than a plugin dependency because the need is this narrow:
 * a handful of routes, one local principal today, and a budget measured per
 * owner. Fixed windows can admit up to twice `max` across a window boundary;
 * that is accepted, as the limit is a brake on runaway clients, not a quota.
 *
 * The map holds one entry per key that has called within its window. Keys are
 * owner ids, so it is bounded by the number of owners; an expired entry is
 * replaced on that key's next call.
 */
export interface RateLimit {
  max: number;
  windowMs: number;
}

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterMs: number };

export interface RateLimiter {
  take(key: string): RateLimitDecision;
}

export function createRateLimiter(limit: RateLimit, now: () => number = Date.now): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  return {
    take(key) {
      const at = now();
      const current = windows.get(key);
      if (current === undefined || at - current.start >= limit.windowMs) {
        windows.set(key, { start: at, count: 1 });
        return { allowed: true };
      }
      if (current.count < limit.max) {
        current.count += 1;
        return { allowed: true };
      }
      return { allowed: false, retryAfterMs: current.start + limit.windowMs - at };
    },
  };
}

/**
 * Spends one call of the caller's budget, or refuses with 429 `busy` and a
 * `Retry-After` in whole seconds (RFC 9110 §10.2.3). Keyed on the principal's
 * `ownerId`, so owners never spend each other's budget. Call it FIRST in the
 * handler, before the body is parsed, so a refused call costs nothing.
 */
export function takeRateLimit(
  limiter: RateLimiter,
  request: FastifyRequest,
  reply: FastifyReply,
): void {
  const decision = limiter.take(request.principal.ownerId);
  if (decision.allowed) return;
  const seconds = Math.max(1, Math.ceil(decision.retryAfterMs / 1000));
  reply.header('Retry-After', String(seconds));
  throw new BusyError(
    `Too many connection tests and previews in a short time. Try again in ${seconds} s.`,
  );
}
