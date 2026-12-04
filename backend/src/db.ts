import "dotenv/config";
import { PrismaClient } from "@prisma/client";

/**
 * SQLite: по умолчанию Prisma ждёт снятия блокировки всего 5 с, после чего
 * падает с "Operations timed out ... database failed to respond". Планировщик
 * и API пишут в одну базу, поэтому ждём дольше (socket_timeout = busy_timeout
 * для каждого соединения пула).
 */
function withSqliteTimeout(url: string | undefined): string | undefined {
  if (!url || !url.startsWith("file:")) return url;
  if (/[?&]socket_timeout=/.test(url)) return url;
  const sep = url.includes("?") ? "&" : "?";
  const seconds = Number(process.env.SQLITE_BUSY_TIMEOUT_SEC) || 30;
  return `${url}${sep}socket_timeout=${seconds}`;
}

const dbUrl = withSqliteTimeout(process.env.DATABASE_URL);

export const prisma = new PrismaClient(dbUrl ? { datasources: { db: { url: dbUrl } } } : undefined);

/**
 * WAL: чтение не блокирует запись и наоборот — UI и планировщик больше не
 * душат друг друга. Режим сохраняется в самом файле базы.
 */
async function initDb() {
  // Смена режима журнала требует монопольного доступа — на старте он может
  // пересечься с первыми запросами, поэтому пробуем несколько раз.
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      const mode = await prisma.$queryRawUnsafe<{ journal_mode: string }[]>("PRAGMA journal_mode=WAL;");
      console.log(`[DB] SQLite journal_mode=${mode?.[0]?.journal_mode ?? "?"}`);
      return;
    } catch (err: any) {
      if (attempt === 10) {
        console.error("[DB] Failed to enable WAL:", err?.message ?? err);
        return;
      }
      await new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
    }
  }
}

void initDb();
