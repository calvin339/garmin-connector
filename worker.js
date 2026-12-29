// Garmin connector for Claude
//
// A small read-only MCP server that runs on Cloudflare Workers.
// Claude calls a tool here -> this asks Garmin's official Personal API -> Claude gets the numbers.
//
// It needs two secrets, set in Cloudflare and never written in this file:
//   GARMIN_API_KEY    your key from https://connect.garmin.com/app/settings/personalApiToken
//   CONNECTOR_SECRET  a long random password that Claude sends, so nobody else can read your data

const GARMIN_URL = "https://personal.connectapi.garmin.com";
const TOKEN_PATH = "/personalapitoken-service/personal-api/personal-api-key/token";
const KEY_PAGE = "https://connect.garmin.com/app/settings/personalApiToken";

const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const DAY_MS = 24 * 60 * 60 * 1000;
const CHUNK_DAYS = 28; // long ranges are split into requests of this many days
const MAX_DAYS = 180;
const MAX_POINTS = 120; // minute-by-minute lists get thinned to about this many points
const MAX_CHARS = 80_000;
const MIN_SECRET_LENGTH = 24;

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const DATE = { type: "string", description: "YYYY-MM-DD, in the athlete's local time" };
const RANGE = {
  type: "object",
  properties: {
    start_date: { ...DATE, description: `First day, YYYY-MM-DD. Default: 6 days before end_date. Max range ${MAX_DAYS} days.` },
    end_date: { ...DATE, description: "Last day, YYYY-MM-DD. Default: today." },
  },
};

// Date-range tools. Each one maps a start and end date to a Garmin path.
const RANGE_PATHS = {
  get_sleep: (a, b) => `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${a}&endDate=${b}`,
  get_hrv: (a, b) => `/hrv-service/hrv/daily/${a}/${b}`,
  get_body_battery: (a, b) => `/wellness-service/wellness/bodyBattery/reports/daily?startDate=${a}&endDate=${b}`,
  get_daily_stats: (a, b) => `/usersummary-service/v2/dailysummaries?startDate=${a}&endDate=${b}`,
  get_stress: (a, b) => `/usersummary-service/stats/stress/daily/${a}/${b}`,
  get_vo2_max: (a, b) => `/metrics-service/metrics/maxmet/daily/${a}/${b}`,
};

const TOOLS = [
  {
    name: "get_recovery",
    title: "Recovery overview",
    description: `Sleep, HRV, Body Battery and daily stats together for a date range of up to ${CHUNK_DAYS} days. Best first call for "how recovered am I" questions. If one part fails, the others still come back.`,
    inputSchema: RANGE,
  },
  {
    name: "get_activities",
    title: "Activities",
    description: "List runs and other activities, newest first, with distance, time, pace and heart rate summaries.",
    inputSchema: {
      type: "object",
      properties: {
        start_date: { ...DATE, description: "Only activities on or after this day, YYYY-MM-DD." },
        end_date: { ...DATE, description: "Only activities on or before this day, YYYY-MM-DD." },
        activity_type: { type: "string", description: 'Garmin type, such as "running". Leave out for all types.' },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "How many to return. Default 20." },
        offset: { type: "integer", minimum: 0, description: "How many to skip, for paging. Default 0." },
      },
    },
  },
  {
    name: "get_activity",
    title: "One activity",
    description: "Full summary of one activity. Get the ID from get_activities.",
    inputSchema: {
      type: "object",
      properties: { activity_id: { type: "string", description: "Garmin activity ID (digits only)." } },
      required: ["activity_id"],
    },
  },
  { name: "get_sleep", title: "Sleep by day", description: "Daily sleep summaries for a date range.", inputSchema: RANGE },
  {
    name: "get_sleep_night",
    title: "One night of sleep",
    description: "Detailed sleep data for one night. Garmin normally files a night under the day you woke up.",
    inputSchema: { type: "object", properties: { date: DATE }, required: ["date"] },
  },
  { name: "get_hrv", title: "HRV by day", description: "Overnight heart rate variability summaries for a date range.", inputSchema: RANGE },
  { name: "get_body_battery", title: "Body Battery", description: "Daily Body Battery for a date range.", inputSchema: RANGE },
  { name: "get_daily_stats", title: "Daily stats", description: "Daily summaries for a date range, such as steps and resting heart rate.", inputSchema: RANGE },
  { name: "get_stress", title: "Stress", description: "Daily stress for a date range.", inputSchema: RANGE },
  { name: "get_vo2_max", title: "VO2 max", description: "Garmin's daily VO2 max estimate for a date range.", inputSchema: RANGE },
  { name: "get_heart_rate_zones", title: "Heart rate zones", description: "The athlete's heart rate zones as set in Garmin.", inputSchema: { type: "object", properties: {} } },
].map((tool) => ({
  ...tool,
  annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true },
}));

async function runTool(name, args, env) {
  if (RANGE_PATHS[name]) {
    const range = readRange(args, MAX_DAYS, env);
    const chunks = splitRange(range);
    const garmin = await garminClient(env);
    const results = await Promise.all(chunks.map(([a, b]) => garmin(RANGE_PATHS[name](a, b))));
    if (chunks.length === 1) return { ...range, data: results[0] };
    return { ...range, periods: chunks.map(([a, b], i) => ({ start_date: a, end_date: b, data: results[i] })) };
  }

  switch (name) {
    case "get_recovery": {
      const range = readRange(args, CHUNK_DAYS, env);
      const parts = { sleep: "get_sleep", hrv: "get_hrv", body_battery: "get_body_battery", daily_stats: "get_daily_stats" };
      const garmin = await garminClient(env);
      const entries = await Promise.all(
        Object.entries(parts).map(async ([label, tool]) => {
          try {
            const data = await garmin(RANGE_PATHS[tool](range.start_date, range.end_date));
            return [label, data ?? "No data from Garmin for these days."];
          } catch (error) {
            if (!(error instanceof UserError)) throw error;
            return [label, { error: error.message }];
          }
        }),
      );
      return { ...range, ...Object.fromEntries(entries) };
    }

    case "get_activities": {
      const query = new URLSearchParams({
        start: String(readInt(args.offset, "offset", 0, 0, 100_000)),
        limit: String(readInt(args.limit, "limit", 20, 1, 100)),
      });
      if (args.start_date != null) query.set("startDate", readDate(args.start_date, "start_date"));
      if (args.end_date != null) query.set("endDate", readDate(args.end_date, "end_date"));
      if (args.activity_type != null) {
        if (!/^[a-z0-9_]{1,40}$/.test(args.activity_type)) throw new UserError('activity_type should look like "running" or "trail_running".');
        query.set("activityType", args.activity_type);
      }
      const garmin = await garminClient(env);
      return { data: await garmin(`/activitylist-service/activities/search/activities?${query}`) };
    }

    case "get_activity": {
      const id = String(args.activity_id ?? "");
      if (!/^\d{1,20}$/.test(id)) throw new UserError("activity_id should be digits only. Get it from get_activities.");
      const garmin = await garminClient(env);
      return { data: await garmin(`/activity-service/activity/${id}`) };
    }

    case "get_sleep_night": {
      const date = readDate(args.date, "date");
      const garmin = await garminClient(env);
      return { date, data: await garmin(`/sleep-service/sleep/dailySleep?date=${date}`) };
    }

    case "get_heart_rate_zones": {
      const garmin = await garminClient(env);
      return { data: await garmin("/biometric-service/heartRateZones/v2") };
    }
  }
  throw new UserError(`There is no tool called ${name}.`);
}

// ---------------------------------------------------------------------------
// Garmin
// ---------------------------------------------------------------------------

// An error whose message is safe and useful to show in the chat.
class UserError extends Error {}

// Garmin tokens last 24 hours. Keep one in memory and renew it in its last hour.
let savedToken = null;

async function getToken(env, forceNew = false) {
  if (!env.GARMIN_API_KEY) throw new UserError("GARMIN_API_KEY is not set in Cloudflare yet.");
  const key = env.GARMIN_API_KEY.trim();
  if (!forceNew && savedToken?.key === key && savedToken.expiresAt - Date.now() > 60 * 60 * 1000) return savedToken.value;

  const response = await request(env, TOKEN_PATH, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${key}` } });
  if ([400, 401, 403].includes(response.status)) {
    throw new UserError(`Garmin did not accept the API key (HTTP ${response.status}). It may have expired or been deleted. Make a new one at ${KEY_PAGE} and update GARMIN_API_KEY in Cloudflare.`);
  }
  if (!response.ok) throw garminError(response);

  const value = (await response.text()).trim().replace(/^"|"$/g, "");
  savedToken = { key, value, expiresAt: tokenExpiry(value) };
  return value;
}

function tokenExpiry(token) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    const { exp } = JSON.parse(atob(payload));
    if (Number.isFinite(exp)) return exp * 1000;
  } catch {}
  throw new UserError("Garmin sent back a token in a format this connector does not understand.");
}

// Returns a function that GETs a Garmin path and gives back JSON, or null for "no data".
async function garminClient(env) {
  let token = await getToken(env);
  let renewal = null;

  const get = (path) => request(env, path, { headers: { Accept: "application/json", Authorization: `Bearer ${token}` } });

  return async (path) => {
    let response = await get(path);
    if (response.status === 401) {
      // The token stopped working early. Renew it once, even if several requests failed together.
      renewal ??= getToken(env, true).then((fresh) => { token = fresh; });
      await renewal;
      response = await get(path);
    }
    if (response.status === 204 || response.status === 404) return null;
    if (!response.ok) throw garminError(response);
    const text = await response.text();
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      throw new UserError("Garmin sent back something that was not JSON.");
    }
  };
}

async function request(env, path, options) {
  try {
    return await fetch((env.GARMIN_BASE_URL || GARMIN_URL) + path, { ...options, signal: AbortSignal.timeout(20_000) });
  } catch {
    throw new UserError("Could not reach Garmin. Try again in a minute.");
  }
}

function garminError(response) {
  const { status } = response;
  if (status === 429) {
    const wait = Number(response.headers.get("Retry-After"));
    return new UserError(`Garmin says there have been too many requests. Try again ${wait > 0 ? `in ${wait} seconds` : "later"}.`);
  }
  if (status === 401 || status === 403) return new UserError(`Garmin refused access to this data (HTTP ${status}).`);
  if (status === 400) return new UserError("Garmin rejected the request (HTTP 400). Try a shorter or different date range.");
  return new UserError(`Garmin had a problem (HTTP ${status}). Try again later.`);
}

// ---------------------------------------------------------------------------
// Checking inputs
// ---------------------------------------------------------------------------

function readDate(value, name) {
  const time = typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) ? Date.parse(`${value}T00:00:00Z`) : NaN;
  if (Number.isNaN(time) || toDate(time) !== value) throw new UserError(`${name} should be a real date like 2026-12-29.`);
  return value;
}

function readInt(value, name, fallback, min, max) {
  if (value == null) return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new UserError(`${name} should be a whole number from ${min} to ${max}.`);
  return number;
}

function readRange(args, maxDays, env) {
  const end = args.end_date == null ? today(env) : readDate(args.end_date, "end_date");
  const start = args.start_date == null ? addDays(end, -6) : readDate(args.start_date, "start_date");
  const days = (Date.parse(end) - Date.parse(start)) / DAY_MS + 1;
  if (days < 1) throw new UserError("start_date has to be on or before end_date.");
  if (days > maxDays) throw new UserError(`That is ${days} days. This tool can do up to ${maxDays} at a time.`);
  return { start_date: start, end_date: end };
}

function splitRange({ start_date, end_date }) {
  const chunks = [];
  for (let a = start_date; a <= end_date; a = addDays(a, CHUNK_DAYS)) {
    const b = addDays(a, CHUNK_DAYS - 1);
    chunks.push([a, b < end_date ? b : end_date]);
  }
  return chunks;
}

const toDate = (time) => new Date(time).toISOString().slice(0, 10);
const addDays = (date, days) => toDate(Date.parse(date) + days * DAY_MS);

// "Today" where you are. Set TIMEZONE in Cloudflare if you do not want Pacific time.
function today(env) {
  const options = { year: "numeric", month: "2-digit", day: "2-digit" };
  try {
    return new Intl.DateTimeFormat("en-CA", { ...options, timeZone: env.TIMEZONE || "America/Los_Angeles" }).format(new Date());
  } catch {
    return toDate(Date.now());
  }
}

// ---------------------------------------------------------------------------
// Tidying Garmin's answers
// ---------------------------------------------------------------------------

// Left out on purpose: account details and GPS coordinates. Claude does not need them.
const PRIVATE_KEY = /^owner|^userRoles$|userProfile(Id|Pk|Number)|^userId$|displayName|fullName|imageUrl|latitude|longitude|polyline/i;

function tidy(value, notes) {
  if (Array.isArray(value)) {
    let list = value;
    if (list.length > MAX_POINTS) {
      const step = Math.ceil(list.length / MAX_POINTS);
      list = list.filter((_, i) => i % step === 0);
      notes.thinned = true;
    }
    return list.map((item) => tidy(item, notes) ?? null);
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (PRIVATE_KEY.test(key)) continue;
      const clean = tidy(item, notes);
      if (clean === undefined || clean === "") continue;
      out[key] = clean;
    }
    return Object.keys(out).length ? out : undefined;
  }
  return value ?? undefined;
}

function toToolText(result) {
  const notes = {};
  const hasNoData = "data" in result && (result.data == null || (Array.isArray(result.data) && !result.data.length));
  const clean = tidy(result, notes) ?? {};
  if (hasNoData) clean.note = "Garmin has no data for this. The watch may not have been worn or synced.";
  if (notes.thinned) clean.note = `Long lists were thinned to about ${MAX_POINTS} evenly spaced points.`;
  const text = JSON.stringify(clean);
  if (text.length > MAX_CHARS) throw new UserError("That is too much data for one answer. Ask for a shorter date range or fewer activities.");
  return text;
}

// ---------------------------------------------------------------------------
// MCP: how Claude talks to this connector
// ---------------------------------------------------------------------------

async function handleMessage(message, env) {
  const { id, method, params = {} } = message ?? {};
  const isRequest = id !== undefined && id !== null;
  if (message?.jsonrpc !== "2.0" || typeof method !== "string") {
    // A reply from the client needs no answer. Anything else is a malformed request.
    if (message && typeof message === "object" && ("result" in message || "error" in message)) return null;
    return rpcError(isRequest ? id : null, -32600, "Invalid request");
  }
  if (!isRequest) return null; // a notification: nothing to send back

  switch (method) {
    case "initialize":
      return rpcResult(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(params.protocolVersion) ? params.protocolVersion : PROTOCOL_VERSIONS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "garmin", title: "My Garmin", version: "1.0.0" },
        instructions:
          "Read-only Garmin data for one athlete. Field names come straight from Garmin, which normally uses meters, seconds and meters per second. " +
          "Pass explicit dates in the athlete's local time. Missing days mean no data was recorded, not zero.",
      });
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: TOOLS });
    case "tools/call": {
      if (!TOOLS.some((tool) => tool.name === params.name)) return rpcError(id, -32602, "Unknown tool");
      try {
        const args = params.arguments && typeof params.arguments === "object" ? params.arguments : {};
        const text = toToolText(await runTool(params.name, args, env));
        return rpcResult(id, { content: [{ type: "text", text }] });
      } catch (error) {
        // Only messages written above are shown. Anything unexpected stays out of the chat.
        if (!(error instanceof UserError)) console.error("Unexpected error in", params.name, error?.name);
        const text = error instanceof UserError ? error.message : "The connector hit an unexpected error.";
        return rpcResult(id, { content: [{ type: "text", text }], isError: true });
      }
    }
  }
  return rpcError(id, -32601, "Method not found");
}

const rpcResult = (id, result) => ({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message) => ({ jsonrpc: "2.0", id, error: { code, message } });

// ---------------------------------------------------------------------------
// Web server
// ---------------------------------------------------------------------------

// Says what is missing, never what the values are.
function secretProblems(env) {
  const problems = [];
  if (!(env.GARMIN_API_KEY ?? "").trim()) problems.push("GARMIN_API_KEY is missing");
  const { length } = (env.CONNECTOR_SECRET ?? "").trim();
  if (!length) problems.push("CONNECTOR_SECRET is missing");
  else if (length < MIN_SECRET_LENGTH) problems.push(`CONNECTOR_SECRET is set, but it is shorter than ${MIN_SECRET_LENGTH} characters`);
  return problems;
}

async function isAllowed(req, env) {
  const auth = req.headers.get("Authorization") ?? "";
  const sent = req.headers.get("X-API-Key") ?? auth.replace(/^Bearer\s+/i, "");
  // Compare hashes, so the time this takes gives no hints about the secret.
  const [a, b] = await Promise.all([sent.trim(), env.CONNECTOR_SECRET.trim()].map(sha256));
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a[i] ^ b[i];
  return difference === 0;
}

const sha256 = async (text) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

export default {
  async fetch(req, env) {
    const { pathname } = new URL(req.url);

    if (pathname === "/" && req.method === "GET") {
      const problems = secretProblems(env);
      return new Response(
        problems.length
          ? `Garmin connector is running, but it still needs something:\n\n- ${problems.join("\n- ")}\n\nNames have to match exactly, in capitals.\n`
          : "Garmin connector is running, and both secrets are set. In Claude, use this address with /mcp on the end.\n",
        { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } },
      );
    }

    if (pathname !== "/mcp") return json({ error: "Not found" }, 404);

    // No secret means no access for anyone, rather than access for everyone.
    if ((env.CONNECTOR_SECRET ?? "").trim().length < MIN_SECRET_LENGTH) {
      return json({ error: `Set CONNECTOR_SECRET in Cloudflare to at least ${MIN_SECRET_LENGTH} characters.` }, 503);
    }
    if (!(await isAllowed(req, env))) return json({ error: "Missing or wrong secret" }, 401);
    if (req.method !== "POST") return json({ error: "Use POST" }, 405, { Allow: "POST" });

    let body;
    try {
      body = await req.json();
    } catch {
      return json(rpcError(null, -32700, "Parse error"), 400);
    }

    if (Array.isArray(body)) {
      if (!body.length || body.length > 10) return json(rpcError(null, -32600, "Invalid request"), 400);
      const replies = (await Promise.all(body.map((message) => handleMessage(message, env)))).filter(Boolean);
      return replies.length ? json(replies) : new Response(null, { status: 202 });
    }
    const reply = await handleMessage(body, env);
    return reply ? json(reply) : new Response(null, { status: 202 });
  },
};
