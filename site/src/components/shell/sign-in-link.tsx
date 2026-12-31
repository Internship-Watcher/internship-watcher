"use client";

import Link from "@/components/app-link";
import { usePathname, useSearchParams } from "next/navigation";
import type { ReactNode } from "react";
import { loginHref } from "@/lib/utils";

export function SignInLink({ className, children }: { className?: string; children: ReactNode }) {
  const path = usePathname();
  const query = useSearchParams().toString();
  const href = path === "/" && query ? loginHref("/?" + query) : "/login";
  return <Link className={className} href={href} aria-current={path === "/login" ? "page" : undefined}>{children}</Link>;
}
