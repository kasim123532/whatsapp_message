import { prisma } from "../db.js";
import { wsManager, whatsappEvents } from "../whatsapp.js";

// Сообщение в WhatsApp, когда номер отвязался.
// UNLINK_NOTIFY_TO   — кому (номер целиком).
// UNLINK_NOTIFY_FROM — с какого подключённого профиля: номер целиком или его окончание.
// Не задано хотя бы одно — уведомления выключены.

const digits = (v: string | undefined) => (v ?? "").replace(/\D/g, "");
const MAX_QUEUE = 50;
const SEND_TIMEOUT_MS = 30000;

interface Unlinked {
  id: string;
  phone: string | null;
  name: string | null;
  reason: string;
}

/** Ждут, пока профиль-отправитель снова будет на связи (в памяти, до рестарта). */
let queue: string[] = [];
let flushing = false;

function render(p: Unlinked): string {
  const when = new Date().toLocaleString("ru-RU", { timeZone: process.env.TZ || "Asia/Almaty" });
  const who = p.phone ? `+${p.phone}` : "без номера";
  return `⚠️ Номер отвязан: ${who}${p.name ? ` (${p.name})` : ""}\nПричина: ${p.reason}\nВремя: ${when}`;
}

async function findSender(from: string) {
  const accounts = await prisma.account.findMany({
    where: { status: "CONNECTED", phone: { endsWith: from } }
  });
  const live = accounts.filter((a) => wsManager.getClient(a.id));
  if (live.length > 1) {
    // Не угадываем, от чьего имени писать.
    console.warn(`[UnlinkNotify] ${live.length} profiles end with ${from}; set the full number in UNLINK_NOTIFY_FROM.`);
    return null;
  }
  return live[0] ? wsManager.getClient(live[0].id) ?? null : null;
}

async function flush() {
  const to = digits(process.env.UNLINK_NOTIFY_TO);
  const from = digits(process.env.UNLINK_NOTIFY_FROM);
  if (!to || !from || flushing) return;
  flushing = true;
  try {
    while (queue.length > 0) {
      const client = await findSender(from);
      if (!client) {
        console.warn(`[UnlinkNotify] Sender profile is unavailable, ${queue.length} message(s) waiting.`);
        return;
      }
      // Убираем до отправки: после таймаута сообщение могло уйти, а дубль хуже пропуска.
      const text = queue.shift() as string;
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          client.sendMessage(`${to}@c.us`, text),
          new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error("send timeout")), SEND_TIMEOUT_MS);
          })
        ]);
        console.log("[UnlinkNotify] Notification sent.");
      } finally {
        clearTimeout(timer);
      }
    }
  } catch (err) {
    console.error("[UnlinkNotify] Send failed:", err);
  } finally {
    flushing = false;
  }
}

export function startUnlinkNotifier() {
  if (!digits(process.env.UNLINK_NOTIFY_TO) || !digits(process.env.UNLINK_NOTIFY_FROM)) {
    console.log("[UnlinkNotify] Disabled (UNLINK_NOTIFY_TO / UNLINK_NOTIFY_FROM not set).");
    return;
  }
  whatsappEvents.on("unlinked", (p: Unlinked) => {
    queue = [...queue, render(p)].slice(-MAX_QUEUE);
    void flush();
  });
  // Отправитель вернулся на связь — досылаем накопленное.
  whatsappEvents.on("ready", () => void flush());
}
