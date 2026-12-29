import { clearAuthCookiesAtScopes } from "@supabase/ssr";
import { createClient as createAdminClient } from "@supabase/supabase-js";
import { cookies } from "next/headers";
import { deleteAccount } from "@/lib/account-delete";
import { createClient } from "@/lib/supabase/server";

export async function POST(request: Request) {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL!;
  return deleteAccount(request, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    getUser: async () => (await createClient()).auth.getUser(),
    async deleteUser(userId, key, softDelete) {
      const admin = createAdminClient(url, key, {
        auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false },
      });
      return admin.auth.admin.deleteUser(userId, softDelete);
    },
    async clearSession() {
      const store = await cookies();
      // Supabase's default storage key is scoped to this project's URL.
      const storageKey = `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
      for (const key of [storageKey, `${storageKey}-code-verifier`]) {
        await clearAuthCookiesAtScopes({
          storageKey: key, scopes: [{}],
          getAll: () => store.getAll(),
          setAll: (cookiesToSet) => {
            for (const { name, value, options } of cookiesToSet) store.set(name, value, options);
          },
        });
      }
    },
  });
}
