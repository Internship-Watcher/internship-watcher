import Link from "@/components/app-link";
import { ContactLinks } from "./contact-links";

export function Footer() {
  return <footer className="site-footer">
    <div className="container">
      <Link className="footer-link" href="/phone-alerts">Phone alerts</Link>
      <Link className="footer-link" href="/terms">Terms</Link>
      <Link className="footer-link" href="/privacy">Privacy</Link>
      <Link className="footer-link" href="/credits">Credits</Link>
      <ContactLinks />
    </div>
  </footer>;
}
