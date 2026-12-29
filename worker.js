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
    days: { type: "integer", minimum: 1, maximum: MAX_DAYS, description: "Instead of dates: this many days up to now." },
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
        days: { type: "integer", minimum: 1, maximum: MAX_DAYS, description: "Instead of dates: this many days up to now." },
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
  {
    name: "get_day",
    title: "One day, hour by hour",
    description:
      "Heart rate and Body Battery through one day, plus what charged or drained the battery. Each row has a kind (heart_rate, body_battery or event), a local time, and minutes since midnight. Leave out date for the newest day that has data.",
    inputSchema: { type: "object", properties: { date: DATE } },
  },
  { name: "get_hrv", title: "HRV by day", description: "Overnight heart rate variability summaries for a date range.", inputSchema: RANGE },
  {
    name: "get_body_battery",
    title: "Body Battery",
    description: 'Daily Body Battery for a date range. With detail "day", gives the same answer as get_day.',
    inputSchema: { ...RANGE, properties: { ...RANGE.properties, detail: { type: "string", enum: ["day"] } } },
  },
  { name: "get_daily_stats", title: "Daily stats", description: "Daily summaries for a date range, such as steps and resting heart rate.", inputSchema: RANGE },
  { name: "get_stress", title: "Stress", description: "Daily stress for a date range.", inputSchema: RANGE },
  { name: "get_vo2_max", title: "VO2 max", description: "Garmin's daily VO2 max estimate for a date range.", inputSchema: RANGE },
  { name: "get_heart_rate_zones", title: "Heart rate zones", description: "The athlete's heart rate zones as set in Garmin.", inputSchema: { type: "object", properties: {} } },
].map((tool) => ({
  ...tool,
  annotations: { title: tool.title, readOnlyHint: true, destructiveHint: false, openWorldHint: true },
}));

async function runTool(name, args, env) {
  // Claude can keep an old list of tools for a while, so the day view also answers to this one.
  if (name === "get_body_battery" && args.detail === "day") return runTool("get_day", args, env);

  if (RANGE_PATHS[name]) {
    const range = readRange(args, MAX_DAYS, env);
    const chunks = splitRange(range);
    const garmin = await garminClient(env);
    const results = await Promise.all(chunks.map(([a, b]) => garmin(RANGE_PATHS[name](a, b))));
    return { ...range, data: results.flatMap((result) => toRows(name, result)) };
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
            const rows = toRows(tool, data);
            return [label, rows.length ? rows : "No data from Garmin for these days."];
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
      const dates = readDays(args, MAX_DAYS) ?? args;
      if (dates.start_date != null) query.set("startDate", readDate(dates.start_date, "start_date"));
      if (dates.end_date != null) query.set("endDate", readDate(dates.end_date, "end_date"));
      if (args.activity_type != null) {
        if (!/^[a-z0-9_]{1,40}$/.test(args.activity_type)) throw new UserError('activity_type should look like "running" or "trail_running".');
        query.set("activityType", args.activity_type);
      }
      const garmin = await garminClient(env);
      return { data: toRows(name, await garmin(`/activitylist-service/activities/search/activities?${query}`)) };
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

    case "get_day": {
      const wanted = args.date == null ? null : readDate(args.date, "date");
      const range = wanted ? { start_date: wanted, end_date: wanted } : readDays({ days: 3 }, 3);
      const garmin = await garminClient(env);
      const reports = await garmin(RANGE_PATHS.get_body_battery(range.start_date, range.end_date));
      const day = (Array.isArray(reports) ? reports : []).filter((d) => d?.bodyBatteryValuesArray?.length).at(-1);
      const date = wanted ?? day?.date;
      if (!date) return { data: [] };
      const heart = await garmin(`/wellness-service/wellness/dailyHeartRate?date=${date}`);
      return { date, data: dayRows(date, day, heart) };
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

// Garmin tokens last 24 hours, and Garmin limits how often you can ask for one. So one token is
// kept in memory and in your own Cloudflare storage (encrypted with your Garmin key), and a timer
// renews it before it runs out.
const HOUR = 60 * 60 * 1000;
let savedToken = null;

async function getToken(env, { forceNew = false, minLeft = HOUR } = {}) {
  if (!(env.GARMIN_API_KEY ?? "").trim()) throw new UserError("GARMIN_API_KEY is not set in Cloudflare yet.");
  const key = env.GARMIN_API_KEY.trim();
  const isFresh = (token) => token?.key === key && token.expiresAt - Date.now() > minLeft;

  if (!forceNew) {
    if (isFresh(savedToken)) return savedToken.value;
    const stored = await loadToken(env, key);
    if (isFresh(stored)) return (savedToken = stored).value;
  }

  const ask = () => request(env, TOKEN_PATH, { method: "POST", headers: { Accept: "*/*", Authorization: `ApiKey ${key}` } });
  let response = await ask();
  if (response.status >= 500) {
    // Garmin's login service sometimes times out. Try once more, then stop.
    await new Promise((resolve) => setTimeout(resolve, 1500));
    response = await ask();
  }
  if ([400, 401, 403].includes(response.status)) {
    throw new UserError(`Garmin did not accept the API key (HTTP ${response.status}). It may have expired or been deleted. Make a new one at ${KEY_PAGE} and update GARMIN_API_KEY in Cloudflare.`);
  }
  if (response.status >= 500) {
    throw new UserError(`Garmin's login service is not answering (HTTP ${response.status}). This is a known problem on Garmin's side. Try again in a few minutes.`);
  }
  if (!response.ok) throw garminError(response);

  const value = (await response.text()).trim().replace(/^"|"$/g, "");
  savedToken = { key, value, expiresAt: tokenExpiry(value) };
  await storeToken(env, savedToken);
  return value;
}

const TOKEN_NAME = "garmin-token";
const storageKey = async (key) => crypto.subtle.importKey("raw", await sha256(`garmin-token:${key}`), "AES-GCM", false, ["encrypt", "decrypt"]);

async function loadToken(env, key) {
  try {
    const stored = await env.TOKENS?.get(TOKEN_NAME, "arrayBuffer");
    if (!stored) return null;
    const bytes = new Uint8Array(stored);
    const text = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12) }, await storageKey(key), bytes.slice(12));
    return { key, ...JSON.parse(new TextDecoder().decode(text)) };
  } catch {
    return null; // an old key's token, or storage is unavailable: just ask Garmin again
  }
}

async function storeToken(env, { key, value, expiresAt }) {
  const secondsLeft = Math.floor((expiresAt - Date.now()) / 1000);
  if (!env.TOKENS || secondsLeft < 60) return;
  try {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = new TextEncoder().encode(JSON.stringify({ value, expiresAt }));
    const encrypted = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await storageKey(key), text));
    const bytes = new Uint8Array(iv.length + encrypted.length);
    bytes.set(iv);
    bytes.set(encrypted, iv.length);
    await env.TOKENS.put(TOKEN_NAME, bytes, { expirationTtl: secondsLeft });
  } catch {
    console.error("Could not save the Garmin token");
  }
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
      renewal ??= getToken(env, { forceNew: true }).then((fresh) => { token = fresh; });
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

// "days" ends on the latest date anywhere on Earth, so today is included wherever you travel.
function readDays(args, maxDays) {
  const days = readInt(args.days, "days", null, 1, maxDays);
  if (days == null) return null;
  const end = toDate(Date.now() + 14 * 60 * 60 * 1000);
  return { start_date: addDays(end, -days), end_date: end };
}

function readRange(args, maxDays, env) {
  const recent = readDays(args, maxDays);
  if (recent) return recent;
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

const round = (value, digits = 0) => (Number.isFinite(value) ? Number(value.toFixed(digits)) : undefined);
const minutes = (seconds) => round(seconds / 60);
const minuteClock = (mins) => (Number.isFinite(mins) ? clock((((mins % 1440) + 1440) % 1440) * 60_000) : undefined);
const clock = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(11, 16) : undefined); // "Local" stamps

// Garmin sends about 70 fields a day. These keep the useful ones, with the unit in each name.
const ROWS = {
  get_sleep: {
    list: (data) => data,
    row: (d) => d.sleepTimeSeconds > 0 && {
      date: d.calendarDate,
      sleep_hours: round(d.sleepTimeSeconds / 3600, 2),
      score: d.sleepScores?.overall?.value,
      score_label: d.sleepScores?.overall?.qualifierKey,
      deep_min: minutes(d.deepSleepSeconds),
      light_min: minutes(d.lightSleepSeconds),
      rem_min: minutes(d.remSleepSeconds),
      awake_min: minutes(d.awakeSleepSeconds),
      bedtime: clock(d.sleepStartTimestampLocal),
      wake_time: clock(d.sleepEndTimestampLocal),
      avg_hr: d.avgHeartRate,
      avg_stress: round(d.avgSleepStress),
      avg_spo2: d.averageSpO2Value,
      avg_breaths_per_min: d.averageRespirationValue,
      awake_count: d.awakeCount,
      low_spo2: d.lowestSpO2Value,
      low_breaths_per_min: d.lowestRespirationValue,
      high_breaths_per_min: d.highestRespirationValue,
      nap_min: minutes(d.napTimeSeconds),
      need_hours: round(d.sleepNeed?.actual / 60, 2),
      next_need_hours: round(d.nextSleepNeed?.actual / 60, 2),
      next_bed_from: minuteClock(d.nextSleepNeed?.recommendedBedtimeStartMins),
      next_bed_to: minuteClock(d.nextSleepNeed?.recommendedBedtimeEndMins),
      feedback: d.sleepScoreFeedback,
    },
  },
  get_hrv: {
    list: (data) => data?.hrvSummaries,
    row: (d) => ({
      date: d.calendarDate,
      last_night_ms: d.lastNightAvg,
      week_avg_ms: d.weeklyAvg,
      normal_low_ms: d.baseline?.balancedLow,
      normal_high_ms: d.baseline?.balancedUpper,
      status: d.status,
    }),
  },
  get_daily_stats: {
    list: (data) => data?.data,
    row: (d) => ({
      date: d.calendarDate,
      resting_hr: d.heartRate?.restingValue,
      min_hr: d.heartRate?.minValue,
      max_hr: d.heartRate?.maxValue,
      body_battery_high: d.bodyBattery?.maxValue,
      body_battery_low: d.bodyBattery?.minValue,
      body_battery_latest: d.bodyBattery?.latestValue,
      body_battery_charged: d.bodyBattery?.chargedValue,
      body_battery_drained: d.bodyBattery?.drainedValue,
      avg_stress: d.stress?.avgLevel,
      max_stress: d.stress?.maxLevel,
      rest_min: minutes(d.stress?.restDurationInMillis / 1000),
      low_stress_min: minutes(d.stress?.lowStressDurationInMillis / 1000),
      medium_stress_min: minutes(d.stress?.mediumStressDurationInMillis / 1000),
      high_stress_min: minutes(d.stress?.highStressDurationInMillis / 1000),
      avg_breaths_per_min: d.respiration?.avgValue,
      avg_spo2: d.pulseOx?.avgValue,
      low_spo2: d.pulseOx?.minValue,
      steps: d.movement?.steps?.value,
      steps_goal: d.movement?.steps?.goal,
      moved_m: d.movement?.steps?.distanceInMeters,
      floors: d.movement?.floorsAscended?.value,
      moderate_min: d.intensityMinutes?.moderate,
      vigorous_min: d.intensityMinutes?.vigorous,
    }),
  },
  get_vo2_max: {
    list: (data) => data,
    row: (d) => (d.generic || d.cycling) && {
      date: d.generic?.calendarDate ?? d.cycling?.calendarDate,
      running_vo2_max: d.generic?.vo2MaxPreciseValue ?? d.generic?.vo2MaxValue,
      cycling_vo2_max: d.cycling?.vo2MaxPreciseValue ?? d.cycling?.vo2MaxValue,
    },
  },
  get_activities: {
    list: (data) => data,
    row: (d) => {
      const splits = (type) => d.splitSummaries?.find((split) => split.splitType === type);
      const work = splits("INTERVAL_ACTIVE");
      return d.activityId && {
        id: String(d.activityId),
        name: d.activityName,
        type: d.activityType?.typeKey,
        start_local: d.startTimeLocal,
        distance_m: round(d.distance),
        moving_s: round(d.movingDuration ?? d.duration),
        duration_s: round(d.duration),
        elevation_gain_m: round(d.elevationGain),
        avg_hr: d.averageHR,
        max_hr: d.maxHR,
        cadence_spm: round(d.averageRunningCadenceInStepsPerMinute),
        avg_power_w: round(d.avgPower),
        max_power_w: round(d.maxPower),
        stride_m: round(d.avgStrideLength / 100, 2),
        ground_contact_ms: round(d.avgGroundContactTime),
        bounce_cm: round(d.avgVerticalOscillation, 1),
        bounce_ratio_pct: round(d.avgVerticalRatio, 1),
        steps: d.steps,
        body_battery_change: d.differenceBodyBattery,
        sweat_ml: round(d.waterEstimated),
        training_load: round(d.activityTrainingLoad),
        aerobic_effect: round(d.aerobicTrainingEffect, 1),
        anaerobic_effect: round(d.anaerobicTrainingEffect, 1),
        benefit: d.trainingEffectLabel,
        zone1_s: round(d.hrTimeInZone_1),
        zone2_s: round(d.hrTimeInZone_2),
        zone3_s: round(d.hrTimeInZone_3),
        zone4_s: round(d.hrTimeInZone_4),
        zone5_s: round(d.hrTimeInZone_5),
        laps: d.lapCount,
        // Work reps, when the run was recorded as intervals.
        work_reps: work?.noOfSplits,
        work_s: round(work?.duration),
        work_m: round(work?.distance),
        rest_s: round(splits("INTERVAL_REST")?.duration ?? splits("INTERVAL_RECOVERY")?.duration),
      };
    },
  },
};

// One long list for a single day. Garmin's times are UTC, so they are moved to local time first.
function dayRows(date, battery, heart) {
  const utc = (text) => Date.parse(`${String(text).replace(/Z$/, "")}Z`);
  const offsetOf = (d) => utc(d?.startTimestampLocal) - utc(d?.startTimestampGMT);
  const offset = [offsetOf(battery), offsetOf(heart)].find(Number.isFinite) ?? 0;
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const at = (ms) => Math.max(0, Math.round((ms + offset - midnight) / 60_000));
  const row = (kind, minute, rest) => ({ kind, minute, time: minuteClock(minute), ...rest });

  const heartValues = (heart?.heartRateValues ?? []).filter((v) => v?.[1] > 0);
  const groups = new Map(); // averages of 10 minutes
  for (const [ms, value] of heartValues) {
    const slot = Math.floor(at(ms) / 10) * 10;
    groups.set(slot, [...(groups.get(slot) ?? []), value]);
  }
  return [
    ...[...groups].map(([minute, values]) => row("heart_rate", minute, { value: round(values.reduce((a, b) => a + b, 0) / values.length), high: Math.max(...values) })),
    ...(battery?.bodyBatteryValuesArray ?? []).map(([ms, value]) => row("body_battery", at(ms), { value })),
    ...(battery?.bodyBatteryActivityEvent ?? []).map((e) =>
      row("event", at(utc(e.eventStartTimeGmt)), { value: e.bodyBatteryImpact, event: e.eventType, label: e.shortFeedback === "NONE" ? undefined : e.shortFeedback, minutes: minutes(e.durationInMilliseconds / 1000) }),
    ),
  ];
}

function toRows(tool, data) {
  if (data == null) return [];
  if (!ROWS[tool]) return Array.isArray(data) ? data : [data];
  const list = ROWS[tool].list(data);
  // If Garmin changes its format, pass its answer on as it is instead of hiding it.
  if (!Array.isArray(list)) return [data];
  return list.map((item) => ROWS[tool].row(item ?? {})).filter(Boolean);
}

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
        serverInfo: { name: "garmin", title: "My Garmin", version: "1.2.0" },
        instructions:
          "Read-only Garmin data for one athlete. Units are in the field names (_s seconds, _m meters, _ms milliseconds, _min minutes). " +
          "Use days for recent data, or explicit dates in the athlete's local time. Missing days mean no data was recorded, not zero.",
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
  // Runs every few hours (see wrangler.toml), so a fresh token is ready before you need it.
  async scheduled(event, env) {
    try {
      await getToken(env, { minLeft: 10 * HOUR });
    } catch (error) {
      console.error("Token renewal failed:", error instanceof UserError ? error.message : error?.name);
    }
  },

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
