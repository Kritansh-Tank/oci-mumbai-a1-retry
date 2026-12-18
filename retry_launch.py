#!/usr/bin/env python3
"""Safely retry an Oracle Cloud Always Free A1.Flex launch in ap-mumbai-1.

Default behaviour: one provisioning round (one request per discovered AD; OCI selects the fault domain).
Use --loop for continuous retrying locally or with a bounded runtime.
GitHub Actions uses --loop --max-runtime-seconds 180.

This tool never intentionally requests more than 2 OCPUs / 12 GB RAM and never
uses the original repository's paid oversize-then-resize strategy.
"""
from __future__ import annotations

import argparse
import ipaddress
import logging
import logging.handlers
import math
import os
import random
import smtplib
import ssl
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from email.message import EmailMessage
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import Any

import oci

EXPECTED_REGION = "ap-mumbai-1"
SHAPE = "VM.Standard.A1.Flex"
MAX_OCPUS = 2.0  # This tenancy's known A1 quota.
MAX_MEMORY_GB = 12.0  # This tenancy's known A1 quota.
MAX_BOOT_VOLUME_GB = 200  # Conservative hard ceiling; default is 50 GB.
MIN_RETRY_INTERVAL_SECONDS = 60  # Hard floor to avoid excessive OCI API calls.
DEFAULT_JITTER_SECONDS = 10  # Conservative positive jitter for 60-70s delays.
MAX_BACKOFF_SECONDS = 900  # Cap exponential backoff for HTTP 429 rate limits.
DEFAULT_LOG_FILE = "oci_capacity_retry.log"
LOG_MAX_BYTES = 1_048_576  # 1 MiB per local log file.
LOG_BACKUP_COUNT = 3
DEFAULT_IP_POLL_ATTEMPTS = 3
DEFAULT_IP_POLL_DELAY_SECONDS = 5.0
EMAIL_NOTIFIED_TAG_KEY = "email-notification-sent"
OCI_COMPUTE_CONSOLE_URL = "https://cloud.oracle.com/compute/instances"
EMAIL_SUBJECT = "Oracle Cloud VM Successfully Provisioned \u2013 Mumbai"
EXIT_SUCCESS = 0
EXIT_ERROR = 1
EXIT_CONFIG_ERROR = 2
EXIT_RETRYABLE = 3
EXIT_INTERRUPTED = 130
_FILE_LOGGER: logging.Logger | None = None


def load_dotenv(path: Path) -> None:
    """Load simple KEY=value lines; real environment variables take precedence."""
    if not path.exists():
        return
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip("\"'")
        if key and key not in os.environ:
            os.environ[key] = value


def env_required(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value or "YOUR_" in value or "REPLACE_WITH" in value or "<" in value:
        raise ValueError(f"Set {name} in .env or the environment before running the script.")
    return value


def configure_file_logger(log_path_str: str | None = None) -> None:
    """Configure bounded rotating file logging without duplicating console output."""
    global _FILE_LOGGER
    logger = logging.getLogger("oci_mumbai_a1_retry.file")
    for existing in list(logger.handlers):
        logger.removeHandler(existing)
        try:
            existing.close()
        except Exception:
            pass

    if log_path_str is None:
        log_path_str = os.getenv("RETRY_LOG_FILE", DEFAULT_LOG_FILE).strip()
    if not log_path_str or log_path_str.lower() in ("none", "off", "false"):
        _FILE_LOGGER = None
        return

    logger.setLevel(logging.INFO)
    logger.propagate = False
    try:
        handler = logging.handlers.RotatingFileHandler(
            Path(log_path_str),
            maxBytes=LOG_MAX_BYTES,
            backupCount=LOG_BACKUP_COUNT,
            encoding="utf-8",
        )
        handler.setFormatter(logging.Formatter("%(message)s"))
        logger.addHandler(handler)
        _FILE_LOGGER = logger
    except Exception:
        _FILE_LOGGER = None


def log(message: str) -> None:
    stamp = datetime.now().astimezone().strftime("%Y-%m-%d %H:%M:%S %Z")
    formatted = f"[{stamp}] {message}"
    print(formatted, flush=True)
    if _FILE_LOGGER is not None:
        try:
            _FILE_LOGGER.info(formatted)
        except Exception:
            pass


def get_ssh_public_key() -> str:
    """Read an SSH public key from a path or directly from an environment value."""
    raw = os.getenv("RETRY_SSH_PUBLIC_KEY", "").strip()
    key_path = os.getenv("RETRY_SSH_PUBKEY_PATH", "").strip()
    if key_path:
        path = Path(key_path).expanduser()
        if not path.is_file():
            raise ValueError(f"SSH public-key file does not exist: {path}")
        raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        raise ValueError("Set RETRY_SSH_PUBLIC_KEY or RETRY_SSH_PUBKEY_PATH.")
    if not raw.startswith(("ssh-ed25519 ", "ssh-rsa ", "ecdsa-sha2-")):
        raise ValueError("The SSH public key does not look like an OpenSSH public key.")
    return raw


def load_oci_config() -> dict[str, Any]:
    config_path = os.path.expanduser(os.getenv("OCI_CONFIG_PATH", "~/.oci/config"))
    profile = os.getenv("OCI_CONFIG_PROFILE", "DEFAULT")
    config = oci.config.from_file(file_location=config_path, profile_name=profile)
    oci.config.validate_config(config)
    region = str(config.get("region", "")).lower()
    if region != EXPECTED_REGION:
        raise ValueError(
            f"Your OCI profile region is {config.get('region')!r}; this adapted script is locked to "
            f"{EXPECTED_REGION!r}. Update the 'region' line in {config_path}."
        )
    return config


def discover_image(compute: Any, tenancy_id: str) -> Any:
    """Use a user-supplied Mumbai image OCID, or discover current Ubuntu 24.04 A1 image."""
    supplied_id = os.getenv("OCI_IMAGE_ID", "").strip()
    if supplied_id:
        image = compute.get_image(supplied_id).data
        if image.lifecycle_state != "AVAILABLE":
            raise ValueError(f"Configured image is not AVAILABLE (state={image.lifecycle_state}).")
        log(f"Using configured image: {image.display_name} [{image.id}]")
        return image

    os_name = os.getenv("OCI_OS_NAME", "Canonical Ubuntu")
    os_version = os.getenv("OCI_OS_VERSION", "24.04")
    images = oci.pagination.list_call_get_all_results(
        compute.list_images,
        tenancy_id,
        operating_system=os_name,
        operating_system_version=os_version,
        shape=SHAPE,
        lifecycle_state="AVAILABLE",
        sort_by="TIMECREATED",
        sort_order="DESC",
    ).data
    if not images:
        raise ValueError(
            f"No AVAILABLE {os_name} {os_version} image compatible with {SHAPE} was returned "
            f"in {EXPECTED_REGION}. Set OCI_IMAGE_ID to an ARM-compatible image OCID from the Mumbai Console."
        )
    image = images[0]
    log(f"Auto-selected image: {image.display_name} [{image.id}]")
    return image


def active_a1_usage(compute: Any, tenancy_id: str) -> tuple[float, float, list[Any]]:
    instances = oci.pagination.list_call_get_all_results(
        compute.list_instances, tenancy_id
    ).data
    active_a1 = [
        item for item in instances
        if item.shape == SHAPE and item.lifecycle_state not in ("TERMINATED", "TERMINATING")
    ]
    used_cpu = 0.0
    used_ram = 0.0
    for item in active_a1:
        shape_config = getattr(item, "shape_config", None)
        if shape_config:
            used_cpu += float(shape_config.ocpus or 0)
            used_ram += float(shape_config.memory_in_gbs or 0)
    return used_cpu, used_ram, active_a1


def existing_named_instance(compute: Any, tenancy_id: str, display_name: str) -> Any | None:
    instances = oci.pagination.list_call_get_all_results(
        compute.list_instances, tenancy_id
    ).data
    for item in instances:
        state = str(getattr(item, "lifecycle_state", "") or "").upper()
        if item.display_name == display_name and state not in ("TERMINATED", "TERMINATING"):
            return item
    return None


def _is_valid_ipv4(value: Any) -> bool:
    if not value:
        return False
    try:
        ipaddress.IPv4Address(str(value).strip())
        return True
    except ValueError:
        return False


def get_public_ip(
    compute: Any,
    network: Any,
    tenancy_id: str,
    instance_id: str,
    *,
    max_attempts: int = 1,
    delay_seconds: float = 0.0,
    deadline_monotonic: float | None = None,
) -> str | None:
    """Retrieve a verified public IPv4 address for an instance with bounded polling."""
    attempts = max(1, int(max_attempts))
    delay = max(0.0, float(delay_seconds))

    for attempt in range(1, attempts + 1):
        attachments = oci.pagination.list_call_get_all_results(
            compute.list_vnic_attachments, tenancy_id, instance_id=instance_id
        ).data
        for attachment in attachments:
            if getattr(attachment, "lifecycle_state", None) in ("DETACHING", "DETACHED"):
                continue
            try:
                vnic = network.get_vnic(attachment.vnic_id).data
            except oci.exceptions.ServiceError:
                continue
            candidate = getattr(vnic, "public_ip", None)
            if _is_valid_ipv4(candidate):
                return str(candidate).strip()

        if attempt >= attempts or delay <= 0:
            break
        if deadline_monotonic is not None:
            remaining_budget = deadline_monotonic - time.monotonic()
            if remaining_budget <= 1.0:
                log("Runtime budget nearly exhausted; stopping public IP polling for this run.")
                break
            sleep_for = min(delay, max(0.0, remaining_budget - 1.0))
        else:
            sleep_for = delay
        if sleep_for > 0:
            log(f"Public IP not yet assigned (poll {attempt}/{attempts}); waiting {sleep_for:.1f}s...")
            time.sleep(sleep_for)
    return None


def _clean_env_secret(name: str) -> str:
    value = os.getenv(name, "").strip()
    if not value or "YOUR_" in value or "REPLACE_WITH" in value or "<" in value:
        return ""
    return value


def get_smtp_settings() -> dict[str, Any] | None:
    """Read SMTP notification settings from environment variables; return None if unconfigured."""
    username = _clean_env_secret("SMTP_USERNAME")
    password = _clean_env_secret("SMTP_APP_PASSWORD")
    to_email = _clean_env_secret("NOTIFY_TO_EMAIL")
    if not username or not password or not to_email:
        return None

    host = os.getenv("SMTP_HOST", "smtp.gmail.com").strip() or "smtp.gmail.com"
    raw_port = os.getenv("SMTP_PORT", "587").strip() or "587"
    port = int(raw_port)
    if port <= 0 or port > 65535:
        raise ValueError(f"SMTP_PORT must be between 1 and 65535 (got {port}).")

    from_email = _clean_env_secret("NOTIFY_FROM_EMAIL") or username
    return {
        "host": host,
        "port": port,
        "username": username,
        "password": password,
        "to_email": to_email,
        "from_email": from_email,
    }


def is_notification_sent(instance: Any) -> bool:
    """Return True if the OCI freeform tag indicates an email was already sent."""
    tags = getattr(instance, "freeform_tags", None) or {}
    return str(tags.get(EMAIL_NOTIFIED_TAG_KEY, "")).strip().lower() == "true"


def mark_notification_sent(compute: Any, instance: Any) -> None:
    """Persist the notification tag on the OCI instance while preserving existing freeform tags."""
    existing_tags = dict(getattr(instance, "freeform_tags", None) or {})
    existing_tags[EMAIL_NOTIFIED_TAG_KEY] = "true"
    details = oci.core.models.UpdateInstanceDetails(freeform_tags=existing_tags)
    compute.update_instance(instance.id, details)
    # Keep the in-memory object aligned in case the caller inspects it afterwards.
    try:
        instance.freeform_tags = existing_tags
    except Exception:
        pass


def build_notification_email(ctx: dict[str, Any], instance: Any, public_ip: str) -> EmailMessage:
    """Build the provisioning confirmation email with connection details."""
    shape_config = getattr(instance, "shape_config", None)
    ocpus = float(getattr(shape_config, "ocpus", None) or ctx["ocpus"])
    memory_gb = float(getattr(shape_config, "memory_in_gbs", None) or ctx["memory_gb"])
    region = getattr(instance, "region", None) or EXPECTED_REGION
    availability_domain = getattr(instance, "availability_domain", None) or "unknown"
    shape = getattr(instance, "shape", None) or SHAPE
    display_name = getattr(instance, "display_name", None) or ctx["display_name"]
    lifecycle_state = getattr(instance, "lifecycle_state", None) or "RUNNING"
    boot_gb = ctx["boot_gb"]
    detected_utc = datetime.now(timezone.utc).strftime("%Y-%m-%d %H:%M:%S UTC")

    body = (
        f"Your Oracle Cloud Always Free VM is provisioned and currently {lifecycle_state}.\n\n"
        "Instance Details\n"
        "----------------\n"
        f"Instance Name:       {display_name}\n"
        f"Instance OCID:       {instance.id}\n"
        f"Region:              {region}\n"
        f"Availability Domain: {availability_domain}\n"
        f"Shape:               {shape} ({ocpus:g} OCPU, {memory_gb:g} GB RAM)\n"
        "Operating System:    Ubuntu 24.04 ARM\n"
        f"Boot Volume Size:    {boot_gb} GB\n"
        f"Public IPv4 Address: {public_ip}\n"
        f"Lifecycle State:     {lifecycle_state}\n"
        f"Detected At:         {detected_utc}\n\n"
        "SSH Connection Commands\n"
        "-----------------------\n"
        "Windows PowerShell:\n"
        f'ssh -i "$HOME\\.ssh\\oracle-immich" ubuntu@{public_ip}\n\n'
        "Linux/macOS:\n"
        f"ssh -i ~/.ssh/oracle-immich ubuntu@{public_ip}\n\n"
        "Oracle Cloud Console\n"
        "--------------------\n"
        f"{OCI_COMPUTE_CONSOLE_URL}\n\n"
        "Security Reminder\n"
        "-----------------\n"
        "Your SSH private key (oracle-immich) remains on your local computer and must never be uploaded or emailed.\n"
    )
    message = EmailMessage()
    message["Subject"] = EMAIL_SUBJECT
    message.set_content(body)
    return message


def send_smtp_email(smtp_cfg: dict[str, Any], message: EmailMessage) -> None:
    """Send an email over TLS/STARTTLS using Python's standard library."""
    message["From"] = smtp_cfg["from_email"]
    message["To"] = smtp_cfg["to_email"]
    recipients = [addr.strip() for addr in smtp_cfg["to_email"].split(",") if addr.strip()]
    tls_context = ssl.create_default_context()

    if smtp_cfg["port"] == 465:
        with smtplib.SMTP_SSL(smtp_cfg["host"], smtp_cfg["port"], context=tls_context, timeout=30) as server:
            server.login(smtp_cfg["username"], smtp_cfg["password"])
            server.send_message(message, from_addr=smtp_cfg["from_email"], to_addrs=recipients)
    else:
        with smtplib.SMTP(smtp_cfg["host"], smtp_cfg["port"], timeout=30) as server:
            server.ehlo()
            server.starttls(context=tls_context)
            server.ehlo()
            server.login(smtp_cfg["username"], smtp_cfg["password"])
            server.send_message(message, from_addr=smtp_cfg["from_email"], to_addrs=recipients)


def maybe_notify_running_instance(ctx: dict[str, Any], instance: Any, public_ip: str | None) -> bool:
    """Send a one-time email when the instance is RUNNING with a public IP and not yet marked."""
    diagnostics = ctx.setdefault("diagnostics", {})
    if getattr(instance, "lifecycle_state", None) != "RUNNING":
        return False
    if not public_ip:
        log("Instance is RUNNING but no public IP is assigned yet; skipping email notification.")
        diagnostics["notification_status"] = "Pending (waiting for public IP)"
        return False
    if is_notification_sent(instance):
        log("Notification marker tag is already present; skipping duplicate email.")
        diagnostics["notification_status"] = "Already sent (deduplicated)"
        return False

    try:
        smtp_cfg = get_smtp_settings()
    except ValueError as exc:
        log(f"Invalid SMTP notification configuration ({exc}); skipping email notification.")
        diagnostics["notification_status"] = "Skipped (invalid SMTP configuration)"
        return False

    if not smtp_cfg:
        log("SMTP notification environment variables are not configured; skipping email notification.")
        diagnostics["notification_status"] = "Skipped (SMTP not configured)"
        return False

    email_msg = build_notification_email(ctx, instance, public_ip)
    try:
        log(f"Sending provisioning notification email via {smtp_cfg['host']}:{smtp_cfg['port']}...")
        send_smtp_email(smtp_cfg, email_msg)
    except Exception as exc:
        log(f"Failed to send notification email ({type(exc).__name__}: {exc}); instance remains eligible for retry.")
        diagnostics["notification_status"] = "Pending (SMTP failed; will retry)"
        return False

    log("Provisioning notification email sent successfully.")
    diagnostics["notification_status"] = "Sent"
    try:
        mark_notification_sent(ctx["compute"], instance)
        log(f"Marked instance with freeform tag {EMAIL_NOTIFIED_TAG_KEY}=true.")
    except Exception as exc:
        log(f"Warning: email was sent, but updating OCI freeform tag failed ({type(exc).__name__}: {exc}).")
    return True


def compute_jittered_interval(interval: int, jitter: int) -> float:
    """Return a randomized delay >= MIN_RETRY_INTERVAL_SECONDS within [interval - jitter, interval + jitter]."""
    safe_jitter = max(0, int(jitter))
    min_delay = max(MIN_RETRY_INTERVAL_SECONDS, int(interval) - safe_jitter)
    max_delay = max(min_delay, int(interval) + safe_jitter)
    if max_delay == min_delay:
        return float(min_delay)
    return round(random.uniform(min_delay, max_delay), 2)


def parse_retry_after_seconds(headers: Any) -> int | None:
    """Parse an integer or HTTP-date Retry-After response header into positive seconds."""
    if not headers or not hasattr(headers, "items"):
        return None
    raw_value: Any = None
    for key, value in headers.items():
        if str(key).lower() == "retry-after":
            raw_value = value
            break
    if raw_value is None:
        return None

    text = str(raw_value).strip()
    if not text:
        return None
    try:
        seconds = math.ceil(float(text))
        return seconds if seconds > 0 else None
    except ValueError:
        pass
    try:
        retry_dt = parsedate_to_datetime(text)
        if retry_dt.tzinfo is None:
            retry_dt = retry_dt.replace(tzinfo=timezone.utc)
        delta = (retry_dt - datetime.now(timezone.utc)).total_seconds()
        seconds = math.ceil(delta)
        return seconds if seconds > 0 else None
    except Exception:
        return None


def validate_subnet(network: Any, subnet_id: str) -> Any:
    """Verify subnet availability, public-IP policy, route table availability, and IGW route."""
    subnet = network.get_subnet(subnet_id).data
    if subnet.lifecycle_state != "AVAILABLE":
        raise ValueError(f"Subnet {subnet.display_name} is {subnet.lifecycle_state}, not AVAILABLE.")
    if getattr(subnet, "prohibit_public_ip_on_vnic", False):
        raise ValueError(
            f"Subnet {subnet.display_name} prohibits public IPv4 assignment "
            "(prohibit_public_ip_on_vnic=True). Configure a Mumbai public subnet."
        )
    log(f"Subnet OK: {subnet.display_name} [{subnet.id}] / {subnet.cidr_block} (public IP allowed)")

    route_table_id = getattr(subnet, "route_table_id", None)
    if not route_table_id:
        raise ValueError(
            f"Subnet {subnet.display_name} has no route_table_id; cannot verify Internet Gateway routing."
        )
    try:
        route_table = network.get_route_table(route_table_id).data
    except oci.exceptions.ServiceError as exc:
        code = str(exc.code or "")
        if exc.status in (401, 403) or "notauthorized" in code.lower():
            log(
                f"WARNING: Route table validation skipped due to OCI API permission error "
                f"[{exc.status} / {code}]: {exc.message}. Internet Gateway route is unverified."
            )
        else:
            log(
                f"WARNING: Could not verify subnet route table [{exc.status} / {code}]: "
                f"{exc.message}. Internet Gateway route is unverified."
            )
        return subnet

    rt_state = getattr(route_table, "lifecycle_state", "AVAILABLE")
    if rt_state != "AVAILABLE":
        raise ValueError(f"Subnet route table {route_table_id} is {rt_state}, not AVAILABLE.")
    rules = getattr(route_table, "route_rules", None) or []
    has_igw_route = any(
        (getattr(rule, "network_entity_id", "") or "").startswith("ocid1.internetgateway")
        and (getattr(rule, "destination", None) or getattr(rule, "cidr_block", None)) == "0.0.0.0/0"
        for rule in rules
    )
    if not has_igw_route:
        raise ValueError(
            f"Subnet {subnet.display_name} route table {route_table_id} has no 0.0.0.0/0 route to an Internet Gateway."
        )
    log("Subnet route table OK: 0.0.0.0/0 -> Internet Gateway.")
    return subnet


def next_cron_run_utc(now_utc: datetime | None = None) -> str:
    """Return the next UTC timestamp matching Cloudflare Cron schedule '*/5 * * * *'."""
    now = (now_utc or datetime.now(timezone.utc)).astimezone(timezone.utc)
    candidate = now.replace(second=0, microsecond=0) + timedelta(minutes=1)
    while candidate.minute % 5 != 0:
        candidate += timedelta(minutes=1)
    return candidate.strftime("%Y-%m-%d %H:%M UTC (cron: */5 * * * *)")


def write_github_step_summary(summary: dict[str, Any]) -> None:
    """Write a concise, secret-free Markdown step summary when running inside GitHub Actions."""
    summary_path = os.getenv("GITHUB_STEP_SUMMARY", "").strip()
    if not summary_path:
        return
    lines = [
        "### OCI Mumbai A1.Flex Provisioning Summary",
        "",
        "| Field | Value |",
        "|---|---|",
        f"| Region / Instance | `{EXPECTED_REGION}` / `{summary.get('display_name', 'oci-a1-free-server')}` |",
        f"| Outcome | `{summary.get('outcome', 'UNKNOWN')}` |",
        f"| Capacity Available | {summary.get('capacity_available', 'Unknown')} |",
        f"| Latest Lifecycle State | `{summary.get('lifecycle_state', 'None')}` |",
        f"| Retry Attempts | {summary.get('attempts', 0)} |",
        f"| Next Scheduled Workflow Retry | {summary.get('next_scheduled_retry', next_cron_run_utc())} |",
        f"| Notification Status | {summary.get('notification_status', 'Pending')} |",
        "",
    ]
    try:
        with open(summary_path, "a", encoding="utf-8") as handle:
            handle.write("\n".join(lines))
    except Exception:
        pass


def make_launch_details(
    *, tenancy_id: str, ad: str, subnet_id: str,
    image_id: str, ssh_public_key: str, display_name: str,
    ocpus: float, memory_gb: float, boot_gb: int,
) -> Any:
    return oci.core.models.LaunchInstanceDetails(
        compartment_id=tenancy_id,
        availability_domain=ad,
        # Intentionally omit fault_domain. OCI can pick the best available FD.
        display_name=display_name,
        shape=SHAPE,
        shape_config=oci.core.models.LaunchInstanceShapeConfigDetails(
            ocpus=ocpus,
            memory_in_gbs=memory_gb,
        ),
        source_details=oci.core.models.InstanceSourceViaImageDetails(
            source_type="image",
            image_id=image_id,
            boot_volume_size_in_gbs=boot_gb,
        ),
        create_vnic_details=oci.core.models.CreateVnicDetails(
            subnet_id=subnet_id,
            assign_public_ip=True,
        ),
        metadata={"ssh_authorized_keys": ssh_public_key},
        freeform_tags={"purpose": "always-free-a1-capacity-retry", "managed-by": "oci-mumbai-a1-retry"},
    )


def validate_and_prepare() -> dict[str, Any]:
    config = load_oci_config()
    tenancy_id = config["tenancy"]
    subnet_id = env_required("RETRY_SUBNET_ID")
    ssh_public_key = get_ssh_public_key()
    display_name = os.getenv("RETRY_DISPLAY_NAME", "oci-a1-free-server").strip()
    if not display_name:
        raise ValueError("RETRY_DISPLAY_NAME cannot be empty.")

    ocpus = float(os.getenv("RETRY_OCPUS", str(MAX_OCPUS)))
    memory_gb = float(os.getenv("RETRY_MEMORY_GB", str(MAX_MEMORY_GB)))
    boot_gb = int(os.getenv("RETRY_BOOT_VOLUME_GB", "50"))
    interval = int(os.getenv("RETRY_INTERVAL_SECONDS", "180"))
    jitter = int(os.getenv("RETRY_JITTER_SECONDS", str(DEFAULT_JITTER_SECONDS)))
    ip_poll_attempts = int(os.getenv("RETRY_IP_POLL_ATTEMPTS", str(DEFAULT_IP_POLL_ATTEMPTS)))
    ip_poll_delay_seconds = float(os.getenv("RETRY_IP_POLL_DELAY_SECONDS", str(DEFAULT_IP_POLL_DELAY_SECONDS)))

    # Hard guardrails: this tool must never request resources above this tenancy's known free quota.
    if ocpus <= 0 or ocpus > MAX_OCPUS:
        raise ValueError(f"RETRY_OCPUS must be >0 and <= {MAX_OCPUS}; refusing any larger request.")
    if memory_gb <= 0 or memory_gb > MAX_MEMORY_GB:
        raise ValueError(f"RETRY_MEMORY_GB must be >0 and <= {MAX_MEMORY_GB}; refusing any larger request.")
    if boot_gb <= 0 or boot_gb > MAX_BOOT_VOLUME_GB:
        raise ValueError(f"RETRY_BOOT_VOLUME_GB must be >0 and <= {MAX_BOOT_VOLUME_GB}.")
    if interval < MIN_RETRY_INTERVAL_SECONDS:
        raise ValueError(f"RETRY_INTERVAL_SECONDS must be at least {MIN_RETRY_INTERVAL_SECONDS} seconds to avoid excessive API calls.")
    if jitter < 0:
        raise ValueError("RETRY_JITTER_SECONDS cannot be negative.")
    if ip_poll_attempts < 1 or ip_poll_attempts > 10:
        raise ValueError("RETRY_IP_POLL_ATTEMPTS must be between 1 and 10.")
    if ip_poll_delay_seconds < 0 or ip_poll_delay_seconds > 30:
        raise ValueError("RETRY_IP_POLL_DELAY_SECONDS must be between 0 and 30.")

    identity = oci.identity.IdentityClient(config)
    compute = oci.core.ComputeClient(config)
    network = oci.core.VirtualNetworkClient(config)

    tenancy = identity.get_tenancy(tenancy_id).data
    home_region_key = str(tenancy.home_region_key).upper()
    log(f"Authenticated to tenancy: {tenancy.name}")
    log(f"Configured API region: {config['region']}")
    log(f"Tenancy home-region key: {home_region_key}")
    # OCI returns a short home-region key (BOM for Mumbai), while the SDK
    # config uses the region identifier (ap-mumbai-1). They are not identical.
    if home_region_key != "BOM":
        raise ValueError(
            f"Tenancy home-region key is {home_region_key!r}, not 'BOM' (Mumbai). "
            "Always Free compute is tied to the home region; refusing to launch elsewhere."
        )

    validate_subnet(network, subnet_id)

    image = discover_image(compute, tenancy_id)
    image_compat = oci.pagination.list_call_get_all_results(
        compute.list_image_shape_compatibility_entries, image.id
    ).data
    if not any(entry.shape == SHAPE for entry in image_compat):
        raise ValueError(f"Image {image.display_name} is not listed as compatible with {SHAPE}.")

    availability_domains = oci.pagination.list_call_get_all_results(
        identity.list_availability_domains, tenancy_id
    ).data
    if not availability_domains:
        raise ValueError("OCI returned no availability domains for this tenancy.")

    # Oracle's own troubleshooting guidance recommends omitting the fault domain
    # so OCI can select the best available placement. Try each AD once per round.
    placements = [ad.name for ad in availability_domains]
    if not placements:
        raise ValueError("OCI returned no availability domains; cannot select a placement.")

    # Check for our named instance first. On later scheduled runs it may already
    # consume the full A1 quota; that is success, not a reason to abort pre-flight.
    already_exists = existing_named_instance(
        compute, tenancy_id, display_name
    )

    # Check the A1 quota before attempting any new create operation.
    if not already_exists:
        used_cpu, used_ram, active_instances = active_a1_usage(compute, tenancy_id)
        if used_cpu + ocpus > MAX_OCPUS or used_ram + memory_gb > MAX_MEMORY_GB:
            names = ", ".join(f"{i.display_name} ({i.lifecycle_state})" for i in active_instances) or "none"
            raise ValueError(
                f"A1 quota guard: existing active usage is {used_cpu:g} OCPU / {used_ram:g} GB; "
                f"requested {ocpus:g} / {memory_gb:g} would exceed this tenancy's {MAX_OCPUS:g} OCPU / "
                f"{MAX_MEMORY_GB:g} GB limit. Active A1 instances: {names}."
            )
    else:
        log(f"Existing target instance found during pre-flight: {already_exists.id} ({already_exists.lifecycle_state}).")

    log(f"Discovered {len(availability_domains)} availability domain(s). Fault domain will be selected automatically by OCI.")
    log(f"Requested size: {ocpus:g} OCPU / {memory_gb:g} GB RAM / {boot_gb} GB boot volume.")
    log(f"Region: {EXPECTED_REGION} | Display name: {display_name}")
    return {
        "config": config,
        "tenancy_id": tenancy_id,
        "compute": compute,
        "network": network,
        "subnet_id": subnet_id,
        "ssh_public_key": ssh_public_key,
        "display_name": display_name,
        "ocpus": ocpus,
        "memory_gb": memory_gb,
        "boot_gb": boot_gb,
        "interval": interval,
        "jitter": jitter,
        "ip_poll_attempts": ip_poll_attempts,
        "ip_poll_delay_seconds": ip_poll_delay_seconds,
        "image": image,
        "placements": placements,
        "diagnostics": {},
    }


def _handle_running_instance(ctx: dict[str, Any], instance: Any) -> None:
    ip = get_public_ip(
        ctx["compute"],
        ctx["network"],
        ctx["tenancy_id"],
        instance.id,
        max_attempts=ctx.get("ip_poll_attempts", 1),
        delay_seconds=ctx.get("ip_poll_delay_seconds", 0.0),
        deadline_monotonic=ctx.get("deadline_monotonic"),
    )
    if ip:
        log(f"Public IP: {ip}")
        log(f"SSH: ssh -i <your-private-ssh-key> ubuntu@{ip}")
    maybe_notify_running_instance(ctx, instance, ip)


def reconcile_ambiguous_launch(ctx: dict[str, Any], exc: BaseException, ad: str) -> str:
    """Reconcile OCI state after an ambiguous network/timeout error during launch_instance."""
    diagnostics = ctx.setdefault("diagnostics", {})
    log(f"Ambiguous network/timeout error during launch in {ad} ({type(exc).__name__}: {exc}).")
    log("Launch outcome is uncertain; reconciling instance state with Oracle Cloud before taking further action...")
    try:
        reconciled = existing_named_instance(ctx["compute"], ctx["tenancy_id"], ctx["display_name"])
    except Exception as reconcile_exc:
        log(f"Reconciliation check failed ({type(reconcile_exc).__name__}: {reconcile_exc}); will retry safely after wait.")
        return "RETRY_LATER"

    if not reconciled:
        log(
            f"Reconciliation confirmed no existing instance named {ctx['display_name']!r}; "
            "permitting controlled retry after delay."
        )
        diagnostics["lifecycle_state"] = "None"
        return "RETRY_LATER"

    state = getattr(reconciled, "lifecycle_state", "UNKNOWN")
    diagnostics["lifecycle_state"] = state
    diagnostics["capacity_available"] = "Yes"
    log(
        f"Reconciliation found existing instance {reconciled.id} in state {state}; "
        "will not issue another launch request."
    )
    if state in ("PROVISIONING", "STARTING"):
        log("Treating existing instance as an accepted launch; subsequent runs will monitor it.")
        diagnostics["notification_status"] = "Pending (instance provisioning)"
        return "EXISTS"
    if state == "RUNNING":
        _handle_running_instance(ctx, reconciled)
        return "EXISTS"
    return "EXISTS"


def one_round(ctx: dict[str, Any]) -> str:
    compute = ctx["compute"]
    tenancy_id = ctx["tenancy_id"]
    display_name = ctx["display_name"]
    diagnostics = ctx.setdefault("diagnostics", {})
    diagnostics.pop("last_retry_after", None)

    existing = existing_named_instance(compute, tenancy_id, display_name)
    if existing:
        state = getattr(existing, "lifecycle_state", "UNKNOWN")
        diagnostics["lifecycle_state"] = state
        diagnostics["capacity_available"] = "N/A (instance already exists)"
        log(f"An instance named {display_name!r} already exists: {existing.id} ({state}).")
        if state == "RUNNING":
            _handle_running_instance(ctx, existing)
        else:
            diagnostics["notification_status"] = f"Pending (instance state: {state})"
        log("No new instance will be created; duplicate prevention is active.")
        return "EXISTS"

    image = ctx["image"]
    for ad in ctx["placements"]:
        log(f"Trying {SHAPE} in {ad} (region: {EXPECTED_REGION}, fault domain: OCI automatic selection)...")
        details = make_launch_details(
            tenancy_id=tenancy_id,
            ad=ad,
            subnet_id=ctx["subnet_id"],
            image_id=image.id,
            ssh_public_key=ctx["ssh_public_key"],
            display_name=display_name,
            ocpus=ctx["ocpus"],
            memory_gb=ctx["memory_gb"],
            boot_gb=ctx["boot_gb"],
        )
        # One token per placement attempt protects against an ambiguous request retry.
        retry_token = str(uuid.uuid4())
        try:
            response = compute.launch_instance(
                details,
                opc_retry_token=retry_token,
                retry_strategy=oci.retry.NoneRetryStrategy(),
            )
            instance = response.data
            state = getattr(instance, "lifecycle_state", "PROVISIONING")
            diagnostics["lifecycle_state"] = state
            diagnostics["capacity_available"] = "Yes"
            diagnostics["notification_status"] = "Pending (instance provisioning)"
            log("SUCCESS: Oracle accepted the instance launch request.")
            log(f"Instance OCID: {instance.id}")
            log(f"Availability domain: {instance.availability_domain}")
            log("Fault domain: selected automatically by OCI")
            log(f"Lifecycle state: {state}")
            log("The instance may take a few minutes to reach RUNNING. Later scheduled runs will detect it and will not create duplicates.")
            return "CREATED"
        except oci.exceptions.ServiceError as exc:
            message = str(exc.message or "")
            code = str(exc.code or "")
            if exc.status == 500 and "capacity" in message.lower():
                log(f"No host capacity in availability domain {ad} with automatic fault-domain selection.")
                continue
            if exc.status == 429 or "TooManyRequests" in code:
                retry_after = parse_retry_after_seconds(getattr(exc, "headers", None))
                diagnostics["last_retry_after"] = retry_after
                if retry_after:
                    log(f"OCI rate limit reached (429, Retry-After={retry_after}s): {message}")
                else:
                    log(f"OCI rate limit reached (429): {message}")
                return "RATE_LIMITED"
            log(f"Non-capacity OCI error [{exc.status} / {code}]: {message}")
            diagnostics["capacity_available"] = "Unknown (OCI error)"
            return "ERROR"
        except (oci.exceptions.ConnectTimeout, oci.exceptions.RequestException, TimeoutError, ConnectionError) as exc:
            return reconcile_ambiguous_launch(ctx, exc, ad)

    log("No capacity found in any eligible availability domain during this round.")
    diagnostics["capacity_available"] = "No"
    diagnostics["lifecycle_state"] = "None"
    return "NO_CAPACITY"


def main() -> int:
    parser = argparse.ArgumentParser(description="Retry Oracle Always Free A1.Flex provisioning in Mumbai.")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check", action="store_true", help="Validate OCI credentials, region, subnet, image, and quota; do not launch.")
    mode.add_argument("--loop", action="store_true", help="Keep retrying locally until an instance is created or one already exists.")
    parser.add_argument("--once", action="store_true", help="Run one placement round (default when neither --check nor --loop is selected).")
    parser.add_argument(
        "--max-runtime-seconds",
        type=int,
        default=0,
        help="Stop retry loop after this many seconds; 0 means unlimited.",
    )
    args = parser.parse_args()
    if args.max_runtime_seconds < 0:
        parser.error("--max-runtime-seconds cannot be negative")
    if args.max_runtime_seconds and not args.loop:
        parser.error("--max-runtime-seconds requires --loop")

    load_dotenv(Path(__file__).resolve().with_name(".env"))
    configure_file_logger()
    summary: dict[str, Any] = {
        "display_name": os.getenv("RETRY_DISPLAY_NAME", "oci-a1-free-server").strip() or "oci-a1-free-server",
        "outcome": "UNKNOWN",
        "capacity_available": "Unknown",
        "lifecycle_state": "None",
        "attempts": 0,
        "next_scheduled_retry": next_cron_run_utc(),
        "notification_status": "Pending",
    }

    try:
        ctx = validate_and_prepare()
    except ValueError as exc:
        log(f"CONFIGURATION ERROR: {exc}")
        summary["outcome"] = "CONFIGURATION_ERROR"
        write_github_step_summary(summary)
        return EXIT_CONFIG_ERROR
    except oci.exceptions.ServiceError as exc:
        log(f"OCI PRE-FLIGHT ERROR [{exc.status} / {exc.code}]: {exc.message}")
        summary["outcome"] = "PRE_FLIGHT_ERROR"
        write_github_step_summary(summary)
        return EXIT_CONFIG_ERROR
    except Exception as exc:
        log(f"PRE-FLIGHT ERROR: {type(exc).__name__}: {exc}")
        summary["outcome"] = "PRE_FLIGHT_ERROR"
        write_github_step_summary(summary)
        return EXIT_CONFIG_ERROR

    summary["display_name"] = ctx["display_name"]
    if args.check:
        log("Pre-flight checks passed. No instance was launched (--check).")
        summary["outcome"] = "CHECK_PASSED"
        summary["capacity_available"] = "N/A (--check)"
        write_github_step_summary(summary)
        return EXIT_SUCCESS

    loop_started = time.monotonic()
    deadline_monotonic = (
        loop_started + args.max_runtime_seconds if args.max_runtime_seconds else None
    )
    ctx["deadline_monotonic"] = deadline_monotonic
    rate_limit_streak = 0
    attempt = 0

    def _finalize(exit_code: int, outcome: str) -> int:
        diag = ctx.get("diagnostics", {})
        summary["outcome"] = outcome
        summary["attempts"] = attempt
        summary["capacity_available"] = diag.get("capacity_available", summary["capacity_available"])
        summary["lifecycle_state"] = diag.get("lifecycle_state", summary["lifecycle_state"])
        summary["notification_status"] = diag.get("notification_status", summary["notification_status"])
        if outcome in ("CREATED", "EXISTS"):
            summary["next_scheduled_retry"] = "Not needed (instance provisioned)"
        write_github_step_summary(summary)
        return exit_code

    while True:
        attempt += 1
        log(f"[Attempt #{attempt}] Region={EXPECTED_REGION} | Instance={ctx['display_name']}")
        result = one_round(ctx)
        log(f"[Attempt #{attempt}] Round outcome: {result}")
        if result in ("CREATED", "EXISTS"):
            return _finalize(EXIT_SUCCESS, result)
        if result == "ERROR":
            return _finalize(EXIT_ERROR, result)
        if not args.loop:
            if result == "RATE_LIMITED":
                log("Stopping this run; try again on the next scheduled run or after the configured wait.")
            # Retryable outcomes exit nonzero so GitHub Actions does not report unprovisioned runs as success.
            return _finalize(EXIT_RETRYABLE, result)

        if result == "RATE_LIMITED":
            rate_limit_streak += 1
            exp_backoff = min(
                MAX_BACKOFF_SECONDS,
                ctx["interval"] * (2 ** rate_limit_streak),
            )
            retry_after = ctx.get("diagnostics", {}).get("last_retry_after")
            base_sleep: float = float(max(exp_backoff, retry_after)) if retry_after else float(exp_backoff)
        else:
            rate_limit_streak = 0
            base_sleep = compute_jittered_interval(ctx["interval"], ctx.get("jitter", DEFAULT_JITTER_SECONDS))

        if deadline_monotonic is not None:
            remaining = deadline_monotonic - time.monotonic()
            if remaining <= 0:
                log("Retry window elapsed without provisioning an instance. Exiting with retryable status.")
                return _finalize(EXIT_RETRYABLE, result)
            if result == "RATE_LIMITED" and base_sleep > remaining:
                log(
                    f"Required rate-limit backoff ({base_sleep:.1f}s) exceeds remaining retry window "
                    f"({remaining:.1f}s). Stopping this run with retryable status."
                )
                return _finalize(EXIT_RETRYABLE, result)
            sleep_seconds = min(base_sleep, remaining)
        else:
            sleep_seconds = base_sleep

        next_attempt_at = datetime.now().astimezone() + timedelta(seconds=sleep_seconds)
        next_stamp = next_attempt_at.strftime("%Y-%m-%d %H:%M:%S %Z")
        if result == "RATE_LIMITED":
            log(
                f"Rate-limit backoff (attempt {rate_limit_streak}): waiting {sleep_seconds:.1f} seconds "
                f"before another attempt (next attempt ~{next_stamp})..."
            )
        else:
            log(
                f"Waiting {sleep_seconds:.1f} seconds before another attempt "
                f"(next attempt ~{next_stamp})..."
            )
        try:
            time.sleep(sleep_seconds)
        except KeyboardInterrupt:
            log("Stopped by user.")
            return _finalize(EXIT_INTERRUPTED, "INTERRUPTED")
        if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
            log("Retry window elapsed without provisioning an instance. Exiting with retryable status.")
            return _finalize(EXIT_RETRYABLE, result)


if __name__ == "__main__":
    raise SystemExit(main())
