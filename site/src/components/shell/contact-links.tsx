import { DISCORD_FEEDBACK_URL, ISSUES_URL } from "@/lib/contact";

export function ContactLinks() {
  return <>
    <span><a className="footer-link" href={ISSUES_URL} target="_blank" rel="noreferrer">Report a problem</a> <span className="muted">(public GitHub issue)</span></span>
    {DISCORD_FEEDBACK_URL && <a className="footer-link" href={DISCORD_FEEDBACK_URL} target="_blank" rel="noreferrer">Give feedback on Discord</a>}
  </>;
}
