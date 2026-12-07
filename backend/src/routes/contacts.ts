import { Router } from "express";
import ExcelJS from "exceljs";
import { prisma } from "../db.js";
import { wsManager } from "../whatsapp.js";

const router = Router();

const CHECK_TIMEOUT_MS = 15000;
const SPLIT_SUFFIX = " — без WA";
/** DoS caps for unbounded array/object inputs. */
const MAX_BULK_IDS = 500;
const MAX_BULK_IMPORT = 2000;
const MAX_BULK_LINES = 2000;

/** E.164 range: national numbers are 7–15 digits. Returns null when invalid. */
function cleanPhoneNumber(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const digits = String(value).replace(/\D/g, "");
  if (digits.length < 7 || digits.length > 15) return null;
  return digits;
}

function parseVarsObject(raw: unknown): Record<string, string> {
  if (typeof raw === "object" && raw !== null) return raw as Record<string, string>;
  if (typeof raw !== "string" || !raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null ? parsed : {};
  } catch {
    return {};
  }
}

function parseVarsArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, timeout]).then(
    (v) => {
      clearTimeout(timer);
      return v as T;
    },
    (e) => {
      clearTimeout(timer);
      throw e;
    }
  );
}

// DB rows can say CONNECTED while the browser behind them is gone, stuck on
// the loading screen or hung. Such a client takes every isRegisteredUser call
// into a 15s timeout, so each one is probed (WA state + own number known)
// before it gets any checks. Probe results are cached briefly.
const PROBE_TIMEOUT_MS = 4000;
const PROBE_TTL_MS = 60_000;
const probeCache = new WeakMap<object, { ok: boolean; at: number }>();

function markClient(client: object, ok: boolean) {
  probeCache.set(client, { ok, at: Date.now() });
}

async function isClientHealthy(client: any): Promise<boolean> {
  const cached = probeCache.get(client);
  if (cached && Date.now() - cached.at < PROBE_TTL_MS) return cached.ok;
  let ok = false;
  try {
    const state = await withTimeout<any>(client.getState(), PROBE_TIMEOUT_MS, "probe timed out");
    ok = state === "CONNECTED" && !!client.info?.wid;
  } catch {
    ok = false;
  }
  markClient(client, ok);
  return ok;
}

/** Connected accounts whose browser client actually responds right now. */
async function getLiveClients() {
  const accounts = await prisma.account.findMany({ where: { status: "CONNECTED" }, select: { id: true } });
  const candidates = accounts
    .map((acc) => wsManager.getClient(acc.id))
    .filter((c): c is NonNullable<typeof c> => !!c);
  const healthy = await Promise.all(candidates.map((c) => isClientHealthy(c)));
  return candidates.filter((_, i) => healthy[i]);
}

async function getLiveClient() {
  const clients = await getLiveClients();
  return clients[0] ?? null;
}

/** Batch WhatsApp check: ids per request, in-flight checks per account, total cap. */
const MAX_CHECK_BATCH = 100;
const CHECK_PER_CLIENT = 2;
const CHECK_MAX_PARALLEL = 8;

// GET all groups, subgroups, and contacts
router.get("/groups", async (req, res) => {
  try {
    const groups = await prisma.contactGroup.findMany({
      include: {
        subGroups: {
          include: {
            contacts: true
          }
        }
      }
    });

    // Map database models to match the front-end interface structure
    const mappedGroups = groups.map((g) => ({
      id: g.id,
      name: g.name,
      expanded: true,
      subGroups: g.subGroups.map((sg) => ({
        id: sg.id,
        name: sg.name,
        contacts: sg.contacts.map((c) => ({
          id: c.id,
          name: c.name || "",
          phone: c.phone,
          // One corrupt variables cell must not kill the whole listing.
          variables: parseVarsObject(c.variables),
          whatsappStatus: c.whatsappStatus
        }))
      }))
    }));

    res.json(mappedGroups);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST create contact group
router.post("/groups", async (req, res) => {
  const { name } = req.body;
  if (!name) {
    return res.status(400).json({ error: "Group name is required" });
  }

  try {
    const group = await prisma.contactGroup.create({
      data: { name }
    });
    res.status(201).json(group);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE contact group
router.delete("/groups/:id", async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.contactGroup.delete({ where: { id } });
    res.json({ message: "Group deleted successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST create subgroup
router.post("/subgroups", async (req, res) => {
  const { groupId, name } = req.body;
  if (!groupId || !name) {
    return res.status(400).json({ error: "groupId and subgroup name are required" });
  }

  try {
    const subGroup = await prisma.subGroup.create({
      data: {
        name,
        groupId
      }
    });
    res.status(201).json(subGroup);
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE subgroup
router.delete("/subgroups/:id", async (req, res) => {
  const { id } = req.params;
  try {
    await prisma.subGroup.delete({ where: { id } });
    res.json({ message: "Subgroup deleted successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST create/import contacts
router.post("/contacts", async (req, res) => {
  const { subGroupId, name, phone, variables, contacts } = req.body;
  if (!subGroupId) {
    return res.status(400).json({ error: "subGroupId is required" });
  }

  try {
    // Check if subgroup exists
    const subGroup = await prisma.subGroup.findUnique({ where: { id: subGroupId } });
    if (!subGroup) {
      return res.status(404).json({ error: "Subgroup not found" });
    }

    if (contacts && Array.isArray(contacts)) {
      // Bulk Import
      if (contacts.length > MAX_BULK_IMPORT) {
        return res.status(400).json({ error: `Too many contacts at once (max ${MAX_BULK_IMPORT})` });
      }
      const createdContacts = [];
      for (const item of contacts) {
        if (!item || typeof item.phone === "undefined") continue;
        const cleanPhone = cleanPhoneNumber(item.phone);
        if (!cleanPhone) continue;
        const newContact = await prisma.contact.create({
          data: {
            name: item.name || "",
            phone: cleanPhone,
            variables: typeof item.variables === "object" ? JSON.stringify(item.variables) : JSON.stringify({}),
            whatsappStatus: "unknown",
            subGroupId
          }
        });
        createdContacts.push(newContact);
      }
      return res.status(201).json({ count: createdContacts.length });
    } else {
      // Single contact creation
      const cleanPhone = cleanPhoneNumber(phone);
      if (!cleanPhone) {
        return res.status(400).json({ error: "A valid phone number is required (7–15 digits)" });
      }

      const contact = await prisma.contact.create({
        data: {
          name: name || "",
          phone: cleanPhone,
          variables: typeof variables === "object" ? JSON.stringify(variables) : variables || "{}",
          whatsappStatus: "unknown",
          subGroupId
        }
      });
      return res.status(201).json(contact);
    }
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST bulk delete contacts
router.post("/contacts/bulk-delete", async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0) {
    return res.status(400).json({ error: "ids array is required" });
  }
  if (ids.length > MAX_BULK_IDS) {
    return res.status(400).json({ error: `Too many ids at once (max ${MAX_BULK_IDS})` });
  }
  try {
    const cleanIds = [...new Set(ids.filter((id: any) => typeof id === "string"))];
    if (cleanIds.length === 0) {
      return res.status(400).json({ error: "ids array is required" });
    }
    // Delete campaign links first so deleteMany works even without DB-level cascade
    const linked = await prisma.campaignRecipient.findMany({
      where: { contactId: { in: cleanIds } },
      select: { campaignId: true }
    });
    await prisma.campaignRecipient.deleteMany({ where: { contactId: { in: cleanIds } } });
    const result = await prisma.contact.deleteMany({ where: { id: { in: cleanIds } } });
    // Удаление контакта меняет состав кампаний — сверяем их счётчики с реальностью
    const affected = [...new Set(linked.map((l) => l.campaignId))];
    for (const campaignId of affected) {
      const counts = await prisma.campaignRecipient.groupBy({
        by: ["status"],
        where: { campaignId },
        _count: true
      });
      let sent = 0;
      let failed = 0;
      let pending = 0;
      for (const g of counts) {
        if (g.status === "SENT") sent += g._count;
        else if (g.status === "FAILED") failed += g._count;
        else pending += g._count;
      }
      await prisma.campaign.update({ where: { id: campaignId }, data: { sent, failed, pending } }).catch(() => undefined);
    }
    res.json({ count: result.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST bulk move contacts to another subgroup
router.post("/contacts/bulk-move", async (req, res) => {
  const { ids, targetSubGroupId } = req.body;
  if (!Array.isArray(ids) || ids.length === 0 || !targetSubGroupId) {
    return res.status(400).json({ error: "ids and targetSubGroupId are required" });
  }
  if (ids.length > MAX_BULK_IDS) {
    return res.status(400).json({ error: `Too many ids at once (max ${MAX_BULK_IDS})` });
  }
  try {
    const target = await prisma.subGroup.findUnique({ where: { id: targetSubGroupId } });
    if (!target) {
      return res.status(404).json({ error: "Target subgroup not found" });
    }
    const cleanIds = [...new Set(ids.filter((id: any) => typeof id === "string"))];
    const result = await prisma.contact.updateMany({
      where: { id: { in: cleanIds } },
      data: { subGroupId: targetSubGroupId }
    });
    res.json({ count: result.count });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE contact
router.delete("/contacts/:id", async (req, res) => {
  const { id } = req.params;
  try {
    const linked = await prisma.campaignRecipient.findMany({
      where: { contactId: id },
      select: { campaignId: true }
    });
    await prisma.campaignRecipient.deleteMany({ where: { contactId: id } });
    await prisma.contact.delete({ where: { id } });
    const affected = [...new Set(linked.map((l) => l.campaignId))];
    for (const campaignId of affected) {
      const counts = await prisma.campaignRecipient.groupBy({
        by: ["status"],
        where: { campaignId },
        _count: true
      });
      let sent = 0;
      let failed = 0;
      let pending = 0;
      for (const g of counts) {
        if (g.status === "SENT") sent += g._count;
        else if (g.status === "FAILED") failed += g._count;
        else pending += g._count;
      }
      await prisma.campaign.update({ where: { id: campaignId }, data: { sent, failed, pending } }).catch(() => undefined);
    }
    res.json({ message: "Contact deleted successfully" });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

// POST check WhatsApp presence of a contact
router.post("/contacts/:id/check-whatsapp", async (req, res) => {
  const { id } = req.params;
  try {
    const contact = await prisma.contact.findUnique({ where: { id } });
    if (!contact) {
      return res.status(404).json({ error: "Contact not found" });
    }

    const client = await getLiveClient();
    if (!client) {
      return res.status(400).json({ error: "No connected WhatsApp accounts found to perform verification" });
    }

    const cleanPhone = contact.phone.replace(/\D/g, "");
    if (!cleanPhone) {
      return res.status(400).json({ error: "Contact has no valid phone number" });
    }
    const registered = await withTimeout(
      client.isRegisteredUser(`${cleanPhone}@c.us`),
      CHECK_TIMEOUT_MS,
      "WhatsApp verification timed out"
    );

    const status = registered ? "exists" : "not_found";

    await prisma.contact.update({
      where: { id },
      data: { whatsappStatus: status }
    });

    res.json({ whatsappStatus: status });
  } catch (err: any) {
    console.error(`[contacts] check-whatsapp failed:`, err?.message ?? err);
    res.status(500).json({ error: "WhatsApp verification failed, try again" });
  }
});

// POST check WhatsApp presence of many contacts at once.
// Body: { ids: string[] } (up to MAX_CHECK_BATCH). Checks run in parallel,
// spread round-robin over every connected account, and results are saved
// with one updateMany per status instead of one write per contact.
// Response: { results: [{ id, whatsappStatus } | { id, error }] }
router.post("/contacts/check-whatsapp-batch", async (req, res) => {
  const raw = req.body?.ids;
  if (!Array.isArray(raw)) {
    return res.status(400).json({ error: "ids must be an array" });
  }
  const ids = [...new Set(raw.filter((v: unknown): v is string => typeof v === "string"))];
  if (ids.length === 0) return res.json({ results: [] });
  if (ids.length > MAX_CHECK_BATCH) {
    return res.status(400).json({ error: `Too many ids (max ${MAX_CHECK_BATCH})` });
  }
  try {
    const clients = await getLiveClients();
    if (clients.length === 0) {
      return res.status(400).json({ error: "No connected WhatsApp accounts found to perform verification (all accounts offline or not responding)" });
    }

    const contacts = await prisma.contact.findMany({
      where: { id: { in: ids } },
      select: { id: true, phone: true }
    });
    const phoneById = new Map(contacts.map((c) => [c.id, c.phone.replace(/\D/g, "")]));

    const results = new Map<string, { id: string; whatsappStatus?: string; error?: string }>();
    // Work queue: a contact whose check timed out goes back once so another
    // account can retry it; the account that timed out stops taking work.
    const queue = ids.map((id) => ({ id, retried: false }));
    const dead = new Set<object>();
    const workers = Math.min(clients.length * CHECK_PER_CLIENT, CHECK_MAX_PARALLEL, ids.length);
    await Promise.all(
      Array.from({ length: workers }, async (_, w) => {
        const client = clients[w % clients.length];
        while (queue.length > 0 && !dead.has(client)) {
          const item = queue.shift()!;
          const { id } = item;
          const phone = phoneById.get(id);
          if (phone === undefined) {
            results.set(id, { id, error: "Contact not found" });
            continue;
          }
          if (!phone) {
            results.set(id, { id, error: "Contact has no valid phone number" });
            continue;
          }
          try {
            const registered = await withTimeout(
              client.isRegisteredUser(`${phone}@c.us`),
              CHECK_TIMEOUT_MS,
              "WhatsApp verification timed out"
            );
            results.set(id, { id, whatsappStatus: registered ? "exists" : "not_found" });
          } catch (e: any) {
            const msg = String(e?.message ?? e);
            console.warn(`[contacts] batch check failed for ${phone}: ${msg}`);
            if (msg.includes("timed out")) {
              dead.add(client);
              markClient(client, false);
              console.warn(`[contacts] client ${(client as any).info?.wid?.user ?? "?"} not responding, dropped from checks`);
            }
            if (!item.retried && clients.some((c) => !dead.has(c))) {
              queue.push({ id, retried: true });
            } else {
              results.set(id, { id, error: "WhatsApp verification failed" });
            }
          }
        }
      })
    );
    // Workers whose clients all died may leave items behind.
    for (const { id } of queue) {
      if (!results.has(id)) results.set(id, { id, error: "WhatsApp verification failed" });
    }

    const list = ids.map((id) => results.get(id)!);
    for (const status of ["exists", "not_found"]) {
      const matched = list.filter((r) => r.whatsappStatus === status).map((r) => r.id);
      if (matched.length > 0) {
        await prisma.contact.updateMany({ where: { id: { in: matched } }, data: { whatsappStatus: status } });
      }
    }

    res.json({ results: list });
  } catch (err: any) {
    console.error(`[contacts] check-whatsapp-batch failed:`, err?.message ?? err);
    res.status(500).json({ error: "WhatsApp verification failed, try again" });
  }
});

// POST split a subgroup by WhatsApp presence:
// - a normal subgroup moves its `not_found` contacts into a sibling
//   "<name> — без WA" subgroup (created on first use, reused afterwards);
// - a "— без WA" subgroup moves its `exists` contacts back into the base
//   "<name>" subgroup, so re-checking either side restores the invariant
//   "original holds only WA contacts".
// Body: { ids?: string[] } restricts the split to the given contacts
// (e.g. the ones just verified); omitted means all contacts of the subgroup.
router.post("/subgroups/:id/split-non-whatsapp", async (req, res) => {
  const { id } = req.params;
  const { ids } = req.body ?? {};
  try {
    const sub = await prisma.subGroup.findUnique({
      where: { id },
      include: { contacts: { select: { id: true, whatsappStatus: true } } }
    });
    if (!sub) {
      return res.status(404).json({ error: "Subgroup not found" });
    }

    const isNoWaPile = sub.name.endsWith(SPLIT_SUFFIX);
    const wantedStatus = isNoWaPile ? "exists" : "not_found";
    let candidates = sub.contacts.filter((c) => c.whatsappStatus === wantedStatus);
    if (Array.isArray(ids) && ids.length > 0) {
      const only = new Set(ids.filter((v: any) => typeof v === "string"));
      candidates = candidates.filter((c) => only.has(c.id));
    }
    if (candidates.length === 0) {
      return res.json({ moved: 0, targetSubGroupId: null, targetSubGroupName: null });
    }

    const targetName = isNoWaPile
      ? sub.name.slice(0, -SPLIT_SUFFIX.length).trim() || sub.name
      : `${sub.name}${SPLIT_SUFFIX}`;

    let target = await prisma.subGroup.findFirst({
      where: { groupId: sub.groupId, name: targetName }
    });
    if (!target) {
      target = await prisma.subGroup.create({
        data: { name: targetName, groupId: sub.groupId }
      });
    }
    if (target.id === sub.id) {
      return res.json({ moved: 0, targetSubGroupId: target.id, targetSubGroupName: target.name });
    }

    const result = await prisma.contact.updateMany({
      where: { id: { in: candidates.map((c) => c.id) } },
      data: { subGroupId: target.id }
    });

    res.json({
      moved: result.count,
      targetSubGroupId: target.id,
      targetSubGroupName: target.name,
      direction: isNoWaPile ? "has-wa" : "non-wa"
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** Max contacts in one XLSX export. */
const MAX_EXPORT_ROWS = 10000;

/** Neutralizes Excel formula injection: cells starting with =,+,-,@ run code on open. */
function xlsxSafe(value: unknown): string {
  const s = String(value ?? "");
  return /^[=+\-@]/.test(s) ? `'${s}` : s;
}

function sortedVarKeys(vars: Record<string, string>): string[] {
  return Object.keys(vars).sort((a, b) => {
    const na = parseInt(a.replace("field_", ""), 10) || 0;
    const nb = parseInt(b.replace("field_", ""), 10) || 0;
    return na - nb;
  });
}

// POST export a subgroup (or selected contacts) as XLSX.
// Body: { ids?: string[] } restricts the export to the given contacts
// (e.g. the current selection/filter); omitted means the whole subgroup.
// Columns mirror the CSV export: phone + field_1..field_N, plus name and
// WhatsApp status. Unicode-safe by construction (real .xlsx, no CSV mojibake).
router.post("/subgroups/:id/export.xlsx", async (req, res) => {
  const { id } = req.params;
  const { ids } = req.body ?? {};
  try {
    const sub = await prisma.subGroup.findUnique({ where: { id } });
    if (!sub) {
      return res.status(404).json({ error: "Subgroup not found" });
    }

    const onlyIds =
      Array.isArray(ids) && ids.length > 0
        ? [...new Set(ids.filter((v: any) => typeof v === "string"))].slice(0, MAX_EXPORT_ROWS)
        : null;

    const contacts = await prisma.contact.findMany({
      where: onlyIds ? { id: { in: onlyIds }, subGroupId: id } : { subGroupId: id },
      orderBy: { phone: "asc" },
      take: MAX_EXPORT_ROWS
    });
    if (contacts.length === 0) {
      return res.status(400).json({ error: "Нет контактов для экспорта" });
    }

    const parsed = contacts.map((c) => ({ contact: c, vars: parseVarsObject(c.variables) }));
    const width = Math.max(...parsed.map((p) => sortedVarKeys(p.vars).length));

    const wb = new ExcelJS.Workbook();
    wb.creator = "whatsapp-sender";
    const ws = wb.addWorksheet("contacts");
    ws.columns = [
      { header: "Имя", key: "name", width: 24 },
      { header: "Телефон", key: "phone", width: 20 },
      ...Array.from({ length: width }, (_, i) => ({
        header: `field_${i + 1}`,
        key: `field_${i + 1}`,
        width: 24
      })),
      { header: "WhatsApp", key: "whatsappStatus", width: 14 }
    ];
    for (const { contact, vars } of parsed) {
      const keys = sortedVarKeys(vars);
      const row: Record<string, unknown> = {
        name: xlsxSafe(contact.name ?? ""),
        phone: xlsxSafe(contact.phone ?? ""),
        whatsappStatus: contact.whatsappStatus ?? "unknown"
      };
      for (let i = 0; i < width; i++) {
        row[`field_${i + 1}`] = xlsxSafe(keys[i] ? (vars[keys[i]] ?? "") : "");
      }
      ws.addRow(row);
    }
    ws.getRow(1).font = { bold: true };

    const safeName =
      sub.name
        .replace(/[^a-zA-Z0-9-_а-яА-ЯёЁ]/g, "_")
        .slice(0, 50) || "contacts";
    // Non-ASCII names (Cyrillic, emoji) are illegal in a raw header value and
    // make Node throw ERR_INVALID_CHAR → HTTP 500. Send an ASCII filename plus
    // the RFC 5987 encoded original so the download keeps its real name.
    const asciiFallback = `contacts-${safeName.replace(/[^a-zA-Z0-9-_]/g, "_")}-${contacts.length}.xlsx`;
    const encodedName = encodeURIComponent(`contacts-${safeName}-${contacts.length}.xlsx`);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`
    );
    await wb.xlsx.write(res);
    res.end();
  } catch (err: any) {
    console.error(`[contacts] export.xlsx failed for subgroup ${id}:`, err?.message ?? err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
