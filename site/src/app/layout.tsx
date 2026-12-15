import type { Metadata } from "next";
import { cookies } from "next/headers";
import "@fontsource-variable/inter";
import "@fontsource-variable/jetbrains-mono";
import { createClient } from "@/lib/supabase/server";
import { PAGE_TITLE, TAGLINE } from "@/lib/brand";
import { AnalyticsBeacon } from "@/components/analytics-beacon";
import { Header } from "@/components/shell/header";
import { Footer } from "@/components/shell/footer";
import "./globals.css";
import "@/styles/watch.css";
import "@/styles/ops.css";

export const metadata: Metadata = { title: PAGE_TITLE, description: `New CS and engineering internships, ${TAGLINE}.` };

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const theme = (await cookies()).get("theme")?.value === "light" ? "light" : "dark";
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  const viewer = user ? { id: user.id, name: String(user.user_metadata?.full_name ?? user.user_metadata?.name ?? user.email ?? "Account"), email: user.email ?? "" } : null;
  return <html lang="en" data-theme={theme}>
    <body>
      <AnalyticsBeacon />
      <Header user={viewer} theme={theme} />
      <main>{children}</main>
      <Footer />
    </body>
  </html>;
}
