import Link from "next/link";
import { ContactLinks } from "./contact-links";

export function Footer() {
  return <footer className="site-footer">
    <div className="container">
      <Link prefetch={false} className="footer-link" href="/phone-alerts">Phone alerts</Link>
      <Link prefetch={false} className="footer-link" href="/privacy">Privacy</Link>
      <Link prefetch={false} className="footer-link" href="/terms">Terms</Link>
      <ContactLinks />
    </div>
  </footer>;
}
