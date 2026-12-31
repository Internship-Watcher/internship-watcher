type Identity = { provider?: string; identity_data?: Record<string, unknown> };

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
