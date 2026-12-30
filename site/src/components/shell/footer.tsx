import Link from "next/link";
import { ContactLinks } from "./contact-links";

export function Footer() {
  return <footer className="site-footer">
    <div className="container">
      <Link className="footer-link" href="/privacy">Privacy</Link>
      <Link className="footer-link" href="/terms">Terms</Link>
      <ContactLinks />
    </div>
  </footer>;
}
