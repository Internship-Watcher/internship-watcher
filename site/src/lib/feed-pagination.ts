type Cursor = { firstSeen: string; id: string };

// PostgREST logical expressions need quoted values, including source IDs with punctuation.
// Keep the database timestamp intact so pagination preserves sub-millisecond precision.
export function afterRow(row: Cursor) {
  const time = JSON.stringify(row.firstSeen);
  return `first_seen.lt.${time},and(first_seen.eq.${time},id.gt.${JSON.stringify(row.id)})`;
}

export function pageWindow<T>(results: T[], size: number) {
  return { items: results.slice(0, size), hasMore: results.length > size };
}
