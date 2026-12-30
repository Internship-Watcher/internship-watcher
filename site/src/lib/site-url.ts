/** A web origin from a full address or a bare host name, or null if it isn't one. */
function origin(value: string | undefined) {
  const text = value?.trim();
  if (!text) return null;
  const url = URL.parse(text.includes("://") ? text : `https://${text}`);
  return url && (url.protocol === "https:" || url.protocol === "http:") ? new URL(url.origin) : null;
}

/** The public address link previews point at. A bad value is skipped so it can't break a build. */
export function siteUrl(env: Partial<Record<string, string>> = process.env): URL {
  return origin(env.NEXT_PUBLIC_SITE_URL) ?? origin(env.VERCEL_PROJECT_PRODUCTION_URL) ?? new URL("http://localhost:3000");
}
