# Cloudflare Workers Cron Dispatcher (`oci-a1-github-dispatcher`)

Dispatches the GitHub Actions workflow `.github/workflows/oracle-a1-retry.yml` via a `*/5 * * * *` Cloudflare Cron Trigger without running OCI provisioning directly on Cloudflare.

```text
Cloudflare Cron Trigger (*/5 * * * * UTC)
  └─▶ Cloudflare Worker (oci-a1-github-dispatcher)
        ├─ Reads/writes state in Workers KV (SCHEDULER_STATE)
        └─ GitHub REST API (X-GitHub-Api-Version: 2026-03-10)
              └─▶ workflow_dispatch (trigger_source=cloudflare-worker)
                    └─▶ retry_launch.py ─▶ Oracle Cloud ap-mumbai-1 (A1.Flex)
```

## Why replace GitHub Actions native `schedule`?
GitHub Actions scheduled workflows (`on.schedule`) are best-effort and are frequently delayed or dropped under load. Cloudflare Workers Cron Triggers are also an independent **best-effort** scheduler—they do not guarantee perfectly punctual 5-minute execution under every platform condition—but moving scheduling out of GitHub decouples trigger initiation from GitHub's cron queue while heartbeat gap diagnostics (`scheduler_gap_detected` after > 7 minutes) surface any missed or delayed executions. All OCI credentials, Always Free guardrails, retry jitter, and Gmail SMTP notifications remain inside GitHub Actions and `retry_launch.py`.

## Prerequisites
- Free Cloudflare account (Workers Free plan + Workers KV; no paid plan or billing upgrade required).
- Node.js 20+ (verified locally with Node.js `v26.12.1`) and Wrangler CLI (`npx wrangler`).
- GitHub fine-grained Personal Access Token scoped only to `Kritansh-Tank/oci-mumbai-a1-retry`.

## 1. Create the Workers KV namespace
From Windows PowerShell inside `cloudflare-scheduler`:

```powershell
cd cloudflare-scheduler
npx wrangler login
npx wrangler kv namespace create OCI_SCHEDULER_STATE
```

Copy the exact namespace `id` printed by Wrangler into `cloudflare-scheduler/wrangler.jsonc` under `kv_namespaces[0].id` (replacing `REPLACE_WITH_OCI_SCHEDULER_STATE_KV_NAMESPACE_ID`).

## 2. Create the GitHub fine-grained Personal Access Token
1. In GitHub, open **Settings → Developer settings → Personal access tokens → Fine-grained tokens → Generate new token**.
2. Set:
   - **Resource owner:** `Kritansh-Tank`
   - **Repository access:** **Only select repositories** → `oci-mumbai-a1-retry`
   - **Repository permissions:**
     - **Actions:** **Read and write**
     - Leave **Contents**, **Administration**, and all other permissions set to **No access**.
3. Copy the generated token and store it directly as a Wrangler secret (never in Git, `wrangler.jsonc`, `.env`, or logs):

```powershell
npx wrangler secret put GITHUB_TOKEN
```

### Rotating an expiring or revoked token
Generate a replacement fine-grained PAT with the exact same **Actions: Read and write** scope on `Kritansh-Tank/oci-mumbai-a1-retry` and run:

```powershell
npx wrangler secret put GITHUB_TOKEN
```

## 3. Phase A — Dry-run deployment
`wrangler.jsonc` starts with `"DISPATCH_ENABLED": "false"` and `"workers_dev": false` (no HTTP endpoint exposed):

```powershell
cd cloudflare-scheduler
node --test test/worker.test.js
npx wrangler deploy
```

During dry-run:
- Every 5 minutes, the Worker logs structured JSON (`event: "scheduler_heartbeat"`, `mode: "dry_run"`) and updates `scheduler-state` in KV (1 KV write/run).
- No GitHub API dispatch calls are made, `GITHUB_TOKEN` is not required, and GitHub's native `2/5 * * * *` schedule continues running normally.
- Inspect live logs and Cron execution history in the **Cloudflare Dashboard → Workers & Pages → `oci-a1-github-dispatcher` → Metrics / Logs / Triggers**.

## 4. Phase B — Final cutover (only after Phase A verification)
1. **Remove GitHub's native `schedule` block** in `.github/workflows/oracle-a1-retry.yml`, keeping `workflow_dispatch` and `trigger_source`:
   ```yaml
   on:
     workflow_dispatch:
       inputs:
         trigger_source:
           description: Source that initiated this provisioning run.
           type: string
           required: false
           default: manual
   ```
   *(Remove the `schedule:` and `- cron: '2/5 * * * *'` lines; keep `concurrency`, `timeout-minutes: 6`, and all env/secrets unchanged.)*
2. Commit and push the workflow change to `main`.
3. In `cloudflare-scheduler/wrangler.jsonc`, change `"DISPATCH_ENABLED": "false"` to `"DISPATCH_ENABLED": "true"` and redeploy:
   ```powershell
   npx wrangler deploy
   ```
4. Watch the next Cron invocation in Cloudflare logs (`WORKFLOW_DISPATCHED` with `workflow_run_id` and `html_url`) and confirm the GitHub Actions run displays `Trigger source: cloudflare-worker`.

## 5. Rollback procedure
1. Set `"DISPATCH_ENABLED": "false"` in `cloudflare-scheduler/wrangler.jsonc` and run `npx wrangler deploy`.
2. Restore the `schedule:` block (`- cron: '2/5 * * * *'`) in `.github/workflows/oracle-a1-retry.yml`, commit, and push to `main`.
3. Manual `workflow_dispatch` remains available at any time from the GitHub **Actions** tab.

## 6. Reliability & recovery mechanics
- **Run ID tracking:** `POST .../dispatches` expects HTTP `200` with `workflow_run_id`, `run_url`, and `html_url` (`X-GitHub-Api-Version: 2026-03-10`). Subsequent invocations check `GET /actions/runs/{run_id}` until `completed`.
- **Active-run protection:** Before dispatching, the Worker checks `GET /actions/workflows/oracle-a1-retry.yml/runs?branch=main&per_page=100` (and follows GitHub `Link` `rel="next"` pagination up to `MAX_RUN_LIST_PAGES`, defaulting to 5 pages) for any run on `main` in `queued`, `in_progress`, `waiting`, `requested`, or `pending` (regardless of `event`, covering manual and GitHub-scheduled runs). If pagination fails or is truncated with remaining pages, the Worker fails closed without dispatching.
- **Ambiguous dispatch reconciliation:** Before `POST`, the Worker persists `last_dispatch_attempt_at` and `uncertain_dispatch_until` (15 minutes) to KV (fail-closed if KV write fails). On timeout, network error, HTTP `408`, HTTP `5xx`, or 2xx missing `workflow_run_id`, it preserves `uncertain_dispatch_until` and reconciles against GitHub's run list on the next Cron trigger before allowing another dispatch.
- **Independent failure counters & backoff:** `consecutive_api_failures` tracks GitHub GET failures while `consecutive_dispatch_failures` tracks POST dispatch failures independently (successful GETs do not reset `consecutive_dispatch_failures`; only a confirmed successful dispatch resets it). Separate handling applies for HTTP `401`, `403` (`Retry-After` / `X-RateLimit-Reset` vs permission error), `404`/`422`, `408`, `429` (`Retry-After`), and `5xx` (5→10→20→40→60 min exponential backoff + small jitter).
- **Stale queued-run detection:** If a run remains `queued` for `>= 15` minutes, logs `STALE_QUEUED_RUN` (throttled every 30 minutes) and **never auto-cancels** the run. **Manual remediation:** open `html_url` in GitHub Actions, inspect runner availability, and cancel manually only after confirming it is genuinely stuck.
- **Heartbeat gap diagnostics:** If the gap since `last_heartbeat_at` exceeds 7 minutes, logs `scheduler_gap_detected` with `gap_minutes`. Note: a missed Cron trigger cannot report itself while not running; the next successful invocation reports the gap.

## 7. Cloudflare Free-plan usage & limits
| Resource | Free-plan limit | Expected usage (288 Cron runs/day) |
|---|---|---|
| Worker requests | 100,000 / day | 288 / day (~0.3%) |
| CPU time | 10 ms / invocation | < 5 ms estimated (requires post-deployment verification in Cloudflare Metrics) |
| KV reads | 100,000 / day | ~288 / day |
| KV writes | 1,000 / day | 1 write on skip/dry-run (~288/day), max 2 on dispatch (<= 576/day) |
| Subrequests | 50 / invocation | 0 (dry-run) or 1–7 (tracked run + bounded `Link` pagination + optional dispatch) |

> **Note:** The `< 5 ms` CPU figure is an unverified estimate based on lightweight JSON/fetch orchestration; measure actual CPU time in the Cloudflare Workers Dashboard after Phase A dry-run deployment.

Workers KV is eventually consistent and is used for persisted state, backoff, heartbeat, and dispatch uncertainty cooldowns—not as an atomic distributed lock. GitHub's workflow-run API is the authoritative source for active runs, backed by GitHub Actions `concurrency: group: oracle-a1-mumbai-provisioner`.

## 8. Running Worker tests locally
```powershell
cd cloudflare-scheduler
node --test test/worker.test.js
```
