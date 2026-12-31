import { createHash } from "node:crypto";

export function companyAssetRevision(files) {
  const hash = createHash("sha256");
  for (const [name, bytes] of files) {
    hash.update(JSON.stringify([name, bytes.length]));
    hash.update(bytes);
  }
  return hash.digest("hex").slice(0, 16);
}
