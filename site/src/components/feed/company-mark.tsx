"use client";

import { companyKey } from "@/lib/listing-text";
import Image from "next/image";
import { useState } from "react";
import domains from "@/lib/company-domains.json";
import { initials } from "@/lib/classify";

const byName = new Map(Object.entries(domains).map(([name, domain]) => [companyKey(name), domain]));

export function CompanyMark({ company }: { company: string }) {
  const [failed, setFailed] = useState<string>();
  const domain = byName.get(companyKey(company));
  if (domain && domain !== failed) {
    return <span className="logo-tile company-mark company-icon" aria-hidden="true">
      <Image src={`/company-icons/${process.env.NEXT_PUBLIC_COMPANY_ICON_REV}/${domain}.png`} alt="" width={36} height={36} unoptimized
        onError={() => setFailed(domain)} />
    </span>;
  }
  const hue = Array.from(company.toLowerCase()).reduce((n, char) => (n * 31 + char.charCodeAt(0)) % 360, 0);
  return <span className="logo-tile company-mark" aria-hidden="true"
    style={{ backgroundColor: `hsl(${hue} 70% 88%)`, color: `hsl(${hue} 65% 22%)` }}>
    {initials(company)}
  </span>;
}
