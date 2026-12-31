"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { InlineConfirm } from "@/components/shared/inline-confirm";
import { alertFilterProblem, type AlertPrefs } from "@/lib/alert-match";
import {
  alertErrorMessage, defaultChannel, describeSchedule, describeWhat, hourLabel, parseAlertSettings, pausedNotice, perDayText,
  setChannelArgs, type AlertChannel, type AlertDevice, type AlertFrequency, type AlertScope, type AlertSettings, type ChannelSettings,
} from "@/lib/alerts";
import {
  browserPush, currentEndpointHash, forgetThisDevice, phonePlatform, pushSupported, registerDevice, type AlertDb, type Platform,
} from "@/lib/push";
import { createClient } from "@/lib/supabase/client";

const NAMES = { discord: "Discord", phone: "Phone" } as const;
const HOURS = Array.from({ length: 24 }, (_, hour) => hour);
const TIMEOUT_MS = 10_000;

const alertDb = () => createClient() as unknown as AlertDb;
const browserTimezone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";

/** A request that hangs must not hold up the next one, such as turning alerts off. */
async function rpc(name: string, args?: Record<string, unknown>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { data, error } = await Promise.race([
      Promise.resolve(alertDb().rpc(name, args)),
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS); }),
    ]);
    if (error) throw error;
    return data;
  } finally {
    clearTimeout(timer);
  }
}

/** The database functions aren't there until their migration is applied. */
function notBuiltYet(error: unknown) {
  const code = (error as { code?: string } | null)?.code;
  return code === "PGRST202" || code === "42883";
}

type Device = { platform: Platform; supported: boolean; hash: string | null };
type Note = { error?: string; info?: string };
type Preview = { matches: number; top: number };

type Props = {
  userId: string;
  prefs: AlertPrefs;
  onlyTopCompanies: boolean;
  companies: string[];
  /** True while preferences are still on their way to the database, which the preview reads. */
  prefsSaving: boolean;
  discordReady: boolean;
  publicKey: string;
  /** Changes when Discord is connected or disconnected. */
  reloadKey: number;
};

export function AlertsSection({ userId, prefs, onlyTopCompanies, companies, prefsSaving, discordReady, publicKey, reloadKey }: Props) {
  const [settings, setSettings] = useState<AlertSettings | null>(null);
  const [load, setLoad] = useState<"loading" | "ready" | "failed" | "unbuilt">("loading");
  const [device, setDevice] = useState<Device>({ platform: "other", supported: false, hash: null });
  const [timezone, setTimezone] = useState("UTC");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [notes, setNotes] = useState<Record<AlertChannel, Note>>({ discord: {}, phone: {} });
  const [adding, setAdding] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const chains = useRef<Record<AlertChannel, Promise<unknown>>>({ discord: Promise.resolve(), phone: Promise.resolve() });
  const latest = useRef<Record<AlertChannel, number>>({ discord: 0, phone: 0 });
  const waiting = useRef<Record<AlertChannel, number>>({ discord: 0, phone: 0 });

  const note = (channel: AlertChannel, value: Note) => setNotes(current => ({ ...current, [channel]: value }));

  const refresh = useCallback(async () => {
    try {
      const parsed = parseAlertSettings(await rpc("get_alert_settings"));
      if (!parsed) throw new Error("Unexpected alert settings");
      setSettings(parsed);
      setLoad("ready");
    } catch (error) {
      console.error("Failed to load alert settings", error);
      setLoad(notBuiltYet(error) ? "unbuilt" : "failed");
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh, reloadKey]);

  useEffect(() => {
    setTimezone(browserTimezone());
    const platform = phonePlatform(navigator.userAgent, navigator.maxTouchPoints);
    const supported = pushSupported();
    setDevice({ platform, supported, hash: null });
    if (supported) {
      currentEndpointHash(browserPush()).then(hash => setDevice(current => ({ ...current, hash }))).catch(() => {});
    }
  }, []);

  // A #anchor can't work on its own: this section only exists once Settings has loaded.
  useEffect(() => {
    if (window.location.hash === "#alerts") sectionRef.current?.scrollIntoView();
  }, []);

  const filterKey = JSON.stringify([prefs, onlyTopCompanies, companies]);
  useEffect(() => {
    if (prefsSaving) return;
    const controller = new AbortController();
    fetch("/api/alerts/preview", { cache: "no-store", signal: controller.signal })
      .then(response => (response.ok ? response.json() as Promise<Preview> : null))
      .then(setPreview)
      .catch(() => { if (!controller.signal.aborted) setPreview(null); });
    return () => controller.abort();
  }, [filterKey, prefsSaving]);

  function apply(channel: AlertChannel, data: unknown) {
    const parsed = parseAlertSettings(data);
    if (parsed) {
      setSettings(current => ({ ...parsed, channels: { ...(current ?? parsed).channels, [channel]: parsed.channels[channel] } }));
      setLoad("ready");
    } else void refresh();
  }

  /** Sends one channel's settings, after any earlier save of it. */
  function save(next: ChannelSettings, enabled: boolean, done = "Saved") {
    const { channel } = next;
    const turn = ++latest.current[channel];
    waiting.current[channel]++;
    note(channel, { info: "Saving…" });
    chains.current[channel] = chains.current[channel].then(async () => {
      try {
        if (turn !== latest.current[channel]) return;
        const data = await rpc("set_alert_channel", setChannelArgs(next, enabled, browserTimezone()));
        if (turn !== latest.current[channel]) return;
        apply(channel, data);
        note(channel, { info: done });
      } catch (error) {
        console.error("Failed to save alert settings", error);
        if (turn !== latest.current[channel]) return;
        note(channel, { error: alertErrorMessage(error) });
        void refresh();
      } finally {
        waiting.current[channel]--;
      }
    });
  }

  /** Off goes out at once, whatever else is loading, broken or still saving. */
  async function turnOff(current: ChannelSettings) {
    const { channel } = current;
    const turn = ++latest.current[channel];
    const send = () => rpc("set_alert_channel", setChannelArgs(current, false, browserTimezone()));
    // An earlier save could land after this one and switch alerts back on, so say it again afterwards.
    if (waiting.current[channel]) chains.current[channel] = chains.current[channel].then(send).catch(() => {});
    note(channel, { info: "Turning off…" });
    try {
      const data = await send();
      if (turn !== latest.current[channel]) return;
      apply(channel, data);
      note(channel, { info: `${NAMES[channel]} alerts are off.` });
    } catch (error) {
      console.error("Failed to turn alerts off", error);
      if (turn !== latest.current[channel]) return;
      note(channel, { error: `${NAMES[channel]} alerts may still be on. ${alertErrorMessage(error)}` });
    }
  }

  function change(current: ChannelSettings, patch: Partial<ChannelSettings>) {
    const next = { ...current, ...patch };
    setSettings(value => value && { ...value, channels: { ...value.channels, [next.channel]: next } });
    // Saving a paused channel would restart or cancel it; its choices go with "Turn on again".
    if (next.status !== "paused") save(next, next.status !== "off");
  }

  /** Runs from a tap, so the browser allows the permission prompt. */
  async function addPhone() {
    setAdding(true);
    note("phone", {});
    try {
      const env = browserPush();
      if (await registerDevice(alertDb(), env, userId, publicKey) === "denied") {
        note("phone", { error: "Notifications are blocked for this site. Allow them in your phone’s settings, then try again." });
        return false;
      }
      const hash = await currentEndpointHash(env);
      setDevice(current => ({ ...current, hash }));
      await refresh();
      note("phone", { info: "This phone is saved." });
      return true;
    } catch (error) {
      console.error("Failed to add this phone", error);
      note("phone", { error: alertErrorMessage(error) });
      return false;
    } finally {
      setAdding(false);
    }
  }

  async function removePhone(phone: AlertDevice) {
    note("phone", { info: "Removing…" });
    try {
      if (phone.endpointHash === device.hash) {
        await forgetThisDevice(alertDb(), browserPush());
        setDevice(current => ({ ...current, hash: null }));
      }
      // forgetThisDevice never fails, so this confirms the phone is really gone.
      if (parseAlertSettings(await rpc("get_alert_settings"))?.devices.some(item => item.id === phone.id)) {
        await rpc("remove_alert_device", { p_id: phone.id });
      }
      await refresh();
      note("phone", { info: `${phone.label} removed.` });
    } catch (error) {
      console.error("Failed to remove a phone", error);
      note("phone", { error: alertErrorMessage(error) });
    }
  }

  async function sendTest(channel: AlertChannel) {
    note(channel, { info: "Sending…" });
    try {
      await rpc("request_alert_test", { p_channel: channel });
      note(channel, { info: "Test queued. It can take a few minutes to arrive." });
    } catch (error) {
      console.error("Failed to request a test alert", error);
      note(channel, { error: alertErrorMessage(error) });
    }
  }

  const thisPhoneSaved = Boolean(device.hash && settings?.devices.some(item => item.endpointHash === device.hash));
  const onPhone = device.platform !== "other";

  function noteText(channel: AlertChannel) {
    const { error, info } = notes[channel];
    return <>
      <p className="st-note muted" role="status">{info}</p>
      {error && <p className="error-text st-note" role="alert">{error}</p>}
    </>;
  }

  function card(channel: AlertChannel) {
    const name = NAMES[channel];
    const ready = load !== "unbuilt" && (channel === "discord" ? discordReady : Boolean(publicKey));
    const current = settings?.channels[channel];
    const on = Boolean(current && current.status !== "off");
    const headingId = `st-alert-${channel}`;
    const canAdd = channel === "phone" && ready && onPhone && device.supported && !thisPhoneSaved;

    // What stands in the way of turning this on, if anything.
    let blocker: React.ReactNode = null;
    if (current && !on && ready) {
      if (channel === "discord" && !settings!.discordLinked) blocker = "Connect Discord under Profile first.";
      else if (channel === "phone" && !settings!.devices.length && !(onPhone && device.supported)) {
        blocker = device.platform === "ios"
          ? <>Add this site to your Home Screen first. <Link className="st-link" href="/phone-alerts">See how</Link>.</>
          : onPhone ? "This browser can’t show alerts. On Android, use Chrome."
          : <>Open Settings on your phone to turn this on. <Link className="st-link" href="/phone-alerts">See how</Link>.</>;
      }
    }

    async function turnOn(value: ChannelSettings) {
      if (channel === "phone" && onPhone && device.supported && !thisPhoneSaved && !await addPhone()) return;
      save(value, true, `${name} alerts are on.`);
    }

    const problem = current && ((current.scope === "top" || onlyTopCompanies) && !companies.length
      ? "Nothing will be sent yet. Add a company under Your companies."
      : alertFilterProblem(prefs, current.scope, onlyTopCompanies) === "no_filters"
        ? "Nothing will be sent yet. Add a role, category, location or term under What you’re looking for."
        : null);
    const paused = current?.status === "paused" ? pausedNotice(current.pausedReason, current.pausedUntil) : null;
    // These two pauses can be ended once their cause is fixed.
    const resumable = paused?.canResume
      || (current?.pausedReason === "unlinked" && settings?.discordLinked)
      || (current?.pausedReason === "no_devices" && (Boolean(settings?.devices.length) || canAdd));

    return (
      <div className="st-alert-card" role="group" aria-labelledby={headingId}>
        <div className="st-alert-head">
          <h3 id={headingId} className="st-alert-title">{name}</h3>
          {current && (ready || on) && (
            <button type="button" role="switch" aria-checked={on} aria-label={`${name} alerts`} className="st-switch"
              disabled={!on && (Boolean(blocker) || adding)}
              onClick={() => void (on ? turnOff(current) : turnOn(current))}>
              <span className="st-switch-thumb" aria-hidden="true" />
            </button>
          )}
        </div>

        {!ready && <p className="st-note muted">Coming soon.</p>}
        {load === "loading" && ready && <p className="st-note muted">Loading…</p>}
        {load === "failed" && (
          <div>
            <button type="button" className="btn" onClick={() => void turnOff(defaultChannel(channel))}>Turn off {name} alerts</button>
          </div>
        )}
        {blocker && <p className="st-note muted">{blocker}</p>}

        {paused && (
          <div className="st-alert-paused">
            <p className="st-note"><strong>{paused.why}</strong> {paused.fix}</p>
            {resumable && ready && (
              <div><button type="button" className="btn" onClick={() => void turnOn(current!)}>Turn on again</button></div>
            )}
          </div>
        )}
        {current?.status === "pending" && <p className="st-note">Setting up: a confirmation message is on its way.</p>}

        {current && ready && (
          <>
            <p className="st-note">
              {!problem && `${describeWhat(prefs, current.scope, onlyTopCompanies, companies)} `}{describeSchedule(current)} Each message lists up to 10 roles, then links to the rest.
            </p>
            {problem ? <p className="st-note"><strong>{problem}</strong></p>
              : preview && <p className="st-note muted">{perDayText(current.scope === "top" ? preview.top : preview.matches)}</p>}

            <div className="st-alert-grid">
              <label className="st-field">
                <span className="st-label">How often</span>
                <select className="input" value={current.frequency} onChange={e => change(current, { frequency: e.target.value as AlertFrequency })}>
                  <option value="instant">Right away</option>
                  <option value="hourly">Hourly</option>
                  <option value="daily">Daily</option>
                </select>
              </label>
              {current.frequency === "daily" && hourSelect("Daily at", current.dailyHour, hour => change(current, { dailyHour: hour }))}
              <label className="st-field">
                <span className="st-label">Which jobs</span>
                <select className="input" value={current.scope} onChange={e => change(current, { scope: e.target.value as AlertScope })}>
                  <option value="matches">All my matches</option>
                  <option value="top">My companies only</option>
                </select>
              </label>
              {hourSelect("Quiet from", current.quietStart, hour => change(current, { quietStart: hour }))}
              {hourSelect("Quiet until", current.quietEnd, hour => change(current, { quietEnd: hour }))}
            </div>
            <p className="st-note muted">
              Times are in {timezone}. Pick the same quiet hour twice for none.
              {current.status === "paused" && " Changes here are saved when you turn alerts on again."}
            </p>

            {current.status === "active" && (
              <div><button type="button" className="btn" onClick={() => void sendTest(channel)}>Send a test</button></div>
            )}
          </>
        )}

        {channel === "phone" && (
          <>
            {canAdd && (
              <div><button type="button" className="btn" disabled={adding} onClick={() => void addPhone()}>{adding ? "Adding…" : "Add this phone"}</button></div>
            )}
            {Boolean(settings?.devices.length) && (
              <ul className="st-hidden-list" aria-label="Saved phones">
                {settings!.devices.map(phone => (
                  <li key={phone.id} className="st-company-row">
                    <span className="st-hidden-name">
                      {phone.label}{phone.endpointHash === device.hash ? " (this one)" : ""}
                      <span className="muted">Added {new Date(phone.createdAt).toLocaleDateString()}</span>
                    </span>
                    <InlineConfirm label="Remove" ariaLabel={`Remove ${phone.label}`} question={`Remove ${phone.label}?`}
                      confirmLabel="Yes, remove" onConfirm={() => void removePhone(phone)} />
                  </li>
                ))}
              </ul>
            )}
            <p className="st-note"><Link className="st-link" href="/phone-alerts">How to set up phone alerts</Link></p>
          </>
        )}
        {noteText(channel)}
      </div>
    );
  }

  return (
    <section ref={sectionRef} id="alerts" className="panel st-section" aria-labelledby="st-alerts-heading">
      <div>
        <h2 id="st-alerts-heading" className="st-section-title">Alerts</h2>
        <p className="st-section-sub">Everything is off until you turn it on. Alerts use what you’re looking for, below.</p>
      </div>

      {load === "failed" && (
        <div>
          <p className="error-text st-note" role="alert">Couldn’t load your alert settings. You can still turn alerts off.</p>
          <button type="button" className="btn" onClick={() => void refresh()}>Retry</button>
        </div>
      )}

      <div className="st-alert-card" role="group" aria-labelledby="st-alert-desktop">
        <h3 id="st-alert-desktop" className="st-alert-title">Desktop</h3>
        <p className="st-note">
          Search on Latest, then choose <strong>Watch search</strong> and <strong>Enable desktop alerts</strong>. It works while an INTRN tab stays open.
        </p>
        <p className="st-note"><Link className="st-link" href="/">Go to Latest</Link></p>
      </div>

      {card("discord")}
      {card("phone")}
    </section>
  );
}

function hourSelect(label: string, value: number, onChange: (hour: number) => void) {
  return (
    <label className="st-field">
      <span className="st-label">{label}</span>
      <select className="input" value={value} onChange={e => onChange(Number(e.target.value))}>
        {HOURS.map(hour => <option key={hour} value={hour}>{hourLabel(hour)}</option>)}
      </select>
    </label>
  );
}
