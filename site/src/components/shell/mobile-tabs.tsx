"use client";

import { SignInLink } from "./sign-in-link";
import Link from "@/components/app-link";
import { usePathname } from "next/navigation";
import { mainLinks } from "@/lib/main-links";
import { FeedIcon, ResearchIcon, SettingsIcon, SignInIcon, TrackerIcon } from "./icons";

const ICONS = { "/": <FeedIcon />, "/research": <ResearchIcon />, "/tracker": <TrackerIcon />, "/settings": <SettingsIcon /> };

export function MobileTabs({ signedIn }: { signedIn: boolean }) {
  const pathname = usePathname();
  return <nav aria-label="Main" className="mobile-tabs">
    {mainLinks(signedIn).map(({ href, label }) => <Link key={href} href={href} aria-current={pathname === href ? "page" : undefined}>{ICONS[href]}{label}</Link>)}
    {!signedIn && <SignInLink><SignInIcon />Sign in</SignInLink>}
  </nav>;
}
