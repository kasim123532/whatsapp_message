import fs from "fs";
import type { Sock, SentMessage } from "./baileysLib.js";
import { sleep } from "./shared.js";
import type { WaClient, WaImage } from "./types.js";

/**
 * Show "typing…" to the recipient for a moment before each send (plan section
 * 8, decision 2). Whether it lowers bans is unproven and its visibility was not
 * confirmed in the spike, so BAILEYS_TYPING=0 switches it off.
 */
const TYPING = !/^(0|false|off)$/i.test(process.env.BAILEYS_TYPING ?? "");
const TYPING_SCALE = Number(process.env.BAILEYS_TYPING_SCALE ?? 1);

/** Lookups that arrive within this window share one onWhatsApp query. */
const CHECK_WINDOW_MS = 40;
const CHECK_BATCH = 50;

/** Sent messages kept per account to answer "please resend" requests. */
const MAX_SENT = 500;

const digitsOf = (value: string) => value.replace(/\D/g, "");
const jid = (phone: string) => `${digitsOf(phone)}@s.whatsapp.net`;

/** "7701234567:12@s.whatsapp.net" -> "7701234567". */
export function phoneOfJid(id: string | undefined | null): string | null {
  if (!id) return null;
  const user = id.split("@")[0].split(":")[0];
  return /^\d+$/.test(user) ? user : null;
}

/** What the adapter needs from the manager: the socket currently in use, if it is open. */
export interface SocketSource {
  current(): Sock | null;
  ownId(): string | undefined;
}

interface PendingCheck {
  digits: string;
  resolve: (registered: boolean) => void;
  reject: (err: unknown) => void;
}

/**
 * One adapter per account for the life of its session. Baileys replaces the
 * socket on every reconnect, so the adapter asks for the current one each time
 * instead of holding it; callers that key caches on the adapter keep working.
 */
export class BaileysClient implements WaClient {
  readonly engine = "baileys" as const;
  private sent = new Map<string, unknown>();
  private checks: PendingCheck[] = [];
  private checkTimer: NodeJS.Timeout | null = null;

  constructor(private readonly source: SocketSource) {}

  private sock(): Sock {
    const sock = this.source.current();
    if (!sock) throw new Error("WhatsApp session is not connected");
    return sock;
  }

  phone(): string | null {
    return phoneOfJid(this.source.ownId());
  }

  async isHealthy(): Promise<boolean> {
    return !!this.source.current()?.user;
  }

  /** A message we sent, for Baileys' getMessage callback. */
  sentMessage(id: string): unknown {
    return this.sent.get(id);
  }

  isRegistered(phone: string): Promise<boolean> {
    const digits = digitsOf(phone);
    return new Promise<boolean>((resolve, reject) => {
      this.checks.push({ digits, resolve, reject });
      if (this.checks.length >= CHECK_BATCH) {
        void this.flushChecks();
      } else if (!this.checkTimer) {
        this.checkTimer = setTimeout(() => void this.flushChecks(), CHECK_WINDOW_MS);
      }
    });
  }

  private async flushChecks() {
    if (this.checkTimer) clearTimeout(this.checkTimer);
    this.checkTimer = null;
    const batch = this.checks.splice(0, CHECK_BATCH);
    if (this.checks.length > 0) {
      this.checkTimer = setTimeout(() => void this.flushChecks(), CHECK_WINDOW_MS);
    }
    if (batch.length === 0) return;
    try {
      const asked = [...new Set(batch.map((c) => c.digits))];
      const results = await this.sock().onWhatsApp(...asked.map(jid));
      // No answer at all is a failed query, not "nobody is registered".
      if (!results) throw new Error("WhatsApp number check returned nothing");
      // Numbers that are not on WhatsApp are simply absent from the result.
      const found = new Set(results.filter((r) => r.exists).map((r) => digitsOf(r.jid.split("@")[0].split(":")[0])));
      // One number asked and one positive answer: trust it even if the JID came back in another form.
      const single = asked.length === 1 && results.length === 1 && results[0].exists;
      for (const c of batch) c.resolve(single || found.has(c.digits));
    } catch (err) {
      for (const c of batch) c.reject(err);
    }
  }

  private async typing(to: string, length: number) {
    if (!TYPING) return;
    const ms = Math.min(6000, 1500 + length * 60 + Math.random() * 1000) * TYPING_SCALE;
    try {
      const sock = this.sock();
      await sock.presenceSubscribe(to);
      await sock.sendPresenceUpdate("composing", to);
      await sleep(ms);
      await this.sock().sendPresenceUpdate("paused", to);
    } catch (err: any) {
      // Presence is decoration; the send below decides whether this attempt failed.
      console.warn(`[Baileys] typing presence failed: ${err?.message ?? err}`);
    }
  }

  private remember(msg: SentMessage | undefined): { id: string | null } {
    const id = msg?.key?.id ?? null;
    if (id && msg?.message) {
      this.sent.set(id, msg.message);
      if (this.sent.size > MAX_SENT) this.sent.delete(this.sent.keys().next().value as string);
    }
    return { id };
  }

  async sendText(phone: string, text: string) {
    const to = jid(phone);
    await this.typing(to, text.length);
    return this.remember(await this.sock().sendMessage(to, { text }));
  }

  async sendImage(phone: string, file: WaImage, caption?: string) {
    const to = jid(phone);
    const image = await fs.promises.readFile(file.path);
    await this.typing(to, caption?.length ?? 0);
    return this.remember(
      await this.sock().sendMessage(to, { image, mimetype: file.mime, ...(caption ? { caption } : {}) })
    );
  }
}
