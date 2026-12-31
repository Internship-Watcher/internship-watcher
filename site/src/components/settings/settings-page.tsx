"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { User } from "@supabase/supabase-js";
import { CATEGORIES } from "@/lib/classify";
import { addCompany, removeCompany, uniqueCompanies } from "@/lib/companies";
import { companyKey } from "@/lib/listing-text";
import type { HiddenRole } from "@/lib/hidden-roles-order";
import { DeleteAccount } from "@/components/settings/delete-account";
import { DiscordRow } from "@/components/settings/discord-row";
import { HiddenRoles } from "@/components/settings/hidden-roles";
import { createClient } from "@/lib/supabase/client";
import { ChipInput } from "@/components/settings/chip-input";
import { CompanyList } from "@/components/settings/company-list";

type Preferences = {
  roles: string[];
  locations: string[];
  terms: string[];
  exclude_roles: string[];
  categories: string[];
  keep_unknown_terms: boolean;
  only_top_companies: boolean;
  follow_up_days: number;
};

type Profile = {
  display_name: string | null;
};

type SaveState = "idle" | "saving" | "saved" | "error";

const TERM_SUGGESTIONS = ["Summer 2027", "Fall 2027", "Spring 2027", "Winter 2027", "Summer 2028", "Spring 2028", "Winter 2028"] as const;
const SAVE_ERROR_MSG = "Couldn’t save your changes. Check your connection and try again.";

const emptyPrefs: Preferences = {
  roles: [],
  locations: [],
  terms: [],
  exclude_roles: [],
  categories: [],
  keep_unknown_terms: true,
  only_top_companies: false,
  follow_up_days: 14,
};

const emptyProfile: Profile = {
  display_name: "",
};

function clampFollowUpDays(value: number): number {
  if (!Number.isFinite(value)) return 14;
  return Math.max(0, Math.min(365, Math.round(value)));
}

function StatusText({ state }: { state: SaveState }) {
  if (state === "saving") {
    return (
      <span className="st-save-status" role="status">
        Saving…
      </span>
    );
  }
  if (state === "saved") {
    return (
      <span className="st-save-status" data-state="saved" role="status">
        Saved
      </span>
    );
  }
  if (state === "error") {
    return (
      <span className="st-save-status" data-state="error" role="alert">
        {SAVE_ERROR_MSG}
      </span>
    );
  }
  return <span className="st-save-status" aria-hidden="true" />;
}

type SettingsPageProps = { userId: string; email: string; hiddenRoles: HiddenRole[] | null; knownCompanies: string[] };

export function SettingsPage({ userId, email, hiddenRoles, knownCompanies }: SettingsPageProps) {
  const [profile, setProfile] = useState<Profile>(emptyProfile);
  const [prefs, setPrefs] = useState<Preferences>(emptyPrefs);
  const [followUpText, setFollowUpText] = useState("14");
  const [added, setAdded] = useState<string[]>([]);
  const [authUser, setAuthUser] = useState<User | null>(null);

  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [profileState, setProfileState] = useState<SaveState>("idle");
  const [prefsState, setPrefsState] = useState<SaveState>("idle");
  const [companiesState, setCompaniesState] = useState<SaveState>("idle");
  const [companiesBusy, setCompaniesBusy] = useState(false);
  const [accountError, setAccountError] = useState("");

  const profileRef = useRef<Profile>(emptyProfile);
  const prefsRef = useRef<Preferences>(emptyPrefs);
  const profileTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prefsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const profileSeqRef = useRef(0);
  const prefsSeqRef = useRef(0);

  const router = useRouter();

  useEffect(() => {
    let active = true;
    async function load() {
      const supabase = createClient();
      try {
        const [p, f, o, authRes] = await Promise.all([
          supabase
            .from("profiles")
            .select("display_name")
            .eq("user_id", userId)
            .single(),
          supabase
            .from("user_preferences")
            .select(
              "roles,locations,terms,exclude_roles,categories,keep_unknown_terms,only_top_companies,follow_up_days",
            )
            .eq("user_id", userId)
            .single(),
          supabase
            .from("user_top_company_overrides")
            .select("company")
            .eq("user_id", userId)
            .eq("action", "add")
            .limit(1000),
          supabase.auth.getUser(),
        ]);
        if (!active) return;

        const failures = [p.error, f.error, o.error, authRes.error].filter((item) => item !== null);
        if (failures.length) {
          console.error("Failed to load settings", failures);
          setLoadError("Couldn’t load your settings. Check your connection and try again.");
          return;
        }
        if (!p.data || !f.data) {
          setLoadError("Your profile or preferences are missing. Refresh the page or sign in again.");
          return;
        }
        if (authRes.data.user?.id !== userId) {
          router.refresh();
          setLoadError("Your signed-in account changed. Refresh the page to load your settings.");
          return;
        }

        profileRef.current = p.data;
        prefsRef.current = f.data;
        setProfile(p.data);
        setPrefs(f.data);
        setFollowUpText(String(clampFollowUpDays(f.data.follow_up_days)));
        setAdded((o.data ?? []).map((item) => item.company));
        setAuthUser(authRes.data.user);
      } catch (err) {
        if (!active) return;
        console.error("Failed to load settings", err);
        setLoadError("Couldn’t load your settings. Check your connection and try again.");
      } finally {
        if (active) setLoading(false);
      }
    }

    void load();
    return () => {
      active = false;
      if (profileTimerRef.current) clearTimeout(profileTimerRef.current);
      if (prefsTimerRef.current) clearTimeout(prefsTimerRef.current);
    };
  }, [router, userId]);

  function scheduleProfileSave(nextProfile: Profile) {
    if (loading || loadError) return;
    profileSeqRef.current += 1;
    const seq = profileSeqRef.current;
    setProfileState("saving");
    if (profileTimerRef.current) clearTimeout(profileTimerRef.current);

    profileTimerRef.current = setTimeout(async () => {
      profileTimerRef.current = null;
      try {
        const { data, error } = await createClient()
          .from("profiles")
          .update({
            display_name: nextProfile.display_name?.trim() ? nextProfile.display_name : null,
          })
          .eq("user_id", userId)
          .select("user_id");
        if (seq !== profileSeqRef.current) return;
        if (error || !data?.length) {
          console.error("Failed to save profile", error);
          setProfileState("error");
          return;
        }
        setProfileState("saved");
      } catch (err) {
        if (seq !== profileSeqRef.current) return;
        console.error("Failed to save profile", err);
        setProfileState("error");
      }
    }, 800);
  }

  function schedulePrefsSave(nextPrefs: Preferences) {
    if (loading || loadError) return;
    prefsSeqRef.current += 1;
    const seq = prefsSeqRef.current;
    setPrefsState("saving");
    if (prefsTimerRef.current) clearTimeout(prefsTimerRef.current);

    const payload: Preferences = {
      ...nextPrefs,
      follow_up_days: clampFollowUpDays(nextPrefs.follow_up_days),
    };

    prefsTimerRef.current = setTimeout(async () => {
      prefsTimerRef.current = null;
      try {
        const { data, error } = await createClient()
          .from("user_preferences")
          .update(payload)
          .eq("user_id", userId)
          .select("user_id");
        if (seq !== prefsSeqRef.current) return;
        if (error || !data?.length) {
          console.error("Failed to save preferences", error);
          setPrefsState("error");
          return;
        }
        setPrefsState("saved");
      } catch (err) {
        if (seq !== prefsSeqRef.current) return;
        console.error("Failed to save preferences", err);
        setPrefsState("error");
      }
    }, 800);
  }

  function updateProfile(patch: Partial<Profile>) {
    const next = { ...profileRef.current, ...patch };
    profileRef.current = next;
    setProfile(next);
    scheduleProfileSave(next);
  }

  function updatePrefs(patch: Partial<Preferences>) {
    const next = { ...prefsRef.current, ...patch };
    prefsRef.current = next;
    setPrefs(next);
    schedulePrefsSave(next);
  }

  function toggleCategory(category: string) {
    const current = prefsRef.current.categories;
    const exists = current.includes(category);
    const next = exists ? current.filter((c) => c !== category) : [...current, category];
    updatePrefs({ categories: next });
  }

  function pauseSaves() {
    const profilePending = profileTimerRef.current !== null;
    const prefsPending = prefsTimerRef.current !== null;
    if (profileTimerRef.current) clearTimeout(profileTimerRef.current);
    if (prefsTimerRef.current) clearTimeout(prefsTimerRef.current);
    profileTimerRef.current = null;
    prefsTimerRef.current = null;
    return () => {
      if (profilePending) scheduleProfileSave(profileRef.current);
      if (prefsPending) schedulePrefsSave(prefsRef.current);
    };
  }

  async function signOut() {
    setAccountError("");
    const { error } = await createClient().auth.signOut();
    if (error) {
      console.error("Failed to sign out", error);
      setAccountError("Couldn’t sign out right now. Please try again.");
      return;
    }
    router.push("/");
    router.refresh();
  }

  const companies = useMemo(() => uniqueCompanies(added), [added]);

  async function saveCompanies(save: () => Promise<void>) {
    setCompaniesBusy(true);
    setCompaniesState("saving");
    try {
      await save();
      setCompaniesState("saved");
      return true;
    } catch (err) {
      console.error("Failed to update companies", err);
      setCompaniesState("error");
      return false;
    } finally {
      setCompaniesBusy(false);
    }
  }

  function handleRemoveCompany(name: string) {
    return saveCompanies(async () => {
      await removeCompany(createClient(), userId, name);
      setAdded((current) => current.filter((item) => companyKey(item) !== companyKey(name)));
    });
  }

  async function handleAddCompany(name: string) {
    if (companies.some((item) => companyKey(item) === companyKey(name))) return true;
    return saveCompanies(async () => {
      await addCompany(createClient(), userId, name);
      setAdded((current) => [...current, name]);
    });
  }

  if (loading) {
    return (
      <div className="container page st-page">
        <div className="st-header">
          <h1>Settings</h1>
        </div>
        <div className="panel st-skeleton" role="status" aria-label="Loading settings">
          <div className="sk st-sk-line" style={{ width: "36%" }} />
          <div className="sk st-sk-line" style={{ width: "80%" }} />
          <div className="sk st-sk-line" style={{ width: "62%" }} />
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="container page st-page">
        <div className="st-header">
          <h1>Settings</h1>
        </div>
        <div className="panel st-section">
          <p className="notice error" role="alert" style={{ margin: 0 }}>
            {loadError}
          </p>
          <div>
            <button type="button" className="btn" onClick={() => window.location.reload()}>
              Retry
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="container page st-page">
      <div className="st-header">
        <h1>Settings</h1>
      </div>

      <div className="st-stack">
        {/* 1. Profile and alerts */}
        <section className="panel st-section" aria-labelledby="st-profile-heading">
          <div className="st-section-head">
            <h2 id="st-profile-heading" className="st-section-title">
              Profile and alerts
            </h2>
            <StatusText state={profileState} />
          </div>

          <div className="st-field">
            <label className="st-label" htmlFor="st-display-name">
              Display name
            </label>
            <input
              id="st-display-name"
              type="text"
              className="input"
              value={profile.display_name ?? ""}
              onChange={(e) => updateProfile({ display_name: e.target.value })}
              placeholder="Your name"
            />
          </div>

          <DiscordRow userId={userId} user={authUser} />

          <div className="st-switch-list">
            <div className="st-switch-row" data-disabled="true">
              <div className="st-switch-meta">
                <label className="st-switch-label" htmlFor="st-notify-dm">
                  Discord DMs for new roles at your companies
                </label>
                <span className="st-switch-hint">Coming soon</span>
              </div>
              <button
                id="st-notify-dm"
                type="button"
                role="switch"
                aria-checked={false}
                disabled
                className="st-switch"
              >
                <span className="st-switch-thumb" aria-hidden="true" />
              </button>
            </div>

            <div className="st-switch-row" data-disabled="true">
              <div className="st-switch-meta">
                <label className="st-switch-label" htmlFor="st-notify-browser">
                  Browser notifications
                </label>
                <span className="st-switch-hint">Coming soon</span>
              </div>
              <button
                id="st-notify-browser"
                type="button"
                role="switch"
                aria-checked={false}
                disabled
                className="st-switch"
              >
                <span className="st-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>

          {accountError && (
            <p className="error-text" role="alert" style={{ margin: 0 }}>
              {accountError}
            </p>
          )}

          <div className="st-account-row">
            <span className="st-account-email">{email}</span>
            <button type="button" className="btn" onClick={() => void signOut()}>
              Sign out
            </button>
          </div>
        </section>

        {/* 2. What you're looking for */}
        <section className="panel st-section" aria-labelledby="st-prefs-heading">
          <div className="st-section-head">
            <h2 id="st-prefs-heading" className="st-section-title">
              What you&apos;re looking for
            </h2>
            <StatusText state={prefsState} />
          </div>

          <ChipInput
            id="st-roles"
            label="Roles"
            values={prefs.roles}
            onChange={(roles) => updatePrefs({ roles })}
            placeholder="Software Engineer, Backend…"
          />

          <ChipInput
            id="st-locations"
            label="Locations"
            values={prefs.locations}
            onChange={(locations) => updatePrefs({ locations })}
            placeholder="Remote, Austin, New York…"
          />

          <ChipInput
            id="st-terms"
            label="Terms"
            values={prefs.terms}
            onChange={(terms) => updatePrefs({ terms })}
            placeholder="Summer 2027, Fall 2027…"
            suggestions={TERM_SUGGESTIONS}
          />

          <ChipInput
            id="st-exclude-roles"
            label="Exclude roles"
            values={prefs.exclude_roles}
            onChange={(exclude_roles) => updatePrefs({ exclude_roles })}
            placeholder="Senior, PhD required…"
          />

          <div className="st-field">
            <span className="st-label">Categories</span>
            <div className="st-cat-grid" role="group" aria-label="Categories">
              {CATEGORIES.map((category) => {
                const pressed = prefs.categories.includes(category);
                return (
                  <button
                    key={category}
                    type="button"
                    className="chip st-cat-chip"
                    aria-pressed={pressed}
                    onClick={() => toggleCategory(category)}
                  >
                    {category}
                  </button>
                );
              })}
            </div>
          </div>

          <div className="st-switch-list">
            <div className="st-switch-row">
              <div className="st-switch-meta">
                <label className="st-switch-label" htmlFor="st-keep-unknown-terms">
                  Include roles with no listed term
                </label>
              </div>
              <button
                id="st-keep-unknown-terms"
                type="button"
                role="switch"
                aria-checked={prefs.keep_unknown_terms}
                className="st-switch"
                onClick={() => updatePrefs({ keep_unknown_terms: !prefs.keep_unknown_terms })}
              >
                <span className="st-switch-thumb" aria-hidden="true" />
              </button>
            </div>
            <div className="st-switch-row">
              <div className="st-switch-meta">
                <label className="st-switch-label" htmlFor="st-only-top-companies">
                  Only recommend roles from my companies
                </label>
                {prefs.only_top_companies && companies.length === 0 && (
                  <span className="st-switch-hint">Starts once you add a company below.</span>
                )}
              </div>
              <button
                id="st-only-top-companies"
                type="button"
                role="switch"
                aria-checked={prefs.only_top_companies}
                className="st-switch"
                onClick={() => updatePrefs({ only_top_companies: !prefs.only_top_companies })}
              >
                <span className="st-switch-thumb" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div className="st-inline-field">
            <label className="st-label" htmlFor="st-follow-up-days">
              Follow up after N days
            </label>
            <input
              id="st-follow-up-days"
              type="number"
              min={0}
              max={365}
              className="input st-number-input"
              value={followUpText}
              onChange={(e) => {
                const raw = e.target.value;
                setFollowUpText(raw);
                const parsed = Number(raw);
                if (raw.trim() !== "" && Number.isFinite(parsed)) {
                  updatePrefs({ follow_up_days: clampFollowUpDays(parsed) });
                }
              }}
              onBlur={() => {
                const clamped = clampFollowUpDays(Number(followUpText));
                setFollowUpText(String(clamped));
                if (clamped !== prefs.follow_up_days) {
                  updatePrefs({ follow_up_days: clamped });
                }
              }}
            />
          </div>
        </section>

        {/* 3. Your companies */}
        <section id="companies" className="panel st-section" aria-labelledby="st-companies-heading">
          <div className="st-section-head">
            <div>
              <h2 id="st-companies-heading" className="st-section-title">
                Your companies
              </h2>
              <p className="st-section-sub">The ones you’re targeting. They’re starred in the feed, and For you can be limited to them.</p>
            </div>
            <StatusText state={companiesState} />
          </div>

          <CompanyList
            companies={companies}
            known={knownCompanies}
            busy={companiesBusy}
            onRemove={handleRemoveCompany}
            onAdd={handleAddCompany}
          />
        </section>

        {/* 4. Hidden roles */}
        <HiddenRoles userId={userId} initialRoles={hiddenRoles} />

        {/* 5. Delete account */}
        <DeleteAccount userId={userId} pauseSaves={pauseSaves} />
      </div>
    </div>
  );
}
