// A per-user LaunchAgent resolves the active checkout and Node binary at install time.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const action = process.argv[2];
if (process.platform !== "darwin" || !["install", "remove", "status"].includes(action)) {
  throw new Error("macOS only. Choose install, status or remove.");
}
const site = resolve(fileURLToPath(new URL("../", import.meta.url)));
const label = "local.intrn.refresh-postings";
const domain = "gui/" + process.getuid();
const service = domain + "/" + label;
const agents = join(homedir(), "Library", "LaunchAgents");
const path = join(agents, label + ".plist");
const log = join(homedir(), "Library", "Logs", label + ".log");
const ctl = (...args) => execFileSync("/bin/launchctl", args, { encoding: "utf8" });
const loaded = spawnSync("/bin/launchctl", ["print", service], { encoding: "utf8" });

if (action === "status") {
  console.log(loaded.status === 0 ? loaded.stdout.split("\n").filter(line =>
    /^\s*(state|runs|last exit code|working directory) =/.test(line)).join("\n") : "Not loaded");
  console.log("Log", log);
  process.exitCode = loaded.status === 0 ? 0 : 1;
} else {
  const previous = existsSync(path) ? readFileSync(path) : null;
  if (previous) {
    const config = JSON.parse(execFileSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", path]));
    if (config.Label !== label || config.WorkingDirectory !== site) throw new Error("Another checkout owns " + path);
  } else if (loaded.status === 0) {
    throw new Error("An unmanaged job is already loaded under " + label);
  }

  if (action === "remove") {
    if (loaded.status === 0) ctl("bootout", service);
    if (previous) unlinkSync(path);
    console.log("Daily refresh removed");
  } else {
    if (!existsSync(join(site, ".env.local"))) throw new Error("Configure site/.env.local first.");
    const job = {
      Label: label,
      WorkingDirectory: site,
      ProgramArguments: [process.execPath, "--env-file=.env.local", "scripts/refresh-due.mjs"],
      RunAtLoad: true,
      StartCalendarInterval: { Minute: 17 },
      ProcessType: "Background",
      StandardOutPath: log,
      StandardErrorPath: log,
    };
    const plist = execFileSync("/usr/bin/plutil", ["-convert", "xml1", "-o", "-", "-"], { input: JSON.stringify(job) });
    mkdirSync(agents, { recursive: true });
    mkdirSync(join(homedir(), "Library", "Logs"), { recursive: true });
    if (loaded.status === 0) ctl("bootout", service);
    try {
      writeFileSync(path, plist, { mode: 0o600 });
      ctl("bootstrap", domain, path);
    } catch (error) {
      if (previous) writeFileSync(path, previous);
      else if (existsSync(path)) unlinkSync(path);
      if (loaded.status === 0) ctl("bootstrap", domain, path);
      throw error;
    }
    console.log("Installed daily refresh for", site, "\nLog", log);
  }
}
