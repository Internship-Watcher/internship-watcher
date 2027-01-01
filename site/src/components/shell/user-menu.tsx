"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { signOutViewer } from "@/lib/sign-out";
import { initials } from "@/lib/classify";

export function UserMenu({ userId, name, email }: { userId: string; name: string; email: string }) {
  const router = useRouter();
  const [error, setError] = useState("");
  async function signOut() {
    setError("");
    try {
      await signOutViewer(userId, router.refresh);
    } catch (failure) {
      console.error(failure);
      setError("Couldn’t sign out. Try again.");
    }
  }
  return <details className="user-menu desktop-only">
    <summary aria-label={`Account menu for ${name}`}><span className="avatar" aria-hidden="true">{initials(name)}</span><span className="user-name">{name}</span></summary>
    <div className="menu">
      {email && <div className="menu-meta">{email}</div>}
      <button type="button" className="menu-item" onClick={signOut}>Sign out</button>
      {error && <p className="error-text" role="alert" style={{ margin: "6px 10px" }}>{error}</p>}
    </div>
  </details>;
}
