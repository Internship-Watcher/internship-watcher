import { dedupeCompanies } from "./feed.ts";
import { markCompanyChange } from "./watch-store.ts";
// The personal "Your companies" list. It holds only what the person added.
import type { DB } from "./feed.ts";
import { requireCurrentViewer } from "./supabase/require-current-viewer.ts";
import { companyKey } from "./listing-text.ts";

const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base" });

/** One name per company, preferring a capitalised spelling, in alphabetical order. */
export function uniqueCompanies(names: Iterable<string>) {
  const found = new Map<string, string>();
  for (const raw of names) {
    const name = raw.trim(), key = companyKey(name);
    if (!key) continue;
    const current = found.get(key);
    if (!current || (current === current.toLowerCase() && name !== name.toLowerCase())) found.set(key, name);
  }
  return [...found.values()].sort(byName);
}

/** Up to ten companies not on the list yet. Names that start with the typed text come first. */
export function suggestCompanies(all: string[], listed: string[], typed: string) {
  const taken = new Set(listed.map(companyKey)), text = typed.trim().toLowerCase();
  const matches = all.filter(name => !taken.has(companyKey(name)) && name.toLowerCase().includes(text));
  const starts = (name: string) => Number(name.toLowerCase().startsWith(text));
  return matches.sort((a, b) => starts(b) - starts(a) || byName(a, b)).slice(0, 10);
}

export async function addCompany(db: DB, userId: string, company: string) {
  const { error } = await db.from("user_top_company_overrides")
    .upsert({ user_id: userId, company, action: "add" }, { onConflict: "user_id,company" });
  if (error) throw error;
  markCompanyChange(userId);
}

/** Drops every spelling of the company, since the feed treats them as one. */
export async function removeCompany(db: DB, userId: string, company: string) {
  const { data, error } = await db.from("user_top_company_overrides").select("company").eq("user_id", userId);
  if (error) throw error;
  const key = companyKey(company);
  const names = data.map(row => row.company).filter(name => companyKey(name) === key);
  if (names.length) {
    const removed = await db.from("user_top_company_overrides").delete().eq("user_id", userId).in("company", names).select("company");
    if (removed.error) throw removed.error;
    if (!removed.data?.length) await requireCurrentViewer(db, userId);
  } else {
    await requireCurrentViewer(db, userId);
  }
  markCompanyChange(userId);
}

export async function userCompanies(db: DB, userId: string) {
  const { data, error } = await db.from("user_top_company_overrides").select("company").eq("user_id", userId).eq("action", "add").limit(1000);
  if (error) throw error;
  return dedupeCompanies(data.map(row => row.company));
}
