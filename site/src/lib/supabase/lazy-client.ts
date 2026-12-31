/** The browser client, downloaded on first use. Pages open to everyone use this, so visitors don't wait for code they may never need. */
export async function loadClient() {
  const { createClient } = await import("./client");
  return createClient();
}
