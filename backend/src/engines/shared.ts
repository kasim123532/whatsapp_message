import { EventEmitter } from "events";
import path from "path";
import { prisma } from "../db.js";

/**
 * Things both session engines (whatsapp-web.js and Baileys) need to agree on.
 * See docs/BAILEYS_PLAN.md, section 4.2.
 */

/** One bus for both engines; server.ts forwards it to the dashboard WebSocket. */
export const whatsappEvents = new EventEmitter();

/**
 * How long a profile may sit on the QR screen without anyone scanning it before
 * the session behind it is torn down. WhatsApp itself rotates the code roughly
 * every 20s; this is the outer bound on the whole attempt.
 */
export const QR_WINDOW_MS = Number(process.env.QR_WINDOW_MS) || 3 * 60 * 1000;

/**
 * Grace period after the QR window closes. The profile row survives this long
 * with its session already gone so the dashboard can offer "обновить код" to an
 * operator who was slow; after that the janitor deletes it. A never-linked
 * profile therefore lives QR_WINDOW_MS + PENDING_GRACE_MS from its last attempt.
 */
export const PENDING_GRACE_MS = Number(process.env.PENDING_GRACE_MS) || 2 * 60 * 1000;

/** How long a rejected duplicate stays visible to the person who scanned it. */
export const DUPLICATE_MEMORY_MS = 60 * 60 * 1000;

/** Time allowed between the scan and the first full sync; loading progress restarts it. */
export const LINKING_TIMEOUT_MS = Number(process.env.LINKING_TIMEOUT_MS) || 5 * 60 * 1000;

/**
 * A logout/ban is usually permanent (needs a fresh QR), but a flaky network can
 * also surface a spurious one. So retry a few times with backoff, then park
 * the account instead of looping forever.
 */
export const LOGOUT_MAX_RETRIES = Number(process.env.LOGOUT_MAX_RETRIES) || 3;
export const LOGOUT_RETRY_BACKOFF_MS = [5000, 15000, 60000];

/** lastError of a profile whose number moved to a newer profile. */
export const MOVED_ERROR = "Номер перепривязан к другому профилю";

/** Reasons that mean the stored session itself is dead and only a fresh QR helps. */
export function isSessionLostReason(reason: unknown): boolean {
  return typeof reason === "string" && /logout|unpair|unlink|removed|отвязан/i.test(reason);
}

export const SESSIONS_ROOT = path.resolve("./sessions");

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * What a manager may ask about profiles it does not own. The router implements
 * it over both engines, so "is the owner of this number alive?" gets the right
 * answer when the owner runs on the other engine.
 */
export interface EngineHost {
  isRunning(id: string): boolean;
  isConnecting(id: string): boolean;
  /** Whether the profile already holding a number really is linked right now. */
  isLiveOwner(id: string, status: string): Promise<boolean>;
  disconnect(id: string, emitStatus?: boolean): Promise<void>;
  removeSession(id: string): void;
}

/**
 * The scanned number may still belong to an older profile in the list. If that
 * one is dead, move the number, its counters (the daily limit must survive a
 * re-link) and its campaigns to `id`. Returns false when the owner is alive.
 */
export async function takeOverPhone(id: string, phone: string, host: EngineHost): Promise<boolean> {
  const old = await prisma.account.findUnique({ where: { phone } });
  if (!old || old.id === id) return true;
  if (await host.isLiveOwner(old.id, old.status)) return false;
  console.log(`[WhatsApp] Moving number from dead profile ${old.id} to ${id}.`);
  await host.disconnect(old.id, false);
  host.removeSession(old.id);

  const campaigns = await prisma.campaign.findMany({
    where: { accountIds: { contains: old.id } }
  });
  const fresh = await prisma.account.findUniqueOrThrow({ where: { id } });
  await prisma.$transaction([
    prisma.account.update({
      where: { id: old.id },
      data: { phone: null, isDraft: false, lastError: MOVED_ERROR, todaySent: 0, totalSent: 0 }
    }),
    prisma.account.update({
      where: { id },
      data: {
        phone,
        todaySent: old.todaySent,
        todaySentDay: old.todaySentDay,
        totalSent: fresh.totalSent + old.totalSent,
        nextAvailableAt: old.nextAvailableAt,
        dailyLimit: fresh.dailyLimit || old.dailyLimit
      }
    }),
    ...campaigns.map((c) => {
      const ids = (JSON.parse(c.accountIds) as string[]).map((a) => (a === old.id ? id : a));
      return prisma.campaign.update({
        where: { id: c.id },
        data: { accountIds: JSON.stringify([...new Set(ids)]) }
      });
    })
  ]);
  whatsappEvents.emit("status", { id: old.id, status: "DISCONNECTED", phone: null, error: MOVED_ERROR });
  return true;
}
