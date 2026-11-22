import { chromium } from "playwright";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const authPath = path.join(root, "auth.json");
const envPath = path.join(root, ".env");
const startUrl = "https://console.altare.gg/billing/rewards/afk";
const loginTimeoutMs = 3 * 60 * 1000;

function isAltareHost(host) {
  const name = String(host).toLowerCase().replace(/^\./, "");
  return name === "altare.gg" || name.endsWith(".altare.gg");
}

export function altareStorageState(state) {
  const cookies = (state.cookies ?? []).filter((cookie) => isAltareHost(cookie.domain));
  const origins = (state.origins ?? []).filter((entry) => {
    try {
      return isAltareHost(new URL(entry.origin).hostname);
    } catch {
      return false;
    }
  });
  return { cookies, origins };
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

async function main() {
  console.log(`Opening Chromium to ${startUrl}`);
  console.log("Log in if asked. You have 3 minutes.");
  console.log('Waiting until the AFK page is open and "Earning now" is visible.');

  let browser;
  try {
    browser = await chromium.launch({ headless: false });
  } catch (err) {
    console.error("Could not launch Chromium. Install it with: npx playwright install chromium");
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
    return;
  }

  const stop = async (code) => {
    await browser.close().catch(() => {});
    process.exit(code);
  };

  process.once("SIGINT", () => {
    console.error("Interrupted. Browser closed; auth.json was not saved.");
    void stop(1);
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 800 },
      locale: "en-US",
    });
    const page = await context.newPage();
    page.setDefaultNavigationTimeout(60_000);
    await page.goto(startUrl, { waitUntil: "domcontentloaded" });

    const deadline = Date.now() + loginTimeoutMs;
    const remaining = () => Math.max(1_000, deadline - Date.now());

    await page.waitForURL((url) => url.pathname.includes("/billing/rewards/afk"), { timeout: remaining() });
    await page.getByText("Earning now", { exact: false }).first().waitFor({
      state: "visible",
      timeout: remaining(),
    });

    await context.storageState({ path: authPath });
    await chmod(authPath, 0o600);

    let state;
    try {
      state = JSON.parse(await readFile(authPath, "utf8"));
    } catch {
      throw new Error("Could not read the saved auth state.");
    }
    state = altareStorageState(state);
    const cookieCount = state.cookies.length;
    if (cookieCount === 0) {
      throw new Error("Playwright saved no Altare cookies. Finish login on the AFK page and run npm run login again.");
    }
    await writeFile(authPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await chmod(authPath, 0o600);

    const b64 = Buffer.from(JSON.stringify(state)).toString("base64");
    await writeFile(envPath, `ALTARE_AUTH_STATE_B64=${b64}\n`, { mode: 0o600 });
    await chmod(envPath, 0o600);
    console.log(`\nSaved auth.json and .env (${cookieCount} Altare cookies). Do not commit either file.`);
    console.log("\nGitHub repository secret name: ALTARE_AUTH_STATE_B64");
    console.log("Paste the single line between the markers into Settings → Secrets and variables → Actions.\n");
    console.log("----- BEGIN ALTARE_AUTH_STATE_B64 -----");
    console.log(b64);
    console.log("----- END ALTARE_AUTH_STATE_B64 -----");
    if (b64.length > 48_000) {
      console.error(`\nThat value is ${b64.length} characters. GitHub Actions secrets are limited to 48 KB.`);
      process.exitCode = 1;
    }
  } catch (err) {
    const timedOut = err instanceof Error && /timeout/i.test(err.message);
    if (timedOut) {
      console.error('Login was not detected within 3 minutes.');
      console.error('Sign in in the opened window, wait until "Earning now" is visible, then run npm run login again.');
    } else {
      console.error(err instanceof Error ? err.message : err);
    }
    process.exitCode = 1;
  } finally {
    await browser.close().catch(() => {});
  }
}

if (isDirectRun()) {
  await main();
}
