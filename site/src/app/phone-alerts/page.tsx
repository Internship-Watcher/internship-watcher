import type { Metadata } from "next";
import { headers } from "next/headers";
import Link from "@/components/app-link";
import { BRAND } from "@/lib/brand";
import { phonePlatform } from "@/lib/push";

export const metadata: Metadata = { title: `Phone alerts · ${BRAND}`, description: `Get new internships from ${BRAND} on your iPhone or Android phone.` };

const iphone = <section key="ios" aria-labelledby="pa-ios">
  <h2 id="pa-ios">iPhone and iPad</h2>
  <p>You need iOS or iPadOS 16.4 or later. Alerts only work after you add the site to your Home Screen.</p>
  <ol>
    <li>Open this site in <strong>Safari</strong>.</li>
    <li>Tap the <strong>Share</strong> button.</li>
    <li>Tap <strong>Add to Home Screen</strong>, then <strong>Add</strong>.</li>
    <li>Open {BRAND} from your Home Screen and sign in there.</li>
    <li>Go to <Link href="/settings#alerts">Settings, Alerts</Link> and turn on <strong>Phone</strong>.</li>
    <li>Tap <strong>Allow</strong> when your phone asks.</li>
  </ol>
</section>;

const android = <section key="android" aria-labelledby="pa-android">
  <h2 id="pa-android">Android</h2>
  <p>Nothing to install.</p>
  <ol>
    <li>Open this site in <strong>Chrome</strong> and sign in.</li>
    <li>Go to <Link href="/settings#alerts">Settings, Alerts</Link> and turn on <strong>Phone</strong>.</li>
    <li>Tap <strong>Allow</strong> when Chrome asks.</li>
  </ol>
</section>;

export default async function PhoneAlerts() {
  const platform = phonePlatform((await headers()).get("user-agent") ?? "");
  return <div className="container page doc-page">
    <article className="panel doc">
      <h1>Phone alerts</h1>
      <p>Get new roles that match your settings on your phone. They stay off until you turn them on.</p>
      {platform === "android" ? [android, iphone] : [iphone, android]}

      <h2>Didn’t work?</h2>
      <ul>
        <li><strong>No “Allow” question:</strong> on an iPhone, open {BRAND} from the Home Screen icon, not from Safari.</li>
        <li><strong>You tapped “Don’t allow”:</strong> on an iPhone, open Settings, Notifications, {BRAND}. In Chrome on Android, tap the icon beside the address, then Permissions, Notifications.</li>
        <li><strong>Allowed but nothing arrives:</strong> check that Focus or Do Not Disturb is off, then use <strong>Send a test</strong> in Settings. A test can take a few minutes.</li>
        <li><strong>Quiet at night:</strong> alerts wait during your quiet hours.</li>
        <li><strong>It stopped:</strong> signing out removes that phone. Turn Phone on again after you sign in.</li>
      </ul>

      <h2>Turn it off</h2>
      <p>In <Link href="/settings#alerts">Settings, Alerts</Link>, tap the <strong>Phone</strong> switch once. To stop one phone only, use <strong>Remove</strong> beside it. You can also turn off notifications for {BRAND} in your phone’s settings.</p>
    </article>
  </div>;
}
