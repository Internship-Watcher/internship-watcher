import { createClient as createAdminClient } from "@supabase/supabase-js";
import { handleInteraction } from "@/lib/discord-interactions";
import type { AlertDb } from "@/lib/push";

export async function POST(request: Request) {
  return handleInteraction(request, process.env.DISCORD_APP_PUBLIC_KEY, {
    now: Date.now,
    async act(discordUserId, action, interactionId, account) {
      const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
      const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
      if (!url || !key) throw new Error("Missing server Supabase configuration");
      const admin = createAdminClient(url, key, {
        auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
        // Discord gives up after three seconds.
        global: { fetch: (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(2500) }) },
      }) as unknown as AlertDb;
      const { data, error } = await admin.rpc("alert_discord_action", {
        p_discord_user_id: discordUserId, p_action: action, p_interaction_id: interactionId, p_account: account,
      });
      if (error || typeof data !== "string") throw new Error("Discord alert action failed");
      return data;
    },
  });
}
