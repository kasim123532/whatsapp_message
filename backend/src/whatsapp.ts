import { Client, LocalAuth } from "whatsapp-web.js";
import { prisma } from "./db.js";
import qrcode from "qrcode";
import { EventEmitter } from "events";
import path from "path";
import fs from "fs";
import { parseProxy, proxyServerArg } from "./lib/proxy.js";

export const whatsappEvents = new EventEmitter();

/**
 * How long a profile may sit on the QR screen without anyone scanning it before
 * we tear the headless browser down. WhatsApp itself rotates the code roughly
 * every 20s; this is the outer bound on the whole attempt.
 */
const QR_WINDOW_MS = Number(process.env.QR_WINDOW_MS) || 3 * 60 * 1000;

/**
 * Grace period after the QR window closes. The profile row survives this long
 * with its browser already gone so the dashboard can offer "обновить код" to an
 * operator who was slow; after that the janitor deletes it. A never-linked
 * profile therefore lives QR_WINDOW_MS + PENDING_GRACE_MS from its last attempt.
 */
const PENDING_GRACE_MS = Number(process.env.PENDING_GRACE_MS) || 2 * 60 * 1000;

/** How long a rejected duplicate stays visible to the person who scanned it. */
const DUPLICATE_MEMORY_MS = 60 * 60 * 1000;

/** How often the janitor looks for never-linked profiles to collect. */
const SWEEP_INTERVAL_MS = 30 * 1000;

/**
 * Pinned WhatsApp Web version. whatsapp-web.js defaults to an old bundled
 * version and otherwise fetches live web.whatsapp.com on every launch, which
 * is non-reproducible and breaks whenever Meta ships a DOM change mid-week.
 * This must match a file in ./.wwebjs_cache/ (strict mode below throws if it
 * is missing instead of silently falling back to live).
 *
 * Bump procedure: connect once with strict:false (or read the version the
 * client persists to .wwebjs_cache after a good launch), copy the new
 * <version>.html into backend/.wwebjs_cache/, update this constant, rebuild.
 */
const PINNED_WEB_VERSION = "2.3000.1057683895";

/** Init retries for transient Puppeteer crashes (see isTransientInitError). */
const INIT_MAX_RETRIES = 3;
const INIT_RETRY_BACKOFF_MS = [2000, 4000, 6000];

/**
 * After the phone scans the QR, WhatsApp Web reloads the page and finishes the
 * pairing. If `ready` hasn't fired this long after `authenticated`, give up and
 * surface an error instead of hanging in CONNECTING forever.
 */
const READY_AFTER_AUTH_MS = Number(process.env.READY_AFTER_AUTH_MS) || 2 * 60 * 1000;

/**
 * A `disconnected: LOGOUT/ban` is usually permanent (needs a fresh QR), but a
 * flaky network can also surface a spurious LOGOUT right after `ready` (as on
 * 2026-09-08 when 77713567919 authed 4x then LOGOUT 0.4s later). So retry a
 * few times with backoff, then park the account instead of looping forever.
 */
const LOGOUT_MAX_RETRIES = Number(process.env.LOGOUT_MAX_RETRIES) || 3;
const LOGOUT_RETRY_BACKOFF_MS = [5000, 15000, 60000];

/** Reasons that mean the phone unlinked/banned us — needs manual QR, not a tight reconnect loop. */
function isPermanentDisconnectReason(reason: unknown): boolean {
  return typeof reason === "string" && /logout|ban|conflict|multidevice|unlink|unpair|removed|401|403|405/i.test(reason);
}

/** Reasons that mean the stored session itself is dead and only a fresh QR helps. */
function isSessionLostReason(reason: unknown): boolean {
  return typeof reason === "string" && /logout|unpair|unlink|removed|отвязан/i.test(reason);
}

/** Time allowed between the scan and the first full sync; loading progress restarts it. */
const LINKING_TIMEOUT_MS = Number(process.env.LINKING_TIMEOUT_MS) || 5 * 60 * 1000;

/** How often a profile showing a QR is asked whether a phone has scanned it. */
const SCAN_POLL_MS = 2000;

/** lastError of a profile whose number moved to a newer profile. */
const MOVED_ERROR = "Номер перепривязан к другому профилю";

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("timeout")), ms);
    })
  ]).finally(() => clearTimeout(timer));
}

/** True once a phone has paired with this page, even if the first sync is still running. */
async function isPaired(client: Client): Promise<boolean> {
  const page = (client as any).pupPage;
  if (!page) return false;
  try {
    return await withTimeout<boolean>(
      page.evaluate(
        `(() => { const m = window.require("WAWebUserPrefsMeUser"); return !!(m.getMaybeMePnUser() || m.getMaybeMeLidUser()); })()`
      ),
      5000
    );
  } catch {
    return false; // page is reloading; the next poll decides
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** A profile row the janitor is allowed to delete. */
type PendingLike = {
  isDraft: boolean;
  phone: string | null;
  status: string;
  lastAttemptAt: Date | null;
  createdAt: Date;
};

const SESSIONS_ROOT = path.resolve("./sessions");

interface QrState {
  dataUrl: string;
  expiresAt: number;
}

class WhatsAppManager {
  private clients: Map<string, Client> = new Map();
  private qrs: Map<string, QrState> = new Map();
  private deadlines: Map<string, NodeJS.Timeout> = new Map();
  private janitor: NodeJS.Timeout | null = null;
  /**
   * ids with a connect() currently in its initialize phase (before the
   * client is fully up). A second connect() for the same id while present
   * here gets a fast "Already connecting" error instead of spawning a
   * second Chromium on the same session folder.
   */
  private pending = new Set<string>();
  /**
   * Monotonic generation per account, bumped on every connect/disconnect.
   * Async continuations (initialize().catch, wwebjs event handlers, QR
   * deadline timers) capture the generation they started with and ignore
   * themselves if a newer generation exists — so a stale failure from a
   * superseded browser can never kill the replacement client.
   */
  private generation = new Map<string, number>();
  /** In-flight client.destroy() promises, so a new launch waits for teardown. */
  private destroyPromises = new Map<string, Promise<void>>();
  /** Consecutive LOGOUT/ban reconnect attempts per account (reset on ready). */
  private logoutRetries = new Map<string, number>();
  /** Pending LOGOUT retry timers per account (cleared on manual ops). */
  private logoutTimers = new Map<string, NodeJS.Timeout>();
  /** Scanned, but not ready yet: the QR is used up and must not be shown again. */
  private linking = new Set<string>();
  /** Sessions WhatsApp has revoked; the folder is wiped before the next QR login. */
  private deadSessions = new Set<string>();
  /** Profiles dropped because their number was already linked elsewhere. Kept
   * for a while so the shared /connect page can say so instead of "not found". */
  private duplicates = new Map<string, { phone: string; at: number }>();
  /** Lost once, recovery in progress. Reported only if the recovery fails too. */
  private unlinkSuspects = new Map<string, string>();
  /** Already resumed once after a pairing that never became ready. */
  private pairingResumed = new Set<string>();

  async init() {
    // A CONNECTING row means the process died mid-handshake — there is no live
    // browser behind it any more, so don't pretend there is.
    await prisma.account.updateMany({
      where: { status: "CONNECTING" },
      data: { status: "DISCONNECTED" }
    });

    // Profiles that never linked a phone are disposable no matter which page
    // created them. Older rows predate that rule and were created immortal, so
    // hand them to the janitor rather than leaving them stuck on "ожидание QR"
    // forever.
    const adopted = await prisma.account.updateMany({
      where: {
        isDraft: false,
        phone: null,
        status: { not: "CONNECTED" },
        OR: [{ lastError: null }, { lastError: { not: MOVED_ERROR } }]
      },
      data: { isDraft: true }
    });
    if (adopted.count > 0) {
      console.log(`[WhatsApp] ${adopted.count} never-linked profiles marked disposable.`);
    }

    // Only accounts that actually finished a login get resumed, and only when
    // their session folder survived. BANNED/LOGOUT accounts stay parked for a
    // manual QR scan — auto-reconnecting them just burns browsers and risks
    // another instant LOGOUT crash loop.
    const activeAccounts = await prisma.account.findMany({
      where: { status: "CONNECTED" }
    });

    const resumable = activeAccounts.filter((acc) => this.hasSession(acc.id));
    const orphaned = activeAccounts.filter((acc) => !this.hasSession(acc.id));

    if (orphaned.length > 0) {
      await prisma.account.updateMany({
        where: { id: { in: orphaned.map((a) => a.id) } },
        data: { status: "DISCONNECTED" }
      });
      console.log(`[WhatsApp] ${orphaned.length} accounts lost their session folder, marked disconnected.`);
    }

    // A rebuild kills the container but keeps the sessions volume, so any
    // Chromium Singleton lock left behind points at a dead host and would
    // block every future launch. No browser is alive at boot, so all of them
    // are stale by definition. This MUST run before the auto-connect loop
    // below — otherwise the first launch hits the lock and dies.
    this.clearAllStaleProfileLocks();

    console.log(`[WhatsApp] Auto-connecting ${resumable.length} accounts...`);
    for (const acc of resumable) {
      this.connect(acc.id, "resume").catch((err) => {
        console.error(`[WhatsApp] Failed to auto-connect ${acc.id}:`, err);
      });
    }

    await this.sweepPending();
    this.janitor = setInterval(() => {
      this.sweepPending().catch((err) => console.error("[WhatsApp] Pending sweep failed:", err));
    }, SWEEP_INTERVAL_MS);
  }

  getClient(id: string): Client | undefined {
    return this.clients.get(id);
  }

  getQr(id: string): string | undefined {
    return this.qrs.get(id)?.dataUrl;
  }

  getQrExpiresAt(id: string): number | undefined {
    return this.qrs.get(id)?.expiresAt;
  }

  isRunning(id: string): boolean {
    return this.clients.has(id);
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

  private async waitForDestroy(id: string): Promise<void> {
    const p = this.destroyPromises.get(id);
    if (p) {
      try {
        await p;
      } catch {
        // destroy errors are logged at the source; the barrier itself never throws.
      }
    }
  }

  /**
   * Transient browser crashes worth retrying: the page navigated or the
   * target died while whatsapp-web.js was injecting/evaluating. Anything
   * else (bad proxy, missing executable, auth failure) fails fast.
   */
  private isTransientInitError(err: unknown): boolean {
    const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    return /detached Frame|Execution context was destroyed|Target closed|Session closed|Protocol error|Navigation failed|Connection closed|net::ERR_|Timed out/i.test(
      msg
    );
  }

  private async initWithRetry(
    client: Client,
    id: string,
    gen: number,
    isAuthenticated: () => boolean = () => false
  ): Promise<void> {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt <= INIT_MAX_RETRIES; attempt++) {
      if (gen !== this.currentGen(id)) {
        throw new Error("Superseded");
      }
      try {
        await client.initialize();
        return;
      } catch (err) {
        lastErr = err;
        if (gen !== this.currentGen(id)) {
          throw err;
        }
        // Если телефон уже отсканировал QR (authenticated), сессия сохранена на диск —
        // повторный запуск залогинится сам, без нового QR. Поэтому после скана
        // повторяем при ЛЮБОЙ ошибке, а не только при «транзитных»: именно здесь
        // раньше привязка срывалась и срабатывала только с 2–4 попытки.
        const retriable = this.isTransientInitError(err) || isAuthenticated();
        if (attempt >= INIT_MAX_RETRIES || !retriable) {
          throw err;
        }
        const delay = INIT_RETRY_BACKOFF_MS[attempt] ?? 5000;
        const reason = err instanceof Error ? err.message : String(err);
        console.warn(
          `[WhatsApp] Init failure for ${id} (attempt ${attempt + 1}/${INIT_MAX_RETRIES + 1}, authenticated=${isAuthenticated()}), retrying in ${delay}ms: ${reason}`
        );
        // Прежний браузер ещё жив и держит профиль (SingletonLock) — без закрытия
        // повторный initialize() упирался в «profile in use» и валился окончательно.
        try {
          await client.destroy();
        } catch (destroyErr) {
          console.warn(`[WhatsApp] destroy before init retry failed for ${id}:`, destroyErr);
        }
        this.clearStaleProfileLocks(id);
        await sleep(delay);
      }
    }
    throw lastErr;
  }

  /**
   * Moment a never-linked profile gets deleted, or null for a profile that is
   * here to stay. The clock runs from the last connect attempt, so refreshing
   * an expired code buys the operator a fresh full window.
   */
  pendingDeadline(account: PendingLike): number | null {
    if (!account.isDraft || account.phone || account.status === "CONNECTED") {
      return null;
    }
    const since = account.lastAttemptAt ?? account.createdAt;
    return since.getTime() + QR_WINDOW_MS + PENDING_GRACE_MS;
  }

  /**
   * "manual": an operator is waiting for a QR. "resume": the server reconnects a
   * stored session by itself; nobody is there to scan, so a QR means it is dead.
   */
  async connect(id: string, mode: "manual" | "resume" = "manual"): Promise<Client> {
    if (mode === "manual") {
      // An automatic retry must not fire in the middle of an operator's login.
      this.clearLogoutTimer(id);
      this.logoutRetries.delete(id);
      this.pairingResumed.delete(id);
    }
    if (this.clients.has(id)) {
      console.log(`[WhatsApp] Client already exists for ${id}`);
      return this.clients.get(id)!;
    }
    if (this.pending.has(id)) {
      throw new Error("Already connecting");
    }
    // A previous destroy (cancel/refresh/disconnect) may still be closing
    // its browser. Launching now would put two Chromiums on one profile.
    await this.waitForDestroy(id);
    if (this.clients.has(id)) {
      return this.clients.get(id)!;
    }
    if (this.pending.has(id)) {
      throw new Error("Already connecting");
    }

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) {
      throw new Error("Account not found");
    }

    console.log(`[WhatsApp] Connecting client for ${id}...`);
    this.pending.add(id);
    const gen = this.nextGen(id);
    // A revoked session left on disk makes every scan end in another LOGOUT.
    // Until now only deleting the profile from the list got rid of it.
    if (mode === "manual" && (this.deadSessions.has(id) || isSessionLostReason(account.lastError))) {
      console.log(`[WhatsApp] Wiping revoked session of ${id} before a new QR login.`);
      this.removeSession(id);
      this.deadSessions.delete(id);
    }
    // The sessions volume survives container rebuilds but the browsers don't:
    // a Singleton lock left by the previous container would make Chromium
    // refuse to start. A live client for this id returns above, and any
    // in-flight destroy was awaited above, so anything still on disk here
    // is orphaned.
    this.clearStaleProfileLocks(id);
    await prisma.account.updateMany({
      where: { id },
      data: { status: "CONNECTING", lastError: null, lastAttemptAt: new Date() }
    });
    this.emitStatus(id, "CONNECTING");

    const chromePath = process.env.PUPPETEER_EXECUTABLE_PATH || undefined;

    // `--single-process` and `--no-zygote` are deliberately absent: they make
    // Chromium crash under long-lived Puppeteer sessions, which is exactly what
    // a WhatsApp client is. Each account gets a normal multi-process browser.
    const puppeteerArgs = [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-accelerated-2d-canvas",
      "--no-first-run",
      "--disable-gpu"
    ];

    let proxyAuthentication: { username: string; password: string } | undefined;
    if (account.proxy) {
      const proxy = parseProxy(account.proxy);
      if (!proxy) {
        const message = `Не удалось разобрать прокси: ${account.proxy}`;
        console.error(`[WhatsApp] ${message}`);
        this.pending.delete(id);
        await this.fail(id, message, "DISCONNECTED", gen);
        throw new Error(message);
      }
      puppeteerArgs.push(`--proxy-server=${proxyServerArg(proxy)}`);
      if (proxy.username && proxy.password) {
        proxyAuthentication = { username: proxy.username, password: proxy.password };
      }
    }

    // Identity for the WhatsApp session is the account's own id, not its phone
    // number — the phone number isn't known until the QR code is scanned.
    // webVersion is pinned with a strict local cache (see PINNED_WEB_VERSION)
    // so every launch uses the same tested WA Web bundle instead of whatever
    // Meta happens to serve that minute.
    const client = new Client({
      authStrategy: new LocalAuth({
        clientId: id,
        dataPath: SESSIONS_ROOT
      }),
      webVersion: PINNED_WEB_VERSION,
      webVersionCache: {
        type: "local",
        path: "./.wwebjs_cache/",
        strict: true
      },
      ...(proxyAuthentication ? { proxyAuthentication } : {}),
      puppeteer: {
        headless: true,
        executablePath: chromePath,
        args: puppeteerArgs
      }
    });

    this.clients.set(id, client);

    // Scanned: pairing is running, the QR on screen is already used up.
    let linking = false;
    // true между «отсканировали» (authenticated) и «готов» (ready): идёт спаривание.
    let authenticated = false;
    let isReady = false;
    let scanPoll: NodeJS.Timeout | null = null;

    const stopScanPoll = () => {
      if (scanPoll) clearInterval(scanPoll);
      scanPoll = null;
    };

    // QR-таймер снят, поэтому ставим свой — если ready не придёт, не висим вечно.
    const armReadyTimer = (ms: number) => {
      this.clearDeadline(id);
      const timer = setTimeout(async () => {
        this.deadlines.delete(id);
        if (gen !== this.currentGen(id) || isReady) return;
        console.warn(`[WhatsApp] ${id} was scanned but never became ready`);
        await this.fail(
          id,
          "Не удалось завершить привязку после сканирования — попробуйте ещё раз",
          "DISCONNECTED",
          gen
        );
        // The scan is saved on disk, so one clean restart usually finishes it.
        if (gen !== this.currentGen(id) || this.pairingResumed.has(id)) return;
        this.pairingResumed.add(id);
        this.connect(id, "resume").catch((err) =>
          console.error(`[WhatsApp] Resume after pairing failed for ${id}:`, err)
        );
      }, ms);
      this.deadlines.set(id, timer);
    };

    const markLinking = () => {
      if (linking || isReady || gen !== this.currentGen(id) || this.clients.get(id) !== client) return;
      linking = true;
      console.log(`[WhatsApp] QR scanned for ${id}, pairing...`);
      this.linking.add(id);
      this.qrs.delete(id);
      armReadyTimer(LINKING_TIMEOUT_MS);
      whatsappEvents.emit("linking", { id });
    };

    const startScanPoll = () => {
      if (scanPoll) return;
      let busy = false;
      scanPoll = setInterval(async () => {
        if (gen !== this.currentGen(id) || this.clients.get(id) !== client || linking || isReady) {
          stopScanPoll();
          return;
        }
        if (busy) return;
        busy = true;
        if (await isPaired(client)) markLinking();
        busy = false;
      }, SCAN_POLL_MS);
    };

    client.on("qr", async (qrString) => {
      if (gen !== this.currentGen(id) || isReady) return;
      if (mode === "resume") {
        if (authenticated || (await isPaired(client))) return;
        if (gen !== this.currentGen(id) || isReady) return;
        await this.sessionLost(id, gen);
        return;
      }
      if (linking) {
        // A late QR of the scanned page is noise; a QR of a page that is no
        // longer paired means the pairing fell through and needs a new scan.
        if (authenticated || (await isPaired(client))) return;
        if (gen !== this.currentGen(id) || isReady) return;
        linking = false;
        this.linking.delete(id);
        this.armDeadline(id, gen);
      }
      console.log(`[WhatsApp] QR code generated for ${id}`);
      try {
        const dataUrl = await qrcode.toDataURL(qrString);
        if (gen !== this.currentGen(id) || linking || isReady) return;
        const expiresAt = this.deadlineFor(id);
        this.qrs.set(id, { dataUrl, expiresAt });
        whatsappEvents.emit("qr", { id, qr: dataUrl, expiresAt });
        startScanPoll();
      } catch (err) {
        console.error("[WhatsApp] Error generating QR Data URL:", err);
      }
    });

    client.on("authenticated", () => {
      if (gen !== this.currentGen(id) || isReady) return;
      console.log(`[WhatsApp] Authenticated ${id}`);
      authenticated = true;
      // A resumed session was not scanned; only a new login shows "linking".
      if (mode === "manual") markLinking();
      this.qrs.delete(id);
      armReadyTimer(READY_AFTER_AUTH_MS);
    });

    client.on("loading_screen", (percent, message) => {
      if (gen !== this.currentGen(id)) return;
      console.log(`[WhatsApp] ${id} loading ${percent}% ${message}`);
      // A big account over a slow proxy syncs for minutes; progress is not a hang.
      if (linking && !authenticated && !isReady) armReadyTimer(LINKING_TIMEOUT_MS);
    });

    client.on("ready", async () => {
      if (gen !== this.currentGen(id)) return;
      isReady = true;
      stopScanPoll();
      this.linking.delete(id);
      this.deadSessions.delete(id);
      this.unlinkSuspects.delete(id);
      this.pairingResumed.delete(id);
      console.log(`[WhatsApp] Client is ready for ${id}`);
      this.clearDeadline(id);
      this.qrs.delete(id);
      // Healthy again — reset the LOGOUT backoff counter.
      this.logoutRetries.delete(id);
      this.clearLogoutTimer(id);

      const whatsappInfo = client.info;
      const connectedName = whatsappInfo?.pushname || "WhatsApp Account";
      const realPhone = whatsappInfo?.wid?.user || null;

      try {
        // The same number scanned into a second profile would run two live
        // sessions of one account (ban risk) and can't be saved anyway — phone
        // is unique. Drop the newcomer instead of leaving a phone-less zombie.
        if (realPhone && !(await this.takeOverPhone(id, realPhone))) {
          await this.rejectDuplicate(id, realPhone);
          return;
        }
        // The profile may have been stopped while the check was running.
        if (gen !== this.currentGen(id)) return;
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
      } catch (err) {
        console.error(`[WhatsApp] Could not save phone number for ${id}:`, err);
        // Lost a race with another profile that just claimed the same number
        // (unique violation): treat it exactly like the pre-check does.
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
    });

    client.on("auth_failure", async (msg) => {
      if (gen !== this.currentGen(id)) return;
      console.error(`[WhatsApp] Auth failure for ${id}:`, msg);
      await this.fail(id, `Ошибка авторизации: ${msg}`, "DISCONNECTED", gen);
    });

    client.on("disconnected", async (reason) => {
      if (gen !== this.currentGen(id)) return;
      console.log(`[WhatsApp] Client disconnected for ${id}:`, reason);
      // Во время спаривания страница WhatsApp Web перезагружается и может прислать
      // не-фатальный disconnected (например NAVIGATION). Сносить клиента тут нельзя —
      // сессия уже сохранена, а initWithRetry / ready-таймер сами доведут дело до конца.
      if ((linking || authenticated) && !isReady && !isPermanentDisconnectReason(reason)) {
        console.warn(`[WhatsApp] Ignoring non-fatal disconnect during pairing for ${id}: ${reason}`);
        return;
      }
      // WhatsApp reports an unlinked or blocked device by tearing the session down.
      // LOGOUT included: it means the companion device was removed/banned and a
      // tight reconnect loop would just burn browsers, so retry 3x then park.
      const permanent = isPermanentDisconnectReason(reason);
      stopScanPoll();
      if (isSessionLostReason(reason)) this.deadSessions.add(id);
      try {
        await this.fail(
          id,
          `Соединение разорвано: ${reason}`,
          permanent ? "BANNED" : "DISCONNECTED",
          gen
        );
      } catch (err) {
        // fail() never throws by contract, but a disconnected handler must
        // never let a rejection escape into whatsapp-web.js internals.
        console.error(`[WhatsApp] disconnected handler failed for ${id}:`, err);
      }
      // Recorded after fail(), so only a failed recovery counts as unlinked.
      if (permanent && gen === this.currentGen(id)) {
        this.suspectUnlink(id, String(reason));
        this.scheduleLogoutRetry(id, String(reason));
      }
    });

    this.armDeadline(id, gen);

    try {
      await this.initWithRetry(client, id, gen, () => linking || authenticated);
    } catch (err) {
      if (gen !== this.currentGen(id)) {
        // Superseded by a newer connect/disconnect — the replacement owns the row now.
        this.pending.delete(id);
        throw err;
      }
      if (err instanceof Error && err.message === "Superseded") {
        this.pending.delete(id);
        throw err;
      }
      console.error(`[WhatsApp] Initialization error for ${id}:`, err);
      const message = err instanceof Error ? err.message : "Не удалось запустить браузер";
      await this.fail(id, message || "Не удалось запустить браузер", "DISCONNECTED", gen);
      this.pending.delete(id);
      // init errors are recorded via fail(); don't rethrow so background
      // callers (routes, boot auto-connect) keep their fire-and-forget shape.
      return client;
    }

    this.pending.delete(id);
    return client;
  }

  /** Stops the client but keeps the stored session, so the next login skips the QR. */
  async disconnect(id: string, emitStatus = true): Promise<void> {
    console.log(`[WhatsApp] Disconnecting client for ${id}...`);
    // Invalidate any in-flight initialize/event callbacks for this id first,
    // so their late failures can't clobber the DISCONNECTED state we write below.
    this.nextGen(id);
    this.pending.delete(id);
    this.clearDeadline(id);
    this.clearLogoutTimer(id);
    this.logoutRetries.delete(id);
    this.linking.delete(id);
    this.unlinkSuspects.delete(id);
    this.qrs.delete(id);
    await this.destroyClient(id);
    await prisma.account.updateMany({
      where: { id },
      data: { status: "DISCONNECTED" }
    });
    if (emitStatus) {
      this.emitStatus(id, "DISCONNECTED");
    }
  }

  /** Unlinks the device on the phone's side and wipes the local session. */
  async logout(id: string): Promise<void> {
    console.log(`[WhatsApp] Logging out ${id}...`);
    this.nextGen(id);
    this.pending.delete(id);
    this.clearDeadline(id);
    this.clearLogoutTimer(id);
    this.logoutRetries.delete(id);
    this.linking.delete(id);
    this.unlinkSuspects.delete(id);
    this.qrs.delete(id);

    const account = await prisma.account.findUnique({ where: { id } });
    const client = this.clients.get(id);
    if (client) {
      try {
        await client.logout();
      } catch (err) {
        // The phone may already have removed the device; the local wipe below
        // is what actually matters.
        console.error(`[WhatsApp] logout() failed for ${id}:`, err);
      }
    }

    await this.destroyClient(id);
    this.deadSessions.delete(id);
    this.removeSession(id);

    await prisma.account.updateMany({
      where: { id },
      data: { status: "DISCONNECTED", phone: null, lastError: null }
    });
    this.emitStatus(id, "DISCONNECTED");
    if (account?.phone) {
      whatsappEvents.emit("unlinked", {
        id,
        phone: account.phone,
        name: account.name,
        reason: "отвязан вручную из панели"
      });
    }
  }

  /**
   * Abandons an in-flight QR login: the headless browser goes away immediately
   * so it stops burning memory, but the profile row stays. A never-linked row
   * keeps counting down to its own deadline, which lets the operator reopen the
   * code from the accounts table instead of re-creating the profile. Returns the
   * moment the row will be collected, or null if it is here to stay.
   */
  async cancelConnect(id: string): Promise<number | null> {
    this.nextGen(id);
    this.pending.delete(id);
    this.clearDeadline(id);
    this.clearLogoutTimer(id);
    this.logoutRetries.delete(id);
    this.linking.delete(id);
    this.unlinkSuspects.delete(id);
    this.qrs.delete(id);
    await this.destroyClient(id);

    const account = await prisma.account.findUnique({ where: { id } });
    if (!account) return null;

    await prisma.account.updateMany({
      where: { id },
      data: { status: "DISCONNECTED" }
    });
    this.emitStatus(id, "DISCONNECTED");
    return this.pendingDeadline({ ...account, status: "DISCONNECTED" });
  }

  async deleteAccount(id: string): Promise<void> {
    console.log(`[WhatsApp] Deleting account and sessions for ${id}...`);
    // Silent: the row is about to disappear, so broadcasting DISCONNECTED for
    // it first only makes the dashboard flicker.
    await this.disconnect(id, false);
    this.removeSession(id);
  }

  /**
   * A scan landed on a number another profile already owns: unlink the device
   * we just added, wipe the session and delete the row.
   */
  private async rejectDuplicate(id: string, phone: string): Promise<void> {
    // Recorded first: the page polling this profile must not see a spinner (or
    // a vanished row) while the device is being unlinked below.
    const now = Date.now();
    for (const [key, d] of this.duplicates) {
      if (now - d.at > DUPLICATE_MEMORY_MS) this.duplicates.delete(key);
    }
    this.duplicates.set(id, { phone, at: now });
    console.warn(`[WhatsApp] ${id} linked +${phone}, which already belongs to another profile — removing it.`);
    try {
      await this.logout(id);
    } catch (err) {
      console.error(`[WhatsApp] Could not tear down duplicate ${id}:`, err);
    }
    await prisma.account.deleteMany({ where: { id } });
    whatsappEvents.emit("removed", {
      id,
      reason: `Номер +${phone} уже есть в другом профиле — дубликат удалён. Нажмите «Войти» на существующем профиле.`
    });
  }

  /** Set when this profile was rejected for scanning an already-linked number. */
  getDuplicate(id: string): { phone: string } | null {
    const d = this.duplicates.get(id);
    if (!d || Date.now() - d.at > DUPLICATE_MEMORY_MS) return null;
    return { phone: d.phone };
  }

  /** Drops profiles nobody ever scanned. */
  async sweepPending(): Promise<number> {
    const cutoff = new Date(Date.now() - (QR_WINDOW_MS + PENDING_GRACE_MS));
    const stale = await prisma.account.findMany({
      where: {
        isDraft: true,
        phone: null,
        status: { not: "CONNECTED" },
        // Age from the last attempt; rows that never got one fall back to when
        // they were created.
        OR: [
          { lastAttemptAt: { lt: cutoff } },
          { lastAttemptAt: null, createdAt: { lt: cutoff } }
        ]
      }
    });

    // Never sweep a profile whose browser is still up — somebody may be looking
    // at its QR right now. Pending covers the gap between the connect guard
    // and clients.set, so a row can't be deleted under a launching browser.
    const abandoned = stale.filter((acc) => !this.clients.has(acc.id) && !this.pending.has(acc.id));
    if (abandoned.length === 0) return 0;

    for (const acc of abandoned) {
      this.removeSession(acc.id);
      this.qrs.delete(acc.id);
      whatsappEvents.emit("removed", { id: acc.id });
    }

    await prisma.account.deleteMany({
      where: { id: { in: abandoned.map((a) => a.id) } }
    });
    console.log(`[WhatsApp] Swept ${abandoned.length} abandoned profiles.`);
    return abandoned.length;
  }

  private emitStatus(id: string, status: string, phone: string | null = null) {
    whatsappEvents.emit("status", { id, status, phone });
  }

  /** Tears the client down and records why, without throwing at the caller. */
  private async fail(id: string, message: string, status = "DISCONNECTED", gen?: number) {
    if (gen !== undefined && gen !== this.currentGen(id)) {
      return;
    }
    this.clearDeadline(id);
    this.linking.delete(id);
    this.qrs.delete(id);
    try {
      await this.destroyClient(id);
    } catch (err) {
      // destroyClient already logs; a teardown must never break the caller.
      console.error(`[WhatsApp] destroyClient failed for ${id}:`, err);
    }
    try {
      await prisma.account.updateMany({
        where: { id },
        data: { status, lastError: message }
      });
    } catch (err) {
      console.error(`[WhatsApp] Could not record failure for ${id}:`, err);
    }
    try {
      whatsappEvents.emit("status", { id, status, phone: null, error: message });
    } catch (err) {
      console.error(`[WhatsApp] Could not emit failure status for ${id}:`, err);
    }
    await this.confirmUnlink(id);
  }

  /** An automatic reconnect was asked for a QR: the phone is no longer linked. */
  private async sessionLost(id: string, gen: number) {
    console.log(`[WhatsApp] ${id} is unlinked (QR requested on resume), parked.`);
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
      console.error(`[WhatsApp] Could not report unlink of ${id}:`, err);
    }
  }

  /**
   * The scanned number may still belong to an older profile in the list. If that
   * one is dead, move the number, its counters (the daily limit must survive a
   * re-link) and its campaigns here. Returns false when the owner is alive.
   */
  private async takeOverPhone(id: string, phone: string): Promise<boolean> {
    const old = await prisma.account.findUnique({ where: { phone } });
    if (!old || old.id === id) return true;
    if (await this.isLiveOwner(old.id, old.status)) return false;
    console.log(`[WhatsApp] Moving number from dead profile ${old.id} to ${id}.`);
    await this.disconnect(old.id, false);
    this.removeSession(old.id);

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

  /** Whether the profile already holding a number really is linked right now. */
  private async isLiveOwner(id: string, status: string): Promise<boolean> {
    // A stored session still being resumed (e.g. at boot) counts as alive
    // unless it has already been logged out or is asking for a scan.
    if (status === "CONNECTING" && this.clients.has(id)) {
      return !this.qrs.has(id) && !this.unlinkSuspects.has(id) && !this.deadSessions.has(id);
    }
    // Sessions reconnect all the time; one bad reading is not a dead profile.
    for (let attempt = 0; attempt < 3; attempt++) {
      const client = this.clients.get(id);
      if (!client || this.deadSessions.has(id)) return false;
      const state = await withTimeout<string | null>(client.getState(), 5000).catch(() => null);
      if (state === "CONNECTED") return true;
      if (attempt < 2) await sleep(4000);
    }
    return false;
  }

  /**
   * Retries a LOGOUT/ban reconnect with backoff, then parks the account for a
   * manual QR scan. Only this account's timer runs — other sessions are never
   * touched, which is the per-account isolation that stops a mass logout.
   */
  private scheduleLogoutRetry(id: string, reason: string) {
    this.clearLogoutTimer(id);
    const attempt = (this.logoutRetries.get(id) ?? 0) + 1;
    if (attempt > LOGOUT_MAX_RETRIES) {
      console.log(
        `[WhatsApp] ${id} hit LOGOUT ${attempt - 1}/${LOGOUT_MAX_RETRIES} retries (${reason}) — parked, needs manual QR.`
      );
      this.logoutRetries.delete(id);
      return;
    }
    this.logoutRetries.set(id, attempt);
    const delay = LOGOUT_RETRY_BACKOFF_MS[attempt - 1] ?? 60000;
    console.log(`[WhatsApp] Scheduling LOGOUT retry ${attempt}/${LOGOUT_MAX_RETRIES} for ${id} in ${delay}ms.`);
    const timer = setTimeout(() => {
      this.logoutTimers.delete(id);
      // Manual disconnect/logout/cancel/delete or a fresh ready() cancels this.
      if (this.clients.has(id) || this.pending.has(id)) return;
      console.log(`[WhatsApp] LOGOUT retry ${attempt}/${LOGOUT_MAX_RETRIES} for ${id}...`);
      this.connect(id, "resume").catch((err) => {
        console.error(`[WhatsApp] LOGOUT retry ${attempt} failed for ${id}:`, err);
      });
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

  private deadlineFor(id: string): number {
    const existing = this.qrs.get(id)?.expiresAt;
    return existing ?? Date.now() + QR_WINDOW_MS;
  }

  private armDeadline(id: string, gen: number) {
    this.clearDeadline(id);
    const timer = setTimeout(() => {
      this.deadlines.delete(id);
      if (gen !== this.currentGen(id)) return;
      console.log(`[WhatsApp] QR window expired for ${id}`);
      whatsappEvents.emit("qr_expired", { id });
      // The browser goes away, but the profile row stays so the dashboard can
      // offer "обновить код". If it really is abandoned, sweepPending collects it.
      this.fail(id, "QR-код устарел — его никто не отсканировал вовремя", "DISCONNECTED", gen).catch((err) =>
        console.error(`[WhatsApp] Failed to clean up expired QR for ${id}:`, err)
      );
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

  private sessionDir(id: string) {
    return path.join(SESSIONS_ROOT, `session-${id}`);
  }

  /**
   * Removes orphaned Chromium Singleton lockfiles for one profile. They are
   * only meaningful while their browser is alive; after a container rebuild
   * they point at a dead host and block every launch with "profile appears
   * to be in use". NOTE: these are DANGLING SYMLINKS (e.g. SingletonLock ->
   * <dead-hostname>-<pid>), so fs.existsSync() reports false for them — it
   * follows the link. Always rm unconditionally with force:true instead.
   */
  private clearStaleProfileLocks(id: string) {
    const dir = this.sessionDir(id);
    for (const name of ["SingletonLock", "SingletonSocket", "SingletonCookie"]) {
      const file = path.join(dir, name);
      try {
        fs.rmSync(file, { force: true });
      } catch (err) {
        console.error(`[WhatsApp] Failed to remove ${name} for ${id}:`, err);
      }
    }
  }

  /** Same as above, for every stored profile — runs once at boot. */
  private clearAllStaleProfileLocks() {
    let dirents: fs.Dirent[] = [];
    try {
      dirents = fs.readdirSync(SESSIONS_ROOT, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (entry.isDirectory() && entry.name.startsWith("session-")) {
        this.clearStaleProfileLocks(entry.name.slice("session-".length));
      }
    }
  }

  private hasSession(id: string) {
    return fs.existsSync(this.sessionDir(id));
  }

  private removeSession(id: string) {
    const dir = this.sessionDir(id);
    if (!fs.existsSync(dir)) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      console.log(`[WhatsApp] Removed session folder for ${id}`);
    } catch (err) {
      console.error(`[WhatsApp] Failed to delete session folder for ${id}:`, err);
    }
  }

  private async destroyClient(id: string) {
    // Serialize teardowns per id and let a racing connect() wait for us via
    // waitForDestroy(). The map entry is removed up front so isRunning()
    // goes false immediately, but the browser close is awaited.
    const prev = this.destroyPromises.get(id);
    if (prev) {
      try {
        await prev;
      } catch {
        // Logged at the source.
      }
    }
    const client = this.clients.get(id);
    this.clients.delete(id);
    if (!client) return;
    // Detach our handlers first: whatsapp-web.js can emit late `disconnected`
    // / `ready` callbacks while destroy() closes the page, and those must not
    // resurrect state or throw into a half-closed browser.
    try {
      client.removeAllListeners();
    } catch (err) {
      console.error(`[WhatsApp] Could not detach listeners for ${id}:`, err);
    }
    const p = (async () => {
      try {
        await client.destroy();
      } catch (e) {
        console.error(`[WhatsApp] Error destroying client ${id}:`, e);
      }
    })();
    this.destroyPromises.set(id, p);
    try {
      await p;
    } finally {
      if (this.destroyPromises.get(id) === p) {
        this.destroyPromises.delete(id);
      }
    }
  }
}

export const wsManager = new WhatsAppManager();
export default wsManager;
