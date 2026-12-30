import type { Metadata } from "next";
import Link from "next/link";
import { ContactLinks } from "@/components/shell/contact-links";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Privacy · ${BRAND}`, description: `What ${BRAND} stores, why, and how to delete it.` };

export default function Privacy() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Privacy Policy</h1>
      <p className="muted">Last updated: December 29, 2026</p>
      <p>{BRAND} is a list of internships with a tracker for your applications. It is for people 13 and older. You can browse without an account.</p>

      <h2>What an account stores</h2>
      <ul>
        <li>From Google or Discord sign-in: your name, email address and account ID, with the basic profile details the provider sends (these can include a link to your picture). If you connect Discord, your Discord user ID.</li>
        <li>Your display name and preferences: roles, locations, terms, excluded roles, categories, feed options and follow-up timing.</li>
        <li>Companies you add.</li>
        <li>Roles you save or hide.</li>
        <li>In the tracker: status, notes, applied and follow-up dates, when each role was saved and changed, and the history of status changes.</li>
      </ul>
      <p>The people who run the site can access the database to keep it working.</p>

      <h2>Cookies and browser storage</h2>
      <ul>
        <li><code>sb-…-auth-token</code> cookies (including a short-lived sign-in check): keep you signed in.</li>
        <li><code>theme</code>: light or dark, kept for a year.</li>
        <li><code>intrn_lv</code> (a year) and <code>intrn_lv_s</code> (30 minutes): when you last looked at the feed, to mark what’s new.</li>
        <li><code>intrn_tz</code>: your time zone, to group listings by your day, kept for a year.</li>
        <li><code>intrn:watch:v1:…</code> in local storage: the search you chose to watch and when it was last checked. It stays in this browser until you remove it.</li>
      </ul>
      <p>There are no advertising or third-party tracking cookies.</p>

      <h2>Page views</h2>
      <p>We count visits ourselves. For each page view we store the time, which page (not the search or filters in its address), the referring site’s host name, country, device type, browser, operating system, a visitor ID and a session ID.</p>
      <p>The visitor ID is a one-way hash made from a secret, the date, your IP address and your browser’s description, so it changes every day. The page-view records don’t store your IP address or your account. If your browser sends Do Not Track, we don’t record page views.</p>

      <h2>Who processes data</h2>
      <ul>
        <li><strong>Supabase</strong> runs the database and sign-in. Your browser connects to it directly when you sign in and when you use your account.</li>
        <li><strong>Vercel</strong> hosts the site and tells us the country a visit came from.</li>
        <li><strong>Google</strong> or <strong>Discord</strong>, whichever you sign in with.</li>
      </ul>
      <p>Supabase and Vercel may keep their own technical logs, such as IP addresses. Fonts and company icons are served by this site. Opening a job listing or reporting a problem takes you to another site with its own privacy policy.</p>
      <p>We don’t sell your data, and there are no ads.</p>

      <h2>How long we keep it</h2>
      <ul>
        <li>Account data: until you delete it or your account. <strong>Remove</strong> in the tracker deletes a role with its notes and history.</li>
        <li>Page views: deleted after 13 months. They aren’t linked to your account, so deleting your account doesn’t remove them.</li>
      </ul>

      <h2>Download or delete your data</h2>
      <p>On the <Link href="/tracker">Tracker</Link>, <strong>Export CSV</strong> downloads the roles currently listed, with status, applied and follow-up dates, notes and links. Choose all statuses first to get every role. It doesn’t include status history or settings.</p>
      <p><Link href="/settings?section=delete-account">Delete account in Settings</Link> permanently removes your account, profile, preferences, companies, hidden roles, tracker, notes and history.</p>

      <h2>Changes and contact</h2>
      <p>If this policy changes, the date above changes with it.</p>
      <p>To ask about your data or report a problem, open a GitHub issue. Issues are public, so don’t post personal details.</p>
      <div className="doc-contact"><ContactLinks /></div>
    </article>
  </div>;
}
