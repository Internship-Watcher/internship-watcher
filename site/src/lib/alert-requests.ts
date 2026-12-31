// The settings page's alert calls: always for the account it shows, and in a safe order.
import { setChannelArgs, type AlertChannel, type ChannelSettings } from "./alerts.ts";
import type { AlertDb } from "./push.ts";

const TIMEOUT_MS = 10_000;

export type Saved = { data: unknown } | { error: unknown } | null;

type Options = {
  timezone: () => string;
  /** Another tab signed in as someone else. Nothing more is sent after this. */
  onSwitched: () => void;
};

export function alertRequests(userId: string, source: AlertDb, { timezone, onSwitched }: Options) {
  let switched = false;
  const channel = () => ({ chain: Promise.resolve() as Promise<unknown>, latest: 0, offs: 0, waiting: 0 });
  const channels = { discord: channel(), phone: channel() };

  /** A request that hangs must not hold up the next one, such as turning alerts off. */
  async function call(name: string, args?: Record<string, unknown>) {
    if (switched) throw new Error("alert_account_changed");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { data, error } = await Promise.race([
        Promise.resolve(source.rpc(name, args)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS); }),
      ]);
      if (!error) return data;
      if (error.message.includes("alert_account_changed") && !switched) {
        switched = true;
        onSwitched();
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  const send = (settings: ChannelSettings, enabled: boolean | null) =>
    call("set_alert_channel", setChannelArgs(userId, settings, enabled, timezone()));
  const settled = (request: Promise<unknown>): Promise<Saved> => request.then(data => ({ data }), error => ({ error }));

  return {
    /** For the push helpers, which pass the account themselves. */
    db: { rpc: (name, args) => call(name, args).then(data => ({ data, error: null }), error => ({ data: null, error })) } satisfies AlertDb,
    load: () => call("get_alert_settings", { p_user: userId }),
    test: (name: AlertChannel) => call("request_alert_test", { p_user: userId, p_channel: name }),
    removeDevice: (id: string) => call("remove_alert_device", { p_user: userId, p_id: id }),

    /**
     * `enabled` is true for Turn on and null for a schedule edit, which never changes on or off.
     * Resolves null when something newer replaced it.
     */
    save(settings: ChannelSettings, enabled: true | null): Promise<Saved> {
      const state = channels[settings.channel];
      const turn = ++state.latest;
      const offs = state.offs;
      // A newer save replaces a waiting schedule edit, but only Turn off replaces a waiting Turn on.
      const replaced = () => offs !== state.offs || (enabled === null && turn !== state.latest);
      state.waiting++;
      const result = state.chain.then(async () => {
        try {
          if (replaced()) return null;
          const saved = await settled(send(settings, enabled));
          return turn === state.latest ? saved : null;
        } finally {
          state.waiting--;
        }
      });
      state.chain = result;
      return result;
    },

    /** Off goes out at once, whatever else is loading, broken or still saving. */
    async off(settings: ChannelSettings): Promise<Saved> {
      const state = channels[settings.channel];
      const turn = ++state.latest;
      state.offs++;
      // An earlier save could land after this one and switch alerts back on, so say it again afterwards.
      if (state.waiting) state.chain = state.chain.then(() => send(settings, false)).catch(() => {});
      const saved = await settled(send(settings, false));
      return turn === state.latest ? saved : null;
    },
  };
}
