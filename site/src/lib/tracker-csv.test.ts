import assert from 'node:assert/strict';
import test from 'node:test';
import { trackerCsv, type CsvRow } from './tracker-csv.ts';

const HEADER = 'company,title,status,appliedAt,followUpOn,notes,postingClosed,url';

function makeRow(index: number, overrides: Partial<CsvRow> = {}): CsvRow {
  return {
    jobId: `job-${index}`,
    company: `Company ${index}`,
    title: `Title ${index}`,
    status: 'applied',
    appliedAt: '2026-01-01',
    followUpOn: '2026-01-15',
    notes: `Note ${index}`,
    postingClosed: false,
    url: `https://example.com/jobs/${index}`,
    ...overrides,
  };
}

test('loads 250 ordered rows in pages of 100 with CRLF and no trailing newline', async () => {
  const allRows: CsvRow[] = Array.from({ length: 250 }, (_, i) => makeRow(i));
  const calls: Array<[number, number]> = [];

  const csv = await trackerCsv(async (offset, limit) => {
    calls.push([offset, limit]);
    return {
      rows: allRows.slice(offset, offset + limit),
      total: allRows.length,
    };
  });

  assert.deepEqual(calls, [
    [0, 100],
    [100, 100],
    [200, 100],
  ]);

  const expectedLines = [
    HEADER,
    ...allRows.map(
      (r) =>
        `"${r.company}","${r.title}","${r.status}","${r.appliedAt ?? ''}","${r.followUpOn ?? ''}","${r.notes ?? ''}","false","${r.url}"`,
    ),
  ];

  assert.equal(csv, expectedLines.join('\r\n'));
  assert.equal(csv.endsWith('\r\n'), false);
  assert.equal(csv.endsWith('\n'), false);
  assert.equal(csv.includes('job-0'), false);
});

test('returns only unquoted header when total is 0', async () => {
  const calls: Array<[number, number]> = [];

  const csv = await trackerCsv(async (offset, limit) => {
    calls.push([offset, limit]);
    return { rows: [], total: 0 };
  });

  assert.deepEqual(calls, [[0, 100]]);
  assert.equal(csv, HEADER);
});

test('allows shorter nonempty intermediate and final pages', async () => {
  const allRows: CsvRow[] = Array.from({ length: 5 }, (_, i) => makeRow(i));
  const calls: Array<[number, number]> = [];

  const csv = await trackerCsv(async (offset, limit) => {
    calls.push([offset, limit]);
    if (offset === 0) {
      return { rows: allRows.slice(0, 2), total: 5 };
    }
    return { rows: allRows.slice(offset, offset + 3), total: 5 };
  });

  assert.deepEqual(calls, [
    [0, 100],
    [2, 100],
  ]);

  const expected = [
    HEADER,
    ...allRows.map(
      (r) =>
        `"${r.company}","${r.title}","${r.status}","${r.appliedAt ?? ''}","${r.followUpOn ?? ''}","${r.notes ?? ''}","false","${r.url}"`,
    ),
  ].join('\r\n');

  assert.equal(csv, expected);
});

test('quotes every value, doubles embedded quotes, preserves newlines, and renders null as empty', async () => {
  const row: CsvRow = {
    jobId: 'job-special',
    company: 'Acme, "Inc."',
    title: 'Senior "Dev"',
    status: 'active',
    appliedAt: null,
    followUpOn: null,
    notes: 'line1\n"line2"\r\nline3',
    postingClosed: true,
    url: '',
  };

  const csv = await trackerCsv(async () => ({ rows: [row], total: 1 }));

  assert.equal(
    csv,
    `${HEADER}\r\n"Acme, ""Inc.""","Senior ""Dev""","active","","","line1\n""line2""\r\nline3","true",""`,
  );
});

test('prefixes apostrophe only before values starting with optional whitespace followed by =, +, -, @', async () => {
  const rows: CsvRow[] = [
    {
      jobId: 'job-formula-1',
      company: '=CMD()',
      title: '+1+2',
      status: '-danger',
      appliedAt: '@SUM',
      followUpOn: '  \t=1+1',
      notes: ' \n+2',
      postingClosed: false,
      url: '  -https://example.com',
    },
    {
      jobId: 'job-formula-2',
      company: ' @mention',
      title: '  safe text',
      status: 'a=b+c-d@e',
      appliedAt: null,
      followUpOn: '',
      notes: "'already",
      postingClosed: false,
      url: 'https://user@example.com/a+b-c=1',
    },
  ];

  const csv = await trackerCsv(async () => ({ rows, total: 2 }));

  const expected = [
    HEADER,
    `"'=CMD()","'+1+2","'-danger","'@SUM","'  \t=1+1","' \n+2","false","'  -https://example.com"`,
    `"' @mention","  safe text","a=b+c-d@e","","","'already","false","https://user@example.com/a+b-c=1"`,
  ].join('\r\n');

  assert.equal(csv, expected);
});

test('guards formulas after non-breaking space', async () => {
  const row = makeRow(1, { company: '\u00a0=1' });
  assert.match(await trackerCsv(async () => ({ rows: [row], total: 1 })), /"'\u00a0=1"/);
});

test('rejects inconsistent pages instead of exporting partial data', async () => {
  const first = { rows: [makeRow(1)], total: 2 };
  for (const next of [
    first, // duplicate ID
    { rows: [], total: 2 },
    { rows: [makeRow(2)], total: 3 },
    { rows: [makeRow(2), makeRow(3)], total: 2 },
  ]) {
    await assert.rejects(trackerCsv(async offset => offset ? next : first));
  }
  await assert.rejects(trackerCsv(async offset => {
    if (offset) throw new Error('page failed');
    return first;
  }), /page failed/);
});
