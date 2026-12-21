import type { Contact } from "@/types";

/** Human-readable status words, so "найден" / "не проверен" can be searched too. */
const STATUS_WORDS: Record<string, string> = {
  exists: "whatsapp найден есть",
  not_found: "whatsapp не найден нет без wa",
  checking: "проверяется",
  unknown: "не проверен"
};

const digitsOnly = (s: string) => s.replace(/\D/g, "");
const norm = (s: string) => s.toLowerCase().replace(/ё/g, "е");

/** Splits a query into lower-cased words; every word must match (AND). */
export function parseQuery(query: string): string[] {
  return norm(query).split(/\s+/).filter(Boolean);
}

export interface SearchContext {
  groupName?: string;
  subGroupName?: string;
}

/**
 * True when every query word is found in any of the contact's data: name,
 * phone, all variable values, group / subgroup name or WhatsApp status.
 * A word made of digits and phone punctuation ("+7 (999)", "999-12") also
 * matches the phone by its digits, so number formatting does not matter.
 */
export function contactMatches(contact: Contact, tokens: string[], ctx: SearchContext = {}): boolean {
  if (tokens.length === 0) return true;
  const text = norm(
    [
      contact.name,
      contact.phone,
      ...Object.values(contact.variables ?? {}),
      ctx.groupName,
      ctx.subGroupName,
      STATUS_WORDS[contact.whatsappStatus ?? "unknown"]
    ]
      .filter((v): v is string => typeof v === "string" && v !== "")
      .join("\n")
  );
  const phone = digitsOnly(contact.phone ?? "");
  return tokens.every((t) => {
    if (text.includes(t)) return true;
    const d = digitsOnly(t);
    return d.length > 0 && /^[+\d()\-.]+$/.test(t) && phone.includes(d);
  });
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Splits text into [plain, match, plain, match…] pieces for highlighting. */
export function splitByTokens(text: string, tokens: string[]): { text: string; match: boolean }[] {
  if (!text || tokens.length === 0) return [{ text, match: false }];
  // ё is folded to е in matching, so allow either letter when highlighting.
  const pattern = tokens
    .map((t) => escapeRegExp(t).replace(/[её]/g, "[её]"))
    .sort((a, b) => b.length - a.length)
    .join("|");
  const re = new RegExp(`(${pattern})`, "gi");
  return text
    .split(re)
    .filter((p) => p !== "")
    .map((p) => ({ text: p, match: new RegExp(`^(?:${pattern})$`, "i").test(p) }));
}
