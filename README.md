# Oracle Cloud Always Free A1.Flex retry — Mumbai

This is a Mumbai-specific adaptation of the uploaded `oci-freetier-retry` project.
It attempts to create one `VM.Standard.A1.Flex` instance in the tenancy's home region,
rotating through all availability-domain / fault-domain placements returned by OCI.

## Safety changes from the uploaded project

- Removed `deploy_teamspeak.py`. It deliberately created a **3 OCPU / 18 GB** instance
  above this tenancy's known 2 OCPU / 12 GB allowance before resizing. That can incur charges.
- Removed the São Paulo availability-domain, subnet and Ubuntu image references.
- Uses `ap-mumbai-1` only and checks that this is still the tenancy home region.
- Defaults to **2 OCPU / 12 GB RAM / 50 GB boot volume**.
- Hard-stops if someone changes the CPU, RAM or boot disk above the configured free-tier safeguards.
- Dynamically discovers available Mumbai availability domains and fault domains.
- Dynamically discovers the latest AVAILABLE Canonical Ubuntu 24.04 image compatible with A1.Flex,
  unless `OCI_IMAGE_ID` is explicitly supplied.
- Checks for an existing instance with the configured display name and checks current A1 quota
  usage before launching; it will not intentionally create a duplicate.
- Uses a 180-second retry interval in local loop mode (with ±`RETRY_JITTER_SECONDS` random jitter and exponential backoff/`Retry-After` handling on OCI HTTP 429 responses). The GitHub Actions workflow retries every 60–70 seconds (60s base + 10s jitter) within a 180-second window on a `2/5 * * * *` schedule, so your laptop does not need to stay on.
- Does not use the original paid oversize-then-resize workaround.

**Important:** an automated retry does not create capacity. It only makes another legitimate
launch request when OCI has capacity. Oracle documents `Out of host capacity` as a physical
capacity shortage for the requested shape and placement.

## 1. Prepare OCI API signing credentials

The script uses the OCI Python SDK and your existing `~/.oci/config` file.
It does not use your Oracle console password.

In OCI Console, open your user profile → **API Keys**. If you already configured an API signing
key for OCI CLI, reuse the same config and key. Otherwise, add an API key and download the
private PEM file. Keep that private key secret; never upload it to this repository.

The selected config profile must have:

- `user` — your OCI user OCID
- `fingerprint` — API key fingerprint
- `tenancy` — tenancy OCID
- `region=ap-mumbai-1`
- `key_file` — path to the API private key PEM

For an encrypted PEM, the config can also contain `pass_phrase`.

## 2. Find your Mumbai subnet OCID

Use the existing VCN you created earlier:

**Networking → Virtual Cloud Networks → your Mumbai VCN → Subnets → Public Subnet → OCID**.

The subnet must be in `ap-mumbai-1` and should have internet connectivity / a route to an
Internet Gateway if you want the new VM to have public internet access. Do not paste a subnet
OCID from another region.

## 3. Create an SSH key pair

On Windows PowerShell:

```powershell
ssh-keygen -t ed25519 -f "$env:USERPROFILE\.ssh\oracle-immich"
```

This creates:

- `oracle-immich` — **private key**; keep it on your own computer.
- `oracle-immich.pub` — public key; this is what the VM receives.

Copy the complete one-line contents of `oracle-immich.pub` for `RETRY_SSH_PUBLIC_KEY`.
Never put the private key in `.env`, GitHub Secrets, or this repository.

## 4. Local run (Windows)

Extract the ZIP, open PowerShell in the extracted folder, then:

```powershell
py -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install -r requirements.txt
Copy-Item .env.example .env
notepad .env
```

Fill `RETRY_SUBNET_ID` and `RETRY_SSH_PUBLIC_KEY` in `.env`. The script automatically discovers
an AVAILABLE Ubuntu 24.04 image compatible with A1.Flex in Mumbai. If discovery fails, set
`OCI_IMAGE_ID` to the image OCID selected in the Mumbai Console for an **ARM/aarch64** Ubuntu
image compatible with `VM.Standard.A1.Flex`.

First run a no-launch diagnostic:

```powershell
python retry_launch.py --check
```

Then make one placement round:

```powershell
python retry_launch.py --once
```

To run a continuous loop locally (the computer must remain awake and connected):

```powershell
python retry_launch.py --loop
```

Stop with `Ctrl+C`. The default loop interval is 180 seconds; the script refuses intervals
below 60 seconds.

## 5. Run from GitHub Actions & Cloudflare Workers Cron

### Architecture overview
Provisioning runs in GitHub Actions (`retry_launch.py`), while scheduling can be driven reliably every 5 minutes by the Cloudflare Worker in [cloudflare-scheduler/](cloudflare-scheduler/README.md):

```text
Cloudflare Cron (*/5 * * * * UTC) ─▶ Cloudflare Worker (KV state + GitHub API checks)
  └─▶ GitHub workflow_dispatch (trigger_source=cloudflare-worker) ─▶ retry_launch.py ─▶ OCI ap-mumbai-1
```

- **Phase A (current default):** `DISPATCH_ENABLED="false"` in [wrangler.jsonc](cloudflare-scheduler/wrangler.jsonc) runs Cloudflare Cron heartbeats in dry-run mode while GitHub's native `2/5 * * * *` schedule remains active.
- **Phase B (final cutover):** Only after dry-run verification, remove `schedule:` from [oracle-a1-retry.yml](.github/workflows/oracle-a1-retry.yml) and set `DISPATCH_ENABLED="true"` in Cloudflare. Full setup, KV creation, fine-grained PAT instructions, cutover, and rollback steps are in [cloudflare-scheduler/README.md](cloudflare-scheduler/README.md).

Upload these project files to your GitHub repository (public or private). Under
**Settings → Secrets and variables → Actions → New repository secret**, add:

| Secret name | Value |
|---|---|
| `OCI_USER_OCID` | `user` from your OCI API config |
| `OCI_FINGERPRINT` | API signing key fingerprint |
| `OCI_TENANCY_OCID` | `tenancy` from your OCI API config |
| `OCI_PRIVATE_KEY` | Entire contents of the OCI API signing private PEM file |
| `OCI_KEY_PASSPHRASE` | Only if your API PEM is encrypted; otherwise omit |
| `RETRY_SUBNET_ID` | Public subnet OCID from your Mumbai VCN |
| `RETRY_SSH_PUBLIC_KEY` | Entire one-line contents of `oracle-immich.pub` |
| `OCI_IMAGE_ID` | Optional. Leave unset/empty to auto-discover Ubuntu 24.04 ARM image |
| `SMTP_USERNAME` | Gmail address used for SMTP notifications |
| `SMTP_APP_PASSWORD` | 16-character Google App Password (never your regular Google password) |
| `NOTIFY_TO_EMAIL` | Recipient email address for the VM-ready notification |
| `NOTIFY_FROM_EMAIL` | Optional. Sender address; defaults to `SMTP_USERNAME` if omitted |

Do not put any API private key, SSH private key, or SMTP password in source files, commits, workflow YAML, or
repository variables. GitHub Actions Secrets are used for credentials.

The workflow runs every 5 minutes (`2/5 * * * *`, retrying every 60–70 seconds for up to 180 seconds per run) and can also be started manually from
**Actions → Oracle A1 capacity retry (Mumbai) → Run workflow**. Scheduled workflows run from the
repository's default branch and GitHub may delay scheduled jobs. If the repository is private,
keep an eye on your GitHub Actions included-minute allowance.

### Reliability features & diagnostics
- **Randomised retry jitter (`RETRY_JITTER_SECONDS`):** In GitHub Actions, `RETRY_INTERVAL_SECONDS=60` with `RETRY_JITTER_SECONDS=10` produces random delays between 60 and 70 seconds (enforcing a strict 60-second floor). We use 60–70 seconds rather than a 15-minute wait because each scheduled workflow run executes inside a 180-second bounded window every 5 minutes. Jitter improves request distribution across runs and avoids synchronized bursts, **but it does not create Oracle host capacity**. HTTP 429 rate-limit backoff and server `Retry-After` headers are never reduced by jitter.
- **Ambiguous network-error reconciliation:** If `launch_instance` fails with a timeout or transient network error (`ConnectTimeout`, `RequestException`, etc.), the script logs that the outcome is uncertain and immediately queries OCI for `oci-a1-free-server`. If the VM already exists (`PROVISIONING`, `STARTING`, or `RUNNING`), it stops without launching a duplicate (and triggers notification if `RUNNING` with a public IP). Only if OCI confirms no instance exists is a controlled retry allowed after the wait delay.
- **Public IP polling & notification:** When `oci-a1-free-server` is `RUNNING`, `get_public_ip()` performs bounded polling (`RETRY_IP_POLL_ATTEMPTS=3`, `RETRY_IP_POLL_DELAY_SECONDS=5`, respecting any remaining `--max-runtime-seconds` budget) to retrieve a verified IPv4 address. If no public IP is ready yet, it skips the email and lets the next scheduled run re-check.
- **Pre-flight subnet checks:** Pre-flight validates subnet `AVAILABLE` state, confirms `prohibit_public_ip_on_vnic` is false, checks route table `AVAILABLE` state, and fails pre-flight if the route table is confirmed to lack a `0.0.0.0/0` Internet Gateway route (logging an explicit unverified warning if route-table API read permissions are denied).
- **Inspecting logs & GitHub Step Summaries:** Locally, logs are written both to stdout and a size-bounded rotating file (`oci_capacity_retry.log`, configurable via `RETRY_LOG_FILE`, 1 MiB × 3 backups) without secrets. In GitHub Actions, each run posts a concise Markdown summary to `$GITHUB_STEP_SUMMARY` on the run page showing outcome, capacity status, lifecycle state, retry count, next scheduled run, and email notification status—without uploading extra workflow artifacts.

## 6. What counts as success?

The script logs the instance OCID and lifecycle state when OCI accepts the launch request.
The VM may initially be `PROVISIONING`. Later scheduled runs check for the same display name;
if it exists, they stop rather than creating another VM. Once it reaches `RUNNING`, the script
prints its public IP when the VNIC details are available.

Connect from PowerShell using your private SSH key:

```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle-immich" ubuntu@<PUBLIC_IP>
```

## 7. Email notifications & deduplication

### How email notifications work
- On each scheduled run, if the target instance (`oci-a1-free-server`) already exists, `retry_launch.py` checks its lifecycle state.
- When the instance is `PROVISIONING` (for example right after launch is accepted), **no email is sent**. Subsequent 5-minute runs re-check the instance.
- Once the instance reaches `RUNNING` and has an assigned public IPv4 address, the script sends one email over TLS/STARTTLS (`smtp.gmail.com:587` by default) containing the instance details, public IP, ready-to-copy SSH commands, and a link to the OCI Compute Console.
- If `SMTP_USERNAME`, `SMTP_APP_PASSWORD`, or `NOTIFY_TO_EMAIL` is not configured, notification sending is skipped cleanly without interrupting provisioning.

### Notification deduplication
- After the email is sent successfully, the script updates the OCI instance's freeform tags via `ComputeClient.update_instance` to add `email-notification-sent=true`, preserving all existing freeform tags (`purpose`, `managed-by`, and any custom tags) without modifying metadata or other fields.
- On all future scheduled runs, `retry_launch.py` sees `email-notification-sent=true` and skips sending another email.
- If sending the email fails (for example due to an SMTP error), the tag is **not** set, so the next scheduled run automatically retries sending the email.

### Creating a Google App Password (Gmail)
1. Enable **2-Step Verification** on your Google Account (Google requires 2-Step Verification before App Passwords can be created).
2. Open **Google Account → Security → 2-Step Verification → App passwords** (or search `App passwords` in Google Account settings).
3. Enter a name such as `OCI Mumbai Provisioner` and click **Create**.
4. Copy the generated 16-character App Password (spaces can be removed). Never use your regular Google Account password.

### Adding SMTP secrets in GitHub
In your repository, open **Settings → Secrets and variables → Actions → New repository secret** and add:
- `SMTP_USERNAME`: your Gmail address
- `SMTP_APP_PASSWORD`: the 16-character Google App Password
- `NOTIFY_TO_EMAIL`: the destination email address
- `NOTIFY_FROM_EMAIL` *(optional)*: sender address (defaults to `SMTP_USERNAME`)

### Troubleshooting SMTP errors
- **`SMTPAuthenticationError` (535 / Username and Password not accepted):** Confirm `SMTP_USERNAME` is your full Gmail address, `SMTP_APP_PASSWORD` is a Google App Password (not your account password), and 2-Step Verification is enabled on the account.
- **Connection timeout or refused:** Verify `SMTP_HOST` is `smtp.gmail.com` and `SMTP_PORT` is `587` (STARTTLS) or `465` (SSL).
- **Email not received:** Check the workflow run logs in GitHub Actions (**Actions** tab) for `Notification marker tag` or `Failed to send notification email` messages, and check your Spam folder. If the tag `email-notification-sent=true` is not yet on the OCI instance, the next 5-minute run will retry automatically.

## Configuration summary

| Setting | Default | Guardrail |
|---|---:|---:|
| Region | `ap-mumbai-1` | Must equal tenancy home region |
| Shape | `VM.Standard.A1.Flex` | Fixed by script |
| OCPU | 2 | Maximum 2 for this tenancy's known quota |
| RAM | 12 GB | Maximum 12 GB for this tenancy's known quota |
| Boot volume | 50 GB | Script hard maximum 200 GB |
| Retry interval | 180 seconds (60–70s with jitter in GitHub Actions) | Minimum 60 seconds; `Retry-After` / exponential backoff on HTTP 429 |
| Fault domains | Discovered from OCI | Script cycles all returned placements |

Before relying on any free-tier allocation, check the current OCI Console cost estimate and
Always Free resource usage. The script intentionally does not request paid sizes, but it cannot
protect against changes to Oracle's free-tier terms or account-specific quotas.

## Relevant Oracle documentation

- [Python SDK — ComputeClient.launch_instance](https://docs.oracle.com/en-us/iaas/tools/python/latest/api/core/client/oci.core.ComputeClient.html)
- [LaunchInstanceDetails and fault_domain](https://docs.oracle.com/en-us/iaas/tools/python/latest/api/core/models/oci.core.models.LaunchInstanceDetails.html)
- [OCI Python SDK configuration](https://docs.oracle.com/en-us/iaas/tools/python/latest/configuration.html)
- [Compute known issues: Out of host capacity](https://docs.oracle.com/en-us/iaas/Content/Compute/known-issues.htm)
- [GitHub Actions scheduled workflows](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule)
