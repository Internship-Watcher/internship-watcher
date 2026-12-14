// Only an explicit false disables a provider. A settings outage shouldn't lock users out.
export async function getProviders() {
  try {
    const response = await fetch(`${process.env.NEXT_PUBLIC_SUPABASE_URL}/auth/v1/settings`, {
      headers: { apikey: process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY! },
      cache: "no-store",
      signal: AbortSignal.timeout(2500),
    });
    if (!response.ok) return {};
    const { external } = await response.json();
    return { google: external?.google !== false, discord: external?.discord !== false };
  } catch {
    return {};
  }
}
