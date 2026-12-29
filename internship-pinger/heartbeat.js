// Heartbeat failures must never prevent the Worker from doing its normal work.
const HEARTBEAT_TIMEOUT_MS = 3000;

export async function heartbeat(url, state, reason = "") {
  if (!url) return;
  const controller = new AbortController();
  let timer;
  try {
    await Promise.race([
      fetch(`${url.replace(/\/+$/, "")}${state === "success" ? "" : `/${state}`}`, {
        method: state === "fail" ? "POST" : "GET",
        ...(state === "fail" ? { body: reason } : {}),
        signal: controller.signal, redirect: "manual",
      }).then((response) => {
        if (!response.ok) console.log("heartbeat request failed");
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => { controller.abort(); resolve(); }, HEARTBEAT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // Do not log the URL or exception: either may contain the secret ping URL.
    console.log("heartbeat request failed");
  } finally {
    clearTimeout(timer);
  }
}
