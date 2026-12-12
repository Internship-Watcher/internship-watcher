import { decodeHTML } from "entities";

function clean(text: string) {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+/g, " ").replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n").trim();
}

// These strings are rendered only as React text, never as markup.
export function descriptionText(value: unknown, html = false) {
  if (typeof value !== "string") return "";
  if (!html) return clean(value);
  let markup = value;
  for (let pass = 0; pass < 2 && /&(?:amp;)?lt;\/?[a-z]/i.test(markup); pass++) {
    markup = decodeHTML(markup);
  }
  return clean(decodeHTML(markup
    .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<li\b[^>]*>/gi, "\n• ")
    .replace(/<(?:br\b[^>]*|\/(?:li|div|p|h[1-6]|ul|ol))>/gi, "\n")
    .replace(/<\/?[a-z][^>]*>/gi, "")));
}

export async function loadDescription({ source, board, job }: { source: string; board: string; job: string }) {
  const endpoint = source === "greenhouse" ? `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${job}`
    : source === "lever" ? `https://api.lever.co/v0/postings/${board}/${job}?mode=json`
    : source === "ashby" ? `https://api.ashbyhq.com/posting-api/job-board/${board}` : null;
  if (!endpoint) return "";
  const res = await fetch(endpoint, {
    redirect: "error", signal: AbortSignal.timeout(6000), next: { revalidate: 900 },
  });
  if (res.status === 404) return "";
  if (!res.ok) throw new Error("Job board unavailable");
  const data = await res.json();
  if (source === "ashby") {
    const posting = data.jobs?.find((item: { id: string }) => item.id === job);
    return descriptionText(posting?.descriptionPlain) || descriptionText(posting?.descriptionHtml, true);
  }
  if (String(data.id) !== job) return "";
  if (source === "greenhouse") return descriptionText(data.content, true);
  const sections = Array.isArray(data.lists) ? data.lists.map((list: { text: string; content: string }) =>
    [descriptionText(list.text), descriptionText(list.content, true)].filter(Boolean).join("\n")) : [];
  return [descriptionText(data.descriptionPlain) || descriptionText(data.description, true),
    ...sections, descriptionText(data.additionalPlain)].filter(Boolean).join("\n\n");
}
