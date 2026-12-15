import { createClient } from "@/lib/supabase/server";
import { boardReference } from "@/lib/job-link";
import { loadDescription } from "@/lib/job-description";
import { createRateLimiter, rejectIfLimited } from "@/lib/rate-limit";

const limiter = createRateLimiter({ limit: 30, windowMs: 60_000 });

export async function GET(request: Request) {
  const limited = rejectIfLimited(limiter, request);
  if (limited) return limited;
  const id = new URL(request.url).searchParams.get("id");
  if (!id || id.length > 512) return new Response(null, { status: 400 });
  try {
    const db = await createClient();
    const { data, error } = await db.from("feed_jobs").select("id,url").eq("id", id).maybeSingle();
    if (error) throw error;
    const ref = data && boardReference(data.id, data.url);
    const text = ref && await loadDescription(ref);
    return Response.json({ text: text || null }, { headers: { "Cache-Control": "private, max-age=300" } });
  } catch {
    return new Response(null, { status: 502 });
  }
}
