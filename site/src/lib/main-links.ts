const PUBLIC = [{ href: "/", label: "Feed" }, { href: "/research", label: "Research" }] as const;
const ACCOUNT = [{ href: "/tracker", label: "Tracker" }, { href: "/settings", label: "Settings" }] as const;

/** The pages in the header and the phone tab bar. */
export const mainLinks = (signedIn: boolean) => signedIn ? [...PUBLIC, ...ACCOUNT] : [...PUBLIC];
