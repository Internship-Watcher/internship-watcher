type Posting = { description: string; salaryRange?: { currency: string; min: number; max: number; interval: string } };
const units = new Set(["HOUR", "MONTH", "YEAR", "WEEK", "DAY"]);

// Read only the public JobPosting matching the feed ID, not related listings or page state.
export function jobrightPosting(html: string, id: string): Posting | null {
  const scripts = /<script\b[^>]*\stype\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  for (const match of html.matchAll(scripts)) {
    let data;
    try { data = JSON.parse(match[1]); } catch { continue; }
    if (data?.["@type"] !== "JobPosting" || data.identifier?.value !== id ||
      typeof data.description !== "string" || !data.description.trim()) continue;
    const posting: Posting = { description: data.description };
    const { currency, value } = data.baseSalary ?? {};
    const min = value?.minValue ?? value?.value;
    const max = value?.maxValue ?? value?.value;
    if (typeof currency === "string" && /^[A-Z]{3}$/.test(currency) && units.has(value?.unitText)
      && Number.isFinite(min) && Number.isFinite(max) && min > 0 && max >= min) {
      posting.salaryRange = { currency, min, max, interval: value.unitText.toLowerCase() };
    }
    return posting;
  }
  return null;
}
