type Identity = { provider?: string; identity_id?: string; identity_data?: Record<string, unknown> };

/** The site signs people in with Discord or Google only, so without Google, Discord is the only way in. */
export function findDiscordUnlink<T extends Identity>(identities: T[]) {
  const identity = identities.find((id) => id.provider === "discord") ?? null;
  return { identity, soleSignIn: identity !== null && !identities.some((id) => id.provider === "google") };
}

/** Whether both lists hold the same Discord account, so a click never disconnects one the page didn't show. */
export function sameDiscord(shown: Identity[], current: Identity[]) {
  const id = (list: Identity[]) => findDiscordUnlink(list).identity?.identity_id;
  return id(shown) === id(current);
}

export function extractDiscordStatus(account: { identities?: Identity[] } | null) {
  const discord = account?.identities?.find((id) => id.provider === "discord");
  if (!discord) {
    return { connected: false, label: "" };
  }
  const data = discord.identity_data ?? {};
  const rawName = data.user_name ?? data.full_name ?? data.name;
  if (typeof rawName === "string" && rawName.trim()) {
    return { connected: true, label: `Connected as @${rawName.trim().replace(/^@/, "")}` };
  }
  return { connected: true, label: "Connected" };
}
