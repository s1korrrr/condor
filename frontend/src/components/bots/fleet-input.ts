import { displayBotName } from '@/features/trading-visuals/sources';
import type { FleetBotInput } from '@/features/bots/fleet-tiles';
import type { OwnerReads } from './BotsRoster';
import type { FleetSummaryCards } from './FleetStrip';
import type { BotsPageResponse } from '@/lib/api';
import { safeStatus } from '@/lib/bot-monitoring';

export function fleetInput(bot: string, reads: OwnerReads | undefined, page?: BotsPageResponse, summary?: FleetSummaryCards | null): FleetBotInput {
  const owner = page?.bots.find(item => item.bot_name === bot);
  return {
    bot, name: displayBotName(bot), status: safeStatus(owner ? owner.status : reads?.status),
    statusAtMs: owner ? typeof owner.status_received_at === 'number' ? owner.status_received_at * 1000 : null : reads?.statusAtMs,
    statusThresholdSeconds: owner ? owner.status_stale_after_seconds : reads?.statusThresholdSeconds,
    summary: summary?.cards[bot], summaryGeneratedAt: summary?.generatedAtMs, controller: reads?.controller,
    view: reads?.view ?? null, holdings: reads?.holdings ?? null, quant: reads?.quant ?? null, cycles: reads?.cycles ?? null,
    execution: reads?.execution ?? null, health: reads?.health ?? null, fillTotals: reads?.fillTotals ?? null,
  };
}
