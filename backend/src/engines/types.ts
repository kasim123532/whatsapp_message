import type { Engine } from "../lib/engines.js";

/**
 * What the rest of the backend may ask of a linked WhatsApp session, whichever
 * library drives it. Phones are plain digits; each adapter builds its own JID.
 * See docs/BAILEYS_PLAN.md, section 4.1.
 */
export interface WaClient {
  readonly engine: Engine;
  /** Own number in digits, or null while unknown. */
  phone(): string | null;
  /** Cheap liveness probe used before number checks. Callers add the timeout. */
  isHealthy(): Promise<boolean>;
  isRegistered(phone: string): Promise<boolean>;
  sendText(phone: string, text: string): Promise<{ id: string | null }>;
  sendImage(phone: string, file: WaImage, caption?: string): Promise<{ id: string | null }>;
}

export interface WaImage {
  /** Absolute path of the image on disk. */
  path: string;
  mime: string;
}
