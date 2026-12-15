/** Label and ISO value for a job's first-seen time, or null when the timestamp is missing or invalid. */
export function formatFirstSeen(value: string | null | undefined): { iso: string; label: string } | null {
  if (!value) return null;
  const found = new Date(value);
  if (Number.isNaN(found.getTime())) return null;
  return { iso: found.toISOString(), label: found.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" }) };
}
