import type { ApplicationStatus } from "./database.types";

/** The calendar day in the user's time zone, as `YYYY-MM-DD`, for a date input. */
export function localDay(value: string | Date | null) {
  if (!value) return "";
  // A date column has no time or zone, so it is already the day.
  if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const date = new Date(value);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function countsAfterRemoval(total: number, statusCounts: Record<ApplicationStatus, number>, status: ApplicationStatus) {
  return {
    total: Math.max(0, total - 1),
    statusCounts: { ...statusCounts, [status]: Math.max(0, statusCounts[status] - 1) },
  };
}
