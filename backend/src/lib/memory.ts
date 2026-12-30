import fs from "fs";

/**
 * Memory actually used by each engine, so the saving from Baileys is measured
 * and not assumed (docs/BAILEYS_PLAN.md, Phase 5).
 *
 * whatsapp-web.js keeps its sessions in Chromium child processes; Baileys
 * sockets live inside this Node process, together with the server itself.
 */

function kbField(text: string, field: string): number {
  const match = text.match(new RegExp(`^${field}:\\s+(\\d+) kB`, "m"));
  return match ? Number(match[1]) : 0;
}

/** Proportional memory of one process in kB (shared pages counted once across processes). */
function processKb(pid: string): number {
  try {
    return kbField(fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8"), "Pss");
  } catch {
    try {
      return kbField(fs.readFileSync(`/proc/${pid}/status`, "utf8"), "VmRSS");
    } catch {
      return 0;
    }
  }
}

export interface MemoryReading {
  /** This Node process: API, scheduler and every Baileys socket. */
  serverMb: number;
  /** All Chromium processes of whatsapp-web.js sessions. Null where /proc is not available. */
  browsersMb: number | null;
}

export function readMemory(): MemoryReading {
  const serverMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
  let pids: string[];
  try {
    pids = fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name));
  } catch {
    return { serverMb, browsersMb: null };
  }
  let kb = 0;
  for (const pid of pids) {
    if (pid === String(process.pid)) continue;
    let cmd: string;
    try {
      cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
    } catch {
      continue; // exited meanwhile
    }
    if (/chrom/i.test(cmd.split("\0")[0] || "")) kb += processKb(pid);
  }
  return { serverMb, browsersMb: Math.round(kb / 1024) };
}
