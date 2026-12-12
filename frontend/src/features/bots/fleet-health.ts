/** Stack heartbeat and service observations for one bot, from the operations workspace read.
 *  Folded here from the removed Fleet page: the Bots page shows identity (boot id, sequence), heartbeat and
 *  restart counts beside each bot. Service-level detail and history stay in Operations. */

export type FleetService = { id: string; state: string; detail: string; restartCount: number | null; startedAt: string | null; observedAt: string | null };
export type FleetHealth = {
  state: string; mode: string; generatedAt: string;
  freshness: 'current' | 'stale';
  heartbeat: { state: string; bootId: string | null; lifecycleState: string | null; sequence: number | null };
  services: FleetService[]; expected: string[];
  restartExpected?: string[];
};

function current(timestamp: string | null, now: number): boolean {
  const age = timestamp === null ? NaN : now - Date.parse(timestamp);
  return age >= -5000 && age < 30_000;
}

const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown): string | null => typeof value === 'string' && value ? value : null;
const count = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;

export function paperHeartbeat(generatedAtMs: number | null, ownerState: string, now: number): { current: boolean; ageSeconds: number | null } {
  if (generatedAtMs === null || !Number.isSafeInteger(generatedAtMs) || generatedAtMs < 0 || generatedAtMs > now + 5000) return { current: false, ageSeconds: null };
  const ageSeconds = Math.max(0, (now - generatedAtMs) / 1000);
  return { current: ownerState === 'FRESH' && ageSeconds <= 30, ageSeconds };
}

/** Operations workspace → bot health. Rejects another bot's payload and a future or unstamped generation. */
export function projectFleetHealth(payload: unknown, bot: string, now: number): FleetHealth | null {
  const root = object(payload);
  const health = object(root.health);
  if (root.schema_version !== 1 || root.bot_name !== bot || health.schema_version !== 1) return null;
  const generatedAt = text(health.generated_at);
  if (!generatedAt || !Number.isFinite(Date.parse(generatedAt)) || Date.parse(generatedAt) > now + 5000) return null;
  const heartbeat = object(health.heartbeat);
  const stackCurrent = current(text(object(health.stack).observed_at), now);
  const restartExpected = health.restart_expected_services;
  const services = (Array.isArray(health.services) ? health.services : []).map(object).flatMap(row => {
    const id = text(row.id);
    const observedAt = text(row.observed_at);
    const restartCount = stackCurrent && current(observedAt, now) ? count(row.restart_count) : null;
    return id ? [{ id, state: text(row.state) ?? 'unavailable', detail: text(row.detail) ?? '', restartCount, startedAt: text(row.started_at), observedAt }] : [];
  });
  return {
    state: text(health.state) ?? 'unavailable', mode: text(health.mode) ?? 'intent unavailable', generatedAt,
    freshness: stackCurrent ? 'current' : 'stale',
    heartbeat: { state: text(heartbeat.state) ?? 'unavailable', bootId: text(heartbeat.boot_id), lifecycleState: text(heartbeat.lifecycle_state), sequence: count(heartbeat.sequence) },
    services, expected: (Array.isArray(health.expected_services) ? health.expected_services : []).filter((value): value is string => typeof value === 'string'),
    restartExpected: Array.isArray(restartExpected) && restartExpected.every(id => typeof id === 'string') ? restartExpected : undefined,
  };
}

/** Take one observation per Docker service, favoring the latest measured container. */
export function stackRestarts(healths: readonly (FleetHealth | null)[], now?: number): { services: number; expected: number; restarts: number; restarted: number } | null {
  const seen = new Map<string, FleetService>();
  const expected = new Set<string>();
  let read = false;
  for (const health of healths) {
    if (!health) continue;
    read = true;
    for (const id of health.restartExpected ?? health.expected) expected.add(id);
    for (const service of health.services) {
      if (!(health.restartExpected ?? health.expected).includes(service.id)) continue;
      if (health.freshness !== 'current' || !service.observedAt || (now != null && !current(service.observedAt, now))) continue;
      const prior = seen.get(service.id);
      if (!prior || compareServiceObservations(service, prior) > 0) seen.set(service.id, service);
    }
  }
  if (!read) return null;
  const counts = [...seen.values()].flatMap(service => service.restartCount === null ? [] : [service.restartCount]);
  return { services: counts.length, expected: expected.size, restarts: counts.reduce((total, value) => total + value, 0), restarted: counts.filter(value => value > 0).length };
}

function compareServiceObservations(next: FleetService, prior: FleetService): number {
  const stamp = (value: string | null) => Date.parse(value ?? '') || 0;
  return stamp(next.observedAt) - stamp(prior.observedAt)
    || stamp(next.startedAt) - stamp(prior.startedAt)
    || (next.restartCount ?? -1) - (prior.restartCount ?? -1);
}
