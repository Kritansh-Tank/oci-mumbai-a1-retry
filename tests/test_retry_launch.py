"""Unit tests for provisioning retry, reliability improvements, and SMTP notifications."""
from __future__ import annotations

import os
import smtplib
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

# Allow tests to run even in environments where the optional OCI SDK isn't installed globally.
try:
    import oci  # type: ignore  # noqa: F401
except ModuleNotFoundError:
    class _ServiceError(Exception):
        def __init__(self, status: int, code: str, headers: dict | None, message: str) -> None:
            super().__init__(message)
            self.status = status
            self.code = code
            self.headers = headers or {}
            self.message = message

    class _ConnectTimeout(Exception):
        pass

    class _RequestException(Exception):
        pass

    class _UpdateInstanceDetails:
        def __init__(self, **kwargs):
            for k, v in kwargs.items():
                setattr(self, k, v)

    _oci = types.ModuleType("oci")
    _oci.exceptions = types.SimpleNamespace(
        ServiceError=_ServiceError,
        ConnectTimeout=_ConnectTimeout,
        RequestException=_RequestException,
    )
    _oci.retry = types.SimpleNamespace(NoneRetryStrategy=lambda: None)
    _oci.pagination = types.SimpleNamespace(
        list_call_get_all_results=lambda fn, *args, **kwargs: fn(*args, **kwargs)
    )
    _oci.core = types.SimpleNamespace(
        models=types.SimpleNamespace(
            LaunchInstanceDetails=lambda **kw: types.SimpleNamespace(**kw),
            LaunchInstanceShapeConfigDetails=lambda **kw: types.SimpleNamespace(**kw),
            InstanceSourceViaImageDetails=lambda **kw: types.SimpleNamespace(**kw),
            CreateVnicDetails=lambda **kw: types.SimpleNamespace(**kw),
            UpdateInstanceDetails=_UpdateInstanceDetails,
        )
    )
    sys.modules["oci"] = _oci

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import retry_launch  # noqa: E402


SMTP_ENV = {
    "SMTP_HOST": "smtp.gmail.com",
    "SMTP_PORT": "587",
    "SMTP_USERNAME": "sender@example.com",
    "SMTP_APP_PASSWORD": "test-app-password-not-real",
    "NOTIFY_TO_EMAIL": "recipient@example.com",
    "RETRY_LOG_FILE": "",
}


def make_service_error(
    status: int,
    code: str,
    message: str,
    headers: dict[str, str] | None = None,
) -> Exception:
    try:
        return retry_launch.oci.exceptions.ServiceError(status, code, headers or {}, message)
    except TypeError:
        err = retry_launch.oci.exceptions.ServiceError(status, code, message)
        err.headers = headers or {}
        return err


def make_instance(
    *,
    instance_id: str = "ocid1.instance.oc1.bom.example",
    display_name: str = "oci-a1-free-server",
    lifecycle_state: str = "RUNNING",
    freeform_tags: dict[str, str] | None = None,
    availability_domain: str = "xxxx:AP-MUMBAI-1-AD-1",
    ocpus: float = 2.0,
    memory_in_gbs: float = 12.0,
) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        id=instance_id,
        display_name=display_name,
        lifecycle_state=lifecycle_state,
        freeform_tags={} if freeform_tags is None else dict(freeform_tags),
        availability_domain=availability_domain,
        region="ap-mumbai-1",
        shape="VM.Standard.A1.Flex",
        shape_config=types.SimpleNamespace(ocpus=ocpus, memory_in_gbs=memory_in_gbs),
    )


def make_page(data: list[object]) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        data=data,
        status=200,
        headers={},
        request=None,
        has_next_page=False,
        next_page=None,
    )


def make_ctx(
    instances: list[types.SimpleNamespace],
    public_ip: str | None = "203.0.113.10",
    *,
    interval: int = 60,
    jitter: int = 10,
    ip_poll_attempts: int = 1,
    ip_poll_delay_seconds: float = 0.0,
) -> dict[str, object]:
    compute = mock.MagicMock()
    compute.list_instances.__name__ = "list_instances"
    compute.list_vnic_attachments.__name__ = "list_vnic_attachments"
    compute.list_instances.return_value = make_page(instances)
    compute.list_vnic_attachments.return_value = make_page(
        [types.SimpleNamespace(vnic_id="ocid1.vnic.oc1.bom.example")] if public_ip else []
    )
    compute.launch_instance.side_effect = make_service_error(
        500, "InternalError", "Out of host capacity."
    )

    network = mock.MagicMock()
    network.get_vnic.return_value = types.SimpleNamespace(
        data=types.SimpleNamespace(public_ip=public_ip)
    )

    return {
        "tenancy_id": "ocid1.tenancy.oc1..example",
        "compute": compute,
        "network": network,
        "subnet_id": "ocid1.subnet.oc1.bom.example",
        "ssh_public_key": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleTestKey",
        "display_name": "oci-a1-free-server",
        "ocpus": 2.0,
        "memory_gb": 12.0,
        "boot_gb": 50,
        "interval": interval,
        "jitter": jitter,
        "ip_poll_attempts": ip_poll_attempts,
        "ip_poll_delay_seconds": ip_poll_delay_seconds,
        "image": types.SimpleNamespace(id="ocid1.image.oc1.bom.example"),
        "placements": ["xxxx:AP-MUMBAI-1-AD-1"],
        "diagnostics": {},
    }


class NotificationTests(unittest.TestCase):
    def setUp(self) -> None:
        retry_launch.configure_file_logger("")

    def test_1_no_instance_exists_sends_no_email(self) -> None:
        ctx = make_ctx(instances=[])
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "NO_CAPACITY")
        smtp_cls.assert_not_called()
        ctx["compute"].update_instance.assert_not_called()

    def test_2_instance_provisioning_sends_no_email(self) -> None:
        instance = make_instance(lifecycle_state="PROVISIONING")
        ctx = make_ctx(instances=[instance], public_ip="203.0.113.10")
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        smtp_cls.assert_not_called()
        ctx["compute"].update_instance.assert_not_called()

    def test_3_instance_running_without_public_ip_sends_no_email(self) -> None:
        instance = make_instance(lifecycle_state="RUNNING")
        ctx = make_ctx(instances=[instance], public_ip=None, ip_poll_attempts=3, ip_poll_delay_seconds=5.0)
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls, mock.patch.object(retry_launch.time, "sleep") as sleep_mock:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        self.assertEqual(sleep_mock.call_count, 2)
        smtp_cls.assert_not_called()
        ctx["compute"].update_instance.assert_not_called()

    def test_public_ip_becomes_available_during_polling_triggers_email(self) -> None:
        instance = make_instance(lifecycle_state="RUNNING")
        ctx = make_ctx(instances=[instance], public_ip=None, ip_poll_attempts=3, ip_poll_delay_seconds=5.0)
        ctx["compute"].list_vnic_attachments.side_effect = [
            make_page([]),
            make_page([types.SimpleNamespace(vnic_id="ocid1.vnic.oc1.bom.example")]),
        ]
        ctx["network"].get_vnic.return_value = types.SimpleNamespace(
            data=types.SimpleNamespace(public_ip="203.0.113.99")
        )

        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls, mock.patch.object(retry_launch.time, "sleep") as sleep_mock:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        sleep_mock.assert_called_once_with(5.0)
        smtp_cls.assert_called_once()
        ctx["compute"].update_instance.assert_called_once()

    def test_4_and_7_running_with_ip_sends_one_email_and_preserves_tags(self) -> None:
        existing_tags = {
            "purpose": "always-free-a1-capacity-retry",
            "managed-by": "oci-mumbai-a1-retry",
            "environment": "homelab",
        }
        instance = make_instance(lifecycle_state="RUNNING", freeform_tags=existing_tags)
        ctx = make_ctx(instances=[instance], public_ip="203.0.113.42")

        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            smtp_server = smtp_cls.return_value.__enter__.return_value
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        smtp_cls.assert_called_once_with("smtp.gmail.com", 587, timeout=30)
        smtp_server.starttls.assert_called_once()
        smtp_server.login.assert_called_once_with(
            "sender@example.com", "test-app-password-not-real"
        )
        smtp_server.send_message.assert_called_once()

        sent_msg = smtp_server.send_message.call_args.args[0]
        self.assertEqual(
            sent_msg["Subject"],
            "Oracle Cloud VM Successfully Provisioned \u2013 Mumbai",
        )
        self.assertEqual(sent_msg["From"], "sender@example.com")
        self.assertEqual(sent_msg["To"], "recipient@example.com")

        body = sent_msg.get_content()
        for expected_fragment in (
            "RUNNING",
            "oci-a1-free-server",
            "ocid1.instance.oc1.bom.example",
            "ap-mumbai-1",
            "xxxx:AP-MUMBAI-1-AD-1",
            "VM.Standard.A1.Flex",
            "2 OCPU, 12 GB RAM",
            "Ubuntu 24.04 ARM",
            "50 GB",
            "203.0.113.42",
            'ssh -i "$HOME\\.ssh\\oracle-immich" ubuntu@203.0.113.42',
            "ssh -i ~/.ssh/oracle-immich ubuntu@203.0.113.42",
            "https://cloud.oracle.com/compute/instances",
            "never be uploaded or emailed",
        ):
            self.assertIn(expected_fragment, body)

        ctx["compute"].update_instance.assert_called_once()
        updated_id, update_details = ctx["compute"].update_instance.call_args.args
        self.assertEqual(updated_id, instance.id)
        self.assertEqual(
            update_details.freeform_tags,
            {
                "purpose": "always-free-a1-capacity-retry",
                "managed-by": "oci-mumbai-a1-retry",
                "environment": "homelab",
                "email-notification-sent": "true",
            },
        )

    def test_5_already_notified_tag_skips_email(self) -> None:
        instance = make_instance(
            lifecycle_state="RUNNING",
            freeform_tags={
                "purpose": "always-free-a1-capacity-retry",
                "email-notification-sent": "true",
            },
        )
        ctx = make_ctx(instances=[instance], public_ip="203.0.113.42")
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        smtp_cls.assert_not_called()
        ctx["compute"].update_instance.assert_not_called()

    def test_6_smtp_failure_does_not_mark_instance_notified(self) -> None:
        instance = make_instance(
            lifecycle_state="RUNNING",
            freeform_tags={"purpose": "always-free-a1-capacity-retry"},
        )
        ctx = make_ctx(instances=[instance], public_ip="203.0.113.42")
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            smtp_server = smtp_cls.return_value.__enter__.return_value
            smtp_server.send_message.side_effect = smtplib.SMTPException("temporary failure")
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        smtp_server.send_message.assert_called_once()
        ctx["compute"].update_instance.assert_not_called()
        self.assertNotIn("email-notification-sent", instance.freeform_tags)

    def test_8_later_scheduled_execution_does_not_duplicate_email(self) -> None:
        instance = make_instance(
            lifecycle_state="RUNNING",
            freeform_tags={"purpose": "always-free-a1-capacity-retry"},
        )
        ctx = make_ctx(instances=[instance], public_ip="203.0.113.42")

        def apply_update(instance_id: str, details: object) -> None:
            instance.freeform_tags = dict(details.freeform_tags)

        ctx["compute"].update_instance.side_effect = apply_update

        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            first_result = retry_launch.one_round(ctx)
            second_result = retry_launch.one_round(ctx)

        self.assertEqual(first_result, "EXISTS")
        self.assertEqual(second_result, "EXISTS")
        self.assertEqual(smtp_cls.call_count, 1)
        self.assertEqual(ctx["compute"].update_instance.call_count, 1)


class JitterAndRetryTests(unittest.TestCase):
    def setUp(self) -> None:
        retry_launch.configure_file_logger("")

    def test_jitter_never_below_60_and_within_bounds(self) -> None:
        with mock.patch.object(retry_launch.random, "uniform", side_effect=[60.0, 65.4, 70.0]):
            delays = [retry_launch.compute_jittered_interval(60, 10) for _ in range(3)]
        for delay in delays:
            self.assertGreaterEqual(delay, 60.0)
            self.assertLessEqual(delay, 70.0)

        for lo, hi in [(60, 25), (180, 10)]:
            with mock.patch.object(retry_launch.random, "uniform", side_effect=lambda a, b: (a + b) / 2):
                val = retry_launch.compute_jittered_interval(lo, hi)
            self.assertGreaterEqual(val, 60.0)
            self.assertLessEqual(val, lo + hi)

    def test_180_second_max_runtime_respected(self) -> None:
        ctx = make_ctx(instances=[], interval=60, jitter=10)
        sleeps: list[float] = []
        clock = [0.0]

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx
        ), mock.patch.object(
            retry_launch.random, "uniform", return_value=64.0
        ), mock.patch.object(
            retry_launch.time, "sleep", side_effect=fake_sleep
        ), mock.patch.object(
            retry_launch.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            rc = retry_launch.main()

        self.assertEqual(rc, retry_launch.EXIT_RETRYABLE)
        self.assertEqual(sleeps, [64.0, 64.0, 52.0])
        self.assertAlmostEqual(sum(sleeps), 180.0)
        self.assertEqual(ctx["compute"].launch_instance.call_count, 3)

    def test_retry_after_header_not_reduced_by_jitter(self) -> None:
        self.assertEqual(retry_launch.parse_retry_after_seconds({"retry-after": "150"}), 150)
        ctx = make_ctx(instances=[], interval=60, jitter=10)
        ctx["compute"].launch_instance.side_effect = [
            make_service_error(429, "TooManyRequests", "slow down", {"Retry-After": "150"}),
            types.SimpleNamespace(data=make_instance(lifecycle_state="PROVISIONING")),
        ]
        sleeps: list[float] = []
        clock = [0.0]

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx
        ), mock.patch.object(
            retry_launch.random, "uniform", side_effect=AssertionError("jitter must not run on 429")
        ), mock.patch.object(
            retry_launch.time, "sleep", side_effect=fake_sleep
        ), mock.patch.object(
            retry_launch.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            rc = retry_launch.main()

        self.assertEqual(rc, 0)
        self.assertEqual(sleeps, [150.0])

    def test_auth_and_quota_errors_do_not_enter_retry_loop(self) -> None:
        for err in (
            make_service_error(401, "NotAuthenticated", "Invalid signature"),
            make_service_error(400, "LimitExceeded", "Quota exceeded"),
        ):
            ctx = make_ctx(instances=[], interval=60, jitter=10)
            ctx["compute"].launch_instance.side_effect = err
            with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
                retry_launch, "load_dotenv"
            ), mock.patch.object(
                retry_launch, "validate_and_prepare", return_value=ctx
            ), mock.patch.object(
                retry_launch.time, "sleep", side_effect=AssertionError("must not sleep on fatal error")
            ), mock.patch.object(
                sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
            ):
                rc = retry_launch.main()

            self.assertEqual(rc, retry_launch.EXIT_ERROR)
            self.assertEqual(ctx["compute"].launch_instance.call_count, 1)

    def test_exit_codes_for_outcomes_and_terminated_instances(self) -> None:
        # 1. --check returns EXIT_SUCCESS (0)
        ctx = make_ctx(instances=[], interval=60, jitter=10)
        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--check"]
        ):
            self.assertEqual(retry_launch.main(), retry_launch.EXIT_SUCCESS)

        # 2. --once with NO_CAPACITY, RATE_LIMITED, RETRY_LATER returns EXIT_RETRYABLE (3)
        for side_effect in (
            make_service_error(500, "InternalError", "Out of host capacity."),
            make_service_error(429, "TooManyRequests", "Too many requests"),
            retry_launch.oci.exceptions.ConnectTimeout("timed out"),
        ):
            ctx_retry = make_ctx(instances=[], interval=60, jitter=10)
            ctx_retry["compute"].launch_instance.side_effect = side_effect
            with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
                retry_launch, "load_dotenv"
            ), mock.patch.object(
                retry_launch, "validate_and_prepare", return_value=ctx_retry
            ), mock.patch.object(
                sys, "argv", ["retry_launch.py", "--once"]
            ):
                self.assertEqual(retry_launch.main(), retry_launch.EXIT_RETRYABLE)

        # 3. Rate-limit backoff exceeding remaining loop runtime returns EXIT_RETRYABLE (3)
        ctx_rl = make_ctx(instances=[], interval=60, jitter=10)
        ctx_rl["compute"].launch_instance.side_effect = make_service_error(
            429, "TooManyRequests", "slow down", {"Retry-After": "300"}
        )
        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx_rl
        ), mock.patch.object(
            retry_launch.time, "monotonic", return_value=0.0
        ), mock.patch.object(
            retry_launch.time, "sleep", side_effect=AssertionError("should stop early without sleeping")
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            self.assertEqual(retry_launch.main(), retry_launch.EXIT_RETRYABLE)

        # 4. TERMINATED / TERMINATING instances are ignored and do NOT return EXISTS (0)
        terminated = make_instance(lifecycle_state="TERMINATED")
        terminating = make_instance(lifecycle_state="TERMINATING")
        ctx_term = make_ctx(instances=[terminated, terminating], interval=60, jitter=10)
        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx_term
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--once"]
        ):
            rc = retry_launch.main()
        self.assertEqual(rc, retry_launch.EXIT_RETRYABLE)
        ctx_term["compute"].launch_instance.assert_called_once()

        # 5. Ambiguous timeout reconciled to existing PROVISIONING instance returns EXIT_SUCCESS (0)
        provisioning = make_instance(lifecycle_state="PROVISIONING")
        ctx_reconciled = make_ctx(instances=[], interval=60, jitter=10)
        ctx_reconciled["compute"].list_instances.side_effect = [
            make_page([]),
            make_page([provisioning]),
        ]
        ctx_reconciled["compute"].launch_instance.side_effect = retry_launch.oci.exceptions.ConnectTimeout("timeout")
        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx_reconciled
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            self.assertEqual(retry_launch.main(), retry_launch.EXIT_SUCCESS)

        # 6. Ambiguous timeout with no instance found expiring loop returns EXIT_RETRYABLE (3)
        ctx_unreconciled = make_ctx(instances=[], interval=60, jitter=10)
        ctx_unreconciled["compute"].launch_instance.side_effect = retry_launch.oci.exceptions.ConnectTimeout("timeout")
        clock = [0.0]

        def fake_sleep(sec: float) -> None:
            clock[0] += sec

        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx_unreconciled
        ), mock.patch.object(
            retry_launch.random, "uniform", return_value=65.0
        ), mock.patch.object(
            retry_launch.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(
            retry_launch.time, "sleep", side_effect=fake_sleep
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            self.assertEqual(retry_launch.main(), retry_launch.EXIT_RETRYABLE)

        # 7. Pre-flight ValueError returns EXIT_CONFIG_ERROR (2)
        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", side_effect=ValueError("bad config")
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            self.assertEqual(retry_launch.main(), retry_launch.EXIT_CONFIG_ERROR)


class ReconciliationAndPreflightTests(unittest.TestCase):
    def setUp(self) -> None:
        retry_launch.configure_file_logger("")

    def test_ambiguous_timeout_reconciles_existing_provisioning_no_duplicate(self) -> None:
        provisioning = make_instance(lifecycle_state="PROVISIONING")
        ctx = make_ctx(instances=[])
        ctx["placements"] = ["AD-1", "AD-2"]
        ctx["compute"].list_instances.side_effect = [
            make_page([]),
            make_page([provisioning]),
        ]
        ctx["compute"].launch_instance.side_effect = retry_launch.oci.exceptions.ConnectTimeout("timed out")

        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        self.assertEqual(ctx["compute"].launch_instance.call_count, 1)
        smtp_cls.assert_not_called()

    def test_ambiguous_timeout_reconciles_existing_running_notifies_and_no_duplicate(self) -> None:
        running = make_instance(lifecycle_state="RUNNING", freeform_tags={"env": "prod"})
        ctx = make_ctx(instances=[], public_ip="203.0.113.55")
        ctx["placements"] = ["AD-1", "AD-2"]
        ctx["compute"].list_instances.side_effect = [
            make_page([]),
            make_page([running]),
        ]
        ctx["compute"].launch_instance.side_effect = retry_launch.oci.exceptions.RequestException("dropped")

        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        self.assertEqual(ctx["compute"].launch_instance.call_count, 1)
        smtp_cls.assert_called_once()
        ctx["compute"].update_instance.assert_called_once()

    def test_ambiguous_timeout_with_no_instance_allows_controlled_retry(self) -> None:
        ctx = make_ctx(instances=[], interval=60, jitter=10)
        ctx["compute"].list_instances.side_effect = [
            make_page([]),
            make_page([]),
            make_page([]),
        ]
        ctx["compute"].launch_instance.side_effect = [
            retry_launch.oci.exceptions.ConnectTimeout("timed out"),
            types.SimpleNamespace(data=make_instance(lifecycle_state="PROVISIONING")),
        ]
        sleeps: list[float] = []
        clock = [0.0]

        def fake_sleep(seconds: float) -> None:
            sleeps.append(seconds)
            clock[0] += seconds

        with mock.patch.dict(os.environ, {"RETRY_LOG_FILE": ""}, clear=False), mock.patch.object(
            retry_launch, "load_dotenv"
        ), mock.patch.object(
            retry_launch, "validate_and_prepare", return_value=ctx
        ), mock.patch.object(
            retry_launch.random, "uniform", return_value=62.0
        ), mock.patch.object(
            retry_launch.time, "sleep", side_effect=fake_sleep
        ), mock.patch.object(
            retry_launch.time, "monotonic", side_effect=lambda: clock[0]
        ), mock.patch.object(
            sys, "argv", ["retry_launch.py", "--loop", "--max-runtime-seconds", "180"]
        ):
            rc = retry_launch.main()

        self.assertEqual(rc, 0)
        self.assertEqual(sleeps, [62.0])
        self.assertEqual(ctx["compute"].launch_instance.call_count, 2)

    def test_preflight_subnet_validation_and_quota_guard(self) -> None:
        network = mock.MagicMock()
        network.get_subnet.return_value = types.SimpleNamespace(
            data=types.SimpleNamespace(
                id="ocid1.subnet.oc1.bom.priv",
                display_name="private-subnet",
                cidr_block="10.0.1.0/24",
                lifecycle_state="AVAILABLE",
                prohibit_public_ip_on_vnic=True,
                route_table_id=None,
            )
        )
        with self.assertRaisesRegex(ValueError, "prohibits public IPv4"):
            retry_launch.validate_subnet(network, "ocid1.subnet.oc1.bom.priv")

        network.get_subnet.return_value = types.SimpleNamespace(
            data=types.SimpleNamespace(
                id="ocid1.subnet.oc1.bom.pub",
                display_name="public-subnet",
                cidr_block="10.0.0.0/24",
                lifecycle_state="AVAILABLE",
                prohibit_public_ip_on_vnic=False,
                route_table_id="ocid1.routetable.oc1.bom.1",
            )
        )
        network.get_route_table.return_value = types.SimpleNamespace(
            data=types.SimpleNamespace(
                lifecycle_state="AVAILABLE",
                route_rules=[
                    types.SimpleNamespace(
                        network_entity_id="ocid1.internetgateway.oc1.bom.1",
                        destination="0.0.0.0/0",
                        cidr_block="0.0.0.0/0",
                    )
                ],
            )
        )
        subnet = retry_launch.validate_subnet(network, "ocid1.subnet.oc1.bom.pub")
        self.assertEqual(subnet.display_name, "public-subnet")

        # Confirmed missing 0.0.0.0/0 IGW route fails pre-flight.
        network.get_route_table.return_value = types.SimpleNamespace(
            data=types.SimpleNamespace(
                lifecycle_state="AVAILABLE",
                route_rules=[],
            )
        )
        with self.assertRaisesRegex(ValueError, "Internet Gateway"):
            retry_launch.validate_subnet(network, "ocid1.subnet.oc1.bom.pub")

        # Route-table API permission denial logs explicit unverified warning without claiming OK.
        network.get_route_table.side_effect = make_service_error(
            403, "NotAuthorized", "Authorization failed"
        )
        with mock.patch.object(retry_launch, "log") as log_mock:
            retry_launch.validate_subnet(network, "ocid1.subnet.oc1.bom.pub")
        logged = "\n".join(call.args[0] for call in log_mock.call_args_list)
        self.assertIn("permission error", logged)
        self.assertIn("unverified", logged)
        self.assertNotIn("Subnet route table OK", logged)

        # Quota guard refuses > 2 OCPU / 12 GB RAM.
        with mock.patch.dict(
            os.environ,
            {
                "RETRY_SUBNET_ID": "ocid1.subnet.oc1.bom.pub",
                "RETRY_SSH_PUBLIC_KEY": "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIExampleTestKey",
                "RETRY_OCPUS": "4",
                "RETRY_MEMORY_GB": "24",
            },
            clear=False,
        ), mock.patch.object(retry_launch, "load_oci_config", return_value={"tenancy": "t", "region": "ap-mumbai-1"}):
            with self.assertRaisesRegex(ValueError, "RETRY_OCPUS"):
                retry_launch.validate_and_prepare()

    def test_github_step_summary_and_bounded_log_file(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            summary_file = Path(tmpdir) / "summary.md"
            log_file = Path(tmpdir) / "retry.log"
            retry_launch.configure_file_logger(str(log_file))
            try:
                retry_launch.log("Diagnostic test line without secrets")
                with mock.patch.dict(os.environ, {"GITHUB_STEP_SUMMARY": str(summary_file)}, clear=False):
                    retry_launch.write_github_step_summary(
                        {
                            "display_name": "oci-a1-free-server",
                            "outcome": "NO_CAPACITY",
                            "capacity_available": "No",
                            "lifecycle_state": "None",
                            "attempts": 3,
                            "next_scheduled_retry": "2026-12-18 06:05 UTC (cron: */5 * * * *)",
                            "notification_status": "Pending",
                        }
                    )
            finally:
                retry_launch.configure_file_logger("")

            self.assertIn("Diagnostic test line without secrets", log_file.read_text(encoding="utf-8"))
            summary_text = summary_file.read_text(encoding="utf-8")
            self.assertIn("NO_CAPACITY", summary_text)
            self.assertIn("Retry Attempts | 3", summary_text)
            self.assertIn("cron: */5 * * * *", summary_text)


if __name__ == "__main__":
    unittest.main()
