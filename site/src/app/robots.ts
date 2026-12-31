import type { MetadataRoute } from "next";

// Crawlers that load many pages and send no readers. On a similar site they used up Vercel's free plan.
const HEAVY_CRAWLERS = [
  "meta-externalagent", "meta-webindexer", "Amazonbot", "Bytespider", "SemrushBot", "SERankingBacklinksBot",
];

export default function robots(): MetadataRoute.Robots {
  return {
    rules: [
      { userAgent: HEAVY_CRAWLERS, disallow: "/" },
      // Every filter combination is its own address, so a crawler could load thousands of them.
      { userAgent: "*", allow: "/", disallow: ["/*?", "/api/", "/auth/", "/settings", "/tracker"] },
    ],
  };
}
