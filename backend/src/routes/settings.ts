import { Router } from "express";
import { prisma } from "../db.js";
import {
  ENGINE_AVAILABLE,
  getStoredNewSessionEngine,
  isEngine,
  setNewSessionEngine,
  type Engine
} from "../lib/engines.js";
import { readMemory } from "../lib/memory.js";
import { wsManager } from "../whatsapp.js";

const router = Router();

async function payload() {
  const [newSessionEngine, grouped] = await Promise.all([
    getStoredNewSessionEngine(),
    prisma.account.groupBy({ by: ["engine"], _count: { _all: true } })
  ]);
  const sessions: Record<Engine, number> = { wwebjs: 0, baileys: 0 };
  for (const row of grouped) {
    if (isEngine(row.engine)) sessions[row.engine] = row._count._all;
  }
  // `sessions` counts profiles; `live` counts the ones held in memory right now.
  return {
    newSessionEngine,
    available: ENGINE_AVAILABLE,
    sessions,
    live: wsManager.liveCounts(),
    memory: readMemory()
  };
}

router.get("/", async (_req, res) => {
  try {
    res.json(await payload());
  } catch (err: any) {
    console.error("[Settings] read failed:", err);
    res.status(500).json({ error: "Не удалось загрузить настройки" });
  }
});

router.put("/", async (req, res) => {
  try {
    const { newSessionEngine } = req.body || {};
    if (newSessionEngine !== undefined) {
      if (!isEngine(newSessionEngine)) {
        return res.status(400).json({ error: "Неизвестный движок" });
      }
      if (!ENGINE_AVAILABLE[newSessionEngine]) {
        return res.status(400).json({ error: "Движок Baileys ещё не подключён в этой сборке" });
      }
      await setNewSessionEngine(newSessionEngine);
    }
    res.json(await payload());
  } catch (err: any) {
    console.error("[Settings] write failed:", err);
    res.status(500).json({ error: "Не удалось сохранить настройки" });
  }
});

export default router;
