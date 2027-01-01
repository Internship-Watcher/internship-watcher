import { createClient } from "@/lib/supabase/server";
import { loginHref, safeNextPath } from "@/lib/utils";

// A relative Location keeps the browser on the host that received the session
// cookie. Next.js can normalize 127.0.0.1 to localhost in the request URL.
function redirectLocal(path: string) {
  return new Response(null, { status: 303, headers: { Location: path, "Cache-Control": "no-store" } });
}

export async function GET(request: Request) {
  const { origin, searchParams } = new URL(request.url);
  const linkingDiscord = searchParams.get("link") === "discord";
  const next = linkingDiscord ? "/settings" : safeNextPath(searchParams.get("next"), origin) ?? "/";
  const retry = (reason: "cancelled" | "failed") =>
    redirectLocal(linkingDiscord ? `/settings?discord=${reason}` : loginHref(next, reason));

  const code = searchParams.get("code");
  if (searchParams.get("error") === "access_denied") return retry("cancelled");
  if (!code || searchParams.has("error")) return retry("failed");

  try {
    const { error } = await (await createClient()).auth.exchangeCodeForSession(code);
    if (error) return retry("failed");
  } catch {
    return retry("failed");
  }
  return redirectLocal(next);
}
