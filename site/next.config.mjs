import { readFileSync, readdirSync } from "node:fs";
import { companyAssetRevision } from "./scripts/company-assets.mjs";

const directory = new URL("./public/companies/", import.meta.url);
const revision = companyAssetRevision(readdirSync(directory).filter(name => name.endsWith(".png")).sort()
  .map(name => [name, readFileSync(new URL(name, directory))]));

/** @type {import("next").NextConfig} */
const config = {
  env: { NEXT_PUBLIC_COMPANY_ICON_REV: revision },
  async headers() {
    return [{
      source: "/company-icons/:revision/:icon.png",
      headers: [{ key: "Cache-Control", value: "public, max-age=31536000, immutable" }],
    }];
  },
  async rewrites() {
    return [{ source: "/company-icons/:revision/:icon.png", destination: "/companies/:icon.png" }];
  },
};
export default config;
