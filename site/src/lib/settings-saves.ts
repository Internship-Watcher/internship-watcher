import type { Database } from "./database.types";
import type { DB } from "./feed";

type Tables = Database["public"]["Tables"];
export type Preferences = Omit<Tables["user_preferences"]["Row"], "user_id" | "updated_at">;
type Patches = {
  profiles: Pick<Tables["profiles"]["Row"], "display_name">;
  user_preferences: Partial<Preferences>;
};
type Table = keyof Patches;
type Patch = Patches[Table];
type SaveState = "saving" | "saved" | "error";
type Pending = {
  patch?: Patch;
  timer?: ReturnType<typeof setTimeout>;
  ready?: boolean;
  failed?: boolean;
};
const tables: Table[] = ["profiles", "user_preferences"];

export function createSettingsSaves(client: () => DB, userId: string, showState: (table: Table, state: SaveState) => void) {
  const pending: Record<Table, Pending> = { profiles: {}, user_preferences: {} };
  let running: Promise<void> | undefined;
  let paused = false;

  function merge(earlier: Patch, later: Patch | undefined): Patch {
    return { ...earlier, ...later };
  }

  const nextTable = () => paused ? undefined : tables.find(table => pending[table].ready);
  async function drain() {
    for (let table = nextTable(); table; table = nextTable()) {
      const entry = pending[table];
      const patch = entry.patch!;
      entry.ready = false;
      entry.failed = false;
      entry.patch = undefined;
      showState(table, "saving");
      try {
        const db = client();
        const write = "display_name" in patch
          ? db.from("profiles").update(patch).eq("user_id", userId).select("user_id")
          : db.from("user_preferences").update(patch).eq("user_id", userId).select("user_id");
        const { data, error } = await write;
        if (error || !data?.length) throw error ?? new Error("No Settings row was updated");
        if (!entry.patch) showState(table, "saved");
      } catch (error) {
        // Newer values win, including edits made while this request was in flight.
        entry.patch = merge(patch, entry.patch);
        entry.failed = true;
        if (!entry.timer && !entry.ready) showState(table, "error");
        console.error("Failed to save Settings", error);
      }
    }
  }

  function run(): Promise<void> {
    return running ??= drain().finally(() => {
      running = undefined;
      if (nextTable()) return run();
    });
  }

  function ready(table: Table) {
    const entry = pending[table];
    clearTimeout(entry.timer);
    entry.timer = undefined;
    entry.ready = Boolean(entry.patch);
  }

  function flush() {
    tables.forEach(ready);
    return run();
  }

  return {
    edit<T extends Table>(table: T, patch: Patches[T], immediate: boolean) {
      const entry = pending[table];
      entry.patch = entry.patch ? merge(entry.patch, patch) : patch;
      showState(table, "saving");
      clearTimeout(entry.timer);
      entry.timer = undefined;
      entry.ready = false;
      if (paused) return;

      function request() {
        ready(table);
        for (const other of tables) {
          if (pending[other].failed && !pending[other].timer) ready(other);
        }
        void run();
      }
      if (immediate) request();
      else entry.timer = setTimeout(request, 800);
    },
    flush,
    pause() {
      paused = true;
      for (const table of tables) {
        clearTimeout(pending[table].timer);
        pending[table].timer = undefined;
      }
      return () => {
        paused = false;
        void flush();
      };
    },
  };
}
