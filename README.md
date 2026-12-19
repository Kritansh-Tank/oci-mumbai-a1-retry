# Oracle Cloud Always Free A1.Flex Auto-Provisioner — Mumbai

Automated Oracle Cloud Infrastructure (OCI) Always Free `VM.Standard.A1.Flex` provisioning system targeting Mumbai (`ap-mumbai-1`), intended to provide an Ubuntu 24.04 ARM64 cloud host for Immich and other Docker services.

> **Important:** This repository only provisions the OCI virtual machine. It does **not** install Docker or Immich automatically—you install those yourself after connecting to the provisioned VM over SSH. Also, automated retries do **not** create Oracle host capacity; they only send legitimate launch requests when OCI has available capacity.

## Target configuration & safety guardrails

| Setting | Configured Value | Safeguard / Notes |
|---|---|---|
| Region / Home Region Key | `ap-mumbai-1` / `BOM` | Verified against tenancy home region on every pre-flight |
| Instance Display Name | `oci-a1-free-server` | Used for duplicate-instance detection |
| Compute Shape | `VM.Standard.A1.Flex` | Fixed in `retry_launch.py` |
| CPU / RAM | `2` OCPU / `12` GB RAM | Hard-capped in `retry_launch.py` (`MAX_OCPUS=2.0`, `MAX_MEMORY_GB=12.0`) |
| Boot Volume | `50` GB | Configured in workflow/env (`MAX_BOOT_VOLUME_GB=200` hard ceiling) |
| Operating System | Canonical Ubuntu `24.04` ARM64 | Auto-discovered and verified compatible with `VM.Standard.A1.Flex` |
| Fault Domain | Automatic | Omitted intentionally so OCI chooses the best available fault domain |

### Safety changes from the original `oci-freetier-retry` project

- Removed `deploy_teamspeak.py`, which deliberately created a **3 OCPU / 18 GB** instance above this tenancy's known 2 OCPU / 12 GB allowance before resizing (which can incur charges).
- Removed São Paulo availability-domain, subnet, and Ubuntu image references; locked execution to `ap-mumbai-1` (`BOM`).
- Hard-stops if CPU, RAM, or boot volume exceed configured Always Free safeguards.
- Validates the configured Mumbai public subnet (`AVAILABLE`, `prohibit_public_ip_on_vnic=False`, `AVAILABLE` route table, and a `0.0.0.0/0` Internet Gateway route).
- Checks for an existing active instance named `oci-a1-free-server` and checks current A1 quota usage before launching.
- Uses a 180-second default interval locally and a 60–70 second jittered interval inside GitHub Actions' 180-second loop window, with HTTP 429 exponential backoff and `Retry-After` support.

---

## Architecture

```text
Cloudflare Cron Trigger (*/5 * * * * UTC)
  └─▶ Cloudflare Worker (oci-a1-github-dispatcher, workers_dev=false)
        ├─ Reads/writes state in Workers KV (SCHEDULER_STATE, key: scheduler-state)
        └─ GitHub REST API (X-GitHub-Api-Version: 2026-03-10)
              └─▶ workflow_dispatch (trigger_source=cloudflare-worker)
                    └─▶ GitHub Actions (.github/workflows/oracle-a1-retry.yml)
                          └─▶ retry_launch.py (--loop --max-runtime-seconds 180)
                                └─▶ Oracle Cloud ap-mumbai-1 (VM.Standard.A1.Flex)
```

1. **Cloudflare Workers Cron Trigger:** Invokes [cloudflare-scheduler/src/index.js](cloudflare-scheduler/src/index.js) every 5 minutes (`*/5 * * * *` UTC).
2. **Workers KV State (`SCHEDULER_STATE`):** Stores a 30-day TTL JSON record (`scheduler-state`) tracking heartbeats, missed-trigger gaps (`> 7` minutes), `last_dispatched_workflow_run_id`, separate `api_backoff_until` vs `dispatch_backoff_until`, failure counters (`consecutive_api_failures`, `consecutive_dispatch_failures`), `uncertain_dispatch_until`, and throttled stale-run warnings—plus a permanent (no-TTL) `provisioning-complete` lock key once a tracked workflow completes with `conclusion: "success"`, using at most 1–2 KV writes per invocation.
3. **GitHub REST API Dispatch & Reconciliation:** Before dispatching workflow `458059435` (`oracle-a1-retry.yml`) on `main`, the Worker checks the permanent `provisioning-complete` lock, checks any tracked run (`GET /actions/runs/{run_id}`), and scans workflow runs across all trigger types via bounded, validated `Link`-header pagination (`GET /actions/workflows/458059435/runs?branch=main&per_page=100`). Pagination validation enforces HTTPS `api.github.com` with no custom ports/credentials/fragments, accepts only the configured repository path (`/repos/<owner>/<repo>/...` or GitHub's canonical `/repositories/<GITHUB_REPO_ID>/...`) and configured workflow identifier (`GITHUB_WORKFLOW_ID` `458059435` or `GITHUB_WORKFLOW_FILE` `oracle-a1-retry.yml`), and restricts query parameters to `branch=main`, `per_page<=100`, and positive `page`. If a run is active (`queued`, `in_progress`, `waiting`, `requested`, `pending`), dispatch is skipped. Before `POST .../dispatches`, it persists an uncertainty cooldown (`15` minutes minimum) so timeouts, network errors, HTTP `408`, HTTP `5xx`, or missing `workflow_run_id` responses are reconciled before another `POST` is allowed. When a tracked run finishes with `conclusion: "success"`, the Worker writes `provisioning-complete` without a TTL so future Cron invocations skip dispatching.
4. **GitHub Actions Workflow:** [oracle-a1-retry.yml](.github/workflows/oracle-a1-retry.yml) configures OCI signing credentials from GitHub Secrets, runs `retry_launch.py --loop --max-runtime-seconds 180`, and writes `Trigger source` plus a provisioning summary to `$GITHUB_STEP_SUMMARY`.
5. **Python OCI SDK Script ([retry_launch.py](retry_launch.py)):**
   - **Instance detection & duplicate prevention:** Queries `list_instances` for an active (non-`TERMINATED`/`TERMINATING`) instance named `oci-a1-free-server` before launching and reconciles OCI state immediately after ambiguous launch exceptions (`ConnectTimeout`, `RequestException`, `TimeoutError`, `ConnectionError`).
   - **Idempotency & retries:** Sends a fresh `opc_retry_token` per placement attempt with `NoneRetryStrategy()`, sleeps `60–70` seconds (`RETRY_INTERVAL_SECONDS=60` ± `RETRY_JITTER_SECONDS=10`, 60s hard floor) on capacity exhaustion, and backs off exponentially (honoring `Retry-After`) on HTTP 429.
   - **Public IP polling & notification:** Once `RUNNING`, polls VNIC attachments (`RETRY_IP_POLL_ATTEMPTS=3`, `RETRY_IP_POLL_DELAY_SECONDS=5`) for a verified IPv4 address, sends one Gmail STARTTLS email, and tags the instance `email-notification-sent=true` while preserving existing freeform tags.

---

## 1. Prepare OCI credentials, subnet & SSH key

### A. OCI API signing credentials
The script uses the OCI Python SDK (`oci>=2.195.0,<3.0.0` in [requirements.txt](requirements.txt)) and `~/.oci/config`. It does not use your Oracle console password.

In OCI Console, open **Profile → User Settings → API Keys**, add or reuse an API key, and download the private PEM file (keep it secret; never commit or upload it). Your `~/.oci/config` profile (`DEFAULT` by default) must contain:

- `user` — your OCI user OCID
- `fingerprint` — API key fingerprint
- `tenancy` — tenancy OCID
- `region=ap-mumbai-1`
- `key_file` — path to the API private key PEM
- `pass_phrase` — only if your PEM key is encrypted

### B. Mumbai public subnet OCID
In OCI Console (`ap-mumbai-1`): **Networking → Virtual Cloud Networks → your Mumbai VCN → Subnets → Public Subnet → OCID**.

The subnet must be `AVAILABLE`, allow public IPv4 addresses (`prohibit_public_ip_on_vnic=False`), and have an `AVAILABLE` route table with a `0.0.0.0/0` route to an Internet Gateway.

### C. SSH key pair (Windows PowerShell)
```powershell
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\oracle-immich"
```

- `oracle-immich` — **private key** (keep strictly on your local computer).
- `oracle-immich.pub` — **public key** (passed via `RETRY_SSH_PUBLIC_KEY` or `RETRY_SSH_PUBKEY_PATH`).

---

## 2. Local setup & usage (Windows PowerShell)

Open PowerShell in the repository root (`oci-mumbai-a1-retry`):

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
notepad .env
```

Fill in `RETRY_SUBNET_ID` and `RETRY_SSH_PUBLIC_KEY` (or `RETRY_SSH_PUBKEY_PATH`) in `.env`. See [.env.example](.env.example) for optional settings (`OCI_IMAGE_ID`, `RETRY_JITTER_SECONDS`, `RETRY_IP_POLL_ATTEMPTS`, `RETRY_IP_POLL_DELAY_SECONDS`, `RETRY_LOG_FILE`, and `SMTP_*` / `NOTIFY_*`).

Inspect CLI options:

```powershell
python retry_launch.py --help
```

Run the safe read-only pre-flight check (authenticates, validates home region `BOM`, validates subnet + Internet Gateway route, checks image compatibility, and verifies A1 quota without launching):

```powershell
python retry_launch.py --check
```

Local retry options:

| Command | Behavior |
|---|---|
| `python retry_launch.py --once` | Runs one placement round across discovered availability domains and exits (default if neither `--check` nor `--loop` is passed). |
| `python retry_launch.py --loop` | Retries continuously until an instance is created or already exists, sleeping `RETRY_INTERVAL_SECONDS` (default `180`s locally, minimum `60`s) ± `RETRY_JITTER_SECONDS` (`10`s default, `60`s floor). Stop with `Ctrl+C`. |
| `python retry_launch.py --loop --max-runtime-seconds 180` | Runs the bounded retry loop for at most `180` seconds (`--max-runtime-seconds` requires `--loop` and rejects negative values). |

Local logs are written to stdout and a bounded rotating file (`oci_capacity_retry.log` by default, `1 MiB` × `3` backups, configurable via `RETRY_LOG_FILE`).

---

## 3. GitHub Actions setup

The workflow file [.github/workflows/oracle-a1-retry.yml](.github/workflows/oracle-a1-retry.yml) runs on `ubuntu-latest` with:

- **Trigger:** `workflow_dispatch` with optional string input `trigger_source` (defaults to `manual`; Cloudflare passes `cloudflare-worker`).
- **Concurrency:** `group: oracle-a1-mumbai-provisioner` with `cancel-in-progress: false` (prevents cancelling an in-flight launch).
- **Job timeout:** `timeout-minutes: 10`.
- **Execution command:** `python retry_launch.py --loop --max-runtime-seconds 180` with `RETRY_INTERVAL_SECONDS='60'`, `RETRY_JITTER_SECONDS='10'`, `RETRY_OCPUS='2'`, `RETRY_MEMORY_GB='12'`, `RETRY_BOOT_VOLUME_GB='50'`, `RETRY_IP_POLL_ATTEMPTS='3'`, `RETRY_IP_POLL_DELAY_SECONDS='5'`, `SMTP_HOST='smtp.gmail.com'`, and `SMTP_PORT='587'`. Because retryable outcomes (`NO_CAPACITY`, `RATE_LIMITED`, `RETRY_LATER`) exit with code `3`, GitHub Actions marks unprovisioned runs as failed (`conclusion: failure`) and only marks runs `success` when provisioning is accepted (`CREATED`) or confirmed (`EXISTS`).

### Required GitHub repository secrets

Configure these under **Settings → Secrets and variables → Actions → Repository secrets** (never hardcode secret values in files or repository variables):

| Secret Name | Requirement | Description |
|---|---|---|
| `OCI_USER_OCID` | **Mandatory** | `user` OCID from `~/.oci/config` |
| `OCI_FINGERPRINT` | **Mandatory** | API signing key fingerprint |
| `OCI_TENANCY_OCID` | **Mandatory** | `tenancy` OCID from `~/.oci/config` |
| `OCI_PRIVATE_KEY` | **Mandatory** | Full PEM contents of the OCI API signing private key |
| `OCI_KEY_PASSPHRASE` | Optional | Passphrase for an encrypted OCI API private key (omit if unencrypted) |
| `RETRY_SUBNET_ID` | **Mandatory** | Mumbai public subnet OCID |
| `RETRY_SSH_PUBLIC_KEY` | **Mandatory** | Single-line contents of `oracle-immich.pub` |
| `OCI_IMAGE_ID` | Optional | Specific Mumbai ARM64 image OCID (leave unset to auto-discover Ubuntu 24.04) |
| `SMTP_USERNAME` | **Mandatory** *(for email)* | Gmail address used for SMTP authentication |
| `SMTP_APP_PASSWORD` | **Mandatory** *(for email)* | 16-character Google App Password (requires 2-Step Verification; not your account password) |
| `NOTIFY_TO_EMAIL` | **Mandatory** *(for email)* | Recipient email address (comma-separated for multiple recipients) |
| `NOTIFY_FROM_EMAIL` | Optional | Sender address (defaults to `SMTP_USERNAME` if omitted) |

---

## 4. Cloudflare Workers Cron setup

For full scheduler internals, Free-plan quota breakdown, and rollback steps, see [cloudflare-scheduler/README.md](cloudflare-scheduler/README.md).

### A. Wrangler installation & authentication
From PowerShell inside `cloudflare-scheduler`:

```powershell
cd cloudflare-scheduler
npm install
npx wrangler login
```

*(Note: [cloudflare-scheduler/package.json](cloudflare-scheduler/package.json) includes `wrangler` in `devDependencies` with zero runtime dependencies; you can also invoke `npx wrangler` directly.)*

### B. KV namespace & `wrangler.jsonc` configuration
Create the Workers KV namespace and bind its returned ID as `SCHEDULER_STATE` in [cloudflare-scheduler/wrangler.jsonc](cloudflare-scheduler/wrangler.jsonc):

```powershell
npx wrangler kv namespace create OCI_SCHEDULER_STATE
```

Verify the non-secret `vars` and Cron trigger in [cloudflare-scheduler/wrangler.jsonc](cloudflare-scheduler/wrangler.jsonc):
- `name`: `"oci-a1-github-dispatcher"`
- `workers_dev`: `false` (no public HTTP endpoint exposed)
- `compatibility_flags`: `["fetch_redirect_error"]`
- `triggers.crons`: `["*/5 * * * *"]` (one Cron trigger every 5 minutes UTC)
- `vars`: `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_REPO_ID` (`"1500802217"`), `GITHUB_WORKFLOW_ID` (`"458059435"`), `GITHUB_WORKFLOW_FILE` (`"oracle-a1-retry.yml"`), `GITHUB_REF`, `DISPATCH_ENABLED`, `STALE_RUN_THRESHOLD_MINUTES` (`"15"`), `STALE_WARNING_INTERVAL_MINUTES` (`"30"`), `UNCERTAIN_DISPATCH_COOLDOWN_MINUTES` (`"15"`), `API_BACKOFF_BASE_MINUTES` (`"5"`), `API_BACKOFF_MAX_MINUTES` (`"60"`), `HEARTBEAT_GAP_THRESHOLD_MINUTES` (`"7"`), `STATE_TTL_SECONDS` (`"2592000"`).

### C. `GITHUB_TOKEN` Worker secret
Create a GitHub fine-grained Personal Access Token (owner: `Kritansh-Tank`, **Only select repositories** → `oci-mumbai-a1-retry`, repository permission **Actions: Read and write** only; no `Contents` or `Administration` access) and store it as a Wrangler secret:

```powershell
npx wrangler secret put GITHUB_TOKEN
```

### D. Safe-mode verification, live dispatch & permanent success lock
1. **Safe-mode verification:** With `"DISPATCH_ENABLED": "false"` in [cloudflare-scheduler/wrangler.jsonc](cloudflare-scheduler/wrangler.jsonc), `npx wrangler deploy` logs `scheduler_heartbeat` (`"mode": "dry_run"`, `"result": "success"`) without calling GitHub.
2. **Live dispatch:** In [cloudflare-scheduler/wrangler.jsonc](cloudflare-scheduler/wrangler.jsonc), `"DISPATCH_ENABLED"` is currently `"true"` so deploying immediately enables live `workflow_dispatch` orchestration (`npx wrangler deploy`).
3. **Permanent provisioning-success lock (`provisioning-complete`):** When Cloudflare observes its tracked workflow run finish with `conclusion: "success"` (which only happens on `CREATED` or `EXISTS`), it writes the key `provisioning-complete` in `SCHEDULER_STATE` **with no TTL**. Subsequent Cron invocations log `PROVISIONING_LOCK_ACTIVE` and return without calling GitHub. If reading the lock fails, the Worker fails closed without dispatching; if writing the lock fails, it retains `last_dispatched_workflow_run_id` so the next Cron trigger retries persisting the lock. Failed/retryable runs (`NO_CAPACITY`, `RATE_LIMITED`, `RETRY_LATER`) exit nonzero (`3`) and never create the lock.
4. **Manual lock reset / recovery (if you delete or replace the VM):**
   ```powershell
   cd cloudflare-scheduler
   npx wrangler kv key get "provisioning-complete" --binding SCHEDULER_STATE --remote
   npx wrangler kv key delete "provisioning-complete" --binding SCHEDULER_STATE --remote
   ```
   *(Run `kv key delete` only after confirming the old `oci-a1-free-server` VM has been terminated in OCI if you intend to provision a fresh VM.)*

---

## 5. Testing & deployment commands

Run from the repository root and `cloudflare-scheduler/` (PowerShell):

```powershell
# 1. Python syntax check & unit tests (from repo root)
.\.venv\Scripts\python.exe -m py_compile retry_launch.py tests\test_retry_launch.py
.\.venv\Scripts\python.exe -m unittest discover -s tests -v
.\.venv\Scripts\python.exe retry_launch.py --check

# 2. Cloudflare Worker unit tests & dry-run bundle check (from cloudflare-scheduler)
cd cloudflare-scheduler
npm test
npx wrangler deploy --dry-run
```

Git commit and push (stage only intended project files; never stage `.env`, `.venv/`, `.dev.vars`, or `oci_free_vps.py`):

```powershell
git status --short
git add README.md retry_launch.py .env.example .gitignore .github/workflows/oracle-a1-retry.yml tests/test_retry_launch.py cloudflare-scheduler
git diff --cached --name-only
git commit -m "Describe your change"
git push origin main
```

Deploy the Cloudflare Worker after pushing workflow changes:

```powershell
cd cloudflare-scheduler
npx wrangler deploy
```

---

## 6. Email notifications & deduplication

- **Trigger condition:** An email is sent only when `oci-a1-free-server` exists, its `lifecycle_state` is `RUNNING`, and `get_public_ip()` verifies an assigned public IPv4 address. `PROVISIONING` instances or `RUNNING` instances without a public IP do not trigger an email.
- **Deduplication:** After SMTP delivery succeeds over `STARTTLS` (port `587`) or `SMTP_SSL` (port `465`), `retry_launch.py` calls `ComputeClient.update_instance` to add `email-notification-sent=true` to `freeform_tags` while preserving all existing freeform tags and instance metadata. Future runs skip sending another email. If SMTP fails, the tag is not added so the next run retries.
- **Google App Password setup:** Enable **2-Step Verification** on your Google Account, open **Google Account → Security → 2-Step Verification → App passwords**, create a password (for example `OCI Mumbai Provisioner`), and store the 16-character password in `SMTP_APP_PASSWORD` (never your regular Google password).

---

## 7. Troubleshooting

- **Oracle `Out of host capacity` (HTTP 500):** Expected physical capacity shortage in `ap-mumbai-1`. No configuration change is needed; the scheduler and `--loop` retries continue safely.
- **OCI authentication failures (`401 / NotAuthenticated` or pre-flight exit `2`):** Re-check `OCI_USER_OCID`, `OCI_FINGERPRINT`, `OCI_TENANCY_OCID`, `OCI_PRIVATE_KEY` (full PEM), `OCI_KEY_PASSPHRASE`, and `region=ap-mumbai-1`. Auth errors exit immediately without entering the retry loop.
- **OCI quota / limit errors (`A1 quota guard` or `LimitExceeded`):** Check existing `VM.Standard.A1.Flex` instances in Mumbai; total active usage plus requested `2` OCPU / `12` GB RAM cannot exceed this tenancy's `2` OCPU / `12` GB allowance.
- **Subnet / route-table pre-flight errors:** Ensure `RETRY_SUBNET_ID` points to a Mumbai public subnet (`prohibit_public_ip_on_vnic=False`) with an `AVAILABLE` route table containing `0.0.0.0/0` → Internet Gateway.
- **GitHub API errors & rate limits (Cloudflare Worker):**
  - `401`: `GITHUB_TOKEN` is invalid, revoked, or expired; rotate via `npx wrangler secret put GITHUB_TOKEN` (`api_backoff_until` / `dispatch_backoff_until` ≥ 30 min).
  - `403` / `429`: Either missing **Actions: Read and write** permission on `oci-mumbai-a1-retry` or rate limiting (`Retry-After` / `X-RateLimit-Reset` respected automatically).
  - `404` / `422`: Check `GITHUB_OWNER`, `GITHUB_REPO`, `GITHUB_WORKFLOW_ID`, `GITHUB_WORKFLOW_FILE`, `GITHUB_REF`, and `trigger_source` input in `wrangler.jsonc` / `oracle-a1-retry.yml`.
  - `GITHUB_LIST_UNSAFE_PAGINATION_URL`: Pagination URL validation rejects external hosts, non-HTTPS URLs, ports, credentials, fragments, unexpected paths, unknown query parameters, or repo/workflow identifiers that do not match `GITHUB_OWNER`/`GITHUB_REPO`/`GITHUB_REPO_ID` and `GITHUB_WORKFLOW_ID`/`GITHUB_WORKFLOW_FILE`.
  - `5xx` / `408`: Worker uses exponential backoff (`5m → 10m → 20m → 40m → 60m` + jitter) and preserves `uncertain_dispatch_until` (`15m`) for `POST` requests so it reconciles via `GET` before dispatching again.
- **Worker KV & dispatch failures:** If `SCHEDULER_STATE` cannot be read or written before `POST` in live mode, the Worker fails closed (`aborted_kv_unavailable` / `aborted_pre_dispatch_kv_failure`) and skips dispatching. Check KV namespace ID in `cloudflare-scheduler/wrangler.jsonc` and Workers KV limits (`1,000` writes/day on Free plan).
- **Stale queued GitHub runs:** If a run stays `queued` for `>= 15` minutes, the Worker logs `STALE_QUEUED_RUN` (throttled every `30` minutes) and never auto-cancels. Inspect the logged `html_url` and cancel manually only if confirmed stuck.
- **SMTP errors:** `SMTPAuthenticationError` usually means a regular Google password was used instead of an App Password or 2-Step Verification is disabled; connection errors indicate blocked/incorrect `SMTP_HOST`/`SMTP_PORT`.
- **SSH connectivity:** Once `RUNNING` with a public IPv4 address, connect using your local private key:
  ```powershell
  ssh -i "$env:USERPROFILE\.ssh\oracle-immich" ubuntu@<PUBLIC_IP>
  ```
  If SSH times out, verify the subnet's Internet Gateway route and Security List / NSG ingress rule for TCP port `22`.

---

## 8. Important limitations & future Immich setup

- **Provisioning only (no automatic Immich setup):** This project only creates and reports the Oracle Cloud Ubuntu 24.04 ARM64 VM (`oci-a1-free-server`). Installing Docker, Docker Compose, and Immich must be performed manually after connecting via SSH (`ssh -i "$env:USERPROFILE\.ssh\oracle-immich" ubuntu@<PUBLIC_IP>`).
- **Accepted launch (`CREATED`) vs `RUNNING` state:** An accepted Oracle launch request (`CREATED`, typically initially `PROVISIONING`) is not necessarily the same as the VM reaching `RUNNING` with a public IPv4 address. Because `CREATED` exits `0` and activates the permanent Cloudflare `provisioning-complete` lock, if the VM was still `PROVISIONING` when that run finished, wait ~2–3 minutes and either check the public IP in the OCI Compute Console or trigger one manual `workflow_dispatch` run in GitHub Actions to fetch the public IP and send the Gmail notification.
- **`retry_launch.py` exit-code conventions:**
  - `0` (`EXIT_SUCCESS`): `--check` passed, `CREATED`, or `EXISTS` (existing non-terminated/non-terminating `oci-a1-free-server` confirmed).
  - `3` (`EXIT_RETRYABLE`): Retryable capacity/rate-limit/transient outcomes (`NO_CAPACITY`, `RATE_LIMITED`, `RETRY_LATER`) when `--once` finishes or `--loop --max-runtime-seconds` expires (including when `Retry-After`/rate-limit backoff exceeds the remaining runtime).
  - `1` (`EXIT_ERROR`): Fatal non-capacity OCI `ServiceError` (e.g., auth or quota errors during launch).
  - `2` (`EXIT_CONFIG_ERROR`): Configuration or pre-flight validation errors.
  - `130` (`EXIT_INTERRUPTED`): `KeyboardInterrupt` (`Ctrl+C`).
- **Permanent lock semantics:** `provisioning-complete` indicates Oracle instance launch acceptance or existing instance confirmation (not Immich installation). It stays active until manually deleted with `npx wrangler kv key delete "provisioning-complete" --binding SCHEDULER_STATE --remote`.
- **Best-effort Cron & eventual KV consistency:** Cloudflare Cron Triggers are an independent best-effort scheduler (missed triggers are surfaced retroactively via `scheduler_gap_detected`), and Workers KV is eventually consistent. GitHub's workflow-run API and the workflow's `concurrency` group remain the authoritative duplicate-run guards.

---

## Relevant documentation

- [Cloudflare Worker Scheduler Guide](cloudflare-scheduler/README.md)
- [OCI Python SDK — `ComputeClient.launch_instance`](https://docs.oracle.com/en-us/iaas/tools/python/latest/api/core/client/oci.core.ComputeClient.html)
- [`LaunchInstanceDetails` and `fault_domain`](https://docs.oracle.com/en-us/iaas/tools/python/latest/api/core/models/oci.core.models.LaunchInstanceDetails.html)
- [OCI Python SDK Configuration](https://docs.oracle.com/en-us/iaas/tools/python/latest/configuration.html)
- [OCI Compute Known Issues: Out of Host Capacity](https://docs.oracle.com/en-us/iaas/Content/Compute/known-issues.htm)
- [GitHub Actions — Workflow Dispatch](https://docs.github.com/en/actions/using-workflows/events-that-trigger-workflows#workflow_dispatch)
