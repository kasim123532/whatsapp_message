import { prisma } from "./db.js";
import { baileysManager, PairingError } from "./engines/baileysManager.js";
import { whatsappEvents, type EngineHost } from "./engines/shared.js";
import type { WaClient } from "./engines/types.js";
import type { Engine } from "./lib/engines.js";
import { wwebjsManager } from "./engines/wwebjsManager.js";

export { whatsappEvents, PairingError };

type PendingLike = Parameters<typeof wwebjsManager.pendingDeadline>[0];

/**
 * The one WhatsApp entry point for routes, the scheduler and the server. Each
 * profile runs on the engine stamped in `Account.engine`; this forwards every
 * call to the manager of that engine and answers cross-engine questions for
 * them (docs/BAILEYS_PLAN.md, section 4.2).
 */
class EngineRouter implements EngineHost {
  private readonly managers = [baileysManager, wwebjsManager] as const;

  constructor() {
    // "Is the owner of this number alive?" and the janitor must see both engines.
    wwebjsManager.setHost(this);
    baileysManager.setHost(this);
  }

  async init() {
    // The wwebjs manager also resets stale CONNECTING rows and starts the janitor.
    await wwebjsManager.init();
    await baileysManager.init();
  }

  /** The manager that owns this profile: whoever is running it, else by its stored engine. */
  private async managerFor(id: string) {
    const running = this.managers.find((m) => m.isRunning(id) || m.isConnecting(id));
    if (running) return running;
    const row = await prisma.account.findUnique({ where: { id }, select: { engine: true } });
    return row?.engine === "baileys" ? baileysManager : wwebjsManager;
  }

  getClient(id: string): WaClient | undefined {
    return baileysManager.getClient(id) ?? wwebjsManager.getClient(id);
  }

  getQr(id: string): string | undefined {
    return baileysManager.getQr(id) ?? wwebjsManager.getQr(id);
  }

  getQrExpiresAt(id: string): number | undefined {
    return baileysManager.getQrExpiresAt(id) ?? wwebjsManager.getQrExpiresAt(id);
  }

  isRunning(id: string): boolean {
    return this.managers.some((m) => m.isRunning(id));
  }

  isLinking(id: string): boolean {
    return this.managers.some((m) => m.isLinking(id));
  }

  isConnecting(id: string): boolean {
    return this.managers.some((m) => m.isConnecting(id));
  }

  pendingDeadline(account: PendingLike): number | null {
    return wwebjsManager.pendingDeadline(account);
  }

  getDuplicate(id: string): { phone: string } | null {
    return baileysManager.getDuplicate(id) ?? wwebjsManager.getDuplicate(id);
  }

  async connect(id: string, mode: "manual" | "resume" = "manual"): Promise<void> {
    await (await this.managerFor(id)).connect(id, mode);
  }

  async disconnect(id: string, emitStatus = true): Promise<void> {
    await (await this.managerFor(id)).disconnect(id, emitStatus);
  }

  async logout(id: string): Promise<void> {
    await (await this.managerFor(id)).logout(id);
  }

  /**
   * Moves a profile to the other engine, keeping its row (counters, daily
   * limit, pacing, campaigns). Sessions cannot be converted between libraries,
   * so the old one is unlinked and wiped and the number needs one new scan.
   * Returns whether the old device was really unlinked on the phone: that is
   * only possible while its session is up.
   */
  async switchEngine(id: string, engine: Engine): Promise<{ unlinked: boolean }> {
    const from = await this.managerFor(id);
    // A session sitting on a QR has a client too, but nothing linked to unlink.
    const row = await prisma.account.findUnique({ where: { id }, select: { status: true } });
    const unlinked = row?.status === "CONNECTED" && from.getClient(id) !== undefined;
    await from.logout(id, true);
    this.removeSession(id);
    await prisma.account.update({
      where: { id },
      data: { engine, status: "DISCONNECTED", lastError: null }
    });
    console.log(`[WhatsApp] ${id} moved to ${engine}${unlinked ? "" : " (old device not unlinked: session was down)"}.`);
    return { unlinked };
  }

  /** Sessions held in memory right now, per engine. */
  liveCounts(): Record<Engine, number> {
    return { wwebjs: wwebjsManager.liveCount(), baileys: baileysManager.liveCount() };
  }

  async cancelConnect(id: string): Promise<number | null> {
    return (await this.managerFor(id)).cancelConnect(id);
  }

  async deleteAccount(id: string): Promise<void> {
    await (await this.managerFor(id)).deleteAccount(id);
    // A profile leaves nothing behind, whichever engine it ever ran on.
    this.removeSession(id);
  }

  /** Pairing code for linking from the phone itself. Baileys profiles only. */
  async requestPairingCode(id: string, phone: string): Promise<{ code: string; expiresAt: number }> {
    if ((await this.managerFor(id)) !== baileysManager) {
      throw new PairingError("Для этого профиля доступен только QR-код");
    }
    return baileysManager.requestPairingCode(id, phone);
  }

  sweepPending(): Promise<number> {
    return wwebjsManager.sweepPending();
  }

  async isLiveOwner(id: string, status: string): Promise<boolean> {
    return (await this.managerFor(id)).isLiveOwner(id, status);
  }

  removeSession(id: string): void {
    for (const m of this.managers) m.removeSession(id);
  }
}

export const wsManager = new EngineRouter();
export default wsManager;
