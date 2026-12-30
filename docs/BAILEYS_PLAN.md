# Plan: adding Baileys and moving sessions to it

Status (2026-12-30):
- **Live now:** Phases 0-4 are deployed (backend and frontend rebuilt 2026-12-28 17:22 CET from commit `939a4d5`) and committed. "Новые сессии на Baileys" was switched on in `/settings` on 2026-12-28. No Baileys profile exists yet: the three remaining profiles are all `wwebjs`, and all three were stopped from the dashboard on 2026-12-30. Since the deploy the wwebjs side ran normally after the refactor (5 profiles resumed, a campaign sent for two days, one unlink was detected and reported), which is the Phase 2 acceptance run in practice.
- **Phase 5 (code part) and Phase 6 action written and deployed 2026-12-30.** See "Phases 5 and 6 as built". Next: move the first profile (the pilot).

- **All three profiles switched to Baileys 2026-12-30 evening** (owner's decision: finish the move the same day, so the one-week pilot of Phase 5 is skipped). They were stopped at the time, so the old devices were not unlinked on the phones and must be removed there by hand. Each number still needs its one scan. The old Chromium sessions are kept in the data volume, `/app/data/wwebjs-backup-20261230/` (1.5 GB): to undo for one profile, stop it, copy its `session-<id>` folder back into `sessions/`, and set `engine = wwebjs`; this only works while the old device is still listed on the phone. Delete the backup once Baileys has run well for a few days.

Older entries below are kept as written at the time; where they say "not deployed" or "not committed", the line above replaces them.

Status (2026-12-28):
- **Phase 0 done** (settings page, `Account.engine`, `Setting` table, engine registry with Baileys switched off).
- **Phase 1 spike mostly done**, see section 2b. Still open: proxy, several sockets in one process, unlink from the phone.
- **Phase 2 code written, not deployed.** `engines/types.ts`, `engines/wwebjsClient.ts`, `getClient()` returns `WaClient`, the four call sites use it, `tsc` passes. The acceptance run (campaign on a test group, number check, unlink alert) has not been done, because it needs a backend rebuild and restart.
- **Phase 3 code written, not deployed, Baileys still switched off** (`ENGINE_AVAILABLE.baileys = false`). See "Phase 3 as built" below. Checked so far: `tsc`, 13 lifecycle tests on a fake socket (`npm test` in `backend/`), and the compiled build loading the real library and receiving a QR from WhatsApp in about 1 s. **Not checked: any real link or send through the manager, media upload through a proxy, and the rows of section 6 that need a linked phone.**
- **Tested without a phone (2026-12-28)**, in a throwaway container built from the same Dockerfile (Node 20, empty database, live container untouched): the image builds; the server boots; a wwebjs profile still gets its QR (6 s) and cancels cleanly after the refactor; a Baileys profile gets a QR through the normal routes (1.5 s), a second connect gets 409, the QR window expires with `qr_expired`, "обновить код" gives a new code, disconnect and delete remove `sessions/baileys-<id>`, and the janitor sweeps never-linked drafts of both engines; `PUT /api/settings` still refuses Baileys. **Proxy:** through a local authenticated HTTP proxy the WebSocket to `web.whatsapp.com:443` went through the tunnel and produced a QR in 1 s; a wrong password closes with 407 and a dead proxy with 408. SOCKS and media upload through a proxy are untested.
- **Tested on the spare number (2026-12-28 evening)**, in the same kind of throwaway container, with the spike's linked session copied in as `sessions/baileys-<id>` (the spike was stopped first; the session, updated, is back in `scripts/baileys-spike/auth`):
  - Login with stored credentials: `CONNECTED` in 2 s, no QR, phone and name saved.
  - Number check through the Contacts routes: 3 numbers in 332 ms in one query; an unregistered number came back `not_found`.
  - Text campaign through the scheduler: sent, message id stored; the unregistered contact was marked `FAILED "Нет WhatsApp"` with no pause. Photo campaign with caption: sent. The pause after a send came out at 19 s of a 20-25 s interval, so the typing wait is counted inside it. **Arrival on the receiving phone (+77059931051) is not confirmed yet.**
  - Network cut for 75 s: `getClient()` empty, row stayed `CONNECTED` with the reconnecting message and its cause, reconnected within 5 s of the network coming back, message cleared.
  - Container restart: resumed by itself without a QR.
  - Memory: the whole backend process with one linked Baileys account is 129 MB RSS (87 MB by the container's own count), against about 630 MB and more for one Chromium account.
  - Still untested: scanning a QR into the new manager, unlink from the phone, several linked sockets in one process, SOCKS, media through a proxy.
  - **Mistake to know about:** the number `77000000013`, used as a "does not exist" example, is a real WhatsApp account and received the text test message. Use numbers with an impossible length for negative tests.
- **Phase 4 code written (2026-12-28), not deployed, not committed.** `ENGINE_AVAILABLE.baileys = true`; engine badge on the Accounts page and in the QR dialog; a Baileys profile that stays connected while reconnecting now shows its message in the table; pairing code on `/connect/:id` ("Привязать без QR": phone in, 8-character code out) through the public `POST /api/accounts/:id/pairing-code`.
  - Pairing-code rules: Baileys profiles only, only after a QR has been offered, at most 5 codes per login attempt and 15 s apart, refused when the number already belongs to a live profile, and a code restarts the 3-minute window.
  - Tested in a throwaway container: the switch turns on, the invite link creates a Baileys profile, WhatsApp returned a real 8-character code for the spare number, a second request at once gets 429, an unused code expires like a QR, and "обновить код" then gives a fresh QR. 15 lifecycle tests pass. The frontend builds; the new form has not been opened in a browser.
  - **Found on the way:** requesting a pairing code writes the phone number into `creds.me` (name `~`) before anything is linked, and `creds.registered` is only ever set by the pairing-code flow, never by a QR link. "Linked" is therefore `creds.me` **and** `creds.account` (`isLinked()` in `engines/baileysLib.ts`). A login attempt that finds a half-finished pairing on disk wipes it first.
  - Not tested: entering the code on a phone, and the whole flow on a phone screen.
- Phase 7 not started.

Facts about Baileys come from knowledge plus `npm view` on 2026-12-19: `@whiskeysockets/baileys` latest `7.2.4` (published 2026-12-17), `legacy` tag `6.7.24`, `engines.node >= 20`. Confirmed in the 7.2.4 typings: the `DisconnectReason` codes, `requestPairingCode(phone)`, and the `agent`/`fetchAgent` options. Anything else marked **verify** must be confirmed against the 7.2.4 typings in the Phase 1 spike before code depends on it.

---

## 1. Why, and what "done" means

**Problem.** Every connected account is a full headless Chromium running WhatsApp Web: about 630 MB each (3.1 GB for 5 accounts, measured with `docker stats`, and it grows over days). 10 accounts is about 6.3 GB and 20 is about 12.5 GB on a 13.5 GB host that also runs Immich, Chatwoot, n8n and others.

**Goal.** Run sessions over WhatsApp's linked-device WebSocket protocol (Baileys), with no browser.

**Success criteria**

| Metric | Target |
| --- | --- |
| RSS per Baileys account (send-only, idle) | at most 120 MB, expected 40–100 MB |
| Feature parity | QR link, invite link, text and photo sending, number check, duplicate-number handling, unlink alerts, proxy per account, daily limits and pacing |
| Delivery rate vs whatsapp-web.js on the same campaign | within 2 percentage points |
| Bans and forced logouts per account-week | no worse than whatsapp-web.js |
| Unplanned disconnects | at most 1 per account per week |

**Non-goals.** Reading replies, an inbox or opt-out handling (settled: send-only), the official Business API (declined), per-user accounts.

---

## 2. What the code does today (the surface to replace)

All WhatsApp access goes through one singleton, `wsManager` (`backend/src/whatsapp.ts`, about 1000 lines). Routes and the scheduler never touch `whatsapp-web.js` except through it, with a few direct uses of the client object.

**Manager methods other code calls**
`init`, `connect(id, mode)`, `disconnect`, `logout`, `cancelConnect`, `deleteAccount`, `getClient`, `getQr`, `getQrExpiresAt`, `isRunning`, `isLinking`, `isConnecting`, `pendingDeadline`, `getDuplicate`, `sweepPending`.

**Events** (`whatsappEvents`, forwarded to the dashboard WebSocket): `qr`, `linking`, `qr_expired`, `status`, `removed`, `ready`, `unlinked`.

**Direct uses of the wwebjs client object, which must become engine-neutral**

| File | Use |
| --- | --- |
| `services/scheduler.ts` | `getClient()`, `client.sendMessage(id, text)`, `client.sendMessage(id, MessageMedia, {caption})`, `checker.isRegisteredUser(...)`, `MessageMedia.fromFilePath`, `extractMsgId(msg)` |
| `lib/numberCheck.ts` | `client.getState()`, `client.info.wid` (health probe), then `isRegisteredUser` through `getCheckClients()` |
| `routes/contacts.ts` (lines about 337 and 408) | `client.isRegisteredUser` |
| `lib/unlinkNotify.ts` | `getClient()`, `client.sendMessage(to@c.us, text)` |

**Behavior in `whatsapp.ts` that is engine-independent and should be shared, not rewritten:** the QR window (`QR_WINDOW_MS`, 3 min) and draft grace (`PENDING_GRACE_MS`), the janitor sweep, generation guard against stale callbacks, duplicate-number rejection and take-over (`takeOverPhone`, `rejectDuplicate`, `isLiveOwner`), LOGOUT retry/backoff, `unlinkSuspects`, boot-time resume, status/event emission.

**Behavior that is Chromium-specific and has no Baileys equivalent:** Singleton lock cleanup, pinned WhatsApp Web bundle and `.wwebjs_cache`, `patch-wwebjs.cjs`, page-evaluate probes, `initWithRetry` page-reload handling, browser teardown waits, proxy via Chromium flags.

---

## 2b. Spike results so far (2026-12-19, Baileys 7.2.4, spare number)

| Check | Result |
| --- | --- |
| Link with **pairing code** (`requestPairingCode`) | Works. Code returned 0.1 s after connecting, entered on the phone, linked about 33 s later |
| `515 restartRequired` after pairing | Happens once, as expected; new socket with the same creds reached `open` in about 4 s |
| QR rotation | First QR at 1 s, second 60 s later, then every 20 s |
| `onWhatsApp` batch | ~260 ms per call for 4-7 numbers; unregistered numbers are omitted from the result |
| Plain send and send-with-typing | Both sent (message ids returned); delivery on the receiving phone to be confirmed by the owner |
| RSS, whole Node process with 1 linked socket | 136 MB at link time, 140 MB a minute later. This includes Node itself and the library, so the per-account cost on top of the first one will be lower; measure with several sockets before relying on it |
| Typing presence (`composing`) | **Unverified.** Sent with and without going `available` first; the receiving phone showed nothing, but it also showed nothing when a normal phone typed to it, so the viewing side is suspect. Retest later with a different viewing phone. Until it is confirmed visible, treat the typing step as unproven and keep it behind a setting | 
| Session resume after process restart | Works: reconnected in 1.7 s with no QR or code |
| Image send with caption | Works: 42 KB PNG sent in about 1.1 s, arrived as a normal photo with its caption (confirmed by the receiver) |
| Plain text send | Works, arrived normally (confirmed by the receiver) |
| Soak, 1 socket, 2026-12-19 20:25 to 2026-12-28 (8.8 days, still running) | Never logged out and never needed a rescan. **28 transient closes**, about 3 a day: 18 x `428 connectionClosed`, 7 x `503 unavailableService`, 3 x `408 timedOut`. Each reconnected by itself, usually within 5 s (one needed a second try, 33 s). None in the last 2.2 days. Process memory: peak RSS 140 MB; now 31 MB resident plus 75 MB swapped out by the host, so about 106 MB, flat |
| What the soak means for the success criteria | The "at most 1 unplanned disconnect per account per week" target in section 1 cannot be met if short self-healing closes count. Decide whether it should mean "needs a human" (rescan or restart), which the soak met with zero. Either way a send that lands during a 5 s gap must be retried, not failed |
| Still to test | **proxy** (no proxy available yet; `agent`/`fetchAgent` exist in the typings but are unexercised), several sockets in one process, unlink from the phone (run after the soak, because it ends the session) |

## 3. Baileys facts that shape the design

1. **Connection model.** `makeWASocket(config)` returns a socket. State arrives via `sock.ev.on("connection.update", ...)` with `qr`, `connection` (`connecting|open|close`) and `lastDisconnect.error.output.statusCode`. Credentials arrive via `creds.update` and **must be persisted every time** or the session is lost on restart.
2. **QR.** `qr` is a raw string. Render it with the `qrcode` package already in the backend. Baileys rotates the QR itself. **Measured 2026-12-19 (7.2.4):** the first QR appears about 1 s after connecting, the second 60 s later, the third 20 s after that, so the first code lives 60 s and later ones 20 s. It rotates up to a limit (not yet measured) and then closes the connection. So `qrExpiresAt` must be set per `qr` event, not once per 3-minute window.
3. **Restart after scan.** After a successful scan WhatsApp closes the socket with status `515 restartRequired`. This is normal: create a **new socket with the same auth state**. It maps to our `linking` state and must not be treated as a failure.
4. **Disconnect reasons** (`DisconnectReason`, **verify** against typings): `loggedOut 401` (unlinked from phone, treat like wwebjs `LOGOUT`), `forbidden 403`, `badSession 500` (in 7.2.4 a server error with valid credentials: reconnect, do not park), `connectionReplaced 440` (same session opened elsewhere, do **not** reconnect in a loop), `restartRequired 515`, `connectionClosed 428`, `connectionLost 408`, `timedOut 408`, `multideviceMismatch 411`, `unavailableService 503`.
5. **Auth storage.** `useMultiFileAuthState(dir)` works but its docs advise against it for heavy production use, because it writes many small files. For 10–50 accounts it is acceptable if wrapped for **atomic writes** (write temp file, then rename) and a per-account directory `sessions/baileys-<id>/`. A later option is a SQLite-backed auth state.
6. **Number check.** `sock.onWhatsApp(...jids)` accepts several numbers per call and returns `{jid, exists}`. **Measured:** numbers that are not registered are simply **absent** from the result (7 asked, 2 returned), so `isRegistered()` must be `results.some(r => r.exists && r.jid matches)`, never "not `exists: false`". 4-7 numbers took about 260 ms in one call. This is cheaper than the browser round trip and removes most of the batching logic in `numberCheck.ts`.
7. **Sending.** `sock.sendMessage(jid, { text })` and `{ image: Buffer|{url}, caption, mimetype }`. JID form is `<digits>@s.whatsapp.net` (not `@c.us`). The returned object has `key.id`.
8. **Own number.** `sock.user.id` looks like `7701234567:12@s.whatsapp.net`. Strip the `:device` part. v7 introduced LIDs (`@lid`) for some identities, so keep addressing recipients by phone JID and **verify** that sending to phone JIDs still works in 7.x without the contact being known.
9. **Proxy.** Pass `agent` (WebSocket) and `fetchAgent` (media/HTTP), built with `https-proxy-agent` or `socks-proxy-agent` from the existing `parseProxy()` result (**verify** option names). This replaces the Chromium `--proxy-server` flags and removes the proxy-auth page hook.
10. **Things that must be set for a send-only bot** (lower RAM and a quieter footprint):
    `syncFullHistory: false`, `shouldSyncHistoryMessage: () => false`, `markOnlineOnConnect: false`, `generateHighQualityLinkPreview: false`, `emitOwnEvents: false`, no in-memory store, `logger` = silent `pino`.
11. **`getMessage` is not optional for us.** When a recipient's phone fails to decrypt a message it sends a retry request, and Baileys answers it by calling `getMessage(key)`. Without a stored copy the message shows "Waiting for this message" at the recipient. Plan for a small cache of recently sent message protos per account (in-memory LRU of the last ~500, or a SQLite table with a 24 h TTL) plus a `msgRetryCounterCache`.
12. **Pairing code (bonus).** `sock.requestPairingCode(phone)` lets a person link by typing an 8-character code instead of scanning a QR. Useful for the invite link when the scanner is on the same phone. Optional, Phase 6+.

---

## 4. Target design

### 4.1 One small client interface

Replace "whatever `getClient()` returns" with an engine-neutral adapter, so the scheduler and checks stop importing `whatsapp-web.js`.

```ts
// backend/src/engines/types.ts
export interface WaClient {
  readonly engine: "wwebjs" | "baileys";
  /** Own number in digits, or null while unknown. */
  phone(): string | null;
  /** Cheap liveness probe used before number checks. */
  isHealthy(): Promise<boolean>;
  isRegistered(phone: string): Promise<boolean>;
  sendText(phone: string, text: string): Promise<{ id: string | null }>;
  sendImage(phone: string, file: { path: string; mime: string }, caption?: string): Promise<{ id: string | null }>;
}
```

- `engines/wwebjsClient.ts` wraps the existing `Client` (`@c.us`, `MessageMedia`, `getState`, `info.wid`). **Behavior must not change.**
- `engines/baileysClient.ts` wraps the socket (`@s.whatsapp.net`, `onWhatsApp`, buffer image).
- Call sites (scheduler, numberCheck, contacts, unlinkNotify) change from `client.sendMessage(...)`/`isRegisteredUser(...)` to the interface above.

### 4.2 Strangler facade instead of rewriting `whatsapp.ts`

```
routes / scheduler / server
        │   (unchanged API)
   EngineRouter  (exported as `wsManager`)
     ├─ per-account lookup: Account.engine  (cached id → engine)
     ├─ WhatsAppManager   (existing, whatsapp-web.js)      ← untouched in Phase 2-5
     └─ BaileysManager    (new, same public methods)
```

- `EngineRouter` implements the same public methods as today, forwards by account engine, and aggregates `init()`, `sweepPending()` and `getClient()`.
- Both managers emit on the **same** `whatsappEvents` bus, so `server.ts`, `unlinkNotify.ts` and the dashboard WebSocket do not change.
- Shared logic (duplicate take-over, janitor, pending deadline, session-dir cleanup) moves into a small `engines/shared.ts` **only when the second copy would otherwise be needed**. Do not refactor the working wwebjs manager ahead of that.

### 4.3 How wwebjs concepts map onto Baileys

| whatsapp-web.js concept | Baileys equivalent |
| --- | --- |
| `client.on("qr")` | `connection.update` with `qr` (render with `qrcode`, set `qrExpiresAt` per event) |
| 3-min QR window / `armDeadline` | keep the same overall deadline; additionally stop when Baileys gives up rotating QRs (`connection: "close"` while unpaired), then show "обновить код" |
| `authenticated` / `linking` | first `connection.update` after scan, then close with `515` and reopen: set `linking` until `open` |
| `ready` | `connection: "open"` |
| `disconnected` LOGOUT/ban | `close` with `loggedOut`/`forbidden`: mark `BANNED`/dead, wipe session dir, same retry-then-park and `unlinked` event |
| transient disconnect | `close` with other codes: reconnect with backoff, new socket from stored creds |
| `connectionReplaced` | stop, mark `DISCONNECTED` with an error, **no** auto-reconnect |
| `client.destroy()` | `sock.end(undefined)` plus drop listeners; await close |
| `client.logout()` | `sock.logout()` (unlinks on phone), then wipe dir |
| `LocalAuth` dir `sessions/session-<id>` | `sessions/baileys-<id>/` (separate prefix, so the two engines never collide) |
| Chromium Singleton lock cleanup | not needed |
| generation guard | keep: bump on every connect/disconnect and ignore stale callbacks, which matters even more because Baileys reconnects by creating sockets |
| `takeOverPhone` / `rejectDuplicate` | reuse as is: compare `sock.user` phone with `Account.phone` |

### 4.4 Data model (Phase 0, already in the schema)

- `Account.engine String @default("wwebjs")`, fixed at creation.
- `Setting { key, value }` with `newSessionEngine`.
- `lib/engines.ts` holds `ENGINE_AVAILABLE`. **Flipping `baileys: true` there is the single switch that enables the toggle** on `/settings`. The API also rejects selecting an unavailable engine, and `getNewSessionEngine()` never returns one, so a stored preference cannot create sessions the server cannot run.
- Session folders live in the same `backend-sessions` volume, prefixed by engine.

---

## 5. Phases

Effort assumes one developer who knows this codebase. Each phase ends in a state that can be deployed and rolled back on its own.

### Phase 0: Plumbing (done)
- `/settings` page with the "new sessions on Baileys" switch (disabled, with an explanation), `GET/PUT /api/settings`.
- `Account.engine`, `Setting` table; creation paths (`POST /accounts`, `/join`) stamp the engine.
- **Rollback:** nothing depends on it.

### Phase 1: Spike and go/no-go (0.5–1 day)
A standalone script, `backend/scripts/baileys-spike.ts`, not wired into the app.
- Install `@whiskeysockets/baileys`, `pino`, `https-proxy-agent` (or `socks-proxy-agent`) in a scratch directory first.
- With a **spare test number**: QR link, handle `515`, persist creds, kill and restart the process and resume without a QR, send text, send an image, `onWhatsApp` on 20 numbers, run through one of your proxies.
- Measure RSS after 10 minutes and after 24 hours, for 1 and for 5 sockets in one process.
- Record the real `DisconnectReason` values and QR rotation timings, and fix the **verify** items in section 3.
- **Gate:** RSS at most 120 MB per socket, proxy works, no unexplained disconnects in 24 h, sends reach the phone as normal chats (no "waiting for this message").
- **If it fails:** stop here; the only cost is a day. Fall back to the browser trimming options (headless shell, flags, memory limit, parking idle accounts).

### Phase 2: Engine-neutral client (code written 2026-12-28, acceptance pending)
- Add `engines/types.ts` and `engines/wwebjsClient.ts`.
- Change `getClient()` to return `WaClient`; update the four call-site files from section 2.
- Move `MessageMedia` use into the wwebjs adapter; the scheduler passes a file path and mime.
- **Acceptance:** with no Baileys code present, every existing flow behaves identically (run a 20-contact campaign on a test group, number check from Contacts, unlink alert).
- **Rollback:** revert the commit; no data changes.

### Phase 3: `BaileysManager` (3–4 days)
Build in this order, each step testable on its own:
1. Session dir helpers, atomic auth-state wrapper, `getMessage` cache.
2. `connect()` for a new profile: QR events to `qr`/`qrExpiresAt`/`qr_expired`, `515` reopen to `linking`, `open` to `CONNECTED` with phone, name and `isDraft = false`.
3. Resume on boot (`init`): staggered, about 2 s apart, to avoid a reconnect storm; skip accounts whose directory is missing (same orphan rule as today).
4. Failure handling: transient reconnect with backoff, `loggedOut`/`forbidden` to retry-then-park and the `unlinked` event, `connectionReplaced` to stop.
5. `disconnect`, `logout`, `cancelConnect`, `deleteAccount`, `sweepPending` (janitor applies to Baileys drafts too).
6. Duplicate handling (`takeOverPhone`/`rejectDuplicate`) through the shared helper so `/connect/:id` shows the "already connected" message.
7. `BaileysClient` adapter: `sendText`, `sendImage` (both with the typing presence from section 8), `isRegistered` (batched `onWhatsApp`), `isHealthy`.
8. `EngineRouter` facade wired in as `wsManager`; unit tests with a fake socket for the lifecycle map in 4.3.
- **Acceptance:** all of the manual test matrix in section 6, on the spare number, with the feature still hidden.
- **Rollback:** the router falls through to wwebjs for every account (no account has `engine = "baileys"` yet).

#### Phase 3 as built (2026-12-28)

Files: `engines/shared.ts` (event bus, timing constants, `takeOverPhone`, `EngineHost`), `engines/baileysLib.ts` (the only place that imports the library), `engines/baileysManager.ts`, `engines/baileysClient.ts`, `whatsapp.ts` (now the `EngineRouter`, still exported as `wsManager`), `test/baileysManager.test.ts`. The old manager moved unchanged in behavior to `engines/wwebjsManager.ts`.

Where it differs from the plan above, and why:

| Plan said | Built | Reason |
| --- | --- | --- |
| Write an atomic auth-state wrapper (step 1) | Uses the library's `useMultiFileAuthState` as is | 7.2.4 already writes through a temp file and rename and keeps a `.bak` of every file. It also ships `useSqliteAuthState`, the better choice if accounts grow past a few dozen |
| Own `getMessage` cache of 500 (step 1) | Library `recentMessageCache` set to 500, plus a 500-message map per account as the `getMessage` fallback | The library cache is per socket and is lost on each reconnect; the per-account map survives reconnects |
| `badSession 500` parks the account | Treated as a dropped connection, reconnects with backoff | The 7.2.4 typings say 500 is a server error and the credentials stay valid |
| `qrExpiresAt` per `qr` event | One countdown for the whole 3-minute window, as for wwebjs | The dashboard replaces the picture on every `qr` event anyway. If Baileys stops issuing codes first, the profile gets `qr_expired` then |
| `fetchLatestBaileysVersion` as in the spike | The WA version bundled with the pinned library; `BAILEYS_WA_VERSION=2.3000.x` overrides it | No network call at start, same version on every launch. The bundled one is the version the spike ran on |
| Baileys is ESM-only | Loaded with `import()` on the first Baileys connect | The backend compiles to CommonJS. With no Baileys account the library is never loaded |

Behavior worth knowing:

- **Dropped connections** (428, 408, 503, 500, network errors) reconnect by themselves: 2 s, 4 s, 8 s and so on up to 60 s, with jitter, forever. `getClient()` returns nothing while the socket is down, so the scheduler does not claim recipients for that account. The row stays `CONNECTED`; after 3 failed attempts in a row `lastError` says it is reconnecting, and it clears on the next `open`.
- **Resume keeps the stored status** instead of writing `CONNECTING`, so a restart in the middle of a reconnect still resumes the account.
- **401 and 403**: status `BANNED`, 3 retries (5 s, 15 s, 60 s), then parked. The session folder is wiped on the next manual login, not before.
- **440**: stops, no reconnect. **411**: stops.
- **Number checks** made within 40 ms share one `onWhatsApp` query (up to 50 numbers). An empty answer from the library is an error, never "not on WhatsApp".
- **Typing presence** is on by default; `BAILEYS_TYPING=0` turns it off. Its wait is counted inside the account's pause (`scheduler.ts`, `paceFrom`).
- **Cross-engine**: duplicate-number checks and the janitor go through the router, so a number owned by a live profile on one engine is not taken over by a scan on the other. The wwebjs manager now resumes only `engine = "wwebjs"` rows.
- **Not built yet**: pairing code on `/connect/:id` (Phase 4), the per-engine RAM line (Phase 5), the "Перевести на Baileys" action (Phase 6).

### Phase 4: Turn it on for new sessions (0.5 day)
- Flip `ENGINE_AVAILABLE.baileys = true`; the `/settings` switch becomes active.
- Show an engine badge on the Accounts page and in the QR dialog.
- Dockerfile: `npm install` already picks up the new dependency; leave Chromium in the image (still needed).
- **Test:** turn the switch on, open the invite link on a phone, scan, send a test campaign to your own numbers.
- **Rollback:** turn the switch off. Sessions already created on Baileys keep working.

### Phase 5: Pilot, one week (little coding, mostly watching)
- Put **1–2 low-value accounts** on Baileys; keep the rest on wwebjs.
- Give them the same campaign volume and pacing as comparable wwebjs accounts.
- Track daily: delivered/failed, "not on WhatsApp" rate, disconnects, logouts, RAM, any account warnings on the phone.
- **Gate to continue:** no bans or forced logouts that the wwebjs accounts did not also have, delivery within 2 points, at most 1 unplanned disconnect per account.
- Add a "RAM per engine" line to the Dashboard or logs so the saving is measured, not assumed.

### Phase 6: Migrate existing accounts (1–2 days of work, spread over a week)
- **Per-account action "Перевести на Baileys"** (Accounts page). It keeps the same row, so counters, daily limit, pacing and campaign links survive:
  1. `wsManager.logout(id)` on the wwebjs side (unlinks the device and wipes `session-<id>`).
  2. Set `engine = "baileys"`, `status = DISCONNECTED`.
  3. Show the `/connect/<id>` link: the owner of the phone scans a QR once. Existing `isDraft` rules do not apply because the row already has a number; `takeOverPhone` is not triggered since the same row re-links.
- **Every account needs one rescan.** Sessions cannot be converted between libraries.
- **Order of migration**
  1. Accounts that never send (or the `CHECK_ACCOUNT` account: lookups are the cheapest thing to move).
  2. Low-volume senders, one or two per day.
  3. High-volume senders last, after at least a week with no problems on the others.
  4. Keep at least one wwebjs account until Phase 7 as the fallback.
- **Rollback per account:** the same action in reverse ("Вернуть на whatsapp-web.js"), with another rescan.

#### Phases 5 and 6 as built (2026-12-30)

**Engine switch.** `POST /api/accounts/:id/engine {engine}` (dashboard password required) and, on the Accounts page, "Перевести на Baileys" / "Вернуть на whatsapp-web.js" in the row menu with a confirmation. `wsManager.switchEngine()` logs the profile out on its current engine, removes the session folders of both engines, and sets `engine` and `status = DISCONNECTED`. The operator then presses "Войти" and the phone is scanned once (QR or pairing code).

- The row keeps its **number**, counters, daily limit, pacing and campaigns. The number stays so the operator can see which phone to scan; `logout(id, keepRow = true)` is the only new manager code.
- No "номер отвязан" WhatsApp alert is sent for a switch.
- **A stopped session cannot be unlinked on the phone.** If the profile is not connected at the moment of the switch, only the local session is wiped and the old entry stays in the phone's "Связанные устройства" until removed by hand (the dashboard says so). To unlink cleanly, press "Войти" first and switch while it is connected.
- Refused for a profile with no number (delete it and create a new one instead) and for the engine it already runs on.
- Until the number is scanned again the profile sends nothing; campaigns that use it simply skip it.

**Memory line.** `/settings` shows, refreshed every 30 s: memory of all Chromium processes (proportional, from `/proc/<pid>/smaps_rollup`) with the number of open browsers, and the memory of the Node process (server plus every Baileys socket) with the number of sockets. `GET /api/settings` returns the same as `live` and `memory`.

**Tested:** 17 lifecycle tests (two new: the switch through the router in both directions, and a switch followed by a re-link onto the same row). In a throwaway container: a wwebjs profile showing a QR was switched (browser gone, folder gone, number kept), got a Baileys QR in 3 s, and was switched back; the four refusals return 400/404. Measured there: one Chromium on the QR screen 665 MB; the server alone 110 MB, 150 MB with the first Baileys socket (that includes loading the library once).
**Not tested:** a switch of a really linked number, and the new menu item and dialog in a browser.

**First migration, step by step** (this is the Phase 5 pilot):
1. Pick the profile (decision 5).
2. "Войти" on it so it is connected, then "Перевести на Baileys" and confirm.
3. "Войти" again, scan the QR with that phone (or use "Привязать без QR" on its `/connect/:id` link).
4. Check that the row shows `CONNECTED` with the Baileys badge and the same counters, send a small campaign to own numbers, and read the memory line.
5. Watch it for a week next to a wwebjs profile with the same volume before moving the next one.

### Phase 7: Remove the browser (0.5 day, only after about 2 stable weeks on 100% Baileys)
- Delete the wwebjs manager, adapter, `scripts/patch-wwebjs.cjs`, `.wwebjs_cache`, `PINNED_WEB_VERSION`.
- Remove `chromium` and the font packages from the backend Dockerfile (image shrinks by several hundred MB), remove `whatsapp-web.js` and Puppeteer from `package.json`.
- Lower the container memory limit to match the measured use.
- Keep `Account.engine` as a column (harmless) or drop it.

**Total.** About 7–9 working days of development plus a one-week pilot and a one-week migration, mostly waiting.

---

## 6. Test matrix (run in Phase 3 and again in Phase 4)

| Case | Expected |
| --- | --- |
| New profile from dashboard, scan QR | `CONNECTED`, phone and name filled, draft flag cleared |
| New profile from invite link on a phone | live QR on `/connect/:id`, page shows "connected" |
| QR not scanned for 5 min | profile deleted by janitor, same as today |
| QR rotates while page open | page shows the new code, countdown follows each rotation |
| Backend restart | session resumes with **no** QR, staggered |
| Unlink device on the phone | `loggedOut` handling, `unlinked` event, WhatsApp alert, retry-then-park, status `BANNED`/disconnected |
| Scan a number already owned by a live profile | new profile rejected and deleted, `/connect` shows "already connected" |
| Scan a number owned by a dead profile | number moves, counters and campaigns move |
| Same session opened elsewhere (`440`) | stops, no reconnect loop, clear error |
| Text and photo send, with variables and caption | arrives as a normal chat, not "waiting for this message" |
| Recipient not on WhatsApp | marked failed "Нет WhatsApp", no pacing penalty |
| Pre-send check and Contacts check through `CHECK_ACCOUNT` | work through a Baileys account |
| Proxy set on the account | connection exits through that IP (check with a what-is-my-IP request via the same agent) |
| Delete profile | socket closed, directory removed |
| 24 h soak with 5 Baileys sockets | RSS flat, no leaked sockets or listeners |

---

## 7. Risks and mitigations

| Risk | Mitigation |
| --- | --- |
| **Protocol breakage.** Baileys re-implements the protocol; WhatsApp changes can break it until a patch ships. | Pin an exact version. Keep wwebjs working until Phase 7. Have a one-command rebuild procedure for a bump. Watch the repo's releases. |
| **Ban profile differs.** A re-implemented client is not a real browser. Bans depend mostly on behavior, but this cannot be proven in advance. | The pilot in Phase 5 compares directly against wwebjs accounts. Keep `markOnlineOnConnect: false`, same pacing, same proxies, same daily limits. Optionally send a `composing` presence for a short random time before each message. |
| **Silent message loss** from a missing `getMessage` (section 3, item 11). | Implement the sent-message cache in Phase 3 step 1 and cover it in the test matrix. |
| **Auth state corruption** (crash while writing creds). | Atomic file writes; keep one rolling backup of `creds.json`; on `badSession` park the account for a rescan. |
| **Reconnect storms** after a restart or network blip. | Staggered resume, exponential backoff with jitter, cap on concurrent connects. |
| **LID changes in v7** break recipient addressing or sender-phone parsing. | Cover in the spike; keep phone-JID addressing; parse `sock.user.id` defensively. |
| **Memory growth** inside Baileys (event buffer, caches). | No store, bounded caches, 24 h soak in Phase 3, RSS logged per engine. |
| **One more rescan per account** during migration. | The `/connect/:id` link makes it a 30-second task for whoever holds the phone; migrate in small waves. |
| **Two engines in one codebase** for a while. | The facade keeps the old manager untouched, and Phase 7 deletes it. |

---

## 8. Decisions

Answered on 2026-12-19:

1. **Spare number for the Phase 1 spike:** available. The owner connects when asked, and the spike is run only on that number.
2. **Typing presence: yes.** Before each Baileys send, subscribe to the recipient's presence, send `composing`, wait a random time that scales with the message length (roughly 1.5-6 s, capped), send `paused`, then send. It is meant to lower the ban rate, so it is part of Phase 3 (step 7, `sendText`/`sendImage`) and is measured in the Phase 5 pilot. Its delay must be counted inside the account's pacing, not added on top of it. Whether it really lowers bans is an assumption, so the pilot compares it against sends without it.
3. **Remove whatsapp-web.js: at the very end.** Phase 7 stays last, only after about two stable weeks with every account on Baileys. Until then it remains the fallback engine.

4. **Pairing code on the invite link: yes (decided 2026-12-19).** It fixes the case where the person opens the link on the same phone that holds the account, which cannot scan its own screen. The spike tests `requestPairingCode` first. Then, once `BaileysManager` exists, add it to the `/connect/:id` page as an optional "Link from this phone" form under the QR: phone number in, 8-character code out, valid for a couple of minutes. It needs a public endpoint (same protection as the existing `/connect` endpoints: the unguessable profile id) that accepts a phone number and returns the code, plus a check that the number is not already linked to another profile. About half a day, scheduled in Phase 4 right after the engine can create sessions, because the invite link is how new Baileys sessions will be created.

Still open:

5. **Pilot accounts.** Which one or two accounts are the least costly to lose or re-scan? Needed now: it is the first step after the deploy.
6. **What "unplanned disconnect" means** in the success criteria (section 2b): short self-healing closes happen about 3 times a day, so the target only makes sense as "needed a human".

---

## 9. Expected RAM

| Accounts | whatsapp-web.js (about 630 MB each) | Baileys (about 40–100 MB each) |
| --- | --- | --- |
| 5 | 3.1 GB | 0.2–0.5 GB |
| 10 | 6.3 GB | 0.4–1.0 GB |
| 20 | 12.6 GB | 0.8–2.0 GB |
| 50 | not feasible on this host | 2–5 GB |

The Baileys column is an estimate to be replaced by the Phase 1 measurement.
