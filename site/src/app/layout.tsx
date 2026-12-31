import type { Metadata } from "next";
import { cookies } from "next/headers";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { createClient } from "@/lib/supabase/server";
import { BRAND, PAGE_TITLE, TAGLINE } from "@/lib/brand";
import { siteUrl } from "@/lib/site-url";
import { AnalyticsBeacon } from "@/components/analytics-beacon";
import { Footer } from "@/components/shell/footer";
import { Header } from "@/components/shell/header";
import { PushSync } from "@/components/shell/push-sync";
import "./globals.css";
import "@/styles/watch.css";
import "@/styles/ops.css";
import "@/styles/legal.css";

// Each page's title and description carry over to its Open Graph and Twitter tags.
export const metadata: Metadata = {
  metadataBase: siteUrl(),
  title: PAGE_TITLE,
  description: `New CS and engineering internships, ${TAGLINE}.`,
  openGraph: { type: "website", siteName: BRAND },
  twitter: { card: "summary_large_image" },
};

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const theme = (await cookies()).get("theme")?.value === "light" ? "light" : "dark";
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const viewer = user ? { id: user.id, name: String(user.user_metadata?.full_name ?? user.user_metadata?.name ?? user.email ?? "Account"), email: user.email ?? "" } : null;
  return <html lang="en" data-theme={theme}>
    <body>
      <AnalyticsBeacon />
      {viewer && <PushSync userId={viewer.id} />}
      <Header user={viewer} theme={theme} />
      <main>{children}</main>
      <Footer />
    </body>
  </html>;
}
