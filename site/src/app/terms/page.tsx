import type { Metadata } from "next";
import Link from "@/components/app-link";
import { ContactLinks } from "@/components/shell/contact-links";
import { BRAND } from "@/lib/brand";
import { CONTACT_EMAIL } from "@/lib/contact";

export const metadata: Metadata = { title: `Terms · ${BRAND}`, description: `The terms for using ${BRAND}.` };

export default function Terms() {
  const email = <a href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>;
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Terms</h1>
      <p className="muted">Last updated: December 31, 2026</p>
      <p>By using {BRAND} you agree to these terms. Our <Link href="/privacy">Privacy Policy</Link> says what we store.</p>

      <h2>Who can use it</h2>
      <p>You must be 13 or older. If you’re under 18, make sure a parent or guardian is okay with you using {BRAND}.</p>

      <h2>Job listings</h2>
      <p>Listings come from other sites. They may be wrong, out of date or already closed, so check the employer’s page before relying on one. {BRAND} is not affiliated with the employers listed, and their names and logos belong to them.</p>
      <p>Never pay to apply for a job or send bank details to get one. If a listing looks like a scam, tell us.</p>

      <h2>Alerts</h2>
      <p>Alerts are optional, and you can turn them off at any time. They can be late or fail to arrive, so don’t rely on them for deadlines.</p>

      <h2>Fair use</h2>
      <p>Don’t abuse or disrupt the service, try to reach other people’s data, or copy the site in bulk.</p>

      <h2>Accounts</h2>
      <p>We may remove accounts that abuse the service. You can <Link href="/settings?section=delete-account">delete your account</Link> at any time.</p>

      <h2>Corrections and removals</h2>
      <p>If you’re an employer or own the rights to something shown here, email {email} with the link and what you’d like corrected or removed. We’ll review it as soon as we can.</p>

      <h2>No warranty</h2>
      <p>{BRAND} IS PROVIDED “AS IS”, WITHOUT WARRANTIES OF ANY KIND, INCLUDING IMPLIED WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NON-INFRINGEMENT. There is no promise that it is complete, accurate or always available. Don’t count on it as your only record of applications or deadlines.</p>

      <h2>Limit of liability</h2>
      <p>TO THE EXTENT THE LAW ALLOWS, THE PEOPLE WHO RUN {BRAND} AREN’T LIABLE FOR INDIRECT OR CONSEQUENTIAL LOSSES, INCLUDING MISSED JOBS, MISSED DEADLINES OR LOST DATA. OUR TOTAL LIABILITY IS LIMITED TO US$50. Some places don’t allow these limits, so parts of this may not apply to you.</p>

      <h2>Changes</h2>
      <p>These terms can change. The date above shows when they last did. If a change is important, we’ll show a notice on the site first.</p>

      <h2>Governing law</h2>
      <p>The laws of Texas apply to these terms, except where your local law says otherwise.</p>

      <h2>Contact</h2>
      <p>Email {email}.</p>
      <div className="doc-contact"><ContactLinks /></div>
    </article>
  </div>;
}
