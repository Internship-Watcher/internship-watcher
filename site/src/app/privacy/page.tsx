import type { Metadata } from "next";
import Link from "@/components/app-link";
import { ContactLinks } from "@/components/shell/contact-links";
import { BRAND } from "@/lib/brand";
import { CONTACT_EMAIL } from "@/lib/contact";

export const metadata: Metadata = { title: `Privacy · ${BRAND}`, description: `What ${BRAND} stores, why, and how to delete it.` };

export default function Privacy() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Privacy Policy</h1>
      <p className="muted">Last updated: December 31, 2026</p>
      <p>{BRAND} lists internships and new grad roles, with a tracker for your applications. It is for people 13 and older. You can browse without an account.</p>

      <h2>What an account stores</h2>
      <ul>
        <li>From Google or Discord sign-in: your name, email address and account ID, with the basic profile details the provider sends (these can include a link to your picture). If you sign in with Discord or connect it, your Discord user ID.</li>
        <li>Your display name and preferences: roles, locations, terms, excluded roles, categories, feed options and follow-up timing.</li>
        <li>Companies you add.</li>
        <li>Roles you save or hide.</li>
        <li>If you set up alerts: whether each kind is on, how often, your quiet hours and time zone, your Discord user ID for Discord alerts, and a record of which roles you were already told about, kept for about 35 days.</li>
        <li>For phone alerts: the address and keys your browser gives us to reach that phone, and a short name such as “iPhone”. Removing the phone deletes them. Signing out also tries to remove the phone. If it can’t finish, you can remove the phone in Settings.</li>
        <li>In the tracker: status, notes, applied and follow-up dates, when each role was saved and changed, and the history of status changes.</li>
      </ul>
      <p>If you can also sign in with Google, you can <Link href="/settings">disconnect Discord in Settings</Link> to remove that ID from your profile. Other details Discord sent at sign-in may stay until you delete your account.</p>
      <p>The people who run the site can access the database to keep it working.</p>

      <h2>Cookies and browser storage</h2>
      <ul>
        <li><code>sb-…-auth-token</code> cookies (including one used while signing in): keep you signed in. They last up to 400 days, and signing out removes them.</li>
        <li><code>theme</code>: light or dark, kept for a year.</li>
        <li><code>intrn_lv</code> and <code>intrn_lv_s</code> mark what’s new in the internship feed. <code>intrn_lv_new</code> and <code>intrn_lv_new_s</code> do the same for New grad. The last visit is kept for a year and the session baseline for 30 minutes.</li>
        <li><code>intrn_tz</code>: your time zone, to group listings by your day, kept for a year.</li>
        <li><code>intrn:push:v1</code> in local storage: which phone alert setup belongs to this browser. Signing out removes it.</li>
        <li><code>intrn:watch:v1:…</code> in local storage: a search you chose to watch, the roles it has matched and when it last checked. Stop watching to remove the search and its matches. We remove the search and its matches saved for your account in that browser once deletion is confirmed.</li>
      </ul>
      <p>There are no advertising or third-party tracking cookies.</p>

      <h2>Do Not Track</h2>
      <p>We don’t follow you across other sites, so {BRAND} works the same whether or not your browser sends a Do Not Track signal.</p>

      <h2>Visits</h2>
      <p>We don’t count or record page views. The server uses your IP address to block floods of requests. It holds it in memory for this and doesn’t save it to the database.</p>

      <h2>Who processes data</h2>
      <ul>
        <li><strong>Supabase</strong> runs the database and sign-in. Your browser connects to it directly when you sign in and when you use your account.</li>
        <li><strong>Vercel</strong> hosts the site.</li>
        <li><strong>Google</strong> or <strong>Discord</strong>, whichever you sign in with.</li>
        <li>If you turn alerts on: <strong>Discord</strong> delivers your messages, or your browser’s push service (Apple, Google, Mozilla or Microsoft) delivers them to your phone. <strong>GitHub</strong> runs the program that sends them.</li>
      </ul>
      <p>Supabase and Vercel may keep their own technical logs, such as IP addresses. Fonts and company icons are served by this site. Opening a job listing or reporting a problem takes you to another site with its own privacy policy.</p>
      <p>We don’t sell your data, and there are no ads.</p>

      <h2>How long we keep it</h2>
      <ul>
        <li>Account data: until you delete it or your account. <strong>Remove</strong> in the tracker deletes a role with its notes and history. Unsaving a role in the feed takes it out of your tracker, but its status history stays until you delete your account.</li>
      </ul>

      <h2>Download or delete your data</h2>
      <p>On the <Link href="/tracker">Tracker</Link>, <strong>Export CSV</strong> downloads the roles that match your filters: company, title, status, applied and follow-up dates, notes, whether the posting is closed, and the link. To get every role, choose <strong>All</strong> and <strong>All postings</strong> first. It doesn’t include status history, settings, companies or hidden roles.</p>
      <p><Link href="/settings?section=delete-account">Delete account in Settings</Link> permanently removes your account, profile, preferences, companies, hidden roles, tracker, notes, history, alert settings and saved phones.</p>

      <h2>Changes and contact</h2>
      <p>If this policy changes, the date above changes with it. If a change is important, we’ll show a notice on the site first.</p>
      <p>To ask about your data, email <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>. You can also report a problem as a GitHub issue. Issues are public, so don’t post personal details.</p>
      <div className="doc-contact"><ContactLinks /></div>
    </article>
  </div>;
}
