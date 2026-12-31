import type { Metadata } from "next";
import Link from "@/components/app-link";
import { BRAND } from "@/lib/brand";

export const metadata: Metadata = { title: `Page not found · ${BRAND}` };

export default function NotFound() {
  return <div className="container page doc-page">
    <div className="panel doc">
      <h1>Page not found</h1>
      <p className="muted">There’s nothing at this address. It may have moved, or the link may be mistyped.</p>
      <p><Link className="btn btn-primary" href="/">Back to the job list</Link></p>
    </div>
  </div>;
}
