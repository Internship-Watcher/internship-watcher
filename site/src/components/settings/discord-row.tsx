"use client";

import { useEffect, useRef, useState } from "react";
import type { User } from "@supabase/supabase-js";
import { InlineConfirm } from "@/components/shared/inline-confirm";
import { extractDiscordStatus, findDiscordUnlink, sameDiscord } from "@/lib/discord-status";
import { createClient } from "@/lib/supabase/client";

const SOLE_SIGN_IN = "Discord is your only way to sign in, so it can’t be disconnected.";

export function DiscordRow({ userId, user, linkResult, beforeConnect, onDisconnected }: {
  userId: string; user: User | null; linkResult?: "cancelled" | "failed";
  beforeConnect: () => Promise<void>; onDisconnected?: () => void;
}) {
  const [identities, setIdentities] = useState(user?.identities ?? []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(linkResult === "cancelled" ? "Connecting Discord was cancelled."
    : linkResult === "failed" ? "Couldn’t connect Discord. Please try again." : "");
  const [disconnected, setDisconnected] = useState(false);
  const connectRef = useRef<HTMLButtonElement>(null);
  const status = extractDiscordStatus({ identities });
  const { soleSignIn } = findDiscordUnlink(identities);

  useEffect(() => {
    if (disconnected) connectRef.current?.focus();
  }, [disconnected]);

  async function connect() {
    setError("");
    await beforeConnect();
    const { auth } = createClient();
    // Another tab may have signed in to a different account.
    const { data: { user: current }, error: userError } = await auth.getUser();
    if (userError || current?.id !== userId) {
      setError("Your signed-in account changed. Refresh and try again.");
      return;
    }
    const { error: linkError } = await auth.linkIdentity({
      provider: "discord",
      options: { redirectTo: `${window.location.origin}/auth/callback?link=discord` },
    });
    if (linkError) {
      console.error("Failed to link Discord", linkError);
      setError("Couldn’t connect Discord right now. Please try again.");
    }
  }

  async function disconnect() {
    setError("");
    setBusy(true);
    try {
      const { auth } = createClient();
      // Sign-in methods may have changed since the page loaded.
      const { data, error: loadError } = await auth.getUserIdentities();
      if (loadError) throw loadError;
      if (data.identities.some((identity) => identity.user_id !== userId)) {
        setError("Your signed-in account changed. Refresh and try again.");
        return;
      }
      const current = findDiscordUnlink(data.identities);
      setIdentities(data.identities);
      if (current.soleSignIn) return;
      if (current.identity && !sameDiscord(identities, data.identities)) {
        setError("A different Discord account is connected now. Check it, then try again.");
        return;
      }
      if (current.identity) {
        const { error: unlinkError } = await auth.unlinkIdentity(current.identity);
        if (unlinkError) throw unlinkError;
      }
      setIdentities(data.identities.filter((identity) => identity.provider !== "discord"));
      setDisconnected(true);
      onDisconnected?.();
    } catch (err) {
      console.error("Failed to unlink Discord", err);
      setError("Couldn’t disconnect Discord right now. Please try again.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="st-field">
      <span className="st-label">Discord</span>
      <div className="st-discord-row">
        {status.connected ? (
          <>
            <div className="st-discord-info">
              <span className="st-dot-ok" aria-hidden="true" />
              <span>{status.label}</span>
            </div>
            <InlineConfirm
              label={busy ? "Disconnecting…" : "Disconnect"}
              question="Disconnect Discord?"
              confirmLabel="Yes, disconnect"
              disabled={busy || soleSignIn}
              describedBy={soleSignIn ? "st-discord-sole" : undefined}
              onConfirm={() => void disconnect()}
            />
          </>
        ) : (
          <>
            <span className="muted" style={{ fontSize: 15 }}>
              Not connected
            </span>
            <button ref={connectRef} type="button" className="btn" onClick={() => void connect()}>
              Connect Discord
            </button>
          </>
        )}
      </div>
      {status.connected && soleSignIn && (
        <p id="st-discord-sole" className="muted st-note">
          {SOLE_SIGN_IN}
        </p>
      )}
      {error && (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <span className="sr-only" role="status">
        {disconnected && !status.connected ? "Discord disconnected" : ""}
      </span>
    </div>
  );
}
