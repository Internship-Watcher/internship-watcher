import Link from "@/components/app-link";
import { feedHref, type FeedFilters } from "@/lib/feed";

type RecommendationState = "signed-out" | "setup" | "empty" | "error" | "ready";

/** Switches between the chronological feed and roles selected from a user's preferences. */
export function ViewSwitch({ filters }: { filters: FeedFilters }) {
  return (
    <nav className="feed-view-switch" aria-label="Job feed view">
      <Link className="feed-view-option" href={feedHref(filters, { forYou: false })} aria-current={!filters.forYou ? "page" : undefined}>
        Latest
      </Link>
      <Link className="feed-view-option" href={feedHref(filters, { forYou: true })} aria-current={filters.forYou ? "page" : undefined}>
        For you
      </Link>
    </nav>
  );
}

export function RecommendationHeader({ filters, state, count, topOnly }: { filters: FeedFilters; state: RecommendationState; count: number; topOnly?: boolean }) {
  const latestHref = feedHref(filters, { forYou: false });
  const loginHref = `/login?next=${encodeURIComponent(feedHref(filters, { forYou: true }))}`;

  if (state === "ready") {
    return (
      <section className="recommendation-header" aria-label="Recommended roles">
        <div>
          <p className="recommendation-eyebrow">{topOnly ? "From your companies" : "Your shortlist"}</p>
          <h2>{count} {count === 1 ? "match" : "matches"} for you</h2>
        </div>
        <Link className="recommendation-secondary" href="/settings#st-prefs-heading">Preferences</Link>
      </section>
    );
  }

  const content: Record<Exclude<RecommendationState, "ready">, { title: string; body: string; action: string; href: string }> = {
    "signed-out": {
      title: "Recommendations start with your preferences",
      body: filters.level === "new" ? "Sign in to set the roles and locations you’re looking for."
        : "Sign in to set the roles, locations, and terms you’re looking for.",
      action: "Sign in",
      href: loginHref,
    },
    setup: {
      title: "Tell us what you’re looking for",
      body: filters.level === "new" ? "Choose roles, locations, or categories in Settings, or save a role from Latest."
        : "Choose roles, locations, or terms in Settings, or save a role from Latest.",
      action: "Set preferences",
      href: "/settings#st-prefs-heading",
    },
    empty: {
      title: "No recommendations to show yet",
      body: topOnly ? "You’re only seeing roles from your companies. Adjust that setting to include other employers." : "Try adjusting your preferences or check the latest roles instead.",
      action: "Browse latest roles",
      href: latestHref,
    },
    error: {
      title: "Recommendations couldn’t load",
      body: "Please try again, or browse the latest roles while we reconnect.",
      action: "Browse latest roles",
      href: latestHref,
    },
  };
  const message = content[state];

  return (
    <section className={`recommendation-empty recommendation-empty-${state}`} aria-labelledby="recommendation-title" role={state === "error" ? "alert" : undefined}>
      <div className="recommendation-empty-mark" aria-hidden="true">{state === "error" ? "!" : "↗"}</div>
      <div className="recommendation-empty-copy">
        <p className="recommendation-eyebrow">For you</p>
        <h2 id="recommendation-title">{message.title}</h2>
        <p>{message.body}</p>
        <div className="recommendation-actions">
          <Link className="btn btn-primary" href={message.href}>{message.action}</Link>
          {state !== "empty" && state !== "error" && <Link className="recommendation-secondary" href={latestHref}>Browse latest</Link>}
          {(state === "empty" || state === "error") && <Link className="recommendation-secondary" href="/settings#st-prefs-heading">Adjust preferences</Link>}
        </div>
      </div>
    </section>
  );
}
