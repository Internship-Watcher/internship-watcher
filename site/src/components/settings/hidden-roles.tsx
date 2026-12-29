"use client";

import { useEffect, useRef, useState } from "react";
import { InlineConfirm } from "@/components/shared/inline-confirm";
import { clearDismissals, setDismissed } from "@/lib/dismissals";
import { sortHiddenRoles, type HiddenRole } from "@/lib/hidden-roles-order";
import { createClient } from "@/lib/supabase/client";

const SHORT_LIST = 20;

/** `initialRoles` is null when the server couldn't look them up. */
export function HiddenRoles({ userId, initialRoles }: { userId: string; initialRoles: HiddenRole[] | null }) {
  const [roles, setRoles] = useState(initialRoles ?? []);
  const [busy, setBusy] = useState<string[]>([]);
  const [clearing, setClearing] = useState(false);
  const [showAll, setShowAll] = useState(false);
  const [error, setError] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const headingRef = useRef<HTMLHeadingElement>(null);
  const listRef = useRef<HTMLUListElement>(null);
  // The row that had the pressed button is gone, so focus moves to the row now in its place.
  const focusRow = useRef<number | null>(null);

  useEffect(() => {
    if (focusRow.current === null) return;
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)");
    const next = buttons?.[Math.min(focusRow.current, buttons.length - 1)];
    (next ?? headingRef.current)?.focus();
    focusRow.current = null;
  }, [roles]);

  async function unhide(role: HiddenRole, index: number) {
    const name = role.company === null ? "Role no longer listed" : `${role.title} at ${role.company}`;
    setError("");
    setAnnouncement("");
    setBusy((current) => [...current, role.id]);
    focusRow.current = index;
    setRoles((current) => current.filter((item) => item.id !== role.id));
    try {
      await setDismissed(createClient(), userId, role.id, false);
      setAnnouncement(`Unhidden: ${name}`);
    } catch (err) {
      console.error("Failed to unhide a role", err);
      setRoles((current) => sortHiddenRoles([...current, role]));
      setError(`Couldn’t unhide ${name}. It’s still hidden. Please try again.`);
    } finally {
      setBusy((current) => current.filter((id) => id !== role.id));
    }
  }

  async function unhideAll() {
    const previous = roles;
    setError("");
    setAnnouncement("");
    setClearing(true);
    focusRow.current = 0;
    setRoles([]);
    try {
      await clearDismissals(createClient(), userId);
      setAnnouncement("All roles unhidden");
    } catch (err) {
      console.error("Failed to unhide all roles", err);
      setRoles(previous);
      setError("Couldn’t unhide your roles. They’re still hidden. Please try again.");
    } finally {
      setClearing(false);
    }
  }

  const shown = showAll ? roles : roles.slice(0, SHORT_LIST);

  return (
    <section className="panel st-section" aria-labelledby="st-hidden-heading">
      <div className="st-section-head">
        <div>
          <h2 id="st-hidden-heading" className="st-section-title" ref={headingRef} tabIndex={-1}>
            Hidden roles
          </h2>
          <p className="st-section-sub">Hidden from For you only. They still show in Latest.</p>
        </div>
        {roles.length > 0 && <span className="st-count">{roles.length}</span>}
      </div>

      {initialRoles === null ? (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          Couldn’t load your hidden roles. Refresh the page to try again.
        </p>
      ) : roles.length === 0 ? (
        !clearing && (
          <p className="muted st-note">Roles you mark Not interested in For you show up here.</p>
        )
      ) : (
        <>
          <ul className="st-hidden-list" ref={listRef}>
            {shown.map((role, index) => (
              <li className="st-company-row" key={role.id}>
                <span className="st-hidden-name">
                  {role.company === null ? (
                    <span className="muted">Role no longer listed</span>
                  ) : (
                    <>
                      <span>{role.company}</span>
                      <span className="muted">{role.title}</span>
                    </>
                  )}
                </span>
                <button
                  type="button"
                  className="btn"
                  disabled={clearing || busy.includes(role.id)}
                  aria-label={role.company === null ? "Unhide role no longer listed" : `Unhide ${role.title} at ${role.company}`}
                  onClick={() => void unhide(role, index)}
                >
                  Unhide
                </button>
              </li>
            ))}
          </ul>
          <div className="st-companies-foot">
            <InlineConfirm
              label="Unhide all"
              question={`Unhide all ${roles.length} roles?`}
              confirmLabel="Yes, unhide all"
              disabled={clearing || busy.length > 0}
              onConfirm={() => void unhideAll()}
            />
            {!showAll && roles.length > SHORT_LIST && (
              <button type="button" className="btn" onClick={() => setShowAll(true)}>
                Show all {roles.length}
              </button>
            )}
          </div>
        </>
      )}

      {error && (
        <p className="error-text" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <span className="sr-only" role="status">
        {announcement}
      </span>
    </section>
  );
}
