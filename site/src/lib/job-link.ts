export function postingUrl(raw: string) {
  try {
    const url = new URL(raw);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? url : null;
  } catch {
    return null;
  }
}

// Href for a stored posting link, or null when it is not a safe http(s) URL.
export function trackerHref(raw: string) {
  return postingUrl(raw)?.href ?? null;
}

// Aggregators sometimes link directly to a public board. Only recognize known
// paths. The server constructs the API URL itself and never fetches this href.
export function boardReference(id: string, href: string) {
  const direct = /^(?:new_grad:)?(greenhouse|ashby|lever):([\w-]{1,100}):([\w-]{1,100})$/.exec(id);
  if (direct) return { source: direct[1], board: direct[2], job: direct[3] };
  const url = postingUrl(href);
  if (!url) return null;
  const { hostname, pathname } = url;
  if (hostname === "boards.greenhouse.io" || hostname === "job-boards.greenhouse.io") {
    const match = /^\/([\w-]{1,100})\/jobs\/(\d+)\/?$/.exec(pathname);
    if (match) return { source: "greenhouse", board: match[1], job: match[2] };
  }
  if (hostname === "jobright.ai") {
    const ref = /^\/jobs\/info\/([a-f0-9]{24})\/?$/.exec(pathname);
    if (ref && id === `jobright:${ref[1]}`) return { source: "jobright", board: "jobright", job: ref[1] };
  }
  if (hostname === "jobs.smartrecruiters.com") {
    const ref = /^\/([\w-]{1,100})\/(\d{1,24})(?:-[^/]*)?\/?$/.exec(pathname);
    if (ref) return { source: "smartrecruiters", board: ref[1], job: ref[2] };
  }
  const match = /^\/([\w-]+(?:\.[\w-]+)*)\/([\da-f-]{36})(?:\/(?:application|apply))?\/?$/i.exec(pathname);
  if (!match || match[1].length > 100) return null;
  if (hostname === "jobs.ashbyhq.com") return { source: "ashby", board: match[1], job: match[2] };
  if (hostname === "jobs.lever.co") return { source: "lever", board: match[1], job: match[2] };
  return null;
}
