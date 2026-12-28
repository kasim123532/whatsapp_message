// Phase 1 spike for docs/BAILEYS_PLAN.md. Standalone: not imported by the app.
//
//   node spike.mjs qr                 link by scanning a QR printed in the terminal
//   node spike.mjs code 77011234567   link with an 8-character pairing code
//   PROXY=http://user:pass@host:port node spike.mjs qr     (optional proxy)
//
// Once linked, type commands:
//   check 7701..., 7702...      onWhatsApp lookup
//   send  7701... hello world   plain send
//   typing 7701... hello world  composing presence, delay, then send
//   otyping 7701... hello world same, but goes online first and offline after
//   image 7701... /path/a.png caption   photo with caption
//   rss                         memory now
//   quit
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";
import pino from "pino";
import qrcode from "qrcode-terminal";
import readline from "node:readline";
import fs from "node:fs";

const mode = process.argv[2] === "code" ? "code" : "qr";
const pairPhone = (process.argv[3] || "").replace(/\D/g, "");
if (mode === "code" && !pairPhone) {
  console.error("usage: node spike.mjs code <phone digits, e.g. 77011234567>");
  process.exit(1);
}

const AUTH_DIR = new URL("./auth", import.meta.url).pathname;
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;
const log = (...a) => {
  const line = `[${stamp()}] ${a.join(" ")}`;
  console.log(line);
  fs.appendFileSync(new URL("./spike.log", import.meta.url).pathname, line + "\n");
};
const rssMb = () => Math.round(process.memoryUsage().rss / 1048576);

let agent;
if (process.env.PROXY) {
  const { HttpsProxyAgent } = await import("https-proxy-agent").catch(() => ({}));
  if (!HttpsProxyAgent) {
    console.error("PROXY set but https-proxy-agent is not installed: npm i https-proxy-agent");
    process.exit(1);
  }
  agent = new HttpsProxyAgent(process.env.PROXY);
  log("using proxy", process.env.PROXY.replace(/\/\/.*@/, "//***@"));
}

// getMessage: answers WhatsApp's "please resend" requests (plan section 3, item 11).
const sent = new Map();
const MAX_SENT = 500;

const { state, saveCreds } = useMultiFileAuthState ? await useMultiFileAuthState(AUTH_DIR) : {};
const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
log("baileys ok, WA web version", version ? version.join(".") : "(default)");

let sock;
let qrCount = 0;
let lastQrAt = 0;
let codeAsked = false;

function start() {
  sock = makeWASocket({
    auth: state,
    ...(version ? { version } : {}),
    ...(agent ? { agent, fetchAgent: agent } : {}),
    logger: pino({ level: "silent" }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
    shouldSyncHistoryMessage: () => false,
    generateHighQualityLinkPreview: false,
    emitOwnEvents: false,
    getMessage: async (key) => sent.get(key.id)
  });

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async (u) => {
    const { connection, lastDisconnect, qr } = u;

    if (qr) {
      qrCount++;
      const gap = lastQrAt ? ((Date.now() - lastQrAt) / 1000).toFixed(1) : "-";
      lastQrAt = Date.now();
      log(`QR #${qrCount} (gap since previous: ${gap}s)`);
      if (mode === "qr") {
        qrcode.generate(qr, { small: true });
      } else if (!codeAsked && !state.creds.registered) {
        codeAsked = true;
        try {
          const code = await sock.requestPairingCode(pairPhone);
          log(`PAIRING CODE for +${pairPhone}: ${code}`);
          log("On the phone: WhatsApp > Linked devices > Link a device > Link with phone number instead.");
        } catch (err) {
          log("requestPairingCode failed:", err?.message || err);
        }
      }
    }

    if (connection) log("connection:", connection);

    if (connection === "open") {
      log(`LINKED as ${sock.user?.id} (${sock.user?.name || "no name"}) rss=${rssMb()}MB`);
      log('type "check", "send", "typing", "rss" or "quit"');
    }

    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      const name = DisconnectReason[code] || "unknown";
      log(`CLOSED code=${code} (${name}) ${lastDisconnect?.error?.message || ""}`);
      if (code === DisconnectReason.restartRequired) {
        log("restartRequired: normal after scan, opening a new socket with the same creds");
        start();
      } else if (code === DisconnectReason.loggedOut) {
        log("loggedOut: session is dead, delete ./auth to link again");
        process.exit(0);
      } else if (code === DisconnectReason.connectionReplaced) {
        log("connectionReplaced: not reconnecting");
        process.exit(0);
      } else if (state.creds.registered) {
        log("transient close, reconnecting in 3s");
        setTimeout(start, 3000);
      } else {
        log("not linked and the socket closed (QR rotation exhausted?). Run again.");
        process.exit(0);
      }
    }
  });
}

async function sendImage(phone, file, caption) {
  const to = `${phone.replace(/\D/g, "")}@s.whatsapp.net`;
  const buf = fs.readFileSync(file);
  const t = Date.now();
  const msg = await sock.sendMessage(to, { image: buf, caption, mimetype: "image/png" });
  if (msg?.key?.id) sent.set(msg.key.id, msg.message);
  log(`sent image (${buf.length} bytes) to +${phone} in ${Date.now() - t}ms id=${msg?.key?.id}`);
}

const jid = (p) => `${p.replace(/\D/g, "")}@s.whatsapp.net`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendText(phone, text, withTyping, online = false) {
  const to = jid(phone);
  // A real person is "online" while typing; an account that never announced
  // itself may have its chatstate ignored by WhatsApp.
  if (online) await sock.sendPresenceUpdate("available");
  if (withTyping) {
    const ms = Math.min(6000, 1500 + text.length * 60 + Math.random() * 1000);
    await sock.presenceSubscribe(to);
    await sock.sendPresenceUpdate("composing", to);
    await sleep(ms);
    await sock.sendPresenceUpdate("paused", to);
  }
  const msg = await sock.sendMessage(to, { text });
  if (msg?.key?.id) {
    sent.set(msg.key.id, msg.message);
    if (sent.size > MAX_SENT) sent.delete(sent.keys().next().value);
  }
  log(`sent to +${phone}${withTyping ? " (with typing)" : ""}${online ? " (online)" : ""} id=${msg?.key?.id}`);
  if (online) {
    await sleep(3000);
    await sock.sendPresenceUpdate("unavailable");
  }
}

start();

setInterval(() => log(`rss=${rssMb()}MB heapUsed=${Math.round(process.memoryUsage().heapUsed / 1048576)}MB`), 60_000).unref();

const rl = readline.createInterface({ input: process.stdin });
rl.on("line", async (line) => {
  const [cmd, ...rest] = line.trim().split(/\s+/);
  try {
    if (cmd === "rss") log(`rss=${rssMb()}MB`);
    else if (cmd === "quit") process.exit(0);
    else if (cmd === "check") {
      const nums = rest.join(" ").split(/[,\s]+/).filter(Boolean);
      const t = Date.now();
      const res = await sock.onWhatsApp(...nums.map(jid));
      log(`onWhatsApp ${nums.length} numbers in ${Date.now() - t}ms:`, JSON.stringify(res));
    } else if (cmd === "image") {
      const [phone, file, ...words] = rest;
      await sendImage(phone, file, words.join(" ") || undefined);
    } else if (cmd === "send" || cmd === "typing" || cmd === "otyping") {
      const [phone, ...words] = rest;
      await sendText(phone, words.join(" ") || "test", cmd !== "send", cmd === "otyping");
    } else if (cmd) log("unknown command");
  } catch (err) {
    log("command failed:", err?.message || err);
  }
});
