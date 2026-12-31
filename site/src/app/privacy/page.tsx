import type { Metadata } from "next";
import Link from "next/link";
import { ContactLinks } from "@/components/shell/contact-links";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Privacy · ${BRAND}`, description: `What ${BRAND} stores, why, and how to delete it.` };

export default function Privacy() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Privacy Policy</h1>
      <p className="muted">Last updated: December 30, 2026</p>
      <p>{BRAND} is a list of internships with a tracker for your applications. It is for people 13 and older. You can browse without an account.</p>

      <h2>What an account stores</h2>
      <ul>
        <li>From Google or Discord sign-in: your name, email address and account ID, with the basic profile details the provider sends (these can include a link to your picture). If you sign in with Discord or connect it, your Discord user ID.</li>
        <li>Your display name and preferences: roles, locations, terms, excluded roles, categories, feed options and follow-up timing.</li>
        <li>Companies you add.</li>
        <li>Roles you save or hide.</li>
        <li>If you set up alerts: whether each kind is on, how often, your quiet hours and time zone, your Discord user ID for Discord alerts, and a record of which roles you were already told about, kept for about 35 days.</li>
        <li>For phone alerts: the address and keys your browser gives us to reach that phone, and a short name such as “iPhone”. Removing the phone or signing out on it deletes them.</li>
        <li>In the tracker: status, notes, applied and follow-up dates, when each role was saved and changed, and the history of status changes.</li>
      </ul>
      <p>If you can also sign in with Google, you can <Link href="/settings">disconnect Discord in Settings</Link> to remove that ID from your profile. Other details Discord sent at sign-in may stay until you delete your account.</p>
      <p>The people who run the site can access the database to keep it working.</p>

      <h2>Cookies and browser storage</h2>
      <ul>
        <li><code>sb-…-auth-token</code> cookies (including one used while signing in): keep you signed in. They last up to 400 days, and signing out removes them.</li>
        <li><code>theme</code>: light or dark, kept for a year.</li>
        <li><code>intrn_lv</code> (a year) and <code>intrn_lv_s</code> (30 minutes): when you last looked at the feed, to mark what’s new.</li>
        <li><code>intrn_tz</code>: your time zone, to group listings by your day, kept for a year.</li>
        <li><code>intrn:push:v1</code> in local storage: which phone alert setup belongs to this browser. Signing out removes it.</li>
        <li><code>intrn:watch:v1:…</code> in local storage: a search you chose to watch, the roles it has matched and when it last checked. Stop watching to remove the search and its matches. Deleting your account removes the one saved for your account in that browser.</li>
      </ul>
      <p>There are no advertising or third-party tracking cookies.</p>

      <h2>Page views</h2>
      <p>We count visits ourselves. For each page view we store the time, which page (not the search or filters in its address), the referring site’s host name, country, device type, browser, operating system, a visitor ID and a session ID.</p>
      <p>The visitor ID is a one-way hash made from a secret, the date, your IP address and your browser’s description, so it changes every day. The page-view records don’t store your IP address or your account. If your browser sends Do Not Track, we don’t record page views.</p>
      <p>The server also uses your IP address to block floods of requests. It holds it in memory for this and doesn’t save it to the database.</p>

      <h2>Who processes data</h2>
      <ul>
        <li><strong>Supabase</strong> runs the database and sign-in. Your browser connects to it directly when you sign in and when you use your account.</li>
        <li><strong>Vercel</strong> hosts the site and tells us the country a visit came from.</li>
        <li><strong>Google</strong> or <strong>Discord</strong>, whichever you sign in with.</li>
        <li>If you turn alerts on: <strong>Discord</strong> delivers your messages, or your browser’s push service (Apple, Google, Mozilla or Microsoft) delivers them to your phone. <strong>GitHub</strong> runs the program that sends them.</li>
      </ul>
      <p>Supabase and Vercel may keep their own technical logs, such as IP addresses. Fonts and company icons are served by this site. Opening a job listing or reporting a problem takes you to another site with its own privacy policy.</p>
      <p>We don’t sell your data, and there are no ads.</p>

      <h2>How long we keep it</h2>
      <ul>
        <li>Account data: until you delete it or your account. <strong>Remove</strong> in the tracker deletes a role with its notes and history. Unsaving a role in the feed takes it out of your tracker, but its status history stays until you delete your account.</li>
        <li>Page views: deleted after 13 months. They aren’t linked to your account, so deleting your account doesn’t remove them.</li>
      </ul>

      <h2>Download or delete your data</h2>
      <p>On the <Link href="/tracker">Tracker</Link>, <strong>Export CSV</strong> downloads the roles that match your filters: company, title, status, applied and follow-up dates, notes, whether the posting is closed, and the link. To get every role, choose <strong>All</strong> and <strong>All postings</strong> first. It doesn’t include status history, settings, companies or hidden roles.</p>
      <p><Link href="/settings?section=delete-account">Delete account in Settings</Link> permanently removes your account, profile, preferences, companies, hidden roles, tracker, notes, history, alert settings and saved phones.</p>

      <h2>Changes and contact</h2>
      <p>If this policy changes, the date above changes with it.</p>
      <p>To ask about your data or report a problem, open a GitHub issue. Issues are public, so don’t post personal details.</p>
      <div className="doc-contact"><ContactLinks /></div>
    </article>
  </div>;
}
