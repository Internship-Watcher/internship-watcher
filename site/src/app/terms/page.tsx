import type { Metadata } from "next";
import Link from "next/link";
import { ContactLinks } from "@/components/shell/contact-links";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Terms · ${BRAND}`, description: `The terms for using ${BRAND}.` };

export default function Terms() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Terms</h1>
      <p className="muted">Last updated: December 29, 2026</p>
      <p>By using {BRAND} you agree to these terms. Our <Link href="/privacy">Privacy Policy</Link> says what we store.</p>

      <h2>Who can use it</h2>
      <p>You must be 13 or older.</p>

      <h2>Job listings</h2>
      <p>Listings come from other sites. They may be wrong, out of date or already closed, so check the employer’s page before relying on one. {BRAND} is not affiliated with the employers listed, and their names and logos belong to them.</p>

      <h2>Fair use</h2>
      <p>Don’t abuse or disrupt the service, try to reach other people’s data, or scrape the site.</p>

      <h2>No warranty</h2>
      <p>{BRAND} is provided as is, with no promise that it is complete, accurate or always available. Don’t count on it as your only record of applications or deadlines.</p>

      <h2>Accounts</h2>
      <p>We may remove accounts that abuse the service. You can <Link href="/settings?section=delete-account">delete your account</Link> at any time.</p>

      <h2>Changes</h2>
      <p>These terms can change. The date above shows when they last did.</p>

      <h2>Contact</h2>
      <div className="doc-contact"><ContactLinks /></div>
    </article>
  </div>;
}
