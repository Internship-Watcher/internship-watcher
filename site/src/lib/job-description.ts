import { jobrightPosting } from "./jobright.ts";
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

type PayRange = { currency?: string; min?: number; max?: number; interval?: string };

function formatPay({ currency, min, max, interval }: PayRange) {
  if (!currency || !/^[A-Z]{3}$/.test(currency) || typeof min !== "number" || typeof max !== "number"
    || !Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max < min) return "";
  const format = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const amount = min === max ? format.format(min) : `${format.format(min)} – ${format.format(max)}`;
  // A range alone doesn't identify the pay period. Don't infer one from the amount.
  return `${currency} ${amount}${interval ? " per " + interval : ""}`;
}

function withPay(text: string, ranges: string[]) {
  const lines = [...new Set(ranges.filter(value => value && !text.includes(value)))];
  return [...lines.map(value => "Compensation: " + value), text].filter(Boolean).join("\n\n");
}

export async function loadDescription({ source, board, job }: { source: string; board: string; job: string }) {
  const endpoint = source === "greenhouse" ? `https://boards-api.greenhouse.io/v1/boards/${board}/jobs/${job}?pay_transparency=true`
    : source === "lever" ? `https://api.lever.co/v0/postings/${board}/${job}?mode=json`
    : source === "ashby" ? `https://api.ashbyhq.com/posting-api/job-board/${board}?includeCompensation=true`
    : source === "jobright" ? `https://jobright.ai/jobs/info/${job}`
    : source === "smartrecruiters" ? `https://api.smartrecruiters.com/v1/companies/${board}/postings/${job}` : null;
  if (!endpoint) return "";
  const res = await fetch(endpoint, {
    redirect: "error", signal: AbortSignal.timeout(6000), next: { revalidate: 900 },
  });
  if (res.status === 404) return "";
  if (!res.ok) throw new Error("Job board unavailable");
  if (source === "jobright") {
    const posting = jobrightPosting(await res.text(), job);
    return posting ? withPay(descriptionText(posting.description, true), [formatPay(posting.salaryRange ?? {})]) : "";
  }
  const data = await res.json();
  const posting = source === "ashby" ? data.jobs?.find((item: { id: string }) => item.id === job) : data;
  return posting && String(posting.id) === job ? postingText(source, posting) : "";
}

// Both individual postings and board-wide responses use the same fields.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function postingText(source: string, data: any) {
  if (source === "smartrecruiters") {
    const sections = data.jobAd?.sections;
    return ["companyDescription", "jobDescription", "qualifications", "additionalInformation"].map(key =>
      descriptionText(sections?.[key]?.text, true)).filter(Boolean).join("\n\n");
  }
  if (source === "ashby") {
    const posting = data;
    const text = descriptionText(posting?.descriptionPlain) || descriptionText(posting?.descriptionHtml, true);
    return withPay(text, [descriptionText(posting?.compensation?.compensationTierSummary)]);
  }
  if (source === "greenhouse") {
    const ranges = [];
    for (const range of Array.isArray(data.pay_input_ranges) ? data.pay_input_ranges : []) {
      if (!range) continue;
      const amount = formatPay({ currency: range.currency_type, min: range.min_cents / 100, max: range.max_cents / 100 });
      if (amount) ranges.push([descriptionText(range.title), amount].filter(Boolean).join(" · "));
    }
    return withPay(descriptionText(data.content, true), ranges);
  }
  const sections = Array.isArray(data.lists) ? data.lists.map((list: { text: string; content: string }) =>
    [descriptionText(list.text), descriptionText(list.content, true)].filter(Boolean).join("\n")) : [];
  const text = [descriptionText(data.descriptionPlain) || descriptionText(data.description, true),
    ...sections, descriptionText(data.additionalPlain)].filter(Boolean).join("\n\n");
  return withPay(text, [formatPay(data.salaryRange ?? {})]);
}
