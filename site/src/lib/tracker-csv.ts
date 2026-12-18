export type CsvRow = {
  jobId: string;
  company: string;
  title: string;
  status: string;
  url: string;
  appliedAt: string | null;
  followUpOn: string | null;
  notes: string | null;
  postingClosed: boolean;
};

const PAGE_LIMIT = 100;
const HEADER = "company,title,status,appliedAt,followUpOn,notes,postingClosed,url";

function csvCell(value: string | null): string {
  const text = value === null ? "" : value;
  const guarded = /^\s*[=+\-@]/.test(text) ? `'${text}` : text;
  return `"${guarded.replace(/"/g, '""')}"`;
}

function rowLine(row: CsvRow): string {
  return [
    csvCell(row.company),
    csvCell(row.title),
    csvCell(row.status),
    csvCell(row.appliedAt),
    csvCell(row.followUpOn),
    csvCell(row.notes),
    csvCell(String(row.postingClosed)),
    csvCell(row.url),
  ].join(",");
}

export async function trackerCsv(
  load: (offset: number, limit: number) => Promise<{ rows: CsvRow[]; total: number }>,
): Promise<string> {
  const seen = new Set<string>();
  const lines: string[] = [];
  let offset = 0;
  let expectedTotal: number | null = null;

  for (;;) {
    const page = await load(offset, PAGE_LIMIT);
    if (expectedTotal === null) {
      expectedTotal = page.total;
    } else if (page.total !== expectedTotal) {
      throw new Error("changed total");
    }

    const count = page.rows.length;
    if (count === 0) {
      if (offset !== expectedTotal) {
        throw new Error("premature empty page");
      }
      break;
    }

    if (count > PAGE_LIMIT || offset + count > expectedTotal) {
      throw new Error("overrun");
    }

    for (const row of page.rows) {
      if (seen.has(row.jobId)) {
        throw new Error("duplicate jobId");
      }
      seen.add(row.jobId);
      lines.push(rowLine(row));
    }

    offset += count;
    if (offset === expectedTotal) {
      break;
    }
  }

  if (lines.length === 0) {
    return HEADER;
  }
  return `${HEADER}\r\n${lines.join("\r\n")}`;
}
