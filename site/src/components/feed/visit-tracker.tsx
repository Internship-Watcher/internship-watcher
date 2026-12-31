"use client";

import { useEffect } from "react";
import type { Level } from "@/lib/classify";
import { visitCookieNames } from "@/lib/feed-visit";

const YEAR = 60 * 60 * 24 * 365;
const SESSION = 60 * 30; // the "since your last visit" baseline holds while you keep browsing

function readCookie(name: string) {
  return document.cookie.split("; ").find((part) => part.startsWith(`${name}=`))?.slice(name.length + 1);
}
function writeCookie(name: string, value: string, maxAge: number) {
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAge}; samesite=lax`;
}

/**
 * Remembers when you last looked at the feed (cookies, so the server can draw the divider) and your time zone
 * (so "Yesterday" is your yesterday). The visit is recorded after 10 seconds on the page or when you leave it.
 * TODO: store last_feed_visit_at on profiles for signed-in users once that column exists.
 */
export function VisitTracker({ level, onTimeZone }: { level: Level; onTimeZone: (zone: string) => void }) {
  const [lastVisit, session] = visitCookieNames(level);
  useEffect(() => {
    const baseline = readCookie(session) ?? readCookie(lastVisit) ?? "0";
    writeCookie(session, baseline, SESSION);
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz && readCookie("intrn_tz") !== encodeURIComponent(tz)) {
      writeCookie("intrn_tz", tz, YEAR);
    }
    // A full route refresh here can overwrite a filter change made during hydration.
    if (tz) onTimeZone(tz);
    const mark = () => { writeCookie(lastVisit, String(Date.now()), YEAR); writeCookie(session, baseline, SESSION); };
    const timer = window.setTimeout(mark, 10_000);
    const onVisibility = () => { if (document.visibilityState === "hidden") mark(); };
    document.addEventListener("visibilitychange", onVisibility);
    return () => { window.clearTimeout(timer); document.removeEventListener("visibilitychange", onVisibility); };
  }, [lastVisit, session, onTimeZone]);
  return null;
}
