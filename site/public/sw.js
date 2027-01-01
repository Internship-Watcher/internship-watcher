// Phone alerts only: show what arrives and open it. No fetch handler and no pages are cached.

// Someone signed out here and the alerts couldn't be removed. Set in src/lib/push.ts.
const signedOut = () => caches.match("/push-signed-out").then(Boolean, () => false);

async function removeLeftover() {
  // Browsers require every push to show something, so say nothing about the job.
  await self.registration.showNotification("INTRN alerts", {
    body: "Alerts are off on this device. You can turn them on in Settings.",
    icon: "/icons/icon-192.png",
    data: { url: "/settings#alerts" },
  });
  const subscription = await self.registration.pushManager.getSubscription();
  if (subscription) await subscription.unsubscribe();
}

self.addEventListener("push", event => {
  let data = {};
  try { data = event.data.json() || {}; } catch { /* Still show something: browsers require it. */ }
  event.waitUntil(signedOut().then(out => out ? removeLeftover() : self.registration.showNotification(data.title || "New internship roles", {
    body: data.body || "",
    tag: data.tag || undefined,
    icon: "/icons/icon-192.png",
    data: { url: data.url || "/" },
  })));
});

// Only paths on this site; anything else goes to the front page.
function siteUrl(path) {
  const home = new URL("/", self.location.origin).href;
  if (typeof path !== "string" || !path.startsWith("/")) return home;
  const url = new URL(path, self.location.origin);
  return url.origin === self.location.origin ? url.href : home;
}

self.addEventListener("notificationclick", event => {
  event.notification.close();
  const url = siteUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(windows => {
    const open = windows.find(client => client.url === url);
    return open ? open.focus() : self.clients.openWindow(url);
  }));
});

self.addEventListener("pushsubscriptionchange", event => {
  const old = event.oldSubscription;
  event.waitUntil((async () => {
    if (await signedOut()) return;
    const next = event.newSubscription || (old && await self.registration.pushManager.subscribe(old.options));
    // Without the old address the site can't tell which phone this is; an open page catches up instead.
    if (!next || !old) return;
    const { endpoint, keys } = next.toJSON();
    await fetch("/api/alerts/device", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oldEndpoint: old.endpoint, endpoint, p256dh: keys.p256dh, auth: keys.auth }),
    });
  })());
});
