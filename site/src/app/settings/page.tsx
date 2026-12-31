import { createPageClient } from "@/lib/supabase/server";
import { SettingsPage } from "@/components/settings/settings-page";
import { uniqueCompanies } from "@/lib/companies";
import { loadDismissals } from "@/lib/dismissals";
import type { DB } from "@/lib/feed";
import { matchHiddenRoles } from "@/lib/hidden-roles";
import type { HiddenRole } from "@/lib/hidden-roles-order";
import { publicFeed } from "@/lib/public-feed";
import "@/styles/settings.css";

/** Null means the lookup failed; the rest of Settings still loads. */
async function loadHiddenRoles(db: DB, userId: string): Promise<HiddenRole[] | null> {
  try {
    const dismissed = await loadDismissals(db, userId);
    if (!dismissed?.size) return [];
    return matchHiddenRoles(dismissed, (await publicFeed()).jobs);
  } catch (err) {
    console.error("Failed to load hidden roles", err);
    return null;
  }
}

/** The page still works without suggestions, since any name can be typed. */
async function loadKnownCompanies() {
  try {
    return uniqueCompanies((await publicFeed()).jobs.map((job) => job.company));
  } catch (err) {
    console.error("Failed to load company suggestions", err);
    return [];
  }
}

export default async function Settings() {
  const supabase = await createPageClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return null;
  const [hiddenRoles, knownCompanies] = await Promise.all([loadHiddenRoles(supabase, user.id), loadKnownCompanies()]);
  return (
    <SettingsPage
      userId={user.id}
      email={user.email ?? ""}
      hiddenRoles={hiddenRoles}
      knownCompanies={knownCompanies}
      discordReady={Boolean(process.env.DISCORD_APP_PUBLIC_KEY)}
    />
  );
}
