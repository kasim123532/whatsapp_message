import { Router } from "express";
import { prisma } from "../db.js";
import { isValidJoinKey, joinKey } from "../lib/auth.js";
import { freeProxies } from "./accounts.js";
import { getNewSessionEngine } from "../lib/engines.js";

/** Never-scanned invite profiles allowed at once; each one is a live Chromium. */
const MAX_PENDING = Number(process.env.JOIN_MAX_PENDING) || 10;

function autoName(): string {
  const stamp = new Date().toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
  return `Приглашение ${stamp}`;
}

/**
 * POST /api/join/:key — public. Opening the invite link creates a fresh draft
 * profile (auto name, next unused proxy from the pool) and hands back its id;
 * the page then continues on the usual /connect/:id live-QR screen.
 */
export const joinPublicRouter = Router();

joinPublicRouter.post("/:key", async (req, res) => {
  try {
    if (!isValidJoinKey(req.params.key)) {
      return res.status(403).json({ error: "Ссылка недействительна" });
    }

    const pending = await prisma.account.count({
      where: { isDraft: true, phone: null, status: { not: "CONNECTED" } }
    });
    if (pending >= MAX_PENDING) {
      return res
        .status(429)
        .json({ error: "Сейчас слишком много ожидающих подключений. Попробуйте через несколько минут." });
    }

    const account = await prisma.account.create({
      data: {
        name: autoName(),
        proxy: (await freeProxies())[0] || "",
        status: "DISCONNECTED",
        engine: await getNewSessionEngine(),
        isDraft: true
      }
    });
    res.status(201).json({ id: account.id });
  } catch (err: any) {
    console.error("[Join] failed:", err);
    res.status(500).json({ error: "Не удалось создать подключение" });
  }
});

/** GET /api/invite-link — behind the dashboard password; shows the key to the operator. */
export const inviteLinkRouter = Router();

inviteLinkRouter.get("/", (_req, res) => {
  res.json({ key: joinKey() });
});
