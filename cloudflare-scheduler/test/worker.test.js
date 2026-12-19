import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import worker, { PROVISIONING_LOCK_KEY, STATE_KEY, runScheduler } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_DIR = path.resolve(__dirname, "..");

function stripJsoncComments(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("//"))
    .join("\n");
}

function createMemoryKv(initial = null, initialLock = null) {
  const store = new Map();
  const putOptions = new Map();
  if (initial !== null) {
    store.set(STATE_KEY, JSON.stringify(initial));
  }
  if (initialLock !== null) {
    store.set(PROVISIONING_LOCK_KEY, JSON.stringify(initialLock));
  }
  let reads = 0;
  let writes = 0;
  let failGet = false;
  let failPut = false;
  let failPutOnWriteNumber = null;
  const failGetKeys = new Set();
  const failPutKeys = new Set();

  return {
    async get(key) {
      reads += 1;
      if (failGet || failGetKeys.has(key)) throw new Error(`Simulated KV read failure (${key})`);
      return store.get(key) ?? null;
    },
    async put(key, value, options) {
      writes += 1;
      if (failPut || failPutKeys.has(key) || failPutOnWriteNumber === writes) {
        throw new Error(`Simulated KV write failure (${key})`);
      }
      store.set(key, String(value));
      putOptions.set(key, options ?? null);
    },
    snapshot(key = STATE_KEY) {
      const raw = store.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    lastPutOptions(key = STATE_KEY) {
      return putOptions.get(key) ?? null;
    },
    stats() {
      return { reads, writes };
    },
    setFailGet(v) {
      failGet = v;
    },
    setFailPut(v) {
      failPut = v;
    },
    setFailGetKey(key, enabled = true) {
      if (enabled) failGetKeys.add(key);
      else failGetKeys.delete(key);
    },
    setFailPutKey(key, enabled = true) {
      if (enabled) failPutKeys.add(key);
      else failPutKeys.delete(key);
    },
    setFailPutOnWrite(n) {
      failPutOnWriteNumber = n;
    },
  };
}

function createMemoryLogger() {
  const entries = [];
  const push = (level, msg) => entries.push({ level, raw: String(msg), parsed: JSON.parse(msg) });
  return {
    log: (msg) => push("log", msg),
    warn: (msg) => push("warn", msg),
    error: (msg) => push("error", msg),
    entries,
  };
}

function makeResponse(status, body = {}, headersObj = {}) {
  const headers = new Headers(headersObj);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers,
    async json() {
      if (typeof body === "string") {
        return JSON.parse(body);
      }
      return body;
    },
  };
}

function baseEnv(kv, overrides = {}) {
  return {
    SCHEDULER_STATE: kv,
    GITHUB_OWNER: "Kritansh-Tank",
    GITHUB_REPO: "oci-mumbai-a1-retry",
    GITHUB_REPO_ID: "1500802217",
    GITHUB_WORKFLOW_ID: "458059435",
    GITHUB_WORKFLOW_FILE: "oracle-a1-retry.yml",
    GITHUB_REF: "main",
    DISPATCH_ENABLED: "true",
    GITHUB_TOKEN: "ghp_super_secret_test_token_value",
    STALE_RUN_THRESHOLD_MINUTES: "15",
    STALE_WARNING_INTERVAL_MINUTES: "30",
    UNCERTAIN_DISPATCH_COOLDOWN_MINUTES: "15",
    API_BACKOFF_BASE_MINUTES: "5",
    API_BACKOFF_MAX_MINUTES: "60",
    HEARTBEAT_GAP_THRESHOLD_MINUTES: "7",
    STATE_TTL_SECONDS: "2592000",
    ...overrides,
  };
}

const DEFAULT_NOW = Date.parse("2026-12-18T12:00:00.000Z");

test("wrangler.jsonc configures */5 cron, workers_dev=false, a valid dispatch toggle, redirect protection, and package has no runtime deps", () => {
  const wranglerRaw = fs.readFileSync(path.join(PROJECT_DIR, "wrangler.jsonc"), "utf8");
  const wrangler = JSON.parse(stripJsoncComments(wranglerRaw));
  assert.equal(wrangler.name, "oci-a1-github-dispatcher");
  assert.equal(wrangler.workers_dev, false);
  assert.deepEqual(wrangler.triggers.crons, ["*/5 * * * *"]);
  assert.ok(
    ["true", "false"].includes(wrangler.vars.DISPATCH_ENABLED),
    "DISPATCH_ENABLED must be the string 'true' or 'false'",
  );
  assert.ok(
    wrangler.compatibility_flags.includes("fetch_redirect_error"),
    "fetch_redirect_error compatibility flag must be enabled",
  );
  assert.equal(wrangler.vars.GITHUB_REPO_ID, "1500802217");
  assert.equal(wrangler.vars.GITHUB_WORKFLOW_ID, "458059435");
  assert.equal(wrangler.vars.GITHUB_WORKFLOW_FILE, "oracle-a1-retry.yml");
  assert.equal(wrangler.kv_namespaces[0].binding, "SCHEDULER_STATE");

  const pkg = JSON.parse(fs.readFileSync(path.join(PROJECT_DIR, "package.json"), "utf8"));
  assert.equal(pkg.dependencies, undefined);
});

test("dry-run mode writes heartbeat without GITHUB_TOKEN and makes zero GitHub API calls", async () => {
  const kv = createMemoryKv();
  const logger = createMemoryLogger();
  let fetchCalled = false;
  const env = baseEnv(kv, { DISPATCH_ENABLED: "false", GITHUB_TOKEN: "" });

  const result = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    env,
    {
      fetch: async () => {
        fetchCalled = true;
        throw new Error("Should not fetch in dry-run");
      },
      now: () => DEFAULT_NOW,
      logger,
    }
  );

  assert.equal(result.action, "dry_run");
  assert.equal(fetchCalled, false);
  assert.equal(kv.stats().writes, 1);
  const hb = logger.entries.find((e) => e.parsed.event === "scheduler_heartbeat");
  assert.equal(hb.parsed.mode, "dry_run");
  assert.equal(hb.parsed.dispatch_enabled, false);
  assert.equal(hb.parsed.result, "success");
});

test("heartbeat gap > 7 minutes logs scheduler_gap_detected; 5-minute interval does not", async () => {
  const kv = createMemoryKv({ last_heartbeat_at: "2026-12-18T11:55:00.000Z" });
  const loggerNormal = createMemoryLogger();
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv, { DISPATCH_ENABLED: "false" }),
    { now: () => DEFAULT_NOW, logger: loggerNormal }
  );
  assert.equal(
    loggerNormal.entries.some((e) => e.parsed.event === "scheduler_gap_detected"),
    false
  );

  const kvGap = createMemoryKv({ last_heartbeat_at: "2026-12-18T11:45:00.000Z" });
  const loggerGap = createMemoryLogger();
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvGap, { DISPATCH_ENABLED: "false" }),
    { now: () => DEFAULT_NOW, logger: loggerGap }
  );
  const gapLog = loggerGap.entries.find((e) => e.parsed.event === "scheduler_gap_detected");
  assert.ok(gapLog);
  assert.equal(gapLog.parsed.gap_minutes, 15);
});

test("no active run triggers POST dispatch with workflow_run_id and persists URLs (<= 2 KV writes, no secret leakage)", async () => {
  const kv = createMemoryKv();
  const logger = createMemoryLogger();
  const calls = [];
  const secret = "ghp_very_secret_token_never_log";

  const fetchMock = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    if (init.method === "GET") {
      return makeResponse(200, { workflow_runs: [] });
    }
    return makeResponse(200, {
      workflow_run_id: 987654321,
      run_url: "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/987654321",
      html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/987654321",
    });
  };

  const result = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv, { GITHUB_TOKEN: secret }),
    { fetch: fetchMock, now: () => DEFAULT_NOW, logger }
  );

  assert.equal(result.action, "dispatched");
  assert.equal(result.run_id, 987654321);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers["X-GitHub-Api-Version"], "2026-03-10");
  assert.deepEqual(JSON.parse(calls[1].body), {
    ref: "main",
    inputs: { trigger_source: "cloudflare-worker" },
  });
  assert.ok(kv.stats().writes <= 2);

  const state = kv.snapshot();
  assert.equal(state.last_dispatched_workflow_run_id, 987654321);
  assert.equal(
    state.last_dispatched_run_url,
    "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/987654321"
  );
  assert.equal(state.uncertain_dispatch_until, null);

  const allLogs = logger.entries.map((e) => e.raw).join("\n");
  assert.equal(allLogs.includes(secret), false);
  assert.equal(JSON.stringify(state).includes(secret), false);
});

for (const [status, eventType] of [
  ["queued", "workflow_dispatch"],
  ["in_progress", "schedule"],
  ["waiting", "workflow_dispatch"],
  ["requested", "workflow_dispatch"],
  ["pending", "schedule"],
]) {
  test(`active run (${status} / ${eventType}) prevents dispatch using <= 1 KV write`, async () => {
    const kv = createMemoryKv();
    const logger = createMemoryLogger();
    let postCalled = false;

    const fetchMock = async (_url, init) => {
      if (init.method === "POST") {
        postCalled = true;
      }
      return makeResponse(200, {
        workflow_runs: [
          {
            id: 555001,
            head_branch: "main",
            status,
            event: eventType,
            created_at: "2026-12-18T11:58:00.000Z",
            html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/555001",
          },
        ],
      });
    };

    const result = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      { fetch: fetchMock, now: () => DEFAULT_NOW, logger }
    );

    assert.equal(result.action, "skipped_active_run");
    assert.equal(postCalled, false);
    assert.equal(kv.stats().writes, 1);
  });
}

test("completed tracked run clears active tracking and lets the next invocation dispatch", async () => {
  const kv = createMemoryKv({ last_dispatched_workflow_run_id: 444111 });
  const logger1 = createMemoryLogger();

  const res1 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async () =>
        makeResponse(200, {
          id: 444111,
          status: "completed",
          conclusion: "failure",
          updated_at: "2026-12-18T11:59:00.000Z",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/444111",
        }),
      now: () => DEFAULT_NOW,
      logger: logger1,
    }
  );
  assert.equal(res1.action, "tracked_run_completed");
  assert.equal(kv.snapshot().last_dispatched_workflow_run_id, null);
  assert.equal(kv.snapshot().last_workflow_conclusion, "failure");

  // Next 5-minute invocation dispatches cleanly
  const nextNow = DEFAULT_NOW + 5 * 60_000;
  const res2 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: nextNow },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") {
          return makeResponse(200, {
            workflow_runs: [{ id: 444111, head_branch: "main", status: "completed", conclusion: "failure" }],
          });
        }
        return makeResponse(200, {
          workflow_run_id: 444112,
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/444112",
        });
      },
      now: () => nextNow,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(res2.action, "dispatched");
  assert.equal(res2.run_id, 444112);
});

test("ambiguous 2xx response missing workflow_run_id sets uncertainty cooldown", async () => {
  const kv = createMemoryKv();
  const logger = createMemoryLogger();

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(204, "");
      },
      now: () => DEFAULT_NOW,
      logger,
    }
  );

  assert.equal(res.action, "ambiguous_dispatch_response");
  assert.ok(kv.snapshot().uncertain_dispatch_until);
});

test("HTTP 401, 403, 404, 422, 429, and 5xx classify errors and persist backoff", async () => {
  for (const [status, headers, expectedCode, minSeconds] of [
    [401, {}, "GITHUB_AUTH_401", 1800],
    [403, { "Retry-After": "900" }, "GITHUB_RATE_LIMIT_403", 900],
    [403, { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(Math.floor(DEFAULT_NOW / 1000) + 1200) }, "GITHUB_RATE_LIMIT_403", 1200],
    [403, {}, "GITHUB_FORBIDDEN_403", 1800],
    [404, {}, "GITHUB_CONFIG_404", 1800],
    [422, {}, "GITHUB_CONFIG_422", 1800],
    [429, { "Retry-After": "420" }, "GITHUB_RATE_LIMIT_429", 420],
  ]) {
    const kv = createMemoryKv();
    const res = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (_url, init) => {
          if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
          return makeResponse(status, { message: "err" }, headers);
        },
        now: () => DEFAULT_NOW,
        random: () => 0,
        logger: createMemoryLogger(),
      }
    );
    assert.equal(res.action, "dispatch_http_error");
    const state = kv.snapshot();
    assert.equal(state.last_error_code, expectedCode);
    assert.equal(state.consecutive_dispatch_failures, 1);
    assert.equal(state.consecutive_api_failures, 0);
    assert.equal(state.uncertain_dispatch_until, null);
    const delaySec = (Date.parse(state.dispatch_backoff_until) - DEFAULT_NOW) / 1000;
    assert.ok(delaySec >= minSeconds, `status=${status} delaySec=${delaySec}`);
    assert.equal(state.api_backoff_until, null);
  }

  // Verify GET 5xx exponential progression: 5m -> 10m -> 20m
  const kvExp = createMemoryKv({ consecutive_api_failures: 2 });
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvExp),
    {
      fetch: async () => makeResponse(503, { message: "unavailable" }),
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  const expMinutes = (Date.parse(kvExp.snapshot().api_backoff_until) - DEFAULT_NOW) / 60_000;
  assert.equal(expMinutes, 20);
  assert.equal(kvExp.snapshot().consecutive_api_failures, 3);
  assert.equal(kvExp.snapshot().dispatch_backoff_until, null);
});

test("dispatch timeout sets uncertainty cooldown, reconciles on subsequent run, and allows dispatch only after cooldown + fresh GET", async () => {
  const kv = createMemoryKv();
  const resTimeout = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        throw new Error("Network timeout");
      },
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resTimeout.action, "ambiguous_dispatch_network");
  assert.ok(kv.snapshot().uncertain_dispatch_until);

  // T+5m: 5m backoff elapsed, uncertainty cooldown still active -> queries GET /runs and blocks second POST
  const t5 = DEFAULT_NOW + 5 * 60_000;
  let postAttempted = false;
  const resCooldown = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t5 },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postAttempted = true;
        return makeResponse(200, { workflow_runs: [] });
      },
      now: () => t5,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resCooldown.action, "skipped_uncertain_cooldown");
  assert.equal(postAttempted, false);

  // Case A: run DOES appear on T+10m -> reconciles and attaches run_id
  const kvReconcile = createMemoryKv(kv.snapshot());
  const t10 = DEFAULT_NOW + 10 * 60_000;
  const resFound = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t10 },
    baseEnv(kvReconcile),
    {
      fetch: async () =>
        makeResponse(200, {
          workflow_runs: [
            {
              id: 777888,
              head_branch: "main",
              status: "queued",
              event: "workflow_dispatch",
              created_at: "2026-12-18T12:00:05.000Z",
              html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/777888",
            },
          ],
        }),
      now: () => t10,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resFound.action, "skipped_active_run");
  assert.equal(kvReconcile.snapshot().last_dispatched_workflow_run_id, 777888);
  assert.equal(kvReconcile.snapshot().uncertain_dispatch_until, null);

  // Case B: after cooldown expires (T+16m) and fresh GET confirms no active run, dispatch proceeds
  const t16 = DEFAULT_NOW + 16 * 60_000;
  const resRecovered = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t16 },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(200, { workflow_run_id: 777999, html_url: "https://github.com/x/777999" });
      },
      now: () => t16,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resRecovered.action, "dispatched");
  assert.equal(resRecovered.run_id, 777999);
});

test("GitHub GET failure and KV read/pre-dispatch write failures prevent unsafe dispatch", async () => {
  // GitHub GET failure
  const kv1 = createMemoryKv();
  let post1 = false;
  const resGetFail = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv1),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") post1 = true;
        throw new Error("GET failed");
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resGetFail.action, "run_list_failed");
  assert.equal(post1, false);

  // KV read failure
  const kv2 = createMemoryKv();
  kv2.setFailGet(true);
  let fetch2 = false;
  const resKvRead = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv2),
    {
      fetch: async () => {
        fetch2 = true;
        return makeResponse(200, {});
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resKvRead.action, "aborted_kv_unavailable");
  assert.equal(fetch2, false);

  // KV pre-dispatch write failure
  const kv3 = createMemoryKv();
  kv3.setFailPutOnWrite(1);
  let post3 = false;
  const resKvWrite = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv3),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") post3 = true;
        return makeResponse(200, { workflow_runs: [] });
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resKvWrite.action, "aborted_pre_dispatch_kv_failure");
  assert.equal(post3, false);
});

test("stale queued-run detection warns after 15m, throttles warnings every 30m, blocks dispatch, and never cancels", async () => {
  const kv = createMemoryKv();
  const urlsCalled = [];

  const runCreatedAt = "2026-12-18T11:50:00.000Z"; // 10m old at DEFAULT_NOW
  const makeListFetch = () => async (url, init) => {
    urlsCalled.push({ url, method: init.method });
    return makeResponse(200, {
      workflow_runs: [
        {
          id: 333222,
          head_branch: "main",
          status: "queued",
          event: "workflow_dispatch",
          created_at: runCreatedAt,
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/333222",
        },
      ],
    });
  };

  // T=10m old -> not stale
  const logYoung = createMemoryLogger();
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    { fetch: makeListFetch(), now: () => DEFAULT_NOW, logger: logYoung }
  );
  assert.equal(logYoung.entries.some((e) => e.parsed.event === "STALE_QUEUED_RUN"), false);

  // T=20m old -> logs STALE_QUEUED_RUN
  const t20 = Date.parse("2026-12-18T12:10:00.000Z");
  const logStale1 = createMemoryLogger();
  const resStale1 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t20 },
    baseEnv(kv),
    { fetch: makeListFetch(), now: () => t20, logger: logStale1 }
  );
  assert.equal(resStale1.action, "skipped_active_run");
  assert.equal(logStale1.entries.some((e) => e.parsed.event === "STALE_QUEUED_RUN"), true);

  // T=25m old (5m after warning) -> throttled
  const t25 = Date.parse("2026-12-18T12:15:00.000Z");
  const logStale2 = createMemoryLogger();
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t25 },
    baseEnv(kv),
    { fetch: makeListFetch(), now: () => t25, logger: logStale2 }
  );
  assert.equal(logStale2.entries.some((e) => e.parsed.event === "STALE_QUEUED_RUN"), false);

  // T=55m old (35m after warning) -> warns again
  const t55 = Date.parse("2026-12-18T12:45:00.000Z");
  const logStale3 = createMemoryLogger();
  await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t55 },
    baseEnv(kv),
    { fetch: makeListFetch(), now: () => t55, logger: logStale3 }
  );
  assert.equal(logStale3.entries.some((e) => e.parsed.event === "STALE_QUEUED_RUN"), true);

  // Confirm no POST /cancel or dispatch was ever called
  assert.equal(urlsCalled.some((c) => c.method === "POST" || c.url.includes("cancel")), false);
});

test("default exported worker.scheduled uses ctx.waitUntil", async () => {
  const kv = createMemoryKv();
  const waited = [];
  const originalLog = console.log;
  console.log = () => { };
  try {
    await worker.scheduled(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv, { DISPATCH_ENABLED: "false" }),
      { waitUntil: (p) => waited.push(p) }
    );
    assert.equal(waited.length, 1);
    const outcome = await waited[0];
    assert.equal(outcome.action, "dry_run");
  } finally {
    console.log = originalLog;
  }
});

for (const [status, expectedCode] of [
  [500, "GITHUB_SERVER_500"],
  [502, "GITHUB_SERVER_502"],
  [408, "GITHUB_TIMEOUT_408"],
]) {
  test(`HTTP ${status} dispatch response preserves uncertainty cooldown and increments dispatch failures`, async () => {
    const kv = createMemoryKv();
    const logger = createMemoryLogger();

    const res = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (_url, init) => {
          if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
          return makeResponse(status, { message: "ambiguous server outcome" });
        },
        now: () => DEFAULT_NOW,
        random: () => 0,
        logger,
      }
    );

    assert.equal(res.action, "ambiguous_dispatch_http");
    assert.equal(res.status, status);
    const state = kv.snapshot();
    assert.equal(state.last_error_code, expectedCode);
    assert.equal(state.consecutive_dispatch_failures, 1);
    assert.equal(state.consecutive_api_failures, 0);
    assert.ok(state.uncertain_dispatch_until);
    assert.equal(
      (Date.parse(state.uncertain_dispatch_until) - DEFAULT_NOW) / 60_000,
      15
    );
  });
}

test("successful GET does not reset consecutive_dispatch_failures; repeated dispatch failures accumulate exponential backoff; successful dispatch resets it", async () => {
  const kv = createMemoryKv();

  // Failure #1 (HTTP 500 -> 5 min backoff, 15 min uncertainty)
  const r1 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(500, { message: "err1" });
      },
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(r1.action, "ambiguous_dispatch_http");
  assert.equal(kv.snapshot().consecutive_dispatch_failures, 1);

  // T+16m (uncertainty expired): GET succeeds, then POST #2 fails (HTTP 502 -> 10 min backoff)
  const t16 = DEFAULT_NOW + 16 * 60_000;
  const r2 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t16 },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(502, { message: "err2" });
      },
      now: () => t16,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(r2.action, "ambiguous_dispatch_http");
  assert.equal(kv.snapshot().consecutive_dispatch_failures, 2);
  assert.equal((Date.parse(kv.snapshot().dispatch_backoff_until) - t16) / 60_000, 10);

  // T+32m: GET succeeds, then POST #3 fails (HTTP 503 -> 20m backoff, counter=3)
  const t32 = t16 + 16 * 60_000;
  const r3 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t32 },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(503, { message: "err3" });
      },
      now: () => t32,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(r3.action, "ambiguous_dispatch_http");
  assert.equal(kv.snapshot().consecutive_dispatch_failures, 3);
  assert.equal((Date.parse(kv.snapshot().dispatch_backoff_until) - t32) / 60_000, 20);

  // T+53m (after 20m backoff & 15m cooldown): successful dispatch resets consecutive_dispatch_failures
  const t53 = t32 + 21 * 60_000;
  const r4 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t53 },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(200, {
          workflow_run_id: 999111,
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/999111",
        });
      },
      now: () => t53,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(r4.action, "dispatched");
  assert.equal(kv.snapshot().consecutive_dispatch_failures, 0);
  assert.equal(kv.snapshot().consecutive_api_failures, 0);
  assert.equal(kv.snapshot().api_backoff_until, null);
  assert.equal(kv.snapshot().dispatch_backoff_until, null);
});

test("Link-header pagination detects active run on page 2 and prevents dispatch", async () => {
  const kv = createMemoryKv();
  const logger = createMemoryLogger();
  const urls = [];
  let postCalled = false;
  const page2Url =
    "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?branch=main&per_page=100&page=2";

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (url, init) => {
        urls.push({ url, method: init.method });
        if (init.method === "POST") {
          postCalled = true;
          return makeResponse(200, { workflow_run_id: 1 });
        }
        if (url === page2Url) {
          return makeResponse(200, {
            workflow_runs: [
              {
                id: 888222,
                head_branch: "main",
                status: "queued",
                event: "workflow_dispatch",
                created_at: "2026-12-18T11:58:00.000Z",
                html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/888222",
              },
            ],
          });
        }
        return makeResponse(
          200,
          {
            workflow_runs: [
              { id: 888200, head_branch: "main", status: "completed", conclusion: "success" },
            ],
          },
          { Link: `<${page2Url}>; rel="next", <${page2Url}&page=3>; rel="last"` }
        );
      },
      now: () => DEFAULT_NOW,
      logger,
    }
  );

  assert.equal(res.action, "skipped_active_run");
  assert.equal(res.run_id, 888222);
  assert.equal(postCalled, false);
  assert.equal(urls.length, 2);
});

test("pagination failure on page 2 fails closed and prevents dispatch", async () => {
  const kv = createMemoryKv();
  const logger = createMemoryLogger();
  let postCalled = false;
  const page2Url =
    "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?branch=main&per_page=100&page=2";

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (url, init) => {
        if (init.method === "POST") postCalled = true;
        if (url === page2Url) {
          return makeResponse(503, { message: "page 2 failed" });
        }
        return makeResponse(
          200,
          { workflow_runs: [] },
          { Link: `<${page2Url}>; rel="next"` }
        );
      },
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger,
    }
  );

  assert.equal(res.action, "run_list_http_error");
  assert.equal(postCalled, false);
  assert.equal(kv.snapshot().consecutive_api_failures, 1);
});

test("malformed tracked-run JSON fails closed, sets backoff, persists diagnostics, and prevents dispatch", async () => {
  const kv = createMemoryKv({ last_dispatched_workflow_run_id: 123456 });
  const logger = createMemoryLogger();
  let postCalled = false;

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled = true;
        return {
          ok: true,
          status: 200,
          headers: new Headers(),
          async json() {
            throw new SyntaxError("Unexpected token < in JSON");
          },
        };
      },
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger,
    }
  );

  assert.equal(res.action, "run_check_invalid_json");
  assert.equal(postCalled, false);
  const state = kv.snapshot();
  assert.equal(state.last_error_code, "GITHUB_RUN_CHECK_INVALID_JSON");
  assert.equal(state.consecutive_api_failures, 1);
  assert.ok(state.api_backoff_until);
  assert.equal(
    logger.entries.some((e) => e.parsed.event === "GITHUB_RUN_CHECK_INVALID_JSON"),
    true
  );
});

for (const [label, unsafeUrl] of [
  ["external host", "https://evil.example/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?page=2"],
  ["different repository path", "https://api.github.com/repos/attacker/other-repo/actions/workflows/oracle-a1-retry.yml/runs?page=2"],
  ["different API path", "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/dispatches"],
  ["non-HTTPS scheme", "http://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?page=2"],
  ["unexpected port", "https://api.github.com:8443/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?page=2"],
  ["embedded credentials", "https://user:pass@api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?page=2"],
  ["URL fragment", "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/workflows/oracle-a1-retry.yml/runs?page=2#frag"],
]) {
  test(`unsafe pagination Link URL (${label}) is rejected without fetching or dispatching`, async () => {
    const kv = createMemoryKv();
    const logger = createMemoryLogger();
    const called = [];

    const res = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (url, init) => {
          called.push({ url, method: init.method, redirect: init.redirect });
          assert.equal(init.redirect, "error");
          return makeResponse(
            200,
            { workflow_runs: [] },
            { Link: `<${unsafeUrl}>; rel="next"` }
          );
        },
        now: () => DEFAULT_NOW,
        random: () => 0,
        logger,
      }
    );

    assert.equal(res.action, "run_list_unsafe_pagination");
    assert.equal(called.length, 1);
    assert.equal(called[0].method, "GET");
    assert.equal(kv.snapshot().consecutive_api_failures, 1);
    assert.ok(kv.snapshot().api_backoff_until);
  });
}

for (const status of [500, 408]) {
  test(`dispatch HTTP ${status} sets dispatch backoff without blocking next eligible reconciliation GET`, async () => {
    const kv = createMemoryKv();
    const res1 = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (_url, init) => {
          assert.equal(init.redirect, "error");
          if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
          return makeResponse(status, { message: "ambiguous" });
        },
        now: () => DEFAULT_NOW,
        random: () => 0,
        logger: createMemoryLogger(),
      }
    );
    assert.equal(res1.action, "ambiguous_dispatch_http");
    assert.equal(kv.snapshot().api_backoff_until, null);
    assert.ok(kv.snapshot().dispatch_backoff_until);

    // At T+2m (inside 5m dispatch backoff), reconciliation GET STILL executes and finds the created run
    const t2 = DEFAULT_NOW + 2 * 60_000;
    let postCalled = false;
    const res2 = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: t2 },
      baseEnv(kv),
      {
        fetch: async (_url, init) => {
          if (init.method === "POST") postCalled = true;
          return makeResponse(200, {
            workflow_runs: [
              {
                id: 654321,
                head_branch: "main",
                status: "queued",
                event: "workflow_dispatch",
                created_at: "2026-12-18T12:00:02.000Z",
                html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/654321",
              },
            ],
          });
        },
        now: () => t2,
        logger: createMemoryLogger(),
      }
    );
    assert.equal(res2.action, "skipped_active_run");
    assert.equal(postCalled, false);
    assert.equal(kv.snapshot().last_dispatched_workflow_run_id, 654321);
    assert.equal(kv.snapshot().uncertain_dispatch_until, null);
    // Successful GET must not clear dispatch_backoff_until or consecutive_dispatch_failures
    assert.ok(kv.snapshot().dispatch_backoff_until);
    assert.equal(kv.snapshot().consecutive_dispatch_failures, 1);
  });
}

test("successful GET clears expired api_backoff_until without clearing active dispatch_backoff_until", async () => {
  const expiredApiBackoff = new Date(DEFAULT_NOW - 60_000).toISOString();
  const activeDispatchBackoff = new Date(DEFAULT_NOW + 25 * 60_000).toISOString();
  const kv = createMemoryKv({
    consecutive_api_failures: 2,
    api_backoff_until: expiredApiBackoff,
    consecutive_dispatch_failures: 2,
    dispatch_backoff_until: activeDispatchBackoff,
  });

  let postCalled = false;
  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled = true;
        return makeResponse(200, { workflow_runs: [] });
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );

  assert.equal(res.action, "skipped_dispatch_backoff");
  assert.equal(postCalled, false);
  const state = kv.snapshot();
  assert.equal(state.consecutive_api_failures, 0);
  assert.equal(state.api_backoff_until, null);
  assert.equal(state.dispatch_backoff_until, activeDispatchBackoff);
  assert.equal(state.consecutive_dispatch_failures, 2);
});

test("active uncertainty plus GitHub GET failure fails closed and preserves uncertainty marker", async () => {
  const futureUncertainty = new Date(DEFAULT_NOW + 12 * 60_000).toISOString();
  const kv = createMemoryKv({
    last_dispatch_attempt_at: "2026-12-18T11:57:00.000Z",
    uncertain_dispatch_until: futureUncertainty,
  });

  let postCalled = false;
  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled = true;
        return makeResponse(503, { message: "github down" });
      },
      now: () => DEFAULT_NOW,
      random: () => 0,
      logger: createMemoryLogger(),
    }
  );

  assert.equal(res.action, "run_list_http_error");
  assert.equal(postCalled, false);
  const state = kv.snapshot();
  assert.equal(state.uncertain_dispatch_until, futureUncertainty);
  assert.ok(state.api_backoff_until);
});

test("legacy KV state with backoff_until migrates conservatively without erasing active cooldown", async () => {
  const futureBackoff = new Date(DEFAULT_NOW + 20 * 60_000).toISOString();

  // Case 1: Legacy dispatch failure record migrates to dispatch_backoff_until
  const kvDispatch = createMemoryKv({
    consecutive_api_failures: 0,
    consecutive_dispatch_failures: 1,
    backoff_until: futureBackoff,
  });
  let postCalled1 = false;
  const res1 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvDispatch),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled1 = true;
        return makeResponse(200, { workflow_runs: [] });
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(res1.action, "skipped_dispatch_backoff");
  assert.equal(postCalled1, false);
  assert.equal(kvDispatch.snapshot().dispatch_backoff_until, futureBackoff);
  assert.equal(kvDispatch.snapshot().backoff_until, undefined);

  // Case 2: Ambiguous legacy record (no failure counters) conservatively sets both backoffs
  const kvAmbiguous = createMemoryKv({
    backoff_until: futureBackoff,
  });
  let fetchCalled2 = false;
  const res2 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvAmbiguous),
    {
      fetch: async () => {
        fetchCalled2 = true;
        return makeResponse(200, {});
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(res2.action, "skipped_backoff");
  assert.equal(fetchCalled2, false);
  assert.equal(kvAmbiguous.snapshot().api_backoff_until, futureBackoff);
  assert.equal(kvAmbiguous.snapshot().dispatch_backoff_until, futureBackoff);
});

test("tracked-run GET is skipped during active API backoff and uncertain dispatch remains protected", async () => {
  const activeApiBackoff = new Date(DEFAULT_NOW + 10 * 60_000).toISOString();
  const activeUncertainty = new Date(DEFAULT_NOW + 14 * 60_000).toISOString();
  const activeDispatchBackoff = new Date(DEFAULT_NOW + 20 * 60_000).toISOString();
  const kv = createMemoryKv({
    last_dispatched_workflow_run_id: 777123,
    consecutive_api_failures: 2,
    api_backoff_until: activeApiBackoff,
    consecutive_dispatch_failures: 1,
    dispatch_backoff_until: activeDispatchBackoff,
    uncertain_dispatch_until: activeUncertainty,
  });
  const logger = createMemoryLogger();
  let fetchCalled = false;

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async () => {
        fetchCalled = true;
        return makeResponse(200, {});
      },
      now: () => DEFAULT_NOW,
      logger,
    }
  );

  assert.equal(res.action, "skipped_backoff");
  assert.equal(fetchCalled, false);
  assert.equal(kv.stats().writes, 1);
  assert.equal(
    logger.entries.some((e) => e.parsed.event === "API_BACKOFF_ACTIVE"),
    true
  );

  const state = kv.snapshot();
  assert.equal(state.last_dispatched_workflow_run_id, 777123);
  assert.equal(state.uncertain_dispatch_until, activeUncertainty);
  assert.equal(state.api_backoff_until, activeApiBackoff);
  assert.equal(state.dispatch_backoff_until, activeDispatchBackoff);
  assert.equal(state.consecutive_dispatch_failures, 1);
  assert.equal(state.last_heartbeat_at, "2026-12-18T12:00:00.000Z");
});

test("after API backoff expires, tracked-run reconciliation resumes without clearing dispatch backoff and blocks immediate dispatch", async () => {
  const expiredApiBackoff = new Date(DEFAULT_NOW - 60_000).toISOString();
  const activeDispatchBackoff = new Date(DEFAULT_NOW + 25 * 60_000).toISOString();
  const kv = createMemoryKv({
    last_dispatched_workflow_run_id: 777456,
    consecutive_api_failures: 2,
    api_backoff_until: expiredApiBackoff,
    consecutive_dispatch_failures: 3,
    dispatch_backoff_until: activeDispatchBackoff,
    uncertain_dispatch_until: new Date(DEFAULT_NOW + 10 * 60_000).toISOString(),
  });
  const logger = createMemoryLogger();
  const calls = [];

  // Tracked run has completed with success; reconciliation runs first, writes permanent lock,
  // clears API failure state only, preserves dispatch failure tracking/backoff, and does NOT dispatch.
  const res1 = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kv),
    {
      fetch: async (url, init) => {
        calls.push({ url, method: init.method });
        return makeResponse(200, {
          id: 777456,
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-18T11:58:00.000Z",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/777456",
        });
      },
      now: () => DEFAULT_NOW,
      logger,
    }
  );

  assert.equal(res1.action, "provisioning_locked");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.ok(calls[0].url.endsWith("/actions/runs/777456"));

  const state = kv.snapshot();
  assert.equal(state.consecutive_api_failures, 0);
  assert.equal(state.api_backoff_until, null);
  assert.equal(state.consecutive_dispatch_failures, 3);
  assert.equal(state.dispatch_backoff_until, activeDispatchBackoff);
  assert.equal(state.last_dispatched_workflow_run_id, null);
  assert.equal(state.uncertain_dispatch_until, null);
  assert.equal(kv.snapshot(PROVISIONING_LOCK_KEY).locked, true);
});

test("permanent provisioning lock: created on success without TTL, blocks future dispatches, and does not trigger on failed runs", async () => {
  // 1. Failed tracked workflow does NOT create the lock and allows subsequent retry dispatch
  const kvFail = createMemoryKv({ last_dispatched_workflow_run_id: 901001 });
  const rFail = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvFail),
    {
      fetch: async () =>
        makeResponse(200, {
          id: 901001,
          status: "completed",
          conclusion: "failure",
          updated_at: "2026-12-18T11:59:00.000Z",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901001",
        }),
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(rFail.action, "tracked_run_completed");
  assert.equal(kvFail.snapshot(PROVISIONING_LOCK_KEY), null);

  const t5 = DEFAULT_NOW + 5 * 60_000;
  const rRetry = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t5 },
    baseEnv(kvFail),
    {
      fetch: async (_url, init) => {
        if (init.method === "GET") return makeResponse(200, { workflow_runs: [] });
        return makeResponse(200, {
          workflow_run_id: 901002,
          run_url: "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901002",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901002",
        });
      },
      now: () => t5,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(rRetry.action, "dispatched");
  assert.equal(rRetry.run_id, 901002);

  // 2. Successful completion creates permanent lock without TTL
  const t10 = DEFAULT_NOW + 10 * 60_000;
  const logSuccess = createMemoryLogger();
  const rSuccess = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t10 },
    baseEnv(kvFail),
    {
      fetch: async () =>
        makeResponse(200, {
          id: 901002,
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-18T12:09:00.000Z",
          url: "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901002",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901002",
        }),
      now: () => t10,
      logger: logSuccess,
    }
  );
  assert.equal(rSuccess.action, "provisioning_locked");
  assert.equal(rSuccess.kv_writes, 2);
  const lock = kvFail.snapshot(PROVISIONING_LOCK_KEY);
  assert.equal(lock.locked, true);
  assert.equal(lock.workflow_run_id, 901002);
  assert.equal(lock.completed_at, "2026-12-18T12:09:00.000Z");
  assert.equal(
    lock.html_url,
    "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/901002"
  );
  assert.equal(kvFail.lastPutOptions(PROVISIONING_LOCK_KEY), null);
  assert.equal(
    logSuccess.entries.some((e) => e.parsed.event === "PROVISIONING_LOCK_CREATED"),
    true
  );

  // 3. Subsequent Cron invocations stay locked and make zero GitHub API calls
  const t15 = DEFAULT_NOW + 15 * 60_000;
  let fetchCalled = false;
  const logLocked = createMemoryLogger();
  const rLocked = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t15 },
    baseEnv(kvFail),
    {
      fetch: async () => {
        fetchCalled = true;
        return makeResponse(200, {});
      },
      now: () => t15,
      logger: logLocked,
    }
  );
  assert.equal(rLocked.action, "skipped_provisioning_lock");
  assert.equal(fetchCalled, false);
  assert.equal(
    logLocked.entries.some((e) => e.parsed.event === "PROVISIONING_LOCK_ACTIVE"),
    true
  );
  assert.equal(kvFail.snapshot(PROVISIONING_LOCK_KEY).locked, true);
});

test("permanent provisioning lock: KV read failure and KV lock write failure fail closed safely", async () => {
  // 1. Lock read failure blocks GitHub API calls and dispatch
  const kvReadFail = createMemoryKv();
  kvReadFail.setFailGetKey(PROVISIONING_LOCK_KEY, true);
  let fetchRead = false;
  const resReadFail = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvReadFail),
    {
      fetch: async () => {
        fetchRead = true;
        return makeResponse(200, {});
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resReadFail.action, "aborted_lock_read_failure");
  assert.equal(fetchRead, false);

  // 2. Lock write failure retains completed run ID and retries lock persistence on next Cron without dispatching
  const kvWriteFail = createMemoryKv({ last_dispatched_workflow_run_id: 902001 });
  kvWriteFail.setFailPutKey(PROVISIONING_LOCK_KEY, true);
  let postCalled = false;
  const resWriteFail = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
    baseEnv(kvWriteFail),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled = true;
        return makeResponse(200, {
          id: 902001,
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-18T11:59:00.000Z",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/902001",
        });
      },
      now: () => DEFAULT_NOW,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resWriteFail.action, "lock_write_failed_retained_run");
  assert.equal(postCalled, false);
  assert.equal(kvWriteFail.snapshot().last_dispatched_workflow_run_id, 902001);
  assert.equal(kvWriteFail.snapshot(PROVISIONING_LOCK_KEY), null);

  // Next invocation succeeds in persisting lock once KV recovers (still never dispatches)
  kvWriteFail.setFailPutKey(PROVISIONING_LOCK_KEY, false);
  const t5 = DEFAULT_NOW + 5 * 60_000;
  const resRecovered = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: t5 },
    baseEnv(kvWriteFail),
    {
      fetch: async (_url, init) => {
        if (init.method === "POST") postCalled = true;
        return makeResponse(200, {
          id: 902001,
          status: "completed",
          conclusion: "success",
          updated_at: "2026-12-18T11:59:00.000Z",
          html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/902001",
        });
      },
      now: () => t5,
      logger: createMemoryLogger(),
    }
  );
  assert.equal(resRecovered.action, "provisioning_locked");
  assert.equal(postCalled, false);
  assert.equal(kvWriteFail.snapshot().last_dispatched_workflow_run_id, null);
  assert.equal(kvWriteFail.snapshot(PROVISIONING_LOCK_KEY).workflow_run_id, 902001);
});

for (const [label, canonicalPage2Url] of [
  [
    "canonical repository ID and numeric workflow ID",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&per_page=100&page=2",
  ],
  [
    "canonical repository ID and workflow filename",
    "https://api.github.com/repositories/1500802217/actions/workflows/oracle-a1-retry.yml/runs?branch=main&per_page=100&page=2",
  ],
]) {
  test(`pagination accepts GitHub ${label} Link URL and detects page-2 active run`, async () => {
    const kv = createMemoryKv();
    const logger = createMemoryLogger();
    const urls = [];
    let postCalled = false;

    const res = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (url, init) => {
          urls.push({ url, method: init.method });
          if (init.method === "POST") {
            postCalled = true;
            return makeResponse(200, { workflow_run_id: 1 });
          }
          if (url === canonicalPage2Url) {
            return makeResponse(200, {
              workflow_runs: [
                {
                  id: 903001,
                  head_branch: "main",
                  status: "in_progress",
                  event: "workflow_dispatch",
                  created_at: "2026-12-19T12:55:00.000Z",
                  html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/903001",
                },
              ],
            });
          }
          return makeResponse(
            200,
            {
              workflow_runs: [
                { id: 903000, head_branch: "main", status: "completed", conclusion: "failure" },
              ],
            },
            { Link: `<${canonicalPage2Url}>; rel="next"` }
          );
        },
        now: () => DEFAULT_NOW,
        logger,
      }
    );

    assert.equal(res.action, "skipped_active_run");
    assert.equal(res.run_id, 903001);
    assert.equal(postCalled, false);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].url.includes("/actions/workflows/458059435/runs?"));
    assert.equal(urls[1].url, canonicalPage2Url);
  });
}

for (const [label, unsafeUrl] of [
  [
    "wrong numeric workflow ID",
    "https://api.github.com/repositories/1500802217/actions/workflows/999999999/runs?branch=main&per_page=100&page=2",
  ],
  [
    "wrong numeric repository ID",
    "https://api.github.com/repositories/999999999/actions/workflows/458059435/runs?branch=main&per_page=100&page=2",
  ],
  [
    "extra path segment after runs",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs/extra?branch=main&per_page=100&page=2",
  ],
  [
    "unexpected query parameter",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&per_page=100&page=2&actor=attacker",
  ],
  [
    "mismatched branch query parameter",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=other&per_page=100&page=2",
  ],
  [
    "excessive per_page query parameter",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&per_page=500&page=2",
  ],
  [
    "invalid page=0 query parameter",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&per_page=100&page=0",
  ],
  [
    "duplicate query parameter",
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&page=2&page=3",
  ],
]) {
  test(`pagination security rejects ${label} and fails closed`, async () => {
    const kv = createMemoryKv();
    const logger = createMemoryLogger();
    const calls = [];

    const res = await runScheduler(
      { cron: "*/5 * * * *", scheduledTime: DEFAULT_NOW },
      baseEnv(kv),
      {
        fetch: async (url, init) => {
          calls.push({ url, method: init.method });
          return makeResponse(200, { workflow_runs: [] }, { Link: `<${unsafeUrl}>; rel="next"` });
        },
        now: () => DEFAULT_NOW,
        random: () => 0,
        logger,
      }
    );

    assert.equal(res.action, "run_list_unsafe_pagination");
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, "GET");
    assert.equal(kv.snapshot().last_error_code, "GITHUB_LIST_UNSAFE_PAGINATION_URL");
    assert.equal(kv.snapshot().consecutive_api_failures, 1);
    assert.ok(kv.snapshot().api_backoff_until);
  });
}

test("expired pagination API backoff recovers cleanly, uses numeric workflow ID, and resumes dispatch", async () => {
  const backoffExpiryMs = Date.parse("2026-12-19T12:51:04.773Z");
  const recoveryNowMs = Date.parse("2026-12-19T12:55:14.000Z");
  const kv = createMemoryKv({
    last_heartbeat_at: "2026-12-19T12:40:14.805Z",
    last_observed_workflow_run_id: 50425085970,
    last_workflow_conclusion: "failure",
    consecutive_api_failures: 13,
    last_error_code: "GITHUB_LIST_UNSAFE_PAGINATION_URL",
    last_error_at: "2026-12-19T11:50:14.973Z",
    api_backoff_until: new Date(backoffExpiryMs).toISOString(),
    dispatch_backoff_until: null,
    uncertain_dispatch_until: null,
  });
  const logger = createMemoryLogger();
  const requests = [];
  const page2Url =
    "https://api.github.com/repositories/1500802217/actions/workflows/458059435/runs?branch=main&per_page=100&page=2";

  const res = await runScheduler(
    { cron: "*/5 * * * *", scheduledTime: recoveryNowMs },
    baseEnv(kv),
    {
      fetch: async (url, init) => {
        requests.push({ url, method: init.method });
        if (init.method === "POST") {
          return makeResponse(200, {
            workflow_run_id: 504300001,
            run_url: "https://api.github.com/repos/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/504300001",
            html_url: "https://github.com/Kritansh-Tank/oci-mumbai-a1-retry/actions/runs/504300001",
          });
        }
        if (url === page2Url) {
          return makeResponse(200, {
            workflow_runs: [
              { id: 504100000, head_branch: "main", status: "completed", conclusion: "failure" },
            ],
          });
        }
        return makeResponse(
          200,
          {
            workflow_runs: [
              { id: 50425085970, head_branch: "main", status: "completed", conclusion: "failure" },
            ],
          },
          { Link: `<${page2Url}>; rel="next"` }
        );
      },
      now: () => recoveryNowMs,
      logger,
    }
  );

  assert.equal(res.action, "dispatched");
  assert.equal(res.run_id, 504300001);
  assert.equal(requests.length, 3);
  assert.ok(requests[0].url.includes("/actions/workflows/458059435/runs?branch=main&per_page=100"));
  assert.equal(requests[1].url, page2Url);
  assert.ok(requests[2].url.endsWith("/actions/workflows/458059435/dispatches"));

  const finalState = kv.snapshot();
  assert.equal(finalState.consecutive_api_failures, 0);
  assert.equal(finalState.api_backoff_until, null);
  assert.equal(finalState.last_error_code, null);
  assert.equal(finalState.last_dispatched_workflow_run_id, 504300001);
  assert.equal(kv.snapshot(PROVISIONING_LOCK_KEY), null);
});
