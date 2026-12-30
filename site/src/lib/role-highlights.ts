// Extract evidence, not a verdict. Quotes retain negation, dates, exceptions and
// alternative qualifications, and the offsets refer to the original plain text.
export type HighlightKind = "Pay" | "Work authorization" | "Education";
export type Excerpt = { start: number; text: string };
export type Highlights = Record<HighlightKind, Excerpt[]>;

const amount = /(?:[$£€]|\b(?:USD|CAD|GBP|EUR|AUD|INR))\s*\d+(?:,\d{3})*(?:\.\d+)?|\b\d+(?:,\d{3})*(?:\.\d+)?\s*(?:USD|CAD|GBP|EUR|AUD|INR)\b/i;
const payContext = /\b(?:base pay|base salary|pay(?! attention)|wages?|salary|compensation|stipend|hourly|(?:per|an?) (?:hour|week|month|year)|annually)\b|\/\s*(?:hr|hour|mo|year|yr|week)\b/i;
const unrelated = /\b(?:relocation|housing|referral|tuition|reimbursement|sign.on bonus|benefits? valued|last summer|last year|previous interns|previously paid|raised|funding round)\b/i;
const applicationFee = /\b(?:application(?:[- ]processing)?[- ]fees?|fees? (?:to apply|for applying))\b/i;
const feeAmount = `(?:${amount.source})`;
const applicationCharge = new RegExp(
  String.raw`${feeAmount}\s+(?:(?:non[- ]?refundable|one[- ]time)\s+)?${applicationFee.source}|` +
  String.raw`${applicationFee.source}(?:\s*(?:(?:of|is|costs)\s+|:\s*)?${feeAmount})?`, "gi");
const auth = /\b(?:(?:work|employment) authori[sz]ation|authori[sz]ed to work|eligible to work|right to work|work permit|immigration sponsorship|sponsorship (?:is )?(?:not |un)?available|unable to sponsor|green card|visa sponsorship|employment sponsorship|(?:work|student|employment) visas?|H-?1B|F-1|citizenship (?:is )?required|(?:require[sd]?|must (?:be|have)) (?:an? )?(?:U\.?S\.? |United States )?(?:citizenship|citizen|permanent resident)|U\.?S\.? citizens? only|without (?:current or future )?sponsorship|(?:offer|provide|require|need) (?:future |employment |visa )?sponsorship)\b/i;
const roleScope = String.raw`(?:interns?|internships?|(?:this|the) (?:role|position|job|posting|internship))`;
const noSponsor = String.raw`(?:no|(?:(?:do|does|will|can) not|cannot|(?:do|does|wo|ca)n['’]t|unable to)(?: offer| provide)?)\s+(?:(?:visa|employment|immigration)\s+)?sponsor`;
const sponsorTarget = String.raw`(?:(?:work )?visas?|(?:international )?(?:candidates|applicants))`;
const visaRefusal = String.raw`${noSponsor}(?:ship|\s+(?:work )?visas?|(?=\s*(?:[.,!?;:]|$)))`;
const ineligible = String.raw`(?:(?:is|are) (?:ineligible|not eligible)|(?:do|does) not qualify) for (?:visa )?sponsorship`;
const sponsorshipRefusal = new RegExp(
  String.raw`\b(?:${noSponsor}(?:ship)?(?:\s+${sponsorTarget})?\s+(?:for\s+)?${roleScope}(?=\s*(?:[.,!?;:)\n]|$))` +
  String.raw`|for\s+${roleScope},?\s+(?:(?:we|the company)\s+)?${visaRefusal}` +
  String.raw`|${roleScope}\s+(?:${ineligible}|${visaRefusal}))\b`, "i");
const school = /\b(?:graduat(?:ing|ion|e[sd]? (?:between|in|by|after|before|no earlier|no later|from))|class of 20\d\d|enrolled|(?:full.time|university|college|student|current) enrollment|current students?|return(?:ing)? to (?:school|university|college)|rising (?:freshm[ae]n|sophomores?|juniors?|seniors?)|(?:pursuing|working toward|completing|seeking) (?:an? |your )?(?:bachelor|master|undergraduate|graduate|doctoral|degree|ph\.?d|[bm]\.?s\.?)|(?:bachelor[’']?s|master[’']?s|associate[’']?s) degree|(?:undergraduate|graduate|college|university) students?)\b/i;

function isPay(text: string) {
  if (/\b(?:unpaid (?:role|position|internship)|(?:role|position|internship) is unpaid)\b/i.test(text)) return true;
  return text.split(/;|\bplus\b/i).some(clause => {
    const parts = applicationFee.test(clause)
      ? clause.replace(applicationCharge, " ").split(/\b(?:and|but|with|without)\b/i) : [clause];
    return parts.some(part => amount.test(part) && payContext.test(part) && !unrelated.test(part));
  });
}

function isAuthorization(text: string) {
  if (/\b(?:equal opportunity|discriminat(?:e|ion)|protected (?:class|status))\b/i.test(text)) return false;
  // Avoid matching the ordinary verb "opt".
  return auth.test(text) || sponsorshipRefusal.test(text) || /\b(?:OPT|CPT)\b/.test(text);
}

const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

export function roleHighlights(text: string): Highlights {
  const result: Highlights = { Pay: [], "Work authorization": [], Education: [] };
  for (const { segment, index } of sentences.segment(text)) {
    const quote = segment.trim();
    if (!quote) continue;
    const item = { start: index + segment.indexOf(quote), text: quote };
    if (isPay(quote)) result.Pay.push(item);
    if (isAuthorization(quote)) result["Work authorization"].push(item);
    if (school.test(quote)) result.Education.push(item);
  }
  return result;
}

// Repeated pay statements can differ by location or degree. Only show an
// amount on the feed for a single short quote, otherwise invite comparison.
export function payPreview(quotes: Excerpt[]) {
  if (!quotes.length) return null;
  if (quotes.length !== 1 || quotes[0].text.length > 65 || applicationFee.test(quotes[0].text)) return "Pay details";
  return quotes[0].text.replace(/^[•-]\s*/, "");
}

export type ListingSignals = { viaFeed?: boolean; pay?: string; sponsorship?: "mentioned" | "welcome" };

export function listingSignals(text: string): ListingSignals {
  const highlights = roleHighlights(text);
  const result: ListingSignals = {};
  const pay = payPreview(highlights.Pay.filter(q => amount.test(q.text) && !/\bunpaid\b/i.test(q.text)));
  if (pay) result.pay = pay;
  const mentions = highlights["Work authorization"].filter(q => /\bsponsor(?:ship|ing)?\b/i.test(q.text));
  if (sponsorshipRefusal.test(text)) {
    result.sponsorship = "mentioned";
  } else if (mentions.length) {
    const positive = mentions.every(({ text }) =>
      /\b(?:visa sponsorship is available|(?:we|the company) (?:offer|provide)s? visa sponsorship|(?:candidates|applicants) (?:who (?:need|require)|requiring) visa sponsorship are welcome to apply)\b/i.test(text)
      && !/\b(?:not|no|except|only|unless|without|unable|cannot|but|however|limited|if)\b/i.test(text));
    result.sponsorship = positive ? "welcome" : "mentioned";
  }
  return result;
}

export type SignalFilters = { pay: boolean; sponsor: "" | "mentioned" | "welcome" };

export function matchesSignals(signals: ListingSignals | undefined, filters: SignalFilters) {
  if (filters.pay && !signals?.pay) return false;
  if (filters.sponsor === "welcome") return signals?.sponsorship === "welcome";
  return !filters.sponsor || Boolean(signals?.sponsorship);
}
