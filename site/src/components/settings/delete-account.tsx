"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import Link from "@/components/app-link";
import { clearAccountBrowserData, deleteFailureMessage } from "@/lib/account-delete-client";
import { browserPush, forgetThisDevice, type AlertDb } from "@/lib/push";
import { leaveForFeed } from "@/lib/sign-out";
import { createClient } from "@/lib/supabase/client";

type DeleteAccountProps = {
  userId: string;
  /** Holds back unsaved changes and returns a way to resume them if nothing gets deleted. */
  pauseSaves: () => () => void;
};

export function DeleteAccount({ userId, pauseSaves }: DeleteAccountProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState("");
  const sectionRef = useRef<HTMLElement>(null);

  // A query, not a #anchor: it survives sign-in, and this section only renders once Settings has loaded.
  useEffect(() => {
    if (new URLSearchParams(window.location.search).get("section") === "delete-account") sectionRef.current?.scrollIntoView();
  }, []);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (typed !== "DELETE" || deleting) return;
    setError("");
    setDeleting(true);
    const resumeSaves = pauseSaves();
    let status: number | null = null;
    try {
      const response = await fetch("/api/account/delete", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirm: "DELETE", userId }),
      });
      status = response.status;
    } catch (err) {
      console.error("Failed to delete the account", err);
    }
    if (status !== 204) {
      resumeSaves();
      setError(deleteFailureMessage(status));
      setDeleting(false);
      return;
    }
    await leaveForFeed(userId, async () => {
      clearAccountBrowserData(userId);
      // The saved phones went with the account; this stops the browser's own subscription.
      await forgetThisDevice(createClient() as unknown as AlertDb, browserPush(), userId);
      try {
        await createClient().auth.signOut({ scope: "local" });
      } catch {
        // The account is gone; the server already cleared the session cookies.
      }
    });
  }

  return (
    <section ref={sectionRef} id="delete-account" className="panel st-section st-danger" aria-labelledby="st-delete-heading">
      <h2 id="st-delete-heading" className="st-section-title">
        Delete account
      </h2>
      <p className="st-note">
        Deleting is permanent. It removes your profile, tracker, notes, history, companies and preferences.
      </p>
      <p className="st-note">
        <Link href="/tracker" className="st-link">
          Export your tracker first
        </Link>
      </p>
      <div>
        <button
          ref={triggerRef}
          type="button"
          className="btn st-danger-btn"
          onClick={() => {
            setTyped("");
            setError("");
            dialogRef.current?.showModal();
          }}
        >
          Delete account
        </button>
      </div>

      <dialog
        ref={dialogRef}
        className="st-dialog"
        aria-labelledby="st-delete-title"
        onCancel={(e) => {
          if (deleting) e.preventDefault();
        }}
        onClose={() => triggerRef.current?.focus()}
      >
        <form className="st-section" onSubmit={(e) => void submit(e)}>
          <h2 id="st-delete-title" className="st-section-title">
            Delete your account?
          </h2>
          <p className="st-note">This can’t be undone.</p>
          <div className="st-field">
            <label className="st-label" htmlFor="st-delete-confirm">
              Type DELETE to confirm
            </label>
            <input
              id="st-delete-confirm"
              type="text"
              className="input"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
            />
          </div>
          {error && (
            <p className="error-text" role="alert" style={{ margin: 0 }}>
              {error}
            </p>
          )}
          <div className="st-dialog-actions">
            <button type="button" className="btn" disabled={deleting} onClick={() => dialogRef.current?.close()}>
              Cancel
            </button>
            <button type="submit" className="btn st-danger-btn" disabled={typed !== "DELETE" || deleting}>
              {deleting ? "Deleting…" : "Delete my account"}
            </button>
          </div>
        </form>
      </dialog>
    </section>
  );
}
