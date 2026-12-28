import { MessageMedia, type Client } from "whatsapp-web.js";
import type { WaClient, WaImage } from "./types.js";

let warnedMsgIdShape = false;

/**
 * WhatsApp Web has been renaming `_serialized` to `$1` on ids, so the id of a
 * sent message can come in several shapes. Try each; as a last resort rebuild
 * the canonical "fromMe_remote_id" form from its parts.
 */
function extractMsgId(msg: any): string | null {
  try {
    const id = msg?.id ?? msg?._data?.id;
    if (typeof id === "string" && id) return id;
    if (!id || typeof id !== "object") return null;
    for (const key of ["_serialized", "$1"]) {
      if (typeof id[key] === "string" && id[key]) return id[key];
    }
    const remote = id.remote;
    const remoteStr =
      typeof remote === "string"
        ? remote
        : remote?._serialized ?? remote?.$1 ?? (remote?.user && remote?.server ? `${remote.user}@${remote.server}` : null);
    if (remoteStr && typeof id.id === "string" && typeof id.fromMe === "boolean") {
      return `${id.fromMe}_${remoteStr}_${id.id}`;
    }
    if (!warnedMsgIdShape) {
      warnedMsgIdShape = true;
      console.warn(`[wwebjs] Unrecognised sent-message id shape, keys: ${Object.keys(id).join(",")}`);
    }
  } catch {
    // never let id bookkeeping fail a send that already went out
  }
  return null;
}

/** Decoded photos keyed by path (a replaced photo gets a new file name). */
const mediaCache = new Map<string, MessageMedia>();

function loadMedia(path: string): MessageMedia {
  let media = mediaCache.get(path);
  if (!media) {
    media = MessageMedia.fromFilePath(path);
    if (mediaCache.size >= 20) mediaCache.clear();
    mediaCache.set(path, media);
  }
  return media;
}

const jid = (phone: string) => `${phone.replace(/\D/g, "")}@c.us`;

class WwebjsClient implements WaClient {
  readonly engine = "wwebjs" as const;

  constructor(private readonly client: Client) {}

  phone(): string | null {
    return (this.client as any).info?.wid?.user ?? null;
  }

  async isHealthy(): Promise<boolean> {
    const state: unknown = await this.client.getState();
    return state === "CONNECTED" && !!(this.client as any).info?.wid;
  }

  isRegistered(phone: string): Promise<boolean> {
    return this.client.isRegisteredUser(jid(phone));
  }

  async sendText(phone: string, text: string) {
    const msg = await this.client.sendMessage(jid(phone), text);
    return { id: extractMsgId(msg) };
  }

  async sendImage(phone: string, file: WaImage, caption?: string) {
    // The mime comes from the file itself here; `file.mime` is for engines that need it.
    const msg = await this.client.sendMessage(jid(phone), loadMedia(file.path), caption ? { caption } : {});
    return { id: extractMsgId(msg) };
  }
}

/**
 * One adapter per browser client, so callers that key caches on the object
 * (health-probe cache, "dead" sets) keep seeing the same identity.
 */
const adapters = new WeakMap<Client, WaClient>();

export function wrapWwebjs(client: Client): WaClient {
  let adapter = adapters.get(client);
  if (!adapter) {
    adapter = new WwebjsClient(client);
    adapters.set(client, adapter);
  }
  return adapter;
}
