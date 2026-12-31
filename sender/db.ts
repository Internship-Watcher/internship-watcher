import type { Claim, Database, Delivery, Job, Prepared } from "./types.ts";

export interface Sql {
  <Row>(strings: TemplateStringsArray, ...args: (string | number | string[] | object)[]): PromiseLike<Row[]>;
  json(value: object): object;
  end(options: { timeout: number }): Promise<void>;
}

type WireClaim = Omit<Claim, "candidates"> & { packedCandidates: string };

export function unpackCandidates(packed: string): Claim["candidates"] {
  const bytes = Buffer.from(packed, "base64");
  if (bytes.length % 4 !== 0) throw new Error("invalid_claim");
  const candidates: Claim["candidates"] = [];
  for (let offset = 0; offset < bytes.length; offset += 4) {
    const value = bytes.readUInt32BE(offset);
    candidates.push({ job: value >>> 1, top: Boolean(value & 1) });
  }
  return candidates;
}

// The postgres package rewrites a parameter to suit its type: times lose their microseconds, and the
// string "true" becomes false. Send those as text and let the database convert them.
export function makeDatabase(sql: Sql): Database {
  return {
    async alert_tick_begin(worker) {
      const [row] = await sql<{ value: Awaited<ReturnType<Database["alert_tick_begin"]>> }>`
        select public.alert_tick_begin(${worker}::uuid) as value`;
      return row.value;
    },

    async alert_claim(worker, limit) {
      // Project only the returned JSON. This uses the public RPC signature and no table
      // rights. Four bytes per candidate carry the shared job index and one top bit.
      const [row] = await sql<{ jobs: Job[]; claims: WireClaim[] }>`
        with claimed as materialized (select public.alert_claim(${worker}::uuid, ${limit}::int) as value)
        select value->'jobs' as jobs, coalesce((
          select jsonb_agg((c.item - 'candidates') || jsonb_build_object('packedCandidates', coalesce((
            select encode(string_agg(
              int4send((j.item->>'job')::int * 2 + (j.item->>'top')::boolean::int),
              ''::bytea order by j.position), 'base64')
            from jsonb_array_elements(c.item->'candidates') with ordinality as j(item, position)
          ), '')) order by c.position)
          from jsonb_array_elements(value->'claims') with ordinality as c(item, position)
        ), '[]'::jsonb) as claims
        from claimed`;
      return {
        jobs: row.jobs,
        claims: row.claims.map(({ packedCandidates, ...claim }) => ({ ...claim, candidates: unpackCandidates(packedCandidates) })),
      };
    },

    async alert_create_batch(worker, user, channel, kind, identities, through, deliveries) {
      const [row] = await sql<{ value: Prepared[] }>`
        select public.alert_create_batch(${worker}::uuid, ${user}::uuid, ${channel}::text,
          ${kind}::text, array(select jsonb_array_elements_text(${sql.json(identities)}::jsonb)),
          ${through}::text::timestamptz, ${sql.json(deliveries)}::jsonb) as value`;
      return row.value;
    },

    async alert_begin_send(worker, delivery, checkOnly = false) {
      const [row] = await sql<{ value: boolean }>`
        select public.alert_begin_send(${worker}::uuid, ${String(delivery)}::bigint, ${String(checkOnly)}::text::boolean) as value`;
      return row.value;
    },

    async alert_finish(worker, delivery, outcome, detail) {
      await sql`select public.alert_finish(${worker}::uuid, ${String(delivery)}::bigint,
        ${outcome}::text, ${sql.json(detail)}::jsonb)`;
    },

    async alert_retries(worker, limit) {
      const [row] = await sql<{ value: Delivery[] }>`
        select public.alert_retries(${worker}::uuid, ${limit}::int) as value`;
      return row.value;
    },

    async alert_set_dm_channel(worker, user, channelId) {
      await sql`select public.alert_set_dm_channel(${worker}::uuid, ${user}::uuid, ${channelId}::text)`;
    },

    async alert_global_pause(worker, reason) {
      await sql`select public.alert_global_pause(${worker}::uuid, ${reason}::text)`;
    },

    async alert_tick_end(worker, summary) {
      await sql`select public.alert_tick_end(${worker}::uuid, ${sql.json(summary)}::jsonb)`;
    },
  };
}
