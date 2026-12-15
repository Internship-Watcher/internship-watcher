# Vercel deploy checklist (prepared Dec 14; do when ready)

`main` is production. Vercel builds from `main`; previews come from other branches.

## Before you start (5 min)

- [ ] **Pipeline healthy.** Latest `pipeline.yml` run is green (it failed from 01:00 UTC Dec 15 until `DATABASE_URL` got the rotated password).
- [ ] **Postings snapshot published at least once.** GitHub → Actions → **Refresh website postings** → *Run workflow* on `main`. Wait for the final verification step to pass. (Scheduled runs: 03:23 and 15:23 UTC.) Without it, the pay/sponsorship filters stay off; the main feed still works.
- [ ] Optional local check from `site/`: `npm run verify:postings` (exit 0 = fresh, 2 = under 12h left, 1 = failed).

## 1. Create the Vercel project (10 min)

1. vercel.com → **Add New → Project** → import `Internship-Watcher/internship-watcher` (grant the Vercel GitHub app access to the org repo).
2. Settings:
   - **Root Directory:** `site`
   - **Framework Preset:** Next.js
   - **Node.js Version:** 22.x (the site needs **22.18+**; `site/.nvmrc` = 22.18)
   - Install `npm install` (default), Build `npm run build`, Output default
   - **Production Branch:** `main` (Settings → Git). Previews build for other branches (`dev`, `sai-dev`, PRs).
3. **Environment variables** (Production + Preview):
   - `NEXT_PUBLIC_SUPABASE_URL` = value from `site/.env.example`
   - `NEXT_PUBLIC_SUPABASE_ANON_KEY` = value from `site/.env.example` (public publishable key, safe in the browser)
   - `POSTING_INDEX_SOURCE` = `supabase` **(Production only, and only after the postings snapshot step above passed)**
   - Never add `DATABASE_URL` or any service-role key to Vercel.
4. Deploy. Note the domain (`<project>.vercel.app`).

## 2. Supabase Auth (5 min)

Supabase → Authentication → **URL Configuration**:
- **Site URL:** `https://<vercel-domain>` (or the custom domain)
- **Redirect URLs:** keep `http://localhost:3000/**`; add `https://<vercel-domain>/**` (and `https://<custom-domain>/**` if any). Preview URLs too if you want sign-in on previews: `https://*-<team>.vercel.app/**`.
- Providers (Discord, Google) already point at the Supabase callback; nothing changes there. **Allow manual linking** stays on.

## 3. Smoke test on the live URL (10 min)

- [ ] Feed loads; "Load more" works; a search returns results.
- [ ] `/?pay=1` works and the coverage indicator shows (only if `POSTING_INDEX_SOURCE=supabase`).
- [ ] Sign in with Discord and with Google; settings page loads; Discord shows as linked.
- [ ] Save a job, mark applied, check the tracker; export CSV.
- [ ] Watch search: turn it on, confirm "Watching search".
- [ ] Mobile: one search on a phone.

## 4. After it's live

- Custom domain (optional): Vercel → Domains; then add it to Supabase Site URL/redirects.
- Analytics: Vercel → Analytics → enable (one click, no code) — or Umami later.
- Update `HANDOFF.md`/`README.md` with the production URL (small PR via `sai-dev` → `dev` → `main`).
- Add the site to the status page's components once that ships.

## Who

Sai manages Vercel (agreed with Avy in the Dec 14 email). Avy needs access only if he wants it.
