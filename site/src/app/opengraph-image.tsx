import { ImageResponse } from "next/og";
import { BRAND, TAGLINE } from "@/lib/brand";

export const alt = `${BRAND}: ${TAGLINE}`;
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";

// Uses next/og's bundled font, so keep the text to plain Latin characters.
export default function Image() {
  return new ImageResponse(
    <div style={{ width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "center", padding: 96, background: "#111214", color: "#F7F6F3" }}>
      <div style={{ display: "flex", width: 120, height: 12, background: "#FF783D", marginBottom: 48 }} />
      <div style={{ display: "flex", fontSize: 160, letterSpacing: -6 }}>{BRAND}</div>
      <div style={{ display: "flex", fontSize: 48, color: "#B3B5C0", marginTop: 16 }}>{TAGLINE}</div>
    </div>,
    size,
  );
}
