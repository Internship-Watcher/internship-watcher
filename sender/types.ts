import type { AlertJob, AlertPrefs } from "../site/src/lib/alert-match.ts";

export type Channel = "discord" | "phone";
export type Kind = "confirm" | "test" | "jobs";
export type Job = AlertJob & { identity: string; company: string; firstSeen: string; url: string; group?: number };
export type Device = { id: string; endpoint: string; p256dh: string; auth: string };
export type Claim = {
  userId: string;
  channel: Channel;
  kind: Kind;
  discordUserId: string | null;
  devices: Device[];
  prefs: AlertPrefs;
  through: string;
  candidates: { job: number; top: boolean }[];
};
export type DiscordPayload = {
  content: string;
  allowed_mentions: { parse: [] };
  flags: 4;
  components?: { type: 1; components: { type: 2; style: 2 | 5; label: string; custom_id?: string; url?: string }[] }[];
};
export type PhonePayload = { title: string; body: string; url: string; tag: string };
export type Payload = DiscordPayload | PhonePayload;
export type DeliveryId = string | number;
export type Target = { target: string; payload: Payload };
export type Prepared = { deliveryId: DeliveryId; target: string; nonce: string };
export type Delivery = Prepared & {
  userId: string;
  channel: Channel;
  payload: Payload;
  discordUserId: string | null;
  device: Device | null;
  /** Missing from a database without the retry kind migration. */
  kind?: Kind;
};
export type Outcome = "sent" | "retry" | "unknown" | "failed" | "user_blocked" | "not_in_server" | "channel_gone" | "device_gone";
export type Detail = { code: string; retryAfterSeconds?: number; openFailed?: boolean };
export type Result = {
  outcome: Outcome | "uncertain";
  code: string;
  retryAfterSeconds?: number;
  stop?: boolean;
  pause?: "token_invalid" | "bot_flagged";
};
export type Guard = () => Promise<boolean>;
/** What the owners are told when a whole channel can't send. */
export type Problem = "phone_key_invalid" | "phone_rejected" | "channel_not_set_up";
export type Summary = Partial<Record<Outcome, number>> & {
  dryRun?: boolean;
  disabled?: boolean;
  claims?: number;
  matched?: number;
  blocked?: number;
  claimErrors?: number;
  phoneSent?: number;
  error?: "tick_failed" | Problem;
};

export interface Database {
  alert_tick_begin(worker: string): Promise<{ sendsEnabled: boolean; maxSends: number; allowlist: string[] | null }>;
  alert_claim(worker: string, limit: number): Promise<{ jobs: Job[]; claims: Claim[]; due: number }>;
  alert_create_batch(worker: string, user: string, channel: Channel, kind: Kind, identities: string[], through: string,
    deliveries: Target[]): Promise<Prepared[]>;
  alert_begin_send(worker: string, delivery: DeliveryId, checkOnly?: boolean, endpoint?: string): Promise<boolean>;
  alert_finish(worker: string, delivery: DeliveryId, outcome: Outcome, detail: Detail): Promise<void>;
  alert_retries(worker: string, limit: number): Promise<Delivery[]>;
  alert_global_pause(worker: string, reason: string): Promise<void>;
  alert_tick_end(worker: string, summary: Summary): Promise<void>;
}
