import { readPublicationHeads } from "@/lib/publication-heads";
import { watchGeneration } from "@/lib/watch-gate";

export const dynamic = "force-dynamic";

// No viewer, filters, cookies or query parameters are used to produce this response.
export async function GET() {
  try {
    const [feed, posting] = await readPublicationHeads(Date.now());
    const generation = watchGeneration(feed?.version, posting);
    if (!generation) return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
    return new Response(generation, { headers: {
      "Content-Type": "text/plain; charset=utf-8",
      "Cache-Control": "public, max-age=0, s-maxage=60",
      "Vercel-CDN-Cache-Control": "public, s-maxage=60",
    } });
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
}
