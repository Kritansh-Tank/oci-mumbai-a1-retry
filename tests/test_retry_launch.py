"""Unit tests for provisioning retry and SMTP notification behaviour."""
from __future__ import annotations

import os
import smtplib
import sys
import types
import unittest
from pathlib import Path
from unittest import mock

# Allow tests to run even in environments where the optional OCI SDK isn't installed globally.
try:
    import oci  # type: ignore  # noqa: F401
except ModuleNotFoundError:
    class _ServiceError(Exception):
        def __init__(self, status: int, code: str, message: str) -> None:
            super().__init__(message)
            self.status = status
            self.code = code
            self.message = message

    class _UpdateInstanceDetails:
        def __init__(self, **kwargs):
            for k, v in kwargs.items():
                setattr(self, k, v)

    _oci = types.ModuleType("oci")
    _oci.exceptions = types.SimpleNamespace(
        ServiceError=_ServiceError,
        ConnectTimeout=ConnectionError,
        RequestException=OSError,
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
}


def make_instance(
    *,
    instance_id: str = "ocid1.instance.oc1.bom.example",
    display_name: str = "oci-a1-free-server",
    lifecycle_state: str = "RUNNING",
    freeform_tags: dict[str, str] | None = None,
    availability_domain: str = "xxxx:AP-MUMBAI-1-AD-1",
) -> types.SimpleNamespace:
    return types.SimpleNamespace(
        id=instance_id,
        display_name=display_name,
        lifecycle_state=lifecycle_state,
        freeform_tags={} if freeform_tags is None else dict(freeform_tags),
        availability_domain=availability_domain,
        region="ap-mumbai-1",
        shape="VM.Standard.A1.Flex",
        shape_config=types.SimpleNamespace(ocpus=2.0, memory_in_gbs=12.0),
    )


def make_ctx(
    instances: list[types.SimpleNamespace],
    public_ip: str | None = "203.0.113.10",
) -> dict[str, object]:
    compute = mock.MagicMock()
    compute.list_instances.return_value = types.SimpleNamespace(data=instances)
    compute.list_vnic_attachments.return_value = types.SimpleNamespace(
        data=[types.SimpleNamespace(vnic_id="ocid1.vnic.oc1.bom.example")] if public_ip else []
    )
    compute.launch_instance.side_effect = retry_launch.oci.exceptions.ServiceError(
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
        "interval": 60,
        "image": types.SimpleNamespace(id="ocid1.image.oc1.bom.example"),
        "placements": ["xxxx:AP-MUMBAI-1-AD-1"],
    }


class NotificationTests(unittest.TestCase):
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
        ctx = make_ctx(instances=[instance], public_ip=None)
        with mock.patch.dict(os.environ, SMTP_ENV, clear=False), mock.patch.object(
            retry_launch.smtplib, "SMTP"
        ) as smtp_cls:
            result = retry_launch.one_round(ctx)

        self.assertEqual(result, "EXISTS")
        smtp_cls.assert_not_called()
        ctx["compute"].update_instance.assert_not_called()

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


if __name__ == "__main__":
    unittest.main()

