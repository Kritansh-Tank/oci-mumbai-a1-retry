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
- Uses a 180-second retry interval in local loop mode (with exponential backoff on OCI HTTP 429 rate-limit responses). The GitHub Actions workflow retries every 60 seconds within a 180-second window on a 5-minute schedule, so your laptop does not need to stay on.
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

## 5. Run from GitHub Actions (recommended if the laptop must stay off)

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

Do not put any API private key or SSH private key in source files, commits, workflow YAML, or
repository variables. GitHub Actions Secrets are used for credentials.

The workflow runs every 5 minutes (retrying every 60 seconds for up to 180 seconds per run) and can also be started manually from
**Actions → Oracle A1 capacity retry (Mumbai) → Run workflow**. Scheduled workflows run from the
repository's default branch and GitHub may delay scheduled jobs. If the repository is private,
keep an eye on your GitHub Actions included-minute allowance.

## 6. What counts as success?

The script logs the instance OCID and lifecycle state when OCI accepts the launch request.
The VM may initially be `PROVISIONING`. Later scheduled runs check for the same display name;
if it exists, they stop rather than creating another VM. Once it reaches `RUNNING`, the script
prints its public IP when the VNIC details are available.

Connect from PowerShell using your private SSH key:

```powershell
ssh -i "$env:USERPROFILE\.ssh\oracle-immich" ubuntu@<PUBLIC_IP>
```

## Configuration summary

| Setting | Default | Guardrail |
|---|---:|---:|
| Region | `ap-mumbai-1` | Must equal tenancy home region |
| Shape | `VM.Standard.A1.Flex` | Fixed by script |
| OCPU | 2 | Maximum 2 for this tenancy's known quota |
| RAM | 12 GB | Maximum 12 GB for this tenancy's known quota |
| Boot volume | 50 GB | Script hard maximum 200 GB |
| Retry interval | 180 seconds (60 seconds in GitHub Actions) | Minimum 60 seconds; exponential backoff on HTTP 429 |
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
