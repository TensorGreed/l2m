/**
 * Webhook idempotency rows, shared by both stores. A pending row that guards a run records its holder as its result:
 * a JSON text starting with WEBHOOK_PENDING_HOLDER_PREFIX (services/webhook-idempotency.ts builds it). Such a row is not
 * deleted when its lease runs out, only once it is older than WEBHOOK_PENDING_RUN_MAX_AGE_MS (the result window: as
 * long as a key was ever kept before leases).
 */
export const WEBHOOK_PENDING_HOLDER_PREFIX = '{"__pending":';
export const WEBHOOK_PENDING_RUN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
