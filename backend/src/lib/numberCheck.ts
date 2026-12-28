import { prisma } from "../db.js";
import { wsManager } from "../whatsapp.js";
import type { WaClient } from "../engines/types.js";

// Which account looks numbers up in WhatsApp (WaClient.isRegistered).
// CHECK_ACCOUNT — full number or its last digits. When set, every check
// (contacts page and the pre-send check in campaigns) goes through that
// account only, so sending accounts never do mass lookups of unknown numbers.
// When empty, any connected account is used (old behaviour).

const digits = (v: string | undefined) => (v ?? "").replace(/\D/g, "");

export function checkAccountSetting(): string {
  return digits(process.env.CHECK_ACCOUNT);
}

export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).then(
    (v) => {
      clearTimeout(timer);
      return v as T;
    },
    (e) => {
      clearTimeout(timer);
      throw e;
    }
  );
}

// DB rows can say CONNECTED while the browser behind them is gone, stuck on
// the loading screen or hung. Such a client takes every isRegistered call
// into a timeout, so each one is probed (WA state + own number known) before
// it gets any checks. Probe results are cached briefly.
const PROBE_TIMEOUT_MS = 4000;
const PROBE_TTL_MS = 60_000;
const probeCache = new WeakMap<object, { ok: boolean; at: number }>();

export function markClient(client: object, ok: boolean) {
  probeCache.set(client, { ok, at: Date.now() });
}

async function isClientHealthy(client: WaClient): Promise<boolean> {
  const cached = probeCache.get(client);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.ok;
  let ok = false;
  try {
    ok = await withTimeout(client.isHealthy(), PROBE_TIMEOUT_MS, "probe timed out");
  } catch {
    ok = false;
  }
  markClient(client, ok);
  return ok;
}

/**
 * Responsive clients allowed to check numbers: only the CHECK_ACCOUNT
 * profile when it is set, otherwise every connected account.
 */
export async function getCheckClients(): Promise<WaClient[]> {
  const only = checkAccountSetting();
  const accounts = await prisma.account.findMany({
    where: { status: "CONNECTED", ...(only ? { phone: { endsWith: only } } : {}) },
    select: { id: true }
  });
  const candidates = accounts
    .map((acc) => wsManager.getClient(acc.id))
    .filter((c): c is NonNullable<typeof c> => !!c);
  if (only && candidates.length > 1) {
    console.warn(`[NumberCheck] ${candidates.length} profiles end with ${only}; set the full number in CHECK_ACCOUNT.`);
  }
  const healthy = await Promise.all(candidates.map((c) => isClientHealthy(c)));
  return candidates.filter((_, i) => healthy[i]);
}
