import { createClient } from "@/lib/supabase/server";
import { boardReference } from "@/lib/job-link";
import { loadDescription } from "@/lib/job-description";

export async function GET(request: Request) {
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
