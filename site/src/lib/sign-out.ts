import { browserPush, forgetThisDevice, type AlertDb } from "./push";
import { loadClient } from "@/lib/supabase/lazy-client";

const SAVE_TIMEOUT_MS = 4000;
const beforeSignOut = new Map<string, () => Promise<void>>();
let signingOut: string | undefined;

export function saveBeforeSignOut(userId: string, save: () => Promise<void>) {
  beforeSignOut.set(userId, save);
  return () => {
    if (beforeSignOut.get(userId) === save) beforeSignOut.delete(userId);
  };
}

export function isLocalSignOut(userId: string) {
  return signingOut === userId;
}

// A private page still hides on SIGNED_OUT, while this tab owns the navigation.
export async function leaveForFeed(userId: string, clearSession: () => Promise<void>) {
  signingOut = userId;
  try {
    await clearSession();
    window.location.replace("/");
  } finally {
    signingOut = undefined;
  }
}

export async function signOutViewer(userId: string, refresh: () => void) {
  const client = await loadClient();
  async function stillViewingAccount() {
    const { data: { session }, error } = await client.auth.getSession();
    if (error) throw error;
    if (session?.user.id === userId) return true;
    refresh();
    return false;
  }

  if (!await stillViewingAccount() || signingOut) return;
  const save = beforeSignOut.get(userId);
  if (save) {
    // A save that hangs can't be allowed to keep someone signed in.
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([save(), new Promise<void>(resolve => { timer = setTimeout(resolve, SAVE_TIMEOUT_MS); })]);
    clearTimeout(timer);
    if (!await stillViewingAccount()) return;
  }
  await forgetThisDevice(client as unknown as AlertDb, browserPush(), userId);
  if (!await stillViewingAccount() || signingOut) return;

  await leaveForFeed(userId, async () => {
    const { error } = await client.auth.signOut({ scope: "local" });
    // Local sign-out can clear the browser even if revoking the refresh token fails.
    if (error && (await client.auth.getSession()).data.session) throw error;
  });
}
