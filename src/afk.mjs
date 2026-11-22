import { chromium } from "playwright";
import { access, chmod, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const authPath = path.join(root, "auth.json");
const AFK_URL = "https://console.altare.gg/billing/rewards/afk";
const POLL_MS = 3 * 60 * 1000;
const HEARTBEAT_MS = 60 * 1000;
const DEFAULT_MAX_RUN_MINUTES = 260;

class AuthError extends Error {
  constructor(url) {
    super(
      `Session expired or invalid: redirected to ${safeUrl(url)}. Run \`npm run login\` locally and update the ALTARE_AUTH_STATE_B64 GitHub secret.`,
    );
    this.name = "AuthError";
  }
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  const modulePath = fileURLToPath(import.meta.url);
  try {
    return realpathSync(entry) === realpathSync(modulePath);
  } catch {
    return path.resolve(entry) === modulePath;
  }
}

function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function safeUrl(raw) {
  try {
    const url = new URL(raw);
    return `${url.origin}${url.pathname}`;
  } catch {
    return "an unrecognized page";
  }
}

function readMaxRunMinutes() {
  const raw = process.env.MAX_RUN_MINUTES ?? String(DEFAULT_MAX_RUN_MINUTES);
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`MAX_RUN_MINUTES must be a positive number of minutes, got ${raw}.`);
  }
  return value;
}

function parseStorageState(jsonText) {
  let parsed;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error(
      "Auth state is not valid JSON. Paste the full ALTARE_AUTH_STATE_B64 value printed by `npm run login`.",
    );
  }
  if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.cookies)) {
    throw new Error("Auth state is not a Playwright storageState file (missing cookies). Re-run `npm run login`.");
  }
  if (parsed.cookies.length === 0) {
    throw new Error("Auth state has no cookies. Log in, wait for \"Earning now\", then run `npm run login` again.");
  }
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

function decodeSecret(raw) {
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  if (value.startsWith("{")) return parseStorageState(value);
  const jsonText = Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8");
  return parseStorageState(jsonText);
}

async function loadDotEnv() {
  let text;
  try {
    text = await readFile(path.join(root, ".env"), "utf8");
  } catch {
    return;
  }
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!process.env[key]) process.env[key] = value;
  }
}

async function loadAuthState() {
  const secret = process.env.ALTARE_AUTH_STATE_B64?.trim();
  if (secret) {
    await writeFile(authPath, decodeSecret(secret), { mode: 0o600 });
    await chmod(authPath, 0o600);
    return authPath;
  }

  try {
    await access(authPath);
  } catch {
    throw new Error("Missing auth state. Set ALTARE_AUTH_STATE_B64 or run `npm run login` to create auth.json.");
  }

  parseStorageState(await readFile(authPath, "utf8"));
  return authPath;
}

function isLoginUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const host = url.hostname.toLowerCase();
  const onAltare = host === "altare.gg" || host.endsWith(".altare.gg");
  if (!onAltare) return true;
  return /login|sign-?in|\/auth(?:\/|$)/i.test(url.pathname);
}

function isCapped(text) {
  // Don't match the 0 inside "30 bolts left to earn today".
  return /\b30\s*\/\s*30\b/.test(text) || /(?<!\d)0 bolts left to earn today/.test(text);
}

function parseEarnedToday(text) {
  const labeled = text.match(/Earned today[^0-9]{0,40}(\d+(?:\.\d+)?)\s*\/\s*(\d+)/i);
  if (labeled) return `${labeled[1]} / ${labeled[2]}`;
  const generic = text.match(/(\d+(?:\.\d+)?)\s*\/\s*30\b/);
  if (generic) return `${generic[1]} / 30`;
  return "unparsed";
}

function classify(snapshot) {
  if (isCapped(snapshot.text)) return "done";
  if (snapshot.text.includes("Earning now")) return "earning";
  if (isLoginUrl(snapshot.url) || snapshot.passwordCount > 0 || !snapshot.url.includes("/billing/rewards/afk")) {
    return "auth";
  }
  return "unknown";
}

async function readPage(page) {
  const url = page.url();
  const [text, passwordCount] = await Promise.all([
    page.locator("body").innerText({ timeout: 10_000 }).catch(() => ""),
    page.locator('input[type="password"]:visible').count().catch(() => 0),
  ]);
  return { url, text, passwordCount };
}

async function settle(page) {
  let snapshot = await readPage(page);
  const deadline = Date.now() + 20_000;
  while (classify(snapshot) === "unknown" && Date.now() < deadline) {
    await sleep(1_000);
    snapshot = await readPage(page);
  }
  return snapshot;
}

async function inspect(page, { reloadIfIdle }) {
  let snapshot = await settle(page);
  if (reloadIfIdle && classify(snapshot) === "unknown") {
    console.log('"Earning now" is not visible. Reloading the AFK page.');
    await page.reload({ waitUntil: "domcontentloaded", timeout: 60_000 });
    snapshot = await settle(page);
  }

  if (snapshot.url.startsWith("chrome-error:") || snapshot.url === "about:blank") {
    throw new Error(`The AFK page did not load (${safeUrl(snapshot.url)}).`);
  }
  const kind = classify(snapshot);
  if (kind === "auth") throw new AuthError(snapshot.url);
  return { kind, progress: parseEarnedToday(snapshot.text), url: snapshot.url };
}

function logSnapshot(started, snapshot) {
  const elapsedMin = ((Date.now() - started) / 60_000).toFixed(1);
  const stamp = new Date().toISOString();
  const state = snapshot.kind === "done" ? "daily cap reached" : snapshot.kind === "earning" ? "earning" : "status unclear";
  console.log(`[${stamp}] elapsed ${elapsedMin} min | Earned today ${snapshot.progress} | ${state}`);
}

async function heartbeat(page) {
  await page.bringToFront();
  const box = page.viewportSize() ?? { width: 1280, height: 800 };
  const x = Math.floor(20 + Math.random() * Math.max(1, box.width - 40));
  const y = Math.floor(20 + Math.random() * Math.max(1, box.height - 40));
  await page.mouse.move(x, y);
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    document.dispatchEvent(new Event("visibilitychange"));
    document.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, clientX: 24, clientY: 24 }));
  });
}

async function sleepWhileRunning(page, ms, shouldStop) {
  const end = Date.now() + ms;
  while (!shouldStop() && Date.now() < end) {
    const slice = Math.min(HEARTBEAT_MS, end - Date.now());
    await sleep(slice);
    if (shouldStop() || Date.now() >= end) break;
    try {
      await heartbeat(page);
    } catch (err) {
      console.error(`Heartbeat failed: ${err instanceof Error ? err.message : err}`);
    }
  }
}

async function gotoAfk(page) {
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await page.goto(AFK_URL, { waitUntil: "domcontentloaded", timeout: 60_000 });
      return;
    } catch (err) {
      lastError = err;
      console.error(`Navigation attempt ${attempt}/3 failed: ${err instanceof Error ? err.message : err}`);
      if (attempt < 3) await sleep(3_000);
    }
  }
  throw lastError;
}

async function main() {
  let browser;
  let finished = false;
  let stop = false;

  const closeBrowser = async () => {
    if (!browser) return;
    const current = browser;
    browser = undefined;
    await current.close().catch(() => {});
  };

  const finish = async (code) => {
    if (finished) return;
    finished = true;
    stop = true;
    await closeBrowser();
    process.exit(code);
  };

  process.on("SIGINT", () => {
    console.log("SIGINT received. Closing the browser.");
    void finish(0);
  });
  process.on("SIGTERM", () => {
    console.log("SIGTERM received. Closing the browser.");
    void finish(0);
  });

  try {
    await loadDotEnv();
    const maxRunMinutes = readMaxRunMinutes();
    const storageState = await loadAuthState();
    console.log(`Altare AFK starting. Max run ${maxRunMinutes} min. Checking every 3 min.`);

    browser = await chromium.launch({
      headless: true,
      args: [
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
        "--disable-dev-shm-usage",
      ],
    });

    const context = await browser.newContext({
      storageState,
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
      timezoneId: "UTC",
    });
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    page.setDefaultNavigationTimeout(60_000);

    await gotoAfk(page);

    const started = Date.now();
    const deadline = started + maxRunMinutes * 60_000;

    const pollOnce = async (reloadIfIdle) => {
      const snapshot = await inspect(page, { reloadIfIdle });
      logSnapshot(started, snapshot);
      if (snapshot.kind === "done") {
        console.log("Daily Bolt cap reached. Exiting.");
        await finish(0);
      }
    };

    while (!stop && Date.now() < deadline) {
      try {
        await pollOnce(true);
      } catch (err) {
        if (stop || err instanceof AuthError) throw err;
        console.error(`Check failed: ${err instanceof Error ? err.message : err}. Opening the AFK page again.`);
        try {
          await gotoAfk(page);
          await pollOnce(false);
        } catch (reopenErr) {
          if (stop || reopenErr instanceof AuthError) throw reopenErr;
          console.error(`Reopen failed: ${reopenErr instanceof Error ? reopenErr.message : reopenErr}`);
        }
      }

      const remaining = deadline - Date.now();
      if (stop || remaining <= 0) break;
      await sleepWhileRunning(page, Math.min(POLL_MS, remaining), () => stop);
    }

    if (!stop) {
      console.log(`Reached MAX_RUN_MINUTES (${maxRunMinutes}). Exiting so a later run can finish today's cap.`);
      await finish(0);
    }
  } catch (err) {
    if (finished) return;
    if (err instanceof AuthError) console.error(err.message);
    else console.error(err instanceof Error ? err.stack ?? err.message : err);
    await finish(1);
  }
}

if (isDirectRun()) {
  await main();
}
