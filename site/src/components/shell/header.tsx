import { SignInLink } from "./sign-in-link";
import Link from "@/components/app-link";
import { BRAND } from "@/lib/brand";
import { BrandMark, BrandWord } from "./brand-mark";
import { NavLinks } from "./nav-links";
import { ThemeToggle, type Theme } from "./theme-toggle";
import { UserMenu } from "./user-menu";
import { SearchButton } from "./search-button";
import { MobileTabs } from "./mobile-tabs";
import { WatchIndicator } from "./watch-indicator";

export function Header({ user, theme }: { user: { id: string; name: string; email: string } | null; theme: Theme }) {
  return <>
    <header className="site-header">
      <div className="container">
        <Link href="/" className="brand" aria-label={`${BRAND} home`}><BrandMark /><BrandWord /></Link>
        <NavLinks signedIn={Boolean(user)} />
        <div className="header-spacer" />
        <div className="header-actions">
          <WatchIndicator account={user?.id ?? null} />
          <SearchButton />
          <ThemeToggle initial={theme} />
          {user ? <UserMenu userId={user.id} name={user.name} email={user.email} /> : <SignInLink className="btn btn-primary desktop-only">Sign in</SignInLink>}
        </div>
      </div>
    </header>
    <MobileTabs signedIn={Boolean(user)} />
  </>;
}
