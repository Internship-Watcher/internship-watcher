import type { Metadata } from "next";
import Link from "next/link";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Terms · ${BRAND}`, description: `The terms for using ${BRAND}.` };

// Placeholder until the owners settle who the site is for. A full draft is in this file's git history.
export default function Terms() {
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Terms</h1>
      <p>{BRAND} is still being tested, and its full terms aren’t written yet.</p>
      <p>For now: listings come from other sites and can be wrong or closed, so check the employer’s page before you rely on one. What we store is in the <Link prefetch={false} href="/privacy">Privacy Policy</Link>.</p>
    </article>
  </div>;
}
