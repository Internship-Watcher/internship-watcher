import { getProviders } from "@/lib/supabase/providers";
import Link from "next/link";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import { OAuthButtons } from "@/components/oauth-buttons";
import { Horizon } from "@/components/shell/horizon";
import { queryText, safeNextPath } from "@/lib/utils";
import "@/styles/settings.css";

export default async function Login({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; error?: string | string[] }>;
}) {
  const params = await searchParams;
  const next = safeNextPath(queryText(params.next), "http://localhost") ?? "/";
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (user) redirect(next);

  return (
    <div className="container page">
      <div className="st-login-wrap">
        <section className="panel st-login-card" aria-labelledby="st-login-heading">
          <Horizon />
          <div>
            <h1 id="st-login-heading" className="st-login-title">
              Sign in to INTRN
            </h1>
            <p className="st-login-sub" style={{ marginTop: 6 }}>
              Save internships, track applications and follow your favorite companies.
            </p>
          </div>

          {params.error && (
            <p className="notice error" role="alert" style={{ margin: 0 }}>
              {queryText(params.error) === "cancelled"
                ? "Sign-in was cancelled. You can try again when you’re ready."
                : "Sign-in didn’t finish. Please try again."}
            </p>
          )}

          <OAuthButtons next={next} providers={await getProviders()} />
          <p className="legal-note">
            By signing in you agree to the <Link prefetch={false} href="/terms">Terms</Link> and <Link prefetch={false} href="/privacy">Privacy Policy</Link>.
          </p>
        </section>
      </div>
    </div>
  );
}
