// Lifecycle tests for the Baileys session manager, with a fake socket in place
// of WhatsApp and a throwaway SQLite database.   Run: npm test
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const backendDir = path.resolve(__dirname, "..");
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "baileys-test-"));
const schemaSql = execSync("npx prisma migrate diff --from-empty --to-schema-datamodel prisma/schema.prisma --script", {
  cwd: backendDir,
  encoding: "utf8"
});
// Must be set before the app modules load: they read these at import time.
process.env.DATABASE_URL = `file:${path.join(tmp, "test.db")}`;
process.env.BAILEYS_RECONNECT_BASE_MS = "10";
process.env.BAILEYS_STABLE_MS = "100000";
process.env.BAILEYS_TYPING_SCALE = "0";
process.env.BAILEYS_RESUME_STAGGER_MS = "5";
process.chdir(tmp); // sessions/ is resolved from the working directory

type Lib = import("../src/engines/baileysLib.js").BaileysLib;
type Manager = import("../src/engines/baileysManager.js").BaileysManager;
let prisma: typeof import("../src/db.js").prisma;
let events: EventEmitter;
let BaileysManager: typeof import("../src/engines/baileysManager.js").BaileysManager;

class FakeSock {
  ev = new EventEmitter();
  user: { id: string; name?: string } | undefined;
  ended = false;
  loggedOut = false;
  checks: string[][] = [];
  sent: { jid: string; content: any }[] = [];
  presence: string[] = [];
  constructor(public auth: { creds: { me?: { id: string; name?: string }; account?: unknown; pairingCode?: string } }) {
    this.user = auth.creds.me;
  }
  end() {
    this.ended = true;
  }
  async logout() {
    this.loggedOut = true;
  }
  pairingAsked: string[] = [];
  async requestPairingCode(phone: string) {
    this.pairingAsked.push(phone);
    // The real library writes the number into the credentials right here, before anything is linked.
    this.auth.creds.me = { id: `${phone}@s.whatsapp.net`, name: "~" };
    this.auth.creds.pairingCode = "ABCD1234";
    this.ev.emit("creds.update");
    return "ABCD1234";
  }
  async onWhatsApp(...jids: string[]) {
    this.checks.push(jids);
    return jids.filter((j) => !j.startsWith("000")).map((jid) => ({ jid, exists: true }));
  }
  async sendMessage(jid: string, content: any) {
    this.sent.push({ jid, content });
    return { key: { id: `MSG${this.sent.length}` }, message: { echo: content.text ?? "image" } };
  }
  async presenceSubscribe() {}
  async sendPresenceUpdate(type: string) {
    this.presence.push(type);
  }
  // What WhatsApp would do:
  qr(code = "qr-code") {
    this.ev.emit("connection.update", { qr: code });
  }
  scan(phone: string, name = "Менеджер") {
    this.auth.creds.me = { id: `${phone}:3@s.whatsapp.net`, name };
    this.auth.creds.account = { signed: true };
    this.ev.emit("creds.update");
    this.ev.emit("connection.update", { isNewLogin: true });
    this.close(515);
  }
  open() {
    this.user = this.auth.creds.me;
    this.ev.emit("connection.update", { connection: "open" });
  }
  close(code: number, message = "closed") {
    const error = Object.assign(new Error(message), { output: { statusCode: code } });
    this.ev.emit("connection.update", { connection: "close", lastDisconnect: { error } });
  }
}

let socks: FakeSock[] = [];
const lib: Lib = {
  async authState(dir) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "creds.json");
    const creds = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    return { state: { creds }, saveCreds: async () => fs.writeFileSync(file, JSON.stringify(creds)) };
  },
  makeSocket({ auth }) {
    const sock = new FakeSock(auth);
    socks.push(sock);
    return sock as any;
  },
  async proxyAgent() {
    return {};
  }
};

const last = () => socks[socks.length - 1];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(check: () => boolean | Promise<boolean>, what: string, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await sleep(5);
  }
  assert.fail(`timed out waiting for: ${what}`);
}
const row = (id: string) => prisma.account.findUnique({ where: { id } });
const statusIs = (id: string, status: string) => async () => (await row(id))?.status === status;
const sessionDir = (id: string) => path.join(tmp, "sessions", `baileys-${id}`);

let manager: Manager;
let seen: { type: string; payload: any }[] = [];
const types = (id: string) => seen.filter((e) => e.payload.id === id).map((e) => e.type);

async function newProfile(data: Record<string, unknown> = {}) {
  return prisma.account.create({ data: { engine: "baileys", isDraft: true, ...data } as any });
}

/** Creates a profile and links `phone` to it, the way a person with a phone would. */
async function link(phone: string) {
  const acc = await newProfile();
  await manager.connect(acc.id);
  const first = last();
  first.qr();
  await until(() => !!manager.getQr(acc.id), "QR shown");
  first.scan(phone);
  await until(() => last() !== first, "new socket after 515");
  last().open();
  await until(statusIs(acc.id, "CONNECTED"), "CONNECTED");
  return acc.id;
}

before(async () => {
  ({ prisma } = await import("../src/db.js"));
  for (const statement of schemaSql.split(";\n").map((s) => s.trim()).filter(Boolean)) {
    await prisma.$executeRawUnsafe(statement);
  }
  events = (await import("../src/engines/shared.js")).whatsappEvents;
  ({ BaileysManager } = await import("../src/engines/baileysManager.js"));
  for (const type of ["qr", "linking", "qr_expired", "status", "removed", "ready", "unlinked"]) {
    events.on(type, (payload) => seen.push({ type, payload }));
  }
});

beforeEach(async () => {
  if (manager) await manager.stop();
  await prisma.account.deleteMany();
  fs.rmSync(path.join(tmp, "sessions"), { recursive: true, force: true });
  socks = [];
  seen = [];
  manager = new BaileysManager(async () => lib);
});

after(async () => {
  await manager.stop();
  await prisma.$disconnect();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("new profile: QR, scan, 515 restart, connected", async () => {
  const acc = await newProfile();
  await manager.connect(acc.id);
  assert.equal((await row(acc.id))?.status, "CONNECTING");
  assert.equal(manager.getClient(acc.id), undefined);

  const first = last();
  first.qr();
  await until(() => !!manager.getQr(acc.id), "QR shown");
  assert.ok(manager.getQr(acc.id)!.startsWith("data:image/png"));
  assert.ok(manager.getQrExpiresAt(acc.id)! > Date.now());

  first.scan("77010000001");
  await until(() => socks.length === 2, "second socket");
  assert.equal(manager.isLinking(acc.id), true);
  assert.equal(manager.getQr(acc.id), undefined, "a scanned QR is not shown again");

  last().open();
  await until(statusIs(acc.id, "CONNECTED"), "CONNECTED");
  const saved = await row(acc.id);
  assert.equal(saved?.phone, "77010000001");
  assert.equal(saved?.name, "Менеджер");
  assert.equal(saved?.isDraft, false);
  assert.equal(manager.isLinking(acc.id), false);
  assert.equal(manager.getClient(acc.id)?.phone(), "77010000001");
  assert.deepEqual(types(acc.id), ["status", "qr", "linking", "status", "ready"]);
});

test("dropped connection: no sends while down, reconnects, same client object", async () => {
  const id = await link("77010000002");
  const client = manager.getClient(id);
  const before = socks.length;

  last().close(428, "Connection Terminated");
  await sleep(1);
  assert.equal(manager.getClient(id), undefined, "a reconnecting profile takes no sends");
  assert.equal((await row(id))?.status, "CONNECTED", "a short blip does not flip the status");

  await until(() => socks.length === before + 1, "reconnect socket");
  last().open();
  await until(() => manager.getClient(id) !== undefined, "client back");
  assert.equal(manager.getClient(id), client);
  assert.equal((await row(id))?.lastError, null);
});

test("stays down: marked as reconnecting after 3 failures, clears when back", async () => {
  const id = await link("77010000003");
  for (let i = 0; i < 3; i++) {
    const n = socks.length;
    last().close(408, "timed out");
    await until(() => socks.length === n + 1, `reconnect ${i + 1}`);
  }
  await until(async () => !!(await row(id))?.lastError, "lastError set");
  assert.equal((await row(id))?.status, "CONNECTED");
  last().open();
  await until(async () => (await row(id))?.lastError === null, "lastError cleared");
});

test("logged out on the phone: BANNED, no reconnect, next manual login wipes the session", async () => {
  const id = await link("77010000004");
  const n = socks.length;
  last().close(401, "logged out");
  await until(statusIs(id, "BANNED"), "BANNED");
  assert.equal(manager.isRunning(id), false);
  await sleep(50);
  assert.equal(socks.length, n, "no immediate reconnect");
  assert.ok(fs.existsSync(path.join(sessionDir(id), "creds.json")), "kept until an operator logs in again");

  await manager.connect(id); // operator presses "Войти"
  assert.equal(last().auth.creds.me, undefined, "started from empty credentials");
  assert.equal((await row(id))?.status, "CONNECTING");
});

test("session opened elsewhere (440): stops and does not fight for the connection", async () => {
  const id = await link("77010000005");
  const n = socks.length;
  last().close(440, "replaced");
  await until(statusIs(id, "DISCONNECTED"), "DISCONNECTED");
  await sleep(60);
  assert.equal(socks.length, n);
  assert.match((await row(id))?.lastError ?? "", /в другом месте/);
});

test("nobody scans: QR expires, profile row stays for a refresh", async () => {
  const acc = await newProfile();
  await manager.connect(acc.id);
  last().qr();
  await until(() => !!manager.getQr(acc.id), "QR shown");
  last().close(408, "QR refs attempts ended");
  await until(statusIs(acc.id, "DISCONNECTED"), "DISCONNECTED");
  assert.ok(types(acc.id).includes("qr_expired"));
  assert.equal(manager.getQr(acc.id), undefined);
  assert.equal(manager.isRunning(acc.id), false);
});

test("boot: linked profiles resume without a QR, a profile with no session is parked", async () => {
  const id = await link("77010000006");
  await manager.stop(); // process dies; the row still says CONNECTED
  const orphan = await newProfile({ status: "CONNECTED", phone: "77010000007", isDraft: false });

  manager = new BaileysManager(async () => lib);
  socks = [];
  await manager.init();
  await until(() => socks.length === 1, "resume socket");
  assert.equal(last().auth.creds.me?.id, "77010000006:3@s.whatsapp.net");
  last().open();
  await until(() => manager.getClient(id) !== undefined, "resumed");
  assert.equal(manager.getQr(id), undefined);
  assert.equal((await row(orphan.id))?.status, "DISCONNECTED");
});

test("number already linked to a live profile: the newcomer is rejected and deleted", async () => {
  const owner = await link("77010000008");
  const dup = await newProfile();
  await manager.connect(dup.id);
  const first = last();
  first.qr();
  await until(() => !!manager.getQr(dup.id), "QR shown");
  first.scan("77010000008");
  await until(() => last() !== first, "second socket");
  const second = last();
  second.open();
  await until(async () => (await row(dup.id)) === null, "duplicate row deleted");
  assert.equal(second.loggedOut, true, "the extra device is unlinked on the phone");
  assert.deepEqual(manager.getDuplicate(dup.id), { phone: "77010000008" });
  assert.equal(fs.existsSync(sessionDir(dup.id)), false);
  assert.equal((await row(owner))?.phone, "77010000008");
  assert.ok(manager.getClient(owner), "the owner keeps running");
});

test("number of a dead profile: it moves to the new profile with its counters", async () => {
  const old = await newProfile({
    status: "DISCONNECTED",
    isDraft: false,
    phone: "77010000009",
    todaySent: 7,
    totalSent: 40,
    dailyLimit: 50
  });
  const id = await link("77010000009");
  const moved = await row(id);
  assert.equal(moved?.phone, "77010000009");
  assert.equal(moved?.todaySent, 7);
  assert.equal(moved?.totalSent, 40);
  assert.equal(moved?.dailyLimit, 50);
  assert.equal((await row(old.id))?.phone, null);
});

test("client: batched number check, text and photo sends", async () => {
  const id = await link("77010000010");
  const client = manager.getClient(id)!;
  const sock = last();

  const answers = await Promise.all(["+7 701 111 22 33", "00012345", "77015556677"].map((p) => client.isRegistered(p)));
  assert.deepEqual(answers, [true, false, true], "a number missing from the answer is not on WhatsApp");
  assert.equal(sock.checks.length, 1, "one query for the whole batch");
  assert.deepEqual(sock.checks[0], ["77011112233@s.whatsapp.net", "00012345@s.whatsapp.net", "77015556677@s.whatsapp.net"]);

  assert.deepEqual(await client.sendText("+7 (701) 111-22-33", "привет"), { id: "MSG1" });
  assert.equal(sock.sent[0].jid, "77011112233@s.whatsapp.net");
  assert.deepEqual(sock.presence, ["composing", "paused"]);

  const photo = path.join(tmp, "photo.png");
  fs.writeFileSync(photo, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  assert.deepEqual(await client.sendImage("77011112233", { path: photo, mime: "image/png" }, "подпись"), { id: "MSG2" });
  assert.equal(sock.sent[1].content.caption, "подпись");
  assert.equal(sock.sent[1].content.mimetype, "image/png");
  assert.ok(Buffer.isBuffer(sock.sent[1].content.image));
  assert.equal(await client.isHealthy(), true);

  sock.close(428);
  await sleep(1);
  await assert.rejects(client.sendText("77011112233", "x"), /not connected/);
});

test("disconnect: late events of the old socket are ignored, session is kept on disk", async () => {
  const id = await link("77010000011");
  const sock = last();
  await manager.disconnect(id);
  assert.equal(sock.ended, true);
  assert.equal((await row(id))?.status, "DISCONNECTED");
  sock.open();
  sock.close(401);
  await sleep(30);
  assert.equal((await row(id))?.status, "DISCONNECTED");
  assert.equal(manager.isRunning(id), false);
  assert.ok(fs.existsSync(path.join(sessionDir(id), "creds.json")));

  await manager.connect(id); // "Войти" again: no QR needed
  assert.equal(last().auth.creds.me?.id, "77010000011:3@s.whatsapp.net");
});

test("logout: unlinks on the phone, wipes the session, reports it", async () => {
  const id = await link("77010000012");
  const sock = last();
  await manager.logout(id);
  assert.equal(sock.loggedOut, true);
  assert.equal(fs.existsSync(sessionDir(id)), false);
  const saved = await row(id);
  assert.equal(saved?.status, "DISCONNECTED");
  assert.equal(saved?.phone, null);
  assert.ok(types(id).includes("unlinked"));
});

test("pairing code: only once a QR is offered, refused for a number that is already live, then links", async () => {
  const owner = await link("77010000013");
  const acc = await newProfile();
  await manager.connect(acc.id);
  const sock = last();
  await assert.rejects(manager.requestPairingCode(acc.id, "77010000014"), /не готов/);
  sock.qr();
  await until(() => !!manager.getQr(acc.id), "QR shown");

  await assert.rejects(manager.requestPairingCode(acc.id, "123"), /полностью/);
  await assert.rejects(manager.requestPairingCode(acc.id, "+7 701 000 00 13"), /уже подключён/);
  assert.deepEqual(sock.pairingAsked, [], "the phone of a live profile is never bothered");

  const before = manager.getQrExpiresAt(acc.id)!;
  await sleep(20);
  const { code, expiresAt } = await manager.requestPairingCode(acc.id, "+7 (701) 000-00-14");
  assert.equal(code, "ABCD1234");
  assert.deepEqual(sock.pairingAsked, ["77010000014"]);
  assert.ok(expiresAt > before, "typing a code restarts the window");
  await assert.rejects(manager.requestPairingCode(acc.id, "77010000014"), /Подождите/);
  assert.equal(manager.getClient(acc.id), undefined);
  assert.equal(await manager.isLiveOwner(acc.id, "CONNECTING"), false, "a requested code is not a linked phone");

  sock.scan("77010000014"); // the person typed the code: same path as a scan
  await until(() => last() !== sock, "socket after 515");
  last().open();
  await until(statusIs(acc.id, "CONNECTED"), "CONNECTED");
  assert.equal((await row(acc.id))?.phone, "77010000014");
  await assert.rejects(manager.requestPairingCode(acc.id, "77010000014"), /не готов/);
  assert.ok(manager.getClient(owner));
});

test("pairing code never entered: the attempt expires like a QR and the next login starts clean", async () => {
  const acc = await newProfile();
  await manager.connect(acc.id);
  const sock = last();
  sock.qr();
  await until(() => !!manager.getQr(acc.id), "QR shown");
  await manager.requestPairingCode(acc.id, "77010000015");
  const n = socks.length;
  sock.close(408, "QR refs attempts ended");
  await until(statusIs(acc.id, "DISCONNECTED"), "DISCONNECTED");
  await sleep(40);
  assert.equal(socks.length, n, "not treated as a linked profile that should reconnect");
  assert.ok(types(acc.id).includes("qr_expired"));
  assert.equal((await row(acc.id))?.phone, null);
  const creds = JSON.parse(fs.readFileSync(path.join(sessionDir(acc.id), "creds.json"), "utf8"));
  assert.equal(creds.me.name, "~", "the half-finished pairing is still on disk");

  await manager.connect(acc.id);
  assert.equal(last().auth.creds.me, undefined, "a new attempt does not log in with a number that was never linked");
});

test("router: forwards by engine and loads without starting anything", async () => {
  const { wsManager } = await import("../src/whatsapp.js");
  assert.equal(wsManager.getClient("nobody"), undefined);
  assert.equal(wsManager.isRunning("nobody"), false);
  assert.equal(await wsManager.isLiveOwner("nobody", "CONNECTED"), false);
});

test("engine switch: the row keeps its number and counters, both session folders go, no unlink alert", async () => {
  const { wsManager } = await import("../src/whatsapp.js");
  const acc = await prisma.account.create({
    data: { engine: "wwebjs", phone: "77010000016", isDraft: false, totalSent: 41, todaySent: 7, dailyLimit: 30 } as any
  });
  const oldDir = path.join(tmp, "sessions", `session-${acc.id}`);
  fs.mkdirSync(oldDir, { recursive: true });

  // The session is down, so nothing can be unlinked on the phone.
  assert.deepEqual(await wsManager.switchEngine(acc.id, "baileys"), { unlinked: false });
  let saved = await row(acc.id);
  assert.equal(saved?.engine, "baileys");
  assert.equal(saved?.status, "DISCONNECTED");
  assert.equal(saved?.phone, "77010000016");
  assert.deepEqual([saved?.totalSent, saved?.todaySent, saved?.dailyLimit], [41, 7, 30]);
  assert.equal(fs.existsSync(oldDir), false);
  assert.equal(types(acc.id).includes("unlinked"), false);

  // And back: the rollback of Phase 6.
  fs.mkdirSync(sessionDir(acc.id), { recursive: true });
  await wsManager.switchEngine(acc.id, "wwebjs");
  saved = await row(acc.id);
  assert.equal(saved?.engine, "wwebjs");
  assert.equal(saved?.phone, "77010000016");
  assert.equal(fs.existsSync(sessionDir(acc.id)), false);
});

test("logout for an engine switch: device unlinked on the phone, number stays on the row, no alert", async () => {
  const id = await link("77010000017");
  const sock = last();
  await manager.logout(id, true);
  assert.equal(sock.loggedOut, true);
  assert.equal(fs.existsSync(sessionDir(id)), false);
  assert.equal((await row(id))?.phone, "77010000017");
  assert.equal(types(id).includes("unlinked"), false);

  // The next login is a fresh QR, and the same number links back onto the same row.
  await manager.connect(id);
  assert.equal(last().auth.creds.me, undefined);
  last().qr();
  await until(() => !!manager.getQr(id), "QR shown");
  const first = last();
  first.scan("77010000017");
  await until(() => last() !== first, "new socket after 515");
  last().open();
  await until(statusIs(id, "CONNECTED"), "CONNECTED");
  assert.equal((await prisma.account.count()), 1, "the row was not treated as a duplicate of itself");
});
