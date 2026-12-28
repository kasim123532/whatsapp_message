import type { ParsedProxy } from "../lib/proxy.js";

/**
 * The slice of @whiskeysockets/baileys the backend uses, behind one seam.
 *
 * Baileys is ESM-only and this backend compiles to CommonJS, so the library is
 * loaded with a dynamic import() the first time a Baileys session starts. With
 * no Baileys accounts it is never loaded at all. Tests replace this object
 * with a fake socket factory.
 */

/** Codes of `lastDisconnect.error.output.statusCode` (Baileys 7.2.4 `DisconnectReason`). */
export const Close = {
  loggedOut: 401,
  forbidden: 403,
  timedOut: 408,
  multideviceMismatch: 411,
  connectionClosed: 428,
  connectionReplaced: 440,
  badSession: 500,
  unavailableService: 503,
  restartRequired: 515
} as const;

export interface ConnectionUpdate {
  connection?: "open" | "connecting" | "close";
  lastDisconnect?: { error?: unknown };
  qr?: string;
  isNewLogin?: boolean;
}

export interface SentMessage {
  key?: { id?: string | null };
  message?: unknown;
}

/** The parts of a Baileys socket the manager and the client adapter touch. */
export interface Sock {
  ev: {
    on(event: "connection.update", listener: (update: ConnectionUpdate) => void): void;
    on(event: "creds.update", listener: () => void): void;
  };
  user?: { id: string; name?: string; notify?: string };
  end(error: Error | undefined): Promise<void> | void;
  logout(): Promise<void>;
  /** Link by typing a code on the phone instead of scanning. Returns the 8-character code. */
  requestPairingCode(phone: string): Promise<string>;
  onWhatsApp(...jids: string[]): Promise<{ jid: string; exists: boolean }[] | undefined>;
  sendMessage(jid: string, content: Record<string, unknown>): Promise<SentMessage | undefined>;
  presenceSubscribe(jid: string): Promise<void>;
  sendPresenceUpdate(type: "composing" | "paused", jid: string): Promise<void>;
}

export interface AuthHandle {
  state: {
    creds: {
      /**
       * Set by a successful link, but also as soon as a pairing code is
       * requested (with the name "~"), so on its own it does not mean "linked".
       */
      me?: { id: string; name?: string };
      /** The signed device identity. Present only after WhatsApp accepted the link. */
      account?: unknown;
    };
  };
  saveCreds(): Promise<void>;
}

/** True once a phone has really been linked: a pending pairing code does not count. */
export function isLinked(auth: AuthHandle): boolean {
  const { me, account } = auth.state.creds;
  return !!me?.id && !!account;
}

export interface SocketOptions {
  auth: AuthHandle["state"];
  agent?: unknown;
  /** Answers WhatsApp's "please resend" requests for messages we sent. */
  getMessage(id: string): unknown;
}

export interface BaileysLib {
  authState(dir: string): Promise<AuthHandle>;
  makeSocket(options: SocketOptions): Sock;
  proxyAgent(proxy: ParsedProxy): Promise<unknown>;
}

const noop = () => {};
const verbose = /^(1|true|warn)$/i.test(process.env.BAILEYS_LOG ?? "");
/** Baileys wants a pino-shaped logger; it is silent unless BAILEYS_LOG=1. */
const logger = {
  level: verbose ? "warn" : "silent",
  child() {
    return logger;
  },
  trace: noop,
  debug: noop,
  info: noop,
  warn: verbose ? (obj: unknown, msg?: string) => console.warn("[Baileys]", msg ?? "", obj) : noop,
  error: verbose ? (obj: unknown, msg?: string) => console.error("[Baileys]", msg ?? "", obj) : noop
};

/** "2.3000.1058448691" from BAILEYS_WA_VERSION; unset means the version bundled with the pinned library. */
function pinnedVersion(): [number, number, number] | undefined {
  const parts = (process.env.BAILEYS_WA_VERSION ?? "").split(".").map(Number);
  return parts.length === 3 && parts.every((n) => Number.isInteger(n) && n >= 0)
    ? (parts as [number, number, number])
    : undefined;
}

let real: Promise<BaileysLib> | null = null;

export function loadBaileys(): Promise<BaileysLib> {
  real ??= (async () => {
    const lib = await import("@whiskeysockets/baileys");
    const version = pinnedVersion();
    return {
      authState: (dir) => lib.useMultiFileAuthState(dir) as unknown as Promise<AuthHandle>,
      makeSocket: ({ auth, agent, getMessage }) =>
        lib.makeWASocket({
          auth: auth as any,
          ...(version ? { version } : {}),
          // `agent` carries the WebSocket, `fetchAgent` media uploads.
          ...(agent ? { agent: agent as any, fetchAgent: agent as any } : {}),
          logger: logger as any,
          // A send-only account: no history, no "online" badge, no extras.
          markOnlineOnConnect: false,
          syncFullHistory: false,
          shouldSyncHistoryMessage: () => false,
          generateHighQualityLinkPreview: false,
          emitOwnEvents: false,
          recentMessageCache: { maxMessages: 500 },
          getMessage: async (key) => (key?.id ? (getMessage(key.id) as any) : undefined)
        }) as unknown as Sock,
      proxyAgent: async (proxy) => {
        const auth = proxy.username
          ? `${encodeURIComponent(proxy.username)}:${encodeURIComponent(proxy.password ?? "")}@`
          : "";
        const url = `${proxy.protocol}://${auth}${proxy.host}:${proxy.port}`;
        if (proxy.protocol.startsWith("socks")) {
          const { SocksProxyAgent } = await import("socks-proxy-agent");
          return new SocksProxyAgent(url);
        }
        const { HttpsProxyAgent } = await import("https-proxy-agent");
        return new HttpsProxyAgent(url);
      }
    };
  })();
  // A failed load (missing package) must not be cached forever.
  real.catch(() => {
    real = null;
  });
  return real;
}
