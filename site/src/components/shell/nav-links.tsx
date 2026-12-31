"use client";

import Link from "@/components/app-link";
import { mainLinks } from "@/lib/main-links";
import { usePathname } from "next/navigation";

export function NavLinks({ signedIn }: { signedIn: boolean }) {
  const pathname = usePathname();
  return <nav aria-label="Main" className="main-nav desktop-only">
    {mainLinks(signedIn).map((link) => <Link key={link.href} href={link.href} aria-current={pathname === link.href ? "page" : undefined}>{link.label}</Link>)}
  </nav>;
}
