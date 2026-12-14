const DAY = 24 * 60 * 60 * 1000;

function due(now: number, file: unknown) {
  if (!file || typeof file !== "object" || !("updated" in file)) return true;
  const at = file.updated;
  return typeof at !== "number" || !Number.isFinite(at) || at <= 0 || at > now || now - at >= DAY;
}

export function refreshPlan(now: number, posting: unknown, simplify: unknown, vansh: unknown) {
  if (due(now, posting)) return "full";
  if (due(now, simplify) || due(now, vansh)) return "status";
  return "skip";
}
