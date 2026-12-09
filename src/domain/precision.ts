import { randomUUID } from "node:crypto";

/**
 * Returns the number of decimal places implied by a tick size (e.g. 0.01 -> 2, 1e-8 -> 8).
 */
export function decimalsFromTick(tick: number): number {
  if (!Number.isFinite(tick) || tick <= 0) {
    throw new Error(`Invalid tick: ${tick}`);
  }
  const str = tick.toString().toLowerCase();
  if (str.includes("e-")) {
    const exp = Number(str.split("e-")[1]);
    return Number.isFinite(exp) ? exp : 8;
  }
  const dot = str.indexOf(".");
  return dot === -1 ? 0 : str.length - dot - 1;
}

function normalizeFloat(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

export function floorToTick(value: number, tick: number): number {
  const decimals = decimalsFromTick(tick);
  const factor = 10 ** decimals;
  const tickInt = Math.round(tick * factor);
  const valInt = Math.floor((value + 1e-12) * factor);
  const flooredInt = Math.floor(valInt / tickInt) * tickInt;
  return normalizeFloat(flooredInt / factor, decimals);
}

export function ceilToTick(value: number, tick: number): number {
  const decimals = decimalsFromTick(tick);
  const factor = 10 ** decimals;
  const tickInt = Math.round(tick * factor);
  const valInt = Math.ceil((value - 1e-12) * factor);
  const ceiledInt = Math.ceil(valInt / tickInt) * tickInt;
  return normalizeFloat(ceiledInt / factor, decimals);
}

export function roundToTick(value: number, tick: number): number {
  const decimals = decimalsFromTick(tick);
  const factor = 10 ** decimals;
  const tickInt = Math.round(tick * factor);
  const valInt = Math.round(value * factor);
  const roundedInt = Math.round(valInt / tickInt) * tickInt;
  return normalizeFloat(roundedInt / factor, decimals);
}

/**
 * Generates a unique external_id <= 36 chars prefixed with BOT_ID_PREFIX so
 * bot orders are strictly isolated from manual orders on Ripio.
 */
export function generateBotExternalId(prefix: string): string {
  const cleanPrefix = prefix.replace(/[^a-zA-Z0-9_]/g, "").slice(0, 12);
  const shortUuid = randomUUID().replace(/-/g, "").slice(0, 16);
  return `${cleanPrefix}-${shortUuid}`;
}

export function isBotExternalId(externalId: string | null | undefined, prefix: string): boolean {
  if (!externalId) return false;
  return externalId.startsWith(`${prefix}-`);
}
