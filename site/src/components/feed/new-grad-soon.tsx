import Link from "next/link";
import { feedHref, type FeedFilters } from "@/lib/feed";

/** Holds the New grad tab's place until the pipeline collects full-time roles. */
export function NewGradSoon({ filters }: { filters: FeedFilters }) {
  return <section className="panel feed-empty" aria-labelledby="new-grad-title">
    <h2 id="new-grad-title">New grad roles are coming soon</h2>
    <p>Full-time roles for new graduates will show up here. For now, INTRN lists internships.</p>
    <Link prefetch={false} className="btn btn-primary" href={feedHref(filters, { level: "bs" })}>Browse undergrad internships</Link>
  </section>;
}
