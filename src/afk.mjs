import { access, readFile } from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const authPath = path.join(root, "auth.json");
const API_BASE = "https://console.altare.gg";
const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:145.0) Gecko/20100101 Firefox/145.0";
const HEARTBEAT_SECONDS = 30;
const STATUS_EVERY_BEATS = 10; // ~5 minutes
const DEFAULT_MAX_RUN_MINUTES = 260;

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
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readMaxRunMinutes() {
  const raw = process.env.MAX_RUN_MINUTES ?? String(DEFAULT_MAX_RUN_MINUTES);
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`MAX_RUN_MINUTES must be 0 (run forever) or a positive number, got ${raw}.`);
  }
  return value;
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

function parseStorageState(raw) {
  let value = raw.trim();
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    value = value.slice(1, -1).trim();
  }
  const jsonText = value.startsWith("{")
    ? value
    : Buffer.from(value.replace(/\s+/g, ""), "base64").toString("utf8");
  return JSON.parse(jsonText);
}

function extractCredentialsFromState(state) {
  let token = "";
  let tenantId = "";

  for (const origin of state.origins ?? []) {
    if (!String(origin.origin ?? "").includes("altare.gg")) continue;
    for (const entry of origin.localStorage ?? []) {
      const k = String(entry.name ?? "").toLowerCase();
      if (k === "manhattan_token" && entry.value) token = entry.value.trim();
      if (k === "altare_selected_tenant_id" && entry.value) tenantId = entry.value.trim();
    }
  }

  if (!token) {
    const sessionCookie = (state.cookies ?? []).find(
      (c) => String(c.name ?? "").toLowerCase() === "altare_session" && c.value,
    );
    if (sessionCookie) token = sessionCookie.value.trim();
  }

  return { token, tenantId };
}

async function loadCredentials() {
  const directToken = process.env.ALTARE_TOKEN?.trim();
  const directTenant = process.env.ALTARE_TENANT_ID?.trim() ?? "";
  if (directToken) return { token: directToken, tenantId: directTenant };

  const b64 = process.env.ALTARE_AUTH_STATE_B64?.trim();
  if (b64) {
    const creds = extractCredentialsFromState(parseStorageState(b64));
    if (!creds.token) {
      throw new Error("Could not find manhattan_token or altare_session inside ALTARE_AUTH_STATE_B64.");
    }
    return creds;
  }

  await access(authPath);
  const state = JSON.parse(await readFile(authPath, "utf8"));
  const creds = extractCredentialsFromState(state);
  if (!creds.token) {
    throw new Error("Could not find manhattan_token or altare_session inside auth.json.");
  }
  return creds;
}

async function apiRequest(token, method, apiPath, body) {
  const headers = {
    Authorization: `Bearer ${token}`,
    "User-Agent": USER_AGENT,
    Accept: "application/json",
  };
  let payload;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    payload = JSON.stringify(body);
  }

  try {
    const res = await fetch(`${API_BASE}${apiPath}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(20_000),
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  } catch (err) {
    return {
      status: 0,
      json: null,
      text: err instanceof Error ? err.message : String(err),
    };
  }
}

async function resolveTenantId(token) {
  const res = await apiRequest(token, "GET", "/api/tenants");
  if (res.status !== 200) {
    const snippet = res.text.replace(/\s+/g, " ").slice(0, 180);
    throw new Error(`Failed to resolve tenant via /api/tenants (HTTP ${res.status}): ${snippet}`);
  }
  const firstId = res.json?.items?.[0]?.id;
  if (!firstId) throw new Error("GET /api/tenants returned no tenant IDs.");
  return firstId;
}

function formatBolts(cents) {
  return typeof cents === "number" ? (cents / 100).toFixed(2) : "?";
}

function logLine(started, status, state) {
  const elapsedMin = ((Date.now() - started) / 60_000).toFixed(1);
  const stamp = new Date().toISOString();
  const afk = status?.afk ?? {};
  const ratio = `${formatBolts(afk.earnedTodayCents)} / ${formatBolts(afk.dailyCapCents)}`;
  const rate =
    typeof afk.estimatedPerMinuteCents === "number"
      ? ` | rate ${formatBolts(afk.estimatedPerMinuteCents)}/min`
      : "";
  console.log(`[${stamp}] elapsed ${elapsedMin} min | Earned today ${ratio}${rate} | ${state}`);
}

async function main() {
  let stop = false;
  process.on("SIGINT", () => {
    console.log("SIGINT received. Stopping.");
    stop = true;
  });
  process.on("SIGTERM", () => {
    console.log("SIGTERM received. Stopping.");
    stop = true;
  });

  await loadDotEnv();
  const maxRunMinutes = readMaxRunMinutes();
  const autoClaim = process.env.AUTO_CLAIM_DAILY === "true";

  const creds = await loadCredentials();
  const tenantId = creds.tenantId || (await resolveTenantId(creds.token));
  const rewardsBase = `/api/tenants/${tenantId}/rewards`;

  const started = Date.now();
  const deadline = maxRunMinutes === 0 ? Infinity : started + maxRunMinutes * 60_000;
  console.log(
    `Altare AFK (API mode) starting. Max run ${maxRunMinutes === 0 ? "unlimited" : `${maxRunMinutes} min`}.`,
  );

  let rewardStatus = null;

  async function refreshStatus() {
    const res = await apiRequest(creds.token, "GET", rewardsBase);
    if (res.status === 200 && res.json) {
      rewardStatus = res.json;
    }
    return res;
  }

  await refreshStatus();
  let beats = 0;
  let backoffSeconds = 5;

  while (!stop && Date.now() < deadline) {
    const afk = rewardStatus?.afk;
    const isCapped =
      typeof afk?.dailyCapCents === "number" &&
      afk.dailyCapCents > 0 &&
      typeof afk?.earnedTodayCents === "number" &&
      afk.earnedTodayCents >= afk.dailyCapCents;

    if (isCapped) {
      await apiRequest(creds.token, "POST", `${rewardsBase}/afk/stop`);
      logLine(started, rewardStatus, "daily cap reached");
      if (maxRunMinutes > 0) {
        console.log("Daily Bolt cap reached. Exiting.");
        return;
      }
      // Unlimited mode (VM): re-check every 10 min for the next UTC day reset
      await sleep(10 * 60_000);
      await refreshStatus();
      continue;
    }

    const hb = await apiRequest(creds.token, "POST", `${rewardsBase}/afk/heartbeat`);
    let delaySeconds = HEARTBEAT_SECONDS;

    if (hb.status === 200 || hb.status === 409) {
      beats += 1;
      backoffSeconds = 5;
      if (beats === 1 || beats % STATUS_EVERY_BEATS === 0) {
        await refreshStatus();
        logLine(started, rewardStatus, hb.status === 409 ? "earning (existing session)" : "earning");
      }
    } else if (hb.status === 400 || hb.status === 404) {
      const startRes = await apiRequest(creds.token, "POST", `${rewardsBase}/afk/start`, {});
      if (startRes.status === 200 || startRes.status === 409) {
        beats += 1;
        backoffSeconds = 5;
        await refreshStatus();
        logLine(started, rewardStatus, "session started");
      } else {
        const snippet = startRes.text.replace(/\s+/g, " ").slice(0, 180);
        console.error(`AFK start failed (HTTP ${startRes.status}): ${snippet}`);
        delaySeconds = backoffSeconds;
        backoffSeconds = Math.min(backoffSeconds * 2, 300);
      }
    } else if (hb.status === 401 || hb.status === 403) {
      const apiCode = hb.json?.code;
      const snippet = hb.text.replace(/\s+/g, " ").slice(0, 200);
      if (apiCode) {
        console.error(`Account restricted (${apiCode}): ${snippet}`);
        delaySeconds = 300;
      } else {
        throw new Error(`Auth or Cloudflare blocked (HTTP ${hb.status}): ${snippet}`);
      }
    } else {
      const snippet = hb.text.replace(/\s+/g, " ").slice(0, 180);
      console.error(`Heartbeat retry (HTTP ${hb.status}): ${snippet}`);
      delaySeconds = backoffSeconds;
      backoffSeconds = Math.min(backoffSeconds * 2, 300);
    }

    if (autoClaim && rewardStatus?.daily?.canClaim && beats > 0 && beats % 20 === 0) {
      const claimRes = await apiRequest(creds.token, "POST", `${rewardsBase}/claim`);
      console.log(`Auto-claim daily reward: HTTP ${claimRes.status}`);
      await refreshStatus();
    }

    const remainingMs = deadline - Date.now();
    if (stop || remainingMs <= 0) break;
    await sleep(Math.min(delaySeconds * 1_000, remainingMs));
  }

  if (!stop && maxRunMinutes > 0) {
    console.log(`Reached MAX_RUN_MINUTES (${maxRunMinutes}). Exiting so a later run can finish today's cap.`);
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
