import { displayBotName } from '@/features/trading-visuals/sources';
import type { FleetBotInput } from '@/features/bots/fleet-tiles';
import type { OwnerReads } from './BotsRoster';
import type { FleetSummaryCards } from './FleetStrip';
import type { BotsPageResponse } from '@/lib/api';

export function fleetInput(bot: string, reads: OwnerReads | undefined, page?: BotsPageResponse, summary?: FleetSummaryCards | null): FleetBotInput {
  return {
    bot, name: displayBotName(bot), status: page?.bots.find(item => item.bot_name === bot)?.status ?? reads?.status ?? null,
    summary: summary?.cards[bot], summaryGeneratedAt: summary?.generatedAtMs, controller: reads?.controller,
    view: reads?.view ?? null, holdings: reads?.holdings ?? null, quant: reads?.quant ?? null, cycles: reads?.cycles ?? null,
    execution: reads?.execution ?? null, health: reads?.health ?? null, fillTotals: reads?.fillTotals ?? null,
  };
}
