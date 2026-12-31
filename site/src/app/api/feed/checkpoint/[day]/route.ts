import { checkpointResponse } from "@/lib/feed-checkpoint";
import { sharedCheckpoint } from "@/lib/public-feed";

export const dynamic = "force-dynamic";

// The same public list for everyone. No viewer, cookies or query parameters are used.
export async function GET(request: Request, { params }: { params: Promise<{ day: string }> }) {
  return checkpointResponse(request, (await params).day, Date.now(), sharedCheckpoint);
}
