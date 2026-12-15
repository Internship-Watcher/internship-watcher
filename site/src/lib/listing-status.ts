type Source = "simplify" | "vanshb03";

export function aggregateStatus(source: Source, rows: unknown[], feedIds: Set<string>) {
  const active = new Set<string>();
  const closed = new Set<string>();
  const offers = new Set<string>();
  let valid = false;
  for (const row of rows) {
    if (!row || typeof row !== "object" || !("id" in row) || !("active" in row)) continue;
    if (typeof row.id !== "string" || !row.id.trim()) continue;
    if (typeof row.active !== "boolean") continue;
    valid = true;
    const id = source + ":" + row.id;
    if (!feedIds.has(id)) continue;
    if (row.active === false) closed.add(id);
    if (row.active === true) {
      active.add(id);
      if ("sponsorship" in row && row.sponsorship === "Offers Sponsorship") offers.add(id);
    }
  }
  if (!valid) throw new Error(`No valid ${source} listing statuses`);
  return { closed: [...closed].filter(id => !active.has(id)), offers: [...offers] };
}
