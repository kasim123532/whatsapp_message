import fs from "fs";
import path from "path";
import qrcode from "qrcode";
import { prisma } from "../db.js";
import { parseProxy } from "../lib/proxy.js";
import { BaileysClient, phoneOfJid } from "./baileysClient.js";
import { Close, isLinked, loadBaileys, type AuthHandle, type BaileysLib, type ConnectionUpdate, type Sock } from "./baileysLib.js";
import {
  DUPLICATE_MEMORY_MS,
  LINKING_TIMEOUT_MS,
  LOGOUT_MAX_RETRIES,
  LOGOUT_RETRY_BACKOFF_MS,
  PENDING_GRACE_MS,
  QR_WINDOW_MS,
  SESSIONS_ROOT,
  isSessionLostReason,
  sleep,
  takeOverPhone,
  whatsappEvents,
  type EngineHost
} from "./shared.js";
import type { WaClient } from "./types.js";

/**
 * WhatsApp sessions over Baileys (linked-device WebSocket, no browser).
 * Same public surface and the same events as the whatsapp-web.js manager, so
 * the router in ../whatsapp.ts can forward to either. docs/BAILEYS_PLAN.md,
 * sections 4.2 and 4.3.
 */

/** First reconnect delay after a dropped connection; doubles up to the cap. */
const RECONNECT_BASE_MS = Number(process.env.BAILEYS_RECONNECT_BASE_MS) || 2000;
const RECONNECT_MAX_MS = Number(process.env.BAILEYS_RECONNECT_MAX_MS) || 60_000;
/** Failed reconnects in a row before the dashboard is told the profile is offline. */
const RECONNECT_WARN_AFTER = 3;
/** A connection that lasted this long counts as healthy and resets the backoff. */
const STABLE_MS = Number(process.env.BAILEYS_STABLE_MS) || 30_000;
/** Gap between sessions resumed at boot, so they do not all reconnect at once. */
const RESUME_STAGGER_MS = Number(process.env.BAILEYS_RESUME_STAGGER_MS) || 2000;
/** How long to wait for a socket to close before moving on. */
const END_TIMEOUT_MS = 5000;

/** Pairing codes one login attempt may ask for, and the pause between two requests. */
const PAIRING_MAX_REQUESTS = 5;
const PAIRING_MIN_GAP_MS = 15_000;

/** A refusal the person at the link can do something about; `status` is the HTTP code to answer with. */
export class PairingError extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}

const RECONNECTING_ERROR = "Нет связи с WhatsApp — идёт переподключение";

interface Session {
  id: string;
  gen: number;
  mode: "manual" | "resume";
  lib: BaileysLib;
  auth: AuthHandle;
  agent: unknown;
  sock: Sock | null;
  /** Bumped for every new socket and on teardown: events of older sockets are ignored. */
  epoch: number;
  open: boolean;
  openedAt: number;
  /** Reached `open` at least once since connect(). */
  ready: boolean;
  /** Scanned, pairing in progress: the QR is used up. */
  linking: boolean;
  qrShown: boolean;
  reconnects: number;
  reconnectTimer: NodeJS.Timeout | null;
  /** The profile is shown as offline in the dashboard until it reconnects. */
  warned: boolean;
  pairingRequests: number;
  lastPairingAt: number;
  savedName: string | null;
  client: BaileysClient;
}

interface QrState {
  dataUrl: string;
  expiresAt: number;
}

function closeCode(error: unknown): number | undefined {
  const code = (error as { output?: { statusCode?: unknown } } | undefined)?.output?.statusCode;
  return typeof code === "number" ? code : undefined;
}

function closeText(error: unknown): string {
  return error instanceof Error ? error.message : error ? String(error) : "";
}

export class BaileysManager {
  private host: EngineHost = this;
  private sessions = new Map<string, Session>();
  private qrs = new Map<string, QrState>();
  private deadlines = new Map<string, NodeJS.Timeout>();
  /** ids whose connect() is still loading credentials; a second connect() is refused. */
  private pending = new Set<string>();
  /** Monotonic generation per account, bumped on every connect/disconnect. */
  private generation = new Map<string, number>();
  private logoutRetries = new Map<string, number>();
  private logoutTimers = new Map<string, NodeJS.Timeout>();
  private linking = new Set<string>();
  /** Sessions WhatsApp has revoked; the folder is wiped before the next QR login. */
  private deadSessions = new Set<string>();
  private duplicates = new Map<string, { phone: string; at: number }>();
  /** Lost once, recovery in progress. Reported only if the recovery fails too. */
  private unlinkSuspects = new Map<string, string>();
  private resumeTimers = new Set<NodeJS.Timeout>();

  constructor(private readonly loadLib: () => Promise<BaileysLib> = loadBaileys) {}

  setHost(host: EngineHost) {
    this.host = host;
  }

  /** Sockets currently held, for the memory line on /settings. */
  liveCount(): number {
    return this.sessions.size;
  }

  /** Resumes every linked Baileys profile. Runs after the wwebjs manager's init(). */
  async init() {
    const active = await prisma.account.findMany({ where: { status: "CONNECTED", engine: "baileys" } });
    const resumable = active.filter((acc) => this.hasSession(acc.id));
    const orphaned = active.filter((acc) => !this.hasSession(acc.id));

    if (orphaned.length > 0) {
      await prisma.account.updateMany({
        where: { id: { in: orphaned.map((a) => a.id) } },
        data: { status: "DISCONNECTED" }
      });
      console.log(`[Baileys] ${orphaned.length} accounts lost their session folder, marked disconnected.`);
    }

    if (resumable.length === 0) return;
    console.log(`[Baileys] Auto-connecting ${resumable.length} accounts...`);
    resumable.forEach((acc, i) => {
      const timer = setTimeout(() => {
        this.resumeTimers.delete(timer);
        this.connect(acc.id, "resume").catch((err) =>
          console.error(`[Baileys] Failed to auto-connect ${acc.id}:`, err)
        );
      }, i * RESUME_STAGGER_MS);
      this.resumeTimers.add(timer);
    });
  }

  /** Only while the socket is open: a profile that is reconnecting must not be given sends. */
  getClient(id: string): WaClient | undefined {
    const session = this.sessions.get(id);
    return session?.open ? session.client : undefined;
  }

  getQr(id: string): string | undefined {
    return this.qrs.get(id)?.dataUrl;
  }

  getQrExpiresAt(id: string): number | undefined {
    return this.qrs.get(id)?.expiresAt;
  }

  isRunning(id: string): boolean {
    return this.sessions.has(id);
  }

  isLinking(id: string): boolean {
    return this.linking.has(id);
  }

  isConnecting(id: string): boolean {
    return this.pending.has(id);
  }

  private nextGen(id: string): number {
    const gen = (this.generation.get(id) ?? 0) + 1;
    this.generation.set(id, gen);
    return gen;
  }

  private currentGen(id: string): number {
    return this.generation.get(id) ?? 0;
  }

  /** True while this socket is still the one in charge of its profile. */
  private isLive(session: Session, epoch: number): boolean {
    return (
      session.gen === this.currentGen(session.id) &&
      this.sessions.get(session.id) === session &&
      session.epoch === epoch
    );
  }

  /**
   * "manual": an operator is waiting for a QR. "resume": the server reconnects a
   * stored session by itself; nobody is there to scan, so a QR means it is dead.
   */
  async connect(id: string, mode: "manual" | "resume" = "manual"): Promise<void> {
    if (mode === "manual") {
      // An automatic retry must not fire in the middle of an operator's login.
      this.clearLogoutTimer(id);
      this.logoutRetries.delete(id);
    }
    if (this.sessions.has(id)) return;
    if (this.pending.has(id)) throw new Error("Already connecting");

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) throw new Error("Account not found");
    if (this.sessions.has(id)) return;
    if (this.pending.has(id)) throw new Error("Already connecting");

    console.log(`[Baileys] Connecting ${id} (${mode})...`);
    this.pending.add(id);
    const gen = this.nextGen(id);
    try {
      // Credentials WhatsApp has revoked only ever log out again.
      const revoked =
        this.deadSessions.has(id) || account.status === "BANNED" || isSessionLostReason(account.lastError);
      if (mode === "manual" && revoked) {
        console.log(`[Baileys] Wiping revoked session of ${id} before a new QR login.`);
        this.removeSession(id);
        this.deadSessions.delete(id);
      }

      if (mode === "manual") {
        await prisma.account.updateMany({
          where: { id },
          data: { status: "CONNECTING", lastError: null, lastAttemptAt: new Date() }
        });
        this.emitStatus(id, "CONNECTING");
      }
      // A resumed profile keeps its stored status: if the process restarts in
      // the middle of a reconnect, init() must still find it and try again.

      const lib = await this.loadLib();
      let agent: unknown;
      if (account.proxy) {
        const proxy = parseProxy(account.proxy);
        if (!proxy) throw new Error(`Не удалось разобрать прокси: ${account.proxy}`);
        agent = await lib.proxyAgent(proxy);
      }
      let auth = await lib.authState(this.sessionDir(id));
      if (gen !== this.currentGen(id)) return; // stopped while loading

      // An abandoned pairing-code attempt leaves a number in the credentials
      // that WhatsApp never accepted. Logging in with those only fails, so a
      // new attempt starts clean.
      if (mode === "manual" && auth.state.creds.me && !isLinked(auth)) {
        console.log(`[Baileys] Dropping half-finished pairing of ${id}.`);
        this.removeSession(id);
        auth = await lib.authState(this.sessionDir(id));
        if (gen !== this.currentGen(id)) return;
      }

      if (mode === "resume" && !isLinked(auth)) {
        await this.sessionLost(id, gen);
        return;
      }

      const session: Session = {
        id,
        gen,
        mode,
        lib,
        auth,
        agent,
        sock: null,
        epoch: 0,
        open: false,
        openedAt: 0,
        ready: false,
        linking: false,
        qrShown: false,
        reconnects: 0,
        reconnectTimer: null,
        warned: false,
        pairingRequests: 0,
        lastPairingAt: 0,
        savedName: account.name,
        client: new BaileysClient({
          current: () => (session.open ? session.sock : null),
          ownId: () => session.sock?.user?.id ?? (isLinked(session.auth) ? session.auth.state.creds.me?.id : undefined)
        })
      };
      this.sessions.set(id, session);
      // Only a profile that still has to be scanned is on the QR clock.
      if (!isLinked(auth)) this.armDeadline(id, gen);
      this.openSocket(session);
    } catch (err) {
      if (gen !== this.currentGen(id)) return;
      console.error(`[Baileys] Could not start ${id}:`, err);
      const corrupt = (err as { name?: string })?.name === "AuthFileCorruptError";
      if (corrupt) this.deadSessions.add(id);
      const message = corrupt
        ? "Сохранённая сессия повреждена — отсканируйте QR заново"
        : err instanceof Error && err.message
          ? err.message
          : "Не удалось запустить сессию";
      await this.fail(id, message, "DISCONNECTED", gen);
    } finally {
      this.pending.delete(id);
    }
  }

  private openSocket(session: Session) {
    const epoch = ++session.epoch;
    session.open = false;
    const sock = session.lib.makeSocket({
      auth: session.auth.state,
      agent: session.agent,
      getMessage: (msgId) => session.client.sentMessage(msgId)
    });
    session.sock = sock;

    // Credentials change on every handshake and must reach the disk each time,
    // even from a socket that has just been replaced.
    sock.ev.on("creds.update", () => {
      session.auth.saveCreds().catch((err) => console.error(`[Baileys] Could not save creds of ${session.id}:`, err));
      if (this.isLive(session, epoch)) void this.syncName(session);
    });

    sock.ev.on("connection.update", (update) => {
      if (!this.isLive(session, epoch)) return;
      this.onUpdate(session, epoch, update).catch((err) =>
        console.error(`[Baileys] connection.update handler failed for ${session.id}:`, err)
      );
    });
  }

  private async onUpdate(session: Session, epoch: number, update: ConnectionUpdate) {
    if (update.qr) await this.onQr(session, epoch, update.qr);
    if (!this.isLive(session, epoch)) return;
    if (update.isNewLogin) this.markLinking(session);
    if (update.connection === "open") await this.onOpen(session, epoch);
    else if (update.connection === "close") await this.onClose(session, epoch, update.lastDisconnect?.error);
  }

  private async onQr(session: Session, epoch: number, qr: string) {
    const { id, gen } = session;
    if (session.mode === "resume") {
      await this.sessionLost(id, gen);
      return;
    }
    if (session.linking) {
      // A QR after the scan means the pairing fell through and needs a new scan.
      session.linking = false;
      this.linking.delete(id);
      this.armDeadline(id, gen);
    }
    try {
      const dataUrl = await qrcode.toDataURL(qr);
      if (!this.isLive(session, epoch) || session.linking || session.open) return;
      // Baileys rotates the code itself; the countdown is the whole QR window,
      // the same as for whatsapp-web.js profiles.
      const expiresAt = this.qrs.get(id)?.expiresAt ?? Date.now() + QR_WINDOW_MS;
      this.qrs.set(id, { dataUrl, expiresAt });
      session.qrShown = true;
      whatsappEvents.emit("qr", { id, qr: dataUrl, expiresAt });
    } catch (err) {
      console.error("[Baileys] Error generating QR Data URL:", err);
    }
  }

  /**
   * Link without a camera: WhatsApp shows a prompt on the phone that owns
   * `phone`, and the person types the returned code there. For someone who
   * opened the invite link on the very phone they are linking. The login then
   * continues exactly like a scan (linking, 515, open).
   */
  async requestPairingCode(id: string, phone: string): Promise<{ code: string; expiresAt: number }> {
    const digits = phone.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) throw new PairingError("Введите номер полностью, с кодом страны", 400);
    const session = this.sessions.get(id);
    // WhatsApp only accepts the request once the socket has been offered a QR.
    if (!session || !session.sock || !session.qrShown || session.linking || isLinked(session.auth)) {
      throw new PairingError("Код пока не готов — дождитесь QR-кода или обновите его");
    }
    const now = Date.now();
    if (session.pairingRequests >= PAIRING_MAX_REQUESTS) {
      throw new PairingError("Слишком много попыток — обновите код и попробуйте снова", 429);
    }
    if (now - session.lastPairingAt < PAIRING_MIN_GAP_MS) {
      throw new PairingError("Подождите несколько секунд перед новым кодом", 429);
    }
    // Same rule as for a scan, but before the phone is bothered at all.
    const owner = await prisma.account.findUnique({ where: { phone: digits } });
    if (owner && owner.id !== id && (await this.host.isLiveOwner(owner.id, owner.status))) {
      throw new PairingError("Этот номер уже подключён — привязывать его повторно не нужно");
    }
    if (this.sessions.get(id) !== session || !session.sock) {
      throw new PairingError("Код пока не готов — дождитесь QR-кода или обновите его");
    }
    session.pairingRequests++;
    session.lastPairingAt = now;
    const code = await session.sock.requestPairingCode(digits);
    // Typing a code takes longer than pointing a camera: restart the window.
    const expiresAt = Date.now() + QR_WINDOW_MS;
    const qr = this.qrs.get(id);
    if (qr) this.qrs.set(id, { ...qr, expiresAt });
    this.armDeadline(id, session.gen);
    console.log(`[Baileys] Pairing code issued for ${id} (+…${digits.slice(-4)})`);
    return { code, expiresAt };
  }

  private markLinking(session: Session) {
    const { id, gen } = session;
    if (session.linking || session.ready) return;
    session.linking = true;
    console.log(`[Baileys] QR scanned for ${id}, pairing...`);
    this.linking.add(id);
    this.qrs.delete(id);
    this.clearDeadline(id);
    const timer = setTimeout(() => {
      this.deadlines.delete(id);
      if (gen !== this.currentGen(id) || session.ready) return;
      console.warn(`[Baileys] ${id} was scanned but never became ready`);
      void this.fail(id, "Не удалось завершить привязку после сканирования — попробуйте ещё раз", "DISCONNECTED", gen);
    }, LINKING_TIMEOUT_MS);
    this.deadlines.set(id, timer);
    whatsappEvents.emit("linking", { id });
  }

  private async onOpen(session: Session, epoch: number) {
    const { id, gen } = session;
    session.open = true;
    session.openedAt = Date.now();
    session.ready = true;
    session.linking = false;
    session.warned = false;
    this.linking.delete(id);
    this.deadSessions.delete(id);
    this.unlinkSuspects.delete(id);
    this.clearDeadline(id);
    this.qrs.delete(id);
    this.logoutRetries.delete(id);
    this.clearLogoutTimer(id);

    const me = session.sock?.user ?? session.auth.state.creds.me;
    const realPhone = phoneOfJid(me?.id);
    const pushName = me?.name && me.name !== "~" ? me.name : undefined;
    const connectedName = pushName || (me as { notify?: string } | undefined)?.notify || session.savedName || "WhatsApp Account";
    console.log(`[Baileys] ${id} is connected${realPhone ? ` as +${realPhone}` : ""}`);

    try {
      // The same number scanned into a second profile would run two live
      // sessions of one account (ban risk) and can't be saved anyway: phone is
      // unique. Drop the newcomer instead of leaving a phone-less zombie.
      if (realPhone && !(await takeOverPhone(id, realPhone, this.host))) {
        await this.rejectDuplicate(id, realPhone);
        return;
      }
      if (!this.isLive(session, epoch)) return;
      await prisma.account.update({
        where: { id },
        data: {
          status: "CONNECTED",
          name: connectedName,
          isDraft: false,
          lastError: null,
          ...(realPhone ? { phone: realPhone } : {})
        }
      });
      session.savedName = connectedName;
    } catch (err) {
      console.error(`[Baileys] Could not save phone number for ${id}:`, err);
      if (realPhone && (err as { code?: string })?.code === "P2002") {
        await this.rejectDuplicate(id, realPhone);
        return;
      }
      await prisma.account.updateMany({
        where: { id },
        data: {
          status: "CONNECTED",
          name: connectedName,
          isDraft: false,
          lastError: "Этот номер уже привязан к другому профилю"
        }
      });
    }

    this.emitStatus(id, "CONNECTED", realPhone);
    whatsappEvents.emit("ready", { id });
  }

  /** The profile name arrives from the phone a little after the first link. */
  private async syncName(session: Session) {
    const name = session.auth.state.creds.me?.name;
    if (!name || name === "~" || name === session.savedName || !session.open) return;
    session.savedName = name;
    await prisma.account
      .updateMany({ where: { id: session.id }, data: { name } })
      .catch((err) => console.error(`[Baileys] Could not save name of ${session.id}:`, err));
  }

  private async onClose(session: Session, epoch: number, error: unknown) {
    const { id, gen } = session;
    const wasOpenFor = session.open ? Date.now() - session.openedAt : 0;
    session.open = false;
    const code = closeCode(error);
    const text = closeText(error);
    const linked = isLinked(session.auth);
    console.log(`[Baileys] ${id} closed: ${code ?? "?"} ${text}`);

    if (code === Close.restartRequired) {
      // Normal right after a scan: the same credentials on a new socket finish the login.
      if (!session.ready) this.markLinking(session);
      try {
        this.openSocket(session);
      } catch (err) {
        console.error(`[Baileys] Could not reopen ${id} after pairing:`, err);
        await this.scheduleReconnect(session, session.epoch, code, closeText(err));
      }
      return;
    }

    if (code === Close.loggedOut || code === Close.forbidden) {
      // Unlinked on the phone, or the account is blocked. A tight reconnect
      // loop is pointless, so retry a few times and then park for a manual QR.
      const reason = code === Close.loggedOut ? "LOGOUT (устройство отвязано)" : "403 (аккаунт заблокирован)";
      this.deadSessions.add(id);
      await this.fail(id, `Соединение разорвано: ${reason}`, "BANNED", gen);
      // Recorded after fail(), so only a failed recovery counts as unlinked.
      if (gen === this.currentGen(id) && linked) {
        this.suspectUnlink(id, reason);
        this.scheduleLogoutRetry(id, reason);
      }
      return;
    }

    if (code === Close.connectionReplaced) {
      await this.fail(
        id,
        "Эта сессия открыта в другом месте — переподключение остановлено, чтобы не выбивать друг друга",
        "DISCONNECTED",
        gen
      );
      return;
    }

    if (code === Close.multideviceMismatch) {
      await this.fail(id, "WhatsApp отклонил устройство (411) — отсканируйте QR заново", "DISCONNECTED", gen);
      return;
    }

    if (!linked) {
      // Nobody scanned: Baileys ran out of QR codes, or never reached WhatsApp.
      if (session.qrShown) {
        whatsappEvents.emit("qr_expired", { id });
        await this.fail(id, "QR-код устарел — его никто не отсканировал вовремя", "DISCONNECTED", gen);
      } else {
        await this.fail(id, `Не удалось подключиться к WhatsApp: ${text || code || "нет связи"}`, "DISCONNECTED", gen);
      }
      return;
    }

    // Everything else (428, 408, 503, 500, network errors) is a dropped
    // connection with valid credentials: open a new socket, with backoff.
    if (wasOpenFor >= STABLE_MS) session.reconnects = 0;
    await this.scheduleReconnect(session, epoch, code, text);
  }

  private async scheduleReconnect(session: Session, epoch: number, code: number | undefined, text: string) {
    const { id } = session;
    const attempt = ++session.reconnects;
    const delay = Math.round(
      Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** (attempt - 1)) * (0.75 + Math.random() * 0.5)
    );
    console.log(`[Baileys] ${id} reconnect ${attempt} in ${delay}ms (${code ?? "?"} ${text})`);
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      if (!this.isLive(session, epoch)) return;
      try {
        this.openSocket(session);
      } catch (err) {
        console.error(`[Baileys] Could not reopen ${id}:`, err);
        void this.scheduleReconnect(session, session.epoch, undefined, closeText(err));
      }
    }, delay);

    // A blip of a few seconds is normal (about three a day); only a profile
    // that stays down is shown as offline. It keeps retrying either way.
    if (attempt === RECONNECT_WARN_AFTER && !session.warned) {
      session.warned = true;
      const row = await prisma.account.findUnique({ where: { id }, select: { status: true } });
      if (!row || !this.isLive(session, epoch)) return;
      // Say why: a refused proxy (407) or a dead one looks different from WhatsApp being down.
      const message = text ? `${RECONNECTING_ERROR} (${text})` : RECONNECTING_ERROR;
      await prisma.account.updateMany({ where: { id }, data: { lastError: message } });
      whatsappEvents.emit("status", { id, status: row.status, phone: null, error: message });
    }
  }

  /** Stops the session but keeps the stored credentials, so the next login skips the QR. */
  async disconnect(id: string, emitStatus = true): Promise<void> {
    console.log(`[Baileys] Disconnecting ${id}...`);
    this.reset(id);
    await this.teardown(id);
    await prisma.account.updateMany({ where: { id }, data: { status: "DISCONNECTED" } });
    if (emitStatus) this.emitStatus(id, "DISCONNECTED");
  }

  /**
   * Unlinks the device on the phone's side and wipes the local session.
   * `keepRow` is for moving the profile to the other engine: the number stays
   * on the row (it is about to be linked again) and no unlink alert goes out.
   */
  async logout(id: string, keepRow = false): Promise<void> {
    console.log(`[Baileys] Logging out ${id}...`);
    this.reset(id);

    const account = await prisma.account.findUnique({ where: { id } });
    const session = this.sessions.get(id);
    if (session?.sock && session.open) {
      try {
        await Promise.race([session.sock.logout(), sleep(END_TIMEOUT_MS * 2)]);
      } catch (err) {
        // The phone may already have removed the device; the local wipe below is what matters.
        console.error(`[Baileys] logout() failed for ${id}:`, err);
      }
    }

    await this.teardown(id);
    this.deadSessions.delete(id);
    this.removeSession(id);

    await prisma.account.updateMany({
      where: { id },
      data: { status: "DISCONNECTED", lastError: null, ...(keepRow ? {} : { phone: null }) }
    });
    this.emitStatus(id, "DISCONNECTED");
    if (account?.phone && !keepRow) {
      whatsappEvents.emit("unlinked", {
        id,
        phone: account.phone,
        name: account.name,
        reason: "отвязан вручную из панели"
      });
    }
  }

  /** Abandons an in-flight QR login; the profile row stays. See the wwebjs manager. */
  async cancelConnect(id: string): Promise<number | null> {
    this.reset(id);
    await this.teardown(id);

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return null;

    await prisma.account.updateMany({ where: { id }, data: { status: "DISCONNECTED" } });
    this.emitStatus(id, "DISCONNECTED");
    if (!account.isDraft || account.phone) return null;
    const since = account.lastAttemptAt ?? account.createdAt;
    return since.getTime() + QR_WINDOW_MS + PENDING_GRACE_MS;
  }

  async deleteAccount(id: string): Promise<void> {
    console.log(`[Baileys] Deleting account and session for ${id}...`);
    await this.disconnect(id, false);
    this.removeSession(id);
  }

  /** Set when this profile was rejected for scanning an already-linked number. */
  getDuplicate(id: string): { phone: string } | null {
    const d = this.duplicates.get(id);
    if (!d || Date.now() - d.at > DUPLICATE_MEMORY_MS) return null;
    return { phone: d.phone };
  }

  /** Whether the profile already holding a number really is linked right now. */
  async isLiveOwner(id: string, _status: string): Promise<boolean> {
    // Sessions reconnect all the time; one bad reading is not a dead profile.
    for (let attempt = 0; attempt < 3; attempt++) {
      const session = this.sessions.get(id);
      if (!session || this.deadSessions.has(id) || this.unlinkSuspects.has(id)) return false;
      if (!isLinked(session.auth) || this.qrs.has(id)) return false;
      if (session.open) return true;
      if (attempt < 2) await sleep(4000);
    }
    return false;
  }

  removeSession(id: string) {
    const dir = this.sessionDir(id);
    if (!fs.existsSync(dir)) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`[Baileys] Removed session folder for ${id}`);
    } catch (err) {
      console.error(`[Baileys] Failed to delete session folder for ${id}:`, err);
    }
  }

  /** Stops timers and sockets without touching the database. For shutdown and tests. */
  async stop() {
    for (const timer of [...this.resumeTimers, ...this.logoutTimers.values(), ...this.deadlines.values()]) {
      clearTimeout(timer);
    }
    this.resumeTimers.clear();
    this.logoutTimers.clear();
    this.deadlines.clear();
    for (const id of [...this.sessions.keys()]) {
      this.reset(id);
      await this.teardown(id);
    }
  }

  /** Invalidates every in-flight callback of this profile and clears its transient state. */
  private reset(id: string) {
    this.nextGen(id);
    this.pending.delete(id);
    this.clearDeadline(id);
    this.clearLogoutTimer(id);
    this.logoutRetries.delete(id);
    this.linking.delete(id);
    this.unlinkSuspects.delete(id);
    this.qrs.delete(id);
  }

  private async teardown(id: string) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    if (!session) return;
    session.epoch++;
    session.open = false;
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
    const sock = session.sock;
    session.sock = null;
    if (!sock) return;
    try {
      await Promise.race([Promise.resolve(sock.end(undefined)), sleep(END_TIMEOUT_MS)]);
    } catch (err) {
      console.error(`[Baileys] Error closing socket of ${id}:`, err);
    }
  }

  private async rejectDuplicate(id: string, phone: string): Promise<void> {
    const now = Date.now();
    for (const [key, d] of this.duplicates) {
      if (now - d.at > DUPLICATE_MEMORY_MS) this.duplicates.delete(key);
    }
    this.duplicates.set(id, { phone, at: now });
    console.warn(`[Baileys] ${id} linked +${phone}, which already belongs to another profile — removing it.`);
    try {
      await this.logout(id);
    } catch (err) {
      console.error(`[Baileys] Could not tear down duplicate ${id}:`, err);
    }
    await prisma.account.deleteMany({ where: { id } });
    whatsappEvents.emit("removed", {
      id,
      reason: `Номер +${phone} уже есть в другом профиле — дубликат удалён. Нажмите «Войти» на существующем профиле.`
    });
  }

  private emitStatus(id: string, status: string, phone: string | null = null) {
    whatsappEvents.emit("status", { id, status, phone });
  }

  /** Tears the session down and records why, without throwing at the caller. */
  private async fail(id: string, message: string, status = "DISCONNECTED", gen?: number) {
    if (gen !== undefined && gen !== this.currentGen(id)) return;
    this.clearDeadline(id);
    this.linking.delete(id);
    this.qrs.delete(id);
    try {
      await this.teardown(id);
      await prisma.account.updateMany({ where: { id }, data: { status, lastError: message } });
      whatsappEvents.emit("status", { id, status, phone: null, error: message });
    } catch (err) {
      console.error(`[Baileys] Could not record failure for ${id}:`, err);
    }
    await this.confirmUnlink(id);
  }

  /** An automatic reconnect found no usable credentials: the phone is no longer linked. */
  private async sessionLost(id: string, gen: number) {
    console.log(`[Baileys] ${id} is unlinked (no credentials on resume), parked.`);
    this.deadSessions.add(id);
    this.clearLogoutTimer(id);
    this.logoutRetries.delete(id);
    this.suspectUnlink(id, "устройство отвязано в WhatsApp");
    await this.fail(id, "Номер отвязан от WhatsApp — отсканируйте QR заново", "DISCONNECTED", gen);
  }

  private suspectUnlink(id: string, reason: string) {
    if (!this.unlinkSuspects.has(id)) this.unlinkSuspects.set(id, reason);
  }

  private async confirmUnlink(id: string) {
    const reason = this.unlinkSuspects.get(id);
    if (reason === undefined) return;
    this.unlinkSuspects.delete(id);
    try {
      const account = await prisma.account.findUnique({ where: { id } });
      // A profile that never had a number has nothing to be unlinked from.
      if (!account?.phone) return;
      whatsappEvents.emit("unlinked", { id, phone: account.phone, name: account.name, reason });
    } catch (err) {
      console.error(`[Baileys] Could not report unlink of ${id}:`, err);
    }
  }

  private scheduleLogoutRetry(id: string, reason: string) {
    this.clearLogoutTimer(id);
    const attempt = (this.logoutRetries.get(id) ?? 0) + 1;
    if (attempt > LOGOUT_MAX_RETRIES) {
      console.log(`[Baileys] ${id} was logged out ${LOGOUT_MAX_RETRIES} times in a row (${reason}) — parked, needs manual QR.`);
      this.logoutRetries.delete(id);
      return;
    }
    this.logoutRetries.set(id, attempt);
    const delay = LOGOUT_RETRY_BACKOFF_MS[attempt - 1] ?? 60000;
    console.log(`[Baileys] Scheduling logout retry ${attempt}/${LOGOUT_MAX_RETRIES} for ${id} in ${delay}ms.`);
    const timer = setTimeout(() => {
      this.logoutTimers.delete(id);
      if (this.sessions.has(id) || this.pending.has(id)) return;
      this.connect(id, "resume").catch((err) =>
        console.error(`[Baileys] Logout retry ${attempt} failed for ${id}:`, err)
      );
    }, delay);
    this.logoutTimers.set(id, timer);
  }

  private clearLogoutTimer(id: string) {
    const timer = this.logoutTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.logoutTimers.delete(id);
    }
  }

  private armDeadline(id: string, gen: number) {
    this.clearDeadline(id);
    const timer = setTimeout(() => {
      this.deadlines.delete(id);
      if (gen !== this.currentGen(id)) return;
      console.log(`[Baileys] QR window expired for ${id}`);
      whatsappEvents.emit("qr_expired", { id });
      // The session goes away, but the profile row stays so the dashboard can
      // offer "обновить код". If it really is abandoned, the janitor collects it.
      void this.fail(id, "QR-код устарел — его никто не отсканировал вовремя", "DISCONNECTED", gen);
    }, QR_WINDOW_MS);
    this.deadlines.set(id, timer);
  }

  private clearDeadline(id: string) {
    const timer = this.deadlines.get(id);
    if (timer) {
      clearTimeout(timer);
      this.deadlines.delete(id);
    }
  }

  /** Separate prefix from whatsapp-web.js ("session-<id>"), so the engines never collide. */
  private sessionDir(id: string) {
    return path.join(SESSIONS_ROOT, `baileys-${id}`);
  }

  private hasSession(id: string) {
    return fs.existsSync(path.join(this.sessionDir(id), "creds.json"));
  }
}

export const baileysManager = new BaileysManager();
