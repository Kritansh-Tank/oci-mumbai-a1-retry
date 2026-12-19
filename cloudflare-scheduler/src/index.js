/**
 * Cloudflare Workers Cron dispatcher for Oracle Cloud Mumbai A1.Flex provisioning.
 *
 * Responsibilities:
 * - Runs on a 5-minute Cron Trigger.
 * - Tracks heartbeat gaps, active/stale GitHub Actions runs, API backoff, and
 *   ambiguous dispatch reconciliation in Workers KV (<= 2 writes per run).
 * - Never calls OCI directly and never logs secrets.
 */

export const STATE_KEY = "scheduler-state";
export const PROVISIONING_LOCK_KEY = "provisioning-complete";
export const ACTIVE_RUN_STATUSES = new Set([
  "queued",
  "in_progress",
  "waiting",
  "requested",
  "pending",
]);
export const GITHUB_API_VERSION = "2026-03-10";
const DEFAULT_CRON = "*/5 * * * *";
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_GAP_HISTORY = 5;
const DEFAULT_MAX_RUN_LIST_PAGES = 5;

export function createDefaultState() {
  return {
    last_heartbeat_at: null,
    previous_heartbeat_at: null,
    last_successful_dispatch_at: null,
    last_dispatch_attempt_at: null,
    last_dispatched_workflow_run_id: null,
    last_dispatched_run_url: null,
    last_observed_workflow_run_id: null,
    last_observed_workflow_status: null,
    last_workflow_conclusion: null,
    last_completed_at: null,
    consecutive_api_failures: 0,
    consecutive_dispatch_failures: 0,
    api_backoff_until: null,
    dispatch_backoff_until: null,
    uncertain_dispatch_until: null,
    last_error_code: null,
    last_error_at: null,
    last_stale_run_warning_at: null,
    recent_heartbeat_gaps: [],
  };
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseOptionalNumericId(value, defaultValue = "") {
  const raw = String(value ?? defaultValue).trim();
  if (!raw) return "";
  return /^\d+$/.test(raw) ? raw : "";
}

function getConfig(env) {
  const owner = String(env.GITHUB_OWNER || "Kritansh-Tank").trim();
  const repo = String(env.GITHUB_REPO || "oci-mumbai-a1-retry").trim();
  const workflowFile = String(env.GITHUB_WORKFLOW_FILE || "oracle-a1-retry.yml").trim();
  const defaultRepoId =
    owner === "Kritansh-Tank" && repo === "oci-mumbai-a1-retry" ? "1500802217" : "";
  const defaultWorkflowId =
    owner === "Kritansh-Tank" &&
    repo === "oci-mumbai-a1-retry" &&
    workflowFile === "oracle-a1-retry.yml"
      ? "458059435"
      : "";

  return {
    owner,
    repo,
    repoId: parseOptionalNumericId(env.GITHUB_REPO_ID, defaultRepoId),
    workflowId: parseOptionalNumericId(env.GITHUB_WORKFLOW_ID, defaultWorkflowId),
    workflowFile,
    ref: String(env.GITHUB_REF || "main").trim(),
    dispatchEnabled: String(env.DISPATCH_ENABLED ?? "false").trim().toLowerCase() === "true",
    staleRunThresholdMinutes: parsePositiveInt(env.STALE_RUN_THRESHOLD_MINUTES, 15),
    staleWarningIntervalMinutes: parsePositiveInt(env.STALE_WARNING_INTERVAL_MINUTES, 30),
    uncertainCooldownMinutes: Math.max(
      15,
      parsePositiveInt(env.UNCERTAIN_DISPATCH_COOLDOWN_MINUTES, 15)
    ),
    apiBackoffBaseMinutes: parsePositiveInt(env.API_BACKOFF_BASE_MINUTES, 5),
    apiBackoffMaxMinutes: parsePositiveInt(env.API_BACKOFF_MAX_MINUTES, 60),
    heartbeatGapThresholdMinutes: parsePositiveInt(env.HEARTBEAT_GAP_THRESHOLD_MINUTES, 7),
    stateTtlSeconds: Math.max(60, parsePositiveInt(env.STATE_TTL_SECONDS, 2_592_000)),
    requestTimeoutMs: parsePositiveInt(env.GITHUB_REQUEST_TIMEOUT_MS, DEFAULT_TIMEOUT_MS),
    maxRunListPages: Math.min(10, parsePositiveInt(env.MAX_RUN_LIST_PAGES, DEFAULT_MAX_RUN_LIST_PAGES)),
  };
}

function getAllowedPaginationPaths(config) {
  const repoPrefixes = [
    `/repos/${encodeURIComponent(config.owner)}/${encodeURIComponent(config.repo)}`,
  ];
  const repoId = parseOptionalNumericId(config.repoId);
  if (repoId) {
    repoPrefixes.push(`/repositories/${repoId}`);
  }

  const workflowIdentifiers = [];
  if (config.workflowFile) {
    workflowIdentifiers.push(encodeURIComponent(config.workflowFile));
  }
  const workflowId = parseOptionalNumericId(config.workflowId);
  if (workflowId && !workflowIdentifiers.includes(workflowId)) {
    workflowIdentifiers.push(workflowId);
  }

  const paths = new Set();
  for (const prefix of repoPrefixes) {
    for (const wf of workflowIdentifiers) {
      paths.add(`${prefix}/actions/workflows/${wf}/runs`);
    }
  }
  return paths;
}

export function validateGitHubPaginationUrl(rawUrl, config) {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { valid: false, url: null, reason: "Missing pagination URL" };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return { valid: false, url: null, reason: "Malformed pagination URL" };
  }

  if (parsed.protocol !== "https:") {
    return { valid: false, url: null, reason: "Pagination URL must use HTTPS" };
  }
  if (parsed.hostname.toLowerCase() !== "api.github.com") {
    return { valid: false, url: null, reason: "Pagination host must be api.github.com" };
  }
  if (parsed.port !== "") {
    return { valid: false, url: null, reason: "Pagination URL must not specify a non-default port" };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { valid: false, url: null, reason: "Pagination URL must not contain embedded credentials" };
  }
  if (parsed.hash !== "") {
    return { valid: false, url: null, reason: "Pagination URL must not contain a fragment" };
  }

  const allowedPaths = getAllowedPaginationPaths(config);
  if (!allowedPaths.has(parsed.pathname)) {
    return { valid: false, url: null, reason: "Pagination URL path does not match expected workflow runs path" };
  }

  const seenKeys = new Set();
  for (const [key] of parsed.searchParams.entries()) {
    if (seenKeys.has(key)) {
      return { valid: false, url: null, reason: `Duplicate pagination query parameter: ${key}` };
    }
    seenKeys.add(key);
    if (key !== "branch" && key !== "per_page" && key !== "page") {
      return { valid: false, url: null, reason: `Unexpected pagination query parameter: ${key}` };
    }
  }

  const branchParam = parsed.searchParams.get("branch");
  if (branchParam !== config.ref) {
    return { valid: false, url: null, reason: "Pagination URL branch parameter does not match configured ref" };
  }

  const perPageParam = parsed.searchParams.get("per_page");
  if (perPageParam !== null) {
    if (!/^[1-9]\d*$/.test(perPageParam) || Number.parseInt(perPageParam, 10) > 100) {
      return { valid: false, url: null, reason: "Invalid pagination per_page parameter" };
    }
  }

  const pageParam = parsed.searchParams.get("page");
  if (!pageParam || !/^[1-9]\d*$/.test(pageParam)) {
    return { valid: false, url: null, reason: "Pagination URL missing valid positive page parameter" };
  }

  return { valid: true, url: parsed.href, reason: null };
}

export function parseNextLinkUrl(headers, config = null) {
  const raw = headers?.get?.("Link") ?? headers?.get?.("link");
  if (!raw) return { nextUrl: null, error: null };
  for (const part of String(raw).split(",")) {
    const match = part.match(/<([^>]+)>\s*;\s*[^"]*rel\s*=\s*"?next"?/i);
    if (match) {
      if (!config) {
        return { nextUrl: match[1], error: null };
      }
      const checked = validateGitHubPaginationUrl(match[1], config);
      if (!checked.valid) {
        return { nextUrl: null, error: checked.reason };
      }
      return { nextUrl: checked.url, error: null };
    }
  }
  return { nextUrl: null, error: null };
}

function emitLog(logger, level, payload) {
  const line = JSON.stringify(payload);
  if (level === "error" && typeof logger.error === "function") {
    logger.error(line);
  } else if (level === "warn" && typeof logger.warn === "function") {
    logger.warn(line);
  } else {
    logger.log(line);
  }
}

function parseIsoMs(iso) {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

export function parseRetryAfterSeconds(headers, nowMs = Date.now()) {
  if (!headers || typeof headers.get !== "function") return null;
  const raw = headers.get("Retry-After") ?? headers.get("retry-after");
  if (!raw) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;

  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric > 0) {
    return Math.ceil(numeric);
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const deltaSeconds = Math.ceil((targetMs - nowMs) / 1000);
    return deltaSeconds > 0 ? deltaSeconds : null;
  }
  return null;
}

export function computeExponentialBackoffMinutes(
  failures,
  baseMinutes = 5,
  maxMinutes = 60,
  randomFn = Math.random
) {
  const exponent = Math.max(0, failures - 1);
  const raw = Math.min(maxMinutes, baseMinutes * 2 ** exponent);
  const jitterMinutes = Math.min(1, Math.max(0, randomFn()));
  return Number((raw + jitterMinutes).toFixed(2));
}

export function classifyGitHubError(status, headers, config, failures, nowMs, randomFn = Math.random) {
  const retryAfterSec = parseRetryAfterSeconds(headers, nowMs);
  const rateLimitRemaining = headers?.get?.("X-RateLimit-Remaining") ?? headers?.get?.("x-ratelimit-remaining");
  const rateLimitReset = headers?.get?.("X-RateLimit-Reset") ?? headers?.get?.("x-ratelimit-reset");

  let resetSeconds = null;
  if (rateLimitReset) {
    const resetEpochSec = Number.parseInt(String(rateLimitReset).trim(), 10);
    if (Number.isFinite(resetEpochSec)) {
      const delta = resetEpochSec - Math.floor(nowMs / 1000) + 5;
      if (delta > 0) {
        resetSeconds = delta;
      }
    }
  }

  const expMinutes = computeExponentialBackoffMinutes(
    failures,
    config.apiBackoffBaseMinutes,
    config.apiBackoffMaxMinutes,
    randomFn
  );

  if (status === 401) {
    return {
      code: "GITHUB_AUTH_401",
      category: "authentication",
      delaySeconds: Math.max(1800, Math.round(expMinutes * 60)),
      hint: "Token may be invalid, revoked, or expired. Rotate GITHUB_TOKEN via npx wrangler secret put GITHUB_TOKEN.",
    };
  }

  if (status === 403) {
    if (retryAfterSec) {
      return {
        code: "GITHUB_RATE_LIMIT_403",
        category: "rate_limit",
        delaySeconds: retryAfterSec,
        hint: "GitHub secondary/primary rate limit with Retry-After header.",
      };
    }
    if (String(rateLimitRemaining ?? "").trim() === "0" && resetSeconds) {
      return {
        code: "GITHUB_RATE_LIMIT_403",
        category: "rate_limit",
        delaySeconds: resetSeconds,
        hint: "GitHub primary API rate limit exhausted until X-RateLimit-Reset.",
      };
    }
    return {
      code: "GITHUB_FORBIDDEN_403",
      category: "permissions",
      delaySeconds: Math.max(1800, Math.round(expMinutes * 60)),
      hint: "Verify fine-grained PAT has Actions (Read and write) on Kritansh-Tank/oci-mumbai-a1-retry.",
    };
  }

  if (status === 404) {
    return {
      code: "GITHUB_CONFIG_404",
      category: "configuration",
      delaySeconds: Math.max(1800, Math.round(expMinutes * 60)),
      hint: "Verify GITHUB_OWNER, GITHUB_REPO, GITHUB_WORKFLOW_FILE, and token repository scope.",
    };
  }

  if (status === 408) {
    return {
      code: "GITHUB_TIMEOUT_408",
      category: "timeout",
      delaySeconds: retryAfterSec || Math.round(expMinutes * 60),
      hint: "GitHub request timeout (408); treating dispatch outcome as ambiguous.",
    };
  }

  if (status === 422) {
    return {
      code: "GITHUB_CONFIG_422",
      category: "configuration",
      delaySeconds: Math.max(1800, Math.round(expMinutes * 60)),
      hint: "Verify GITHUB_REF and workflow_dispatch inputs match .github/workflows/oracle-a1-retry.yml.",
    };
  }

  if (status === 429) {
    return {
      code: "GITHUB_RATE_LIMIT_429",
      category: "rate_limit",
      delaySeconds: retryAfterSec || resetSeconds || Math.round(expMinutes * 60),
      hint: "Respecting GitHub HTTP 429 rate limit.",
    };
  }

  if (status >= 500) {
    return {
      code: `GITHUB_SERVER_${status}`,
      category: "transient_server",
      delaySeconds: retryAfterSec || Math.round(expMinutes * 60),
      hint: "Transient GitHub API server error; backing off exponentially.",
    };
  }

  return {
    code: `GITHUB_HTTP_${status}`,
    category: "api_error",
    delaySeconds: retryAfterSec || Math.round(expMinutes * 60),
    hint: "Unexpected GitHub REST API status.",
  };
}

function buildGitHubHeaders(token, includeJsonBody = false) {
  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": GITHUB_API_VERSION,
    "User-Agent": "oci-a1-github-dispatcher",
  };
  if (includeJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

async function fetchWithTimeout(fetchFn, url, options, timeoutMs) {
  const reqOptions = { redirect: "error", ...options };
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return fetchFn(url, { ...reqOptions, signal: AbortSignal.timeout(timeoutMs) });
  }
  return fetchFn(url, reqOptions);
}

async function readSchedulerState(kv) {
  if (!kv || typeof kv.get !== "function") {
    throw new Error("KV namespace binding SCHEDULER_STATE is not configured.");
  }
  const raw = await kv.get(STATE_KEY);
  if (raw === null || raw === undefined || raw === "") {
    return createDefaultState();
  }
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  const state = { ...createDefaultState(), ...parsed };

  // Conservatively migrate legacy shared backoff_until without erasing active cooldowns.
  if (parsed && parsed.backoff_until) {
    const legacyBackoff = parsed.backoff_until;
    const hasApiFailures = (parsed.consecutive_api_failures || 0) > 0;
    const hasDispatchFailures = (parsed.consecutive_dispatch_failures || 0) > 0;
    if (!state.api_backoff_until && (hasApiFailures || !hasDispatchFailures)) {
      state.api_backoff_until = legacyBackoff;
    }
    if (!state.dispatch_backoff_until && (hasDispatchFailures || !hasApiFailures)) {
      state.dispatch_backoff_until = legacyBackoff;
    }
    delete state.backoff_until;
  }

  return state;
}

async function writeSchedulerState(kv, state, ttlSeconds) {
  if (!kv || typeof kv.put !== "function") {
    throw new Error("KV namespace binding SCHEDULER_STATE is not configured.");
  }
  await kv.put(STATE_KEY, JSON.stringify(state), { expirationTtl: ttlSeconds });
}

async function readProvisioningLock(kv) {
  if (!kv || typeof kv.get !== "function") {
    throw new Error("KV namespace binding SCHEDULER_STATE is not configured.");
  }
  const raw = await kv.get(PROVISIONING_LOCK_KEY);
  if (raw === null || raw === undefined || raw === "") {
    return null;
  }
  const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Corrupt provisioning lock record in KV.");
  }
  return parsed;
}

async function writeProvisioningLock(kv, lockRecord) {
  if (!kv || typeof kv.put !== "function") {
    throw new Error("KV namespace binding SCHEDULER_STATE is not configured.");
  }
  // Intentionally omit expirationTtl so the provisioning-success lock persists permanently.
  await kv.put(PROVISIONING_LOCK_KEY, JSON.stringify(lockRecord));
}

function evaluateStaleRun(run, state, config, nowMs, executedAt, logger) {
  if (!run || run.status !== "queued") {
    return false;
  }
  const createdMs = parseIsoMs(run.created_at);
  if (createdMs === null) {
    return false;
  }
  const ageMinutes = Math.floor((nowMs - createdMs) / 60_000);
  if (ageMinutes < config.staleRunThresholdMinutes) {
    return false;
  }

  const lastWarnMs = parseIsoMs(state.last_stale_run_warning_at);
  const minutesSinceWarning =
    lastWarnMs === null ? Number.POSITIVE_INFINITY : (nowMs - lastWarnMs) / 60_000;

  if (minutesSinceWarning >= config.staleWarningIntervalMinutes) {
    emitLog(logger, "warn", {
      event: "STALE_QUEUED_RUN",
      run_id: run.id,
      status: run.status,
      age_minutes: ageMinutes,
      threshold_minutes: config.staleRunThresholdMinutes,
      html_url: run.html_url || null,
      action: "none_taken_manual_inspection_required",
      remediation:
        "Open the GitHub Actions run URL, inspect runner availability, and cancel manually only after confirming it is genuinely stuck.",
    });
    state.last_stale_run_warning_at = executedAt;
  }
  return true;
}

function recordFailure(state, target, status, headers, config, nowMs, executedAt, randomFn) {
  const counterKey = target === "dispatch" ? "consecutive_dispatch_failures" : "consecutive_api_failures";
  const backoffKey = target === "dispatch" ? "dispatch_backoff_until" : "api_backoff_until";
  const failures = (state[counterKey] || 0) + 1;
  const info = classifyGitHubError(status, headers, config, failures, nowMs, randomFn);
  state[counterKey] = failures;
  state.last_error_code = info.code;
  state.last_error_at = executedAt;
  state[backoffKey] = new Date(nowMs + info.delaySeconds * 1000).toISOString();
  return info;
}

function recordTransientFailure(state, target, errorCode, config, nowMs, executedAt, randomFn) {
  const counterKey = target === "dispatch" ? "consecutive_dispatch_failures" : "consecutive_api_failures";
  const backoffKey = target === "dispatch" ? "dispatch_backoff_until" : "api_backoff_until";
  const failures = (state[counterKey] || 0) + 1;
  const delayMin = computeExponentialBackoffMinutes(
    failures,
    config.apiBackoffBaseMinutes,
    config.apiBackoffMaxMinutes,
    randomFn
  );
  state[counterKey] = failures;
  state.last_error_code = errorCode;
  state.last_error_at = executedAt;
  state[backoffKey] = new Date(nowMs + delayMin * 60_000).toISOString();
  return delayMin;
}

export async function runScheduler(controller, env, deps = {}) {
  const fetchFn = deps.fetch || globalThis.fetch;
  const nowFn = deps.now || (() => Date.now());
  const randomFn = deps.random || Math.random;
  const logger = deps.logger || console;

  const config = getConfig(env);
  const nowMs = nowFn();
  const executedAt = new Date(nowMs).toISOString();
  const scheduledMs =
    typeof controller?.scheduledTime === "number" ? controller.scheduledTime : nowMs;
  const scheduledAt = new Date(scheduledMs).toISOString();
  const cron = controller?.cron || DEFAULT_CRON;

  let state = null;
  let kvAvailable = true;
  try {
    state = await readSchedulerState(env.SCHEDULER_STATE);
  } catch (err) {
    kvAvailable = false;
    emitLog(logger, "error", {
      event: "KV_STATE_UNAVAILABLE",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      dispatch_enabled: config.dispatchEnabled,
      error: err?.message || "Failed to read KV state",
    });

    if (config.dispatchEnabled) {
      return { action: "aborted_kv_unavailable", kv_writes: 0 };
    }
    state = createDefaultState();
  }

  let kvWrites = 0;
  const saveStateOnce = async () => {
    if (!kvAvailable) return false;
    try {
      await writeSchedulerState(env.SCHEDULER_STATE, state, config.stateTtlSeconds);
      kvWrites += 1;
      return true;
    } catch (err) {
      emitLog(logger, "error", {
        event: "KV_WRITE_FAILED",
        cron,
        executed_at: executedAt,
        error: err?.message || "Failed to persist KV state",
      });
      return false;
    }
  };

  // Heartbeat & gap detection (in-memory until flushed)
  const previousHeartbeat = state.last_heartbeat_at;
  const prevMs = parseIsoMs(previousHeartbeat);
  if (prevMs !== null) {
    const gapMinutes = Math.round((nowMs - prevMs) / 60_000);
    if (gapMinutes > config.heartbeatGapThresholdMinutes) {
      const gapRecord = {
        event: "scheduler_gap_detected",
        previous_heartbeat: previousHeartbeat,
        current_heartbeat: executedAt,
        gap_minutes: gapMinutes,
        cron,
      };
      emitLog(logger, "warn", gapRecord);
      const history = Array.isArray(state.recent_heartbeat_gaps)
        ? state.recent_heartbeat_gaps
        : [];
      state.recent_heartbeat_gaps = [
        ...history,
        {
          previous_heartbeat: previousHeartbeat,
          current_heartbeat: executedAt,
          gap_minutes: gapMinutes,
        },
      ].slice(-MAX_GAP_HISTORY);
    }
  }
  state.previous_heartbeat_at = previousHeartbeat;
  state.last_heartbeat_at = executedAt;

  // Stage 1: Dry-run mode
  if (!config.dispatchEnabled) {
    const persisted = await saveStateOnce();
    emitLog(logger, "log", {
      event: "scheduler_heartbeat",
      mode: "dry_run",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      dispatch_enabled: false,
      kv_persisted: persisted,
      result: "success",
    });
    return { action: "dry_run", kv_writes: kvWrites };
  }

  // Stage 2: Live mode requires GITHUB_TOKEN
  const token = String(env.GITHUB_TOKEN || "").trim();
  if (!token) {
    emitLog(logger, "error", {
      event: "MISSING_GITHUB_TOKEN",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      result: "skipped_dispatch",
    });
    await saveStateOnce();
    return { action: "missing_token", kv_writes: kvWrites };
  }

  const baseRepoUrl = `https://api.github.com/repos/${config.owner}/${config.repo}`;

  // Step 4b: Check permanent provisioning-success lock before any GitHub API call or dispatch
  let provisioningLock = null;
  try {
    provisioningLock = await readProvisioningLock(env.SCHEDULER_STATE);
  } catch (err) {
    emitLog(logger, "error", {
      event: "PROVISIONING_LOCK_READ_FAILED",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      error: err?.message || "Failed to read provisioning lock",
    });
    return { action: "aborted_lock_read_failure", kv_writes: kvWrites };
  }

  if (provisioningLock && provisioningLock.locked === true) {
    await saveStateOnce();
    emitLog(logger, "log", {
      event: "PROVISIONING_LOCK_ACTIVE",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      workflow_run_id: provisioningLock.workflow_run_id || null,
      completed_at: provisioningLock.completed_at || null,
      html_url: provisioningLock.html_url || null,
      note: "Permanent provisioning-success lock is active; skipping GitHub dispatch.",
    });
    return {
      action: "skipped_provisioning_lock",
      run_id: provisioningLock.workflow_run_id || null,
      kv_writes: kvWrites,
    };
  }

  // Step 5: Respect GitHub GET API backoff before making any GitHub GET or dispatch request
  const apiBackoffMs = parseIsoMs(state.api_backoff_until);
  if (apiBackoffMs !== null && nowMs < apiBackoffMs) {
    emitLog(logger, "warn", {
      event: "API_BACKOFF_ACTIVE",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      api_backoff_until: state.api_backoff_until,
      uncertain_dispatch_until: state.uncertain_dispatch_until,
      consecutive_api_failures: state.consecutive_api_failures,
      consecutive_dispatch_failures: state.consecutive_dispatch_failures,
      last_error_code: state.last_error_code,
    });
    await saveStateOnce();
    return { action: "skipped_backoff", kv_writes: kvWrites };
  }

  // Step 6: Reconcile any previously tracked active workflow run
  const trackedRunId = state.last_dispatched_workflow_run_id;
  if (trackedRunId) {
    let runResp;
    try {
      runResp = await fetchWithTimeout(
        fetchFn,
        `${baseRepoUrl}/actions/runs/${trackedRunId}`,
        { method: "GET", headers: buildGitHubHeaders(token) },
        config.requestTimeoutMs
      );
    } catch (err) {
      recordTransientFailure(
        state,
        "api",
        "GITHUB_RUN_CHECK_NETWORK_ERROR",
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_CHECK_FAILED",
        run_id: trackedRunId,
        error: err?.message || "Network error",
        api_backoff_until: state.api_backoff_until,
      });
      await saveStateOnce();
      return { action: "run_check_failed", kv_writes: kvWrites };
    }

    if (!runResp.ok) {
      const info = recordFailure(
        state,
        "api",
        runResp.status,
        runResp.headers,
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_CHECK_HTTP_ERROR",
        run_id: trackedRunId,
        status: runResp.status,
        error_code: info.code,
        api_backoff_until: state.api_backoff_until,
        hint: info.hint,
      });
      await saveStateOnce();
      return { action: "run_check_http_error", kv_writes: kvWrites };
    }

    let trackedRun = null;
    try {
      trackedRun = await runResp.json();
    } catch {
      trackedRun = null;
    }

    if (!trackedRun || typeof trackedRun !== "object" || typeof trackedRun.status !== "string") {
      recordTransientFailure(
        state,
        "api",
        "GITHUB_RUN_CHECK_INVALID_JSON",
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_CHECK_INVALID_JSON",
        run_id: trackedRunId,
        api_backoff_until: state.api_backoff_until,
      });
      await saveStateOnce();
      return { action: "run_check_invalid_json", kv_writes: kvWrites };
    }

    // Successful GET clears only GET-API failure tracking, never dispatch backoff/failures.
    state.consecutive_api_failures = 0;
    state.api_backoff_until = null;
    state.last_observed_workflow_run_id = trackedRun.id;
    state.last_observed_workflow_status = trackedRun.status;
    state.last_workflow_conclusion = trackedRun.conclusion ?? null;

    if (trackedRun.status === "completed") {
      if (trackedRun.conclusion === "success") {
        const lockRecord = {
          locked: true,
          completed_at: trackedRun.updated_at || executedAt,
          recorded_at: executedAt,
          workflow_run_id: trackedRun.id,
          run_url: trackedRun.url || `${baseRepoUrl}/actions/runs/${trackedRun.id}`,
          html_url: trackedRun.html_url || null,
          workflow_id: config.workflowId || null,
          workflow_file: config.workflowFile,
          ref: config.ref,
          note: "Oracle Always Free A1.Flex provisioning succeeded (launch accepted or existing instance confirmed). Does not indicate Immich is installed.",
        };
        try {
          await writeProvisioningLock(env.SCHEDULER_STATE, lockRecord);
          kvWrites += 1;
        } catch (err) {
          // Retain last_dispatched_workflow_run_id so the next Cron invocation retries lock persistence.
          state.last_dispatched_workflow_run_id = trackedRun.id;
          state.last_error_code = "KV_LOCK_WRITE_FAILED";
          state.last_error_at = executedAt;
          emitLog(logger, "error", {
            event: "PROVISIONING_LOCK_WRITE_FAILED",
            run_id: trackedRun.id,
            error: err?.message || "Failed to write provisioning lock",
          });
          await saveStateOnce();
          return {
            action: "lock_write_failed_retained_run",
            run_id: trackedRun.id,
            kv_writes: kvWrites,
          };
        }

        state.last_dispatched_workflow_run_id = null;
        state.uncertain_dispatch_until = null;
        state.last_stale_run_warning_at = null;
        state.last_completed_at = trackedRun.updated_at || executedAt;
        emitLog(logger, "log", {
          event: "PROVISIONING_LOCK_CREATED",
          run_id: trackedRun.id,
          completed_at: lockRecord.completed_at,
          html_url: lockRecord.html_url,
          note: "Tracked workflow succeeded; permanent provisioning lock persisted without TTL.",
        });
        await saveStateOnce();
        return { action: "provisioning_locked", run_id: trackedRun.id, kv_writes: kvWrites };
      }

      state.last_dispatched_workflow_run_id = null;
      state.uncertain_dispatch_until = null;
      state.last_stale_run_warning_at = null;
      state.last_completed_at = trackedRun.updated_at || executedAt;
      emitLog(logger, "warn", {
        event: "TRACKED_RUN_COMPLETED",
        run_id: trackedRun.id,
        conclusion: trackedRun.conclusion ?? "unknown",
        updated_at: trackedRun.updated_at || executedAt,
        html_url: trackedRun.html_url || null,
        note: "Workflow completed without success; permanent lock not created so the next Cron invocation may retry.",
      });
      await saveStateOnce();
      return { action: "tracked_run_completed", run_id: trackedRun.id, kv_writes: kvWrites };
    }

    if (ACTIVE_RUN_STATUSES.has(trackedRun.status)) {
      state.uncertain_dispatch_until = null;
      evaluateStaleRun(trackedRun, state, config, nowMs, executedAt, logger);
      emitLog(logger, "log", {
        event: "DISPATCH_SKIPPED_TRACKED_RUN_ACTIVE",
        run_id: trackedRun.id,
        workflow_event: trackedRun.event || null,
        status: trackedRun.status,
        created_at: trackedRun.created_at || null,
        html_url: trackedRun.html_url || null,
      });
      await saveStateOnce();
      return { action: "skipped_active_tracked_run", run_id: trackedRun.id, kv_writes: kvWrites };
    }
  }

  // Step 7: Query GitHub for recent workflow runs on target branch with bounded, validated Link pagination
  const workflowIdentifier = config.workflowId || config.workflowFile;
  let nextUrl = `${baseRepoUrl}/actions/workflows/${encodeURIComponent(
    workflowIdentifier
  )}/runs?branch=${encodeURIComponent(config.ref)}&per_page=100`;
  const branchRuns = [];
  let activeRun = null;
  let pagesFetched = 0;

  while (nextUrl && pagesFetched < config.maxRunListPages) {
    pagesFetched += 1;
    let listResp;
    try {
      listResp = await fetchWithTimeout(
        fetchFn,
        nextUrl,
        { method: "GET", headers: buildGitHubHeaders(token) },
        config.requestTimeoutMs
      );
    } catch (err) {
      recordTransientFailure(
        state,
        "api",
        "GITHUB_LIST_NETWORK_ERROR",
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_LIST_FAILED",
        page: pagesFetched,
        error: err?.message || "Network error",
        api_backoff_until: state.api_backoff_until,
      });
      await saveStateOnce();
      return { action: "run_list_failed", kv_writes: kvWrites };
    }

    if (!listResp.ok) {
      const info = recordFailure(
        state,
        "api",
        listResp.status,
        listResp.headers,
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_LIST_HTTP_ERROR",
        page: pagesFetched,
        status: listResp.status,
        error_code: info.code,
        api_backoff_until: state.api_backoff_until,
        hint: info.hint,
      });
      await saveStateOnce();
      return { action: "run_list_http_error", kv_writes: kvWrites };
    }

    let listJson = null;
    try {
      listJson = await listResp.json();
    } catch {
      listJson = null;
    }

    if (!listJson || !Array.isArray(listJson.workflow_runs)) {
      recordTransientFailure(
        state,
        "api",
        "GITHUB_LIST_INVALID_JSON",
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_LIST_INVALID_JSON",
        page: pagesFetched,
        api_backoff_until: state.api_backoff_until,
      });
      await saveStateOnce();
      return { action: "run_list_invalid_json", kv_writes: kvWrites };
    }

    for (const run of listJson.workflow_runs) {
      if (run && run.head_branch === config.ref) {
        branchRuns.push(run);
        if (!activeRun && ACTIVE_RUN_STATUSES.has(run.status)) {
          activeRun = run;
        }
      }
    }

    if (activeRun) {
      nextUrl = null;
      break;
    }
    const linkResult = parseNextLinkUrl(listResp.headers, config);
    if (linkResult.error) {
      recordTransientFailure(
        state,
        "api",
        "GITHUB_LIST_UNSAFE_PAGINATION_URL",
        config,
        nowMs,
        executedAt,
        randomFn
      );
      emitLog(logger, "error", {
        event: "GITHUB_RUN_LIST_UNSAFE_PAGINATION",
        page: pagesFetched,
        reason: linkResult.error,
        api_backoff_until: state.api_backoff_until,
      });
      await saveStateOnce();
      return { action: "run_list_unsafe_pagination", kv_writes: kvWrites };
    }
    nextUrl = linkResult.nextUrl;
  }

  // Successful GET clears only GET-API failure tracking, never consecutive_dispatch_failures or dispatch_backoff_until.
  state.consecutive_api_failures = 0;
  state.api_backoff_until = null;

  if (!activeRun && nextUrl) {
    emitLog(logger, "warn", {
      event: "RUN_LIST_PAGINATION_TRUNCATED",
      pages_fetched: pagesFetched,
      max_pages: config.maxRunListPages,
      note: "Additional run pages exist; failing closed instead of dispatching.",
    });
    await saveStateOnce();
    return { action: "run_list_truncated", kv_writes: kvWrites };
  }

  const uncertainUntilMs = parseIsoMs(state.uncertain_dispatch_until);
  const uncertaintyActive = uncertainUntilMs !== null && nowMs < uncertainUntilMs;

  if (activeRun) {
    state.last_observed_workflow_run_id = activeRun.id;
    state.last_observed_workflow_status = activeRun.status;
    state.last_workflow_conclusion = activeRun.conclusion ?? null;
    if (uncertaintyActive) {
      state.last_dispatched_workflow_run_id = activeRun.id;
      state.last_dispatched_run_url = activeRun.html_url || null;
      state.uncertain_dispatch_until = null;
      emitLog(logger, "log", {
        event: "UNCERTAIN_DISPATCH_RECONCILED",
        run_id: activeRun.id,
        status: activeRun.status,
        html_url: activeRun.html_url || null,
      });
    }
    evaluateStaleRun(activeRun, state, config, nowMs, executedAt, logger);
    emitLog(logger, "log", {
      event: "DISPATCH_SKIPPED_ACTIVE_RUN",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      run_id: activeRun.id,
      workflow_event: activeRun.event || null,
      status: activeRun.status,
      created_at: activeRun.created_at || null,
      html_url: activeRun.html_url || null,
    });
    await saveStateOnce();
    return { action: "skipped_active_run", run_id: activeRun.id, kv_writes: kvWrites };
  }

  // If previous dispatch was uncertain, check whether a recent completed run appeared after attempt
  const attemptMs = parseIsoMs(state.last_dispatch_attempt_at);
  if (uncertaintyActive) {
    const matchedCompleted =
      attemptMs !== null
        ? branchRuns.find((run) => {
            const createdMs = parseIsoMs(run.created_at);
            return createdMs !== null && createdMs >= attemptMs - 5_000;
          })
        : null;

    if (matchedCompleted) {
      state.last_observed_workflow_run_id = matchedCompleted.id;
      state.last_observed_workflow_status = matchedCompleted.status;
      state.last_workflow_conclusion = matchedCompleted.conclusion ?? null;
      state.last_completed_at = matchedCompleted.updated_at || executedAt;
      state.uncertain_dispatch_until = null;
      emitLog(logger, "log", {
        event: "UNCERTAIN_DISPATCH_RECONCILED_COMPLETED",
        run_id: matchedCompleted.id,
        conclusion: matchedCompleted.conclusion ?? null,
        html_url: matchedCompleted.html_url || null,
      });
      await saveStateOnce();
      return { action: "reconciled_completed_run", run_id: matchedCompleted.id, kv_writes: kvWrites };
    }

    emitLog(logger, "warn", {
      event: "UNCERTAIN_DISPATCH_COOLDOWN_ACTIVE",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      uncertain_dispatch_until: state.uncertain_dispatch_until,
    });
    await saveStateOnce();
    return { action: "skipped_uncertain_cooldown", kv_writes: kvWrites };
  }

  // Cooldown expired and fresh run-list confirmed no active run exists
  state.uncertain_dispatch_until = null;
  state.last_stale_run_warning_at = null;

  if (branchRuns[0]) {
    state.last_observed_workflow_run_id = branchRuns[0].id;
    state.last_observed_workflow_status = branchRuns[0].status;
    state.last_workflow_conclusion = branchRuns[0].conclusion ?? null;
  }

  // Step 9: Check dispatch backoff AFTER reconciliation and uncertainty checks
  const dispatchBackoffMs = parseIsoMs(state.dispatch_backoff_until);
  if (dispatchBackoffMs !== null && nowMs < dispatchBackoffMs) {
    emitLog(logger, "warn", {
      event: "DISPATCH_BACKOFF_ACTIVE",
      cron,
      scheduled_at: scheduledAt,
      executed_at: executedAt,
      dispatch_backoff_until: state.dispatch_backoff_until,
      consecutive_dispatch_failures: state.consecutive_dispatch_failures,
      last_error_code: state.last_error_code,
    });
    await saveStateOnce();
    return { action: "skipped_dispatch_backoff", kv_writes: kvWrites };
  }

  // Step 10: Pre-dispatch KV write (Write #1 of max 2) — fail closed if unable to persist
  state.last_dispatch_attempt_at = executedAt;
  state.uncertain_dispatch_until = new Date(
    nowMs + config.uncertainCooldownMinutes * 60_000
  ).toISOString();

  const preDispatchPersisted = await saveStateOnce();
  if (!preDispatchPersisted) {
    emitLog(logger, "error", {
      event: "ABORTED_PRE_DISPATCH_KV_FAILURE",
      cron,
      executed_at: executedAt,
    });
    return { action: "aborted_pre_dispatch_kv_failure", kv_writes: kvWrites };
  }

  // Step 11: Dispatch workflow via GitHub REST API
  const dispatchUrl = `${baseRepoUrl}/actions/workflows/${encodeURIComponent(
    workflowIdentifier
  )}/dispatches`;

  let dispatchResp;
  try {
    dispatchResp = await fetchWithTimeout(
      fetchFn,
      dispatchUrl,
      {
        method: "POST",
        headers: buildGitHubHeaders(token, true),
        body: JSON.stringify({
          ref: config.ref,
          inputs: {
            trigger_source: "cloudflare-worker",
          },
        }),
      },
      config.requestTimeoutMs
    );
  } catch (err) {
    recordTransientFailure(
      state,
      "dispatch",
      "DISPATCH_NETWORK_ERROR",
      config,
      nowMs,
      executedAt,
      randomFn
    );
    emitLog(logger, "error", {
      event: "AMBIGUOUS_DISPATCH_OUTCOME",
      reason: "network_or_timeout",
      error: err?.message || "Dispatch request failed",
      uncertain_dispatch_until: state.uncertain_dispatch_until,
      dispatch_backoff_until: state.dispatch_backoff_until,
      consecutive_dispatch_failures: state.consecutive_dispatch_failures,
    });
    await saveStateOnce();
    return { action: "ambiguous_dispatch_network", kv_writes: kvWrites };
  }

  if (dispatchResp.ok) {
    let payload = null;
    try {
      payload = await dispatchResp.json();
    } catch {
      payload = null;
    }

    const runId = payload?.workflow_run_id;
    if (Number.isInteger(runId) && runId > 0) {
      state.last_successful_dispatch_at = executedAt;
      state.last_dispatched_workflow_run_id = runId;
      state.last_dispatched_run_url = payload.html_url || payload.run_url || null;
      state.last_observed_workflow_run_id = runId;
      state.last_observed_workflow_status = "queued";
      state.last_workflow_conclusion = null;
      state.uncertain_dispatch_until = null;
      state.last_stale_run_warning_at = null;
      state.consecutive_api_failures = 0;
      state.consecutive_dispatch_failures = 0;
      state.api_backoff_until = null;
      state.dispatch_backoff_until = null;
      state.last_error_code = null;
      state.last_error_at = null;

      await saveStateOnce();
      emitLog(logger, "log", {
        event: "WORKFLOW_DISPATCHED",
        cron,
        scheduled_at: scheduledAt,
        executed_at: executedAt,
        workflow_run_id: runId,
        html_url: payload.html_url || null,
        run_url: payload.run_url || null,
      });
      return { action: "dispatched", run_id: runId, kv_writes: kvWrites };
    }

    // Unexpected 2xx without valid workflow_run_id -> treat as ambiguous
    recordTransientFailure(
      state,
      "dispatch",
      `AMBIGUOUS_DISPATCH_HTTP_${dispatchResp.status}`,
      config,
      nowMs,
      executedAt,
      randomFn
    );
    emitLog(logger, "warn", {
      event: "AMBIGUOUS_DISPATCH_OUTCOME",
      reason: "missing_workflow_run_id",
      status: dispatchResp.status,
      uncertain_dispatch_until: state.uncertain_dispatch_until,
      dispatch_backoff_until: state.dispatch_backoff_until,
      consecutive_dispatch_failures: state.consecutive_dispatch_failures,
    });
    await saveStateOnce();
    return { action: "ambiguous_dispatch_response", kv_writes: kvWrites };
  }

  // HTTP 5xx or HTTP 408 from POST may have created a run -> keep uncertainty cooldown intact
  if (dispatchResp.status >= 500 || dispatchResp.status === 408) {
    const info = recordFailure(
      state,
      "dispatch",
      dispatchResp.status,
      dispatchResp.headers,
      config,
      nowMs,
      executedAt,
      randomFn
    );
    emitLog(logger, "error", {
      event: "AMBIGUOUS_DISPATCH_OUTCOME",
      reason: dispatchResp.status === 408 ? "http_408_timeout" : "http_5xx_server_error",
      status: dispatchResp.status,
      error_code: info.code,
      category: info.category,
      uncertain_dispatch_until: state.uncertain_dispatch_until,
      dispatch_backoff_until: state.dispatch_backoff_until,
      consecutive_dispatch_failures: state.consecutive_dispatch_failures,
      hint: info.hint,
    });
    await saveStateOnce();
    return { action: "ambiguous_dispatch_http", status: dispatchResp.status, kv_writes: kvWrites };
  }

  // Deterministic non-ambiguous 4xx rejection (e.g. 401, 403, 404, 422, 429) -> clear uncertainty
  state.uncertain_dispatch_until = null;
  const info = recordFailure(
    state,
    "dispatch",
    dispatchResp.status,
    dispatchResp.headers,
    config,
    nowMs,
    executedAt,
    randomFn
  );
  emitLog(logger, "error", {
    event: "WORKFLOW_DISPATCH_HTTP_ERROR",
    status: dispatchResp.status,
    error_code: info.code,
    category: info.category,
    dispatch_backoff_until: state.dispatch_backoff_until,
    consecutive_dispatch_failures: state.consecutive_dispatch_failures,
    hint: info.hint,
  });
  await saveStateOnce();
  return { action: "dispatch_http_error", status: dispatchResp.status, kv_writes: kvWrites };
}

export default {
  async scheduled(controller, env, ctx) {
    const task = runScheduler(controller, env);
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(task);
    }
    return task;
  },
};
