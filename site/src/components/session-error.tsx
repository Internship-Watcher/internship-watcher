/** A plain link, so trying again loads the page afresh and middleware can refresh the session. */
export function SessionError({ href }: { href: string }) {
  return <section className="panel feed-empty" role="alert">
    <h2>We couldn’t verify your session</h2>
    <p>You’re probably still signed in. Try again in a moment.</p>
    <a className="btn btn-primary" href={href}>Try again</a>
  </section>;
}
