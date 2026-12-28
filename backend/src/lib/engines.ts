import { prisma } from "../db.js";

/** The libraries that can drive a WhatsApp session. */
export type Engine = "wwebjs" | "baileys";

export const DEFAULT_ENGINE: Engine = "wwebjs";

/**
 * Which engines this build can actually run. `baileys: true` is what unlocks
 * the switch on the /settings page (Phase 4 of docs/BAILEYS_PLAN.md); set it
 * back to false to stop new sessions from being created on Baileys. Sessions
 * that already run on it keep working either way.
 */
export const ENGINE_AVAILABLE: Record<Engine, boolean> = {
  wwebjs: true,
  baileys: true
};

export const NEW_SESSION_ENGINE_KEY = "newSessionEngine";

export function isEngine(value: unknown): value is Engine {
  return value === "wwebjs" || value === "baileys";
}

/** Stored preference, which may name an engine this build cannot run yet. */
export async function getStoredNewSessionEngine(): Promise<Engine> {
  const row = await prisma.setting.findUnique({ where: { key: NEW_SESSION_ENGINE_KEY } });
  return isEngine(row?.value) ? row.value : DEFAULT_ENGINE;
}

/** Engine to stamp on a session being created right now. */
export async function getNewSessionEngine(): Promise<Engine> {
  const stored = await getStoredNewSessionEngine();
  // Never hand out an engine the manager cannot start.
  return ENGINE_AVAILABLE[stored] ? stored : DEFAULT_ENGINE;
}

export async function setNewSessionEngine(engine: Engine): Promise<void> {
  await prisma.setting.upsert({
    where: { key: NEW_SESSION_ENGINE_KEY },
    update: { value: engine },
    create: { key: NEW_SESSION_ENGINE_KEY, value: engine }
  });
}
