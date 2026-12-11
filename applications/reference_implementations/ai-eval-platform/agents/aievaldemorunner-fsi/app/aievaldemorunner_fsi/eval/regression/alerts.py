# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0
"""Alert management for regression notifications.

Supports sending alerts via Amazon SNS topics, HTTP webhooks, and email
(through SNS topic subscriptions).
"""

import json
import logging
import urllib.request
import urllib.error
from dataclasses import dataclass, field
from datetime import datetime, timezone

import boto3

logger = logging.getLogger(__name__)


@dataclass
class Alert:
    """Represents a regression alert to be dispatched."""

    severity: str  # "high", "medium", "low"
    metric_name: str
    baseline_value: float
    current_value: float
    pct_change: float
    message: str
    timestamp: datetime = field(default_factory=lambda: datetime.now(timezone.utc))


class AlertManager:
    """Dispatches regression alerts to configured notification channels.

    Channels are specified as a list of dicts, each with:
    - ``type``: One of ``"sns"``, ``"webhook"``, or ``"email"``
    - ``target``: The SNS topic ARN, webhook URL, or email address

    Example::

        channels = [
            {"type": "sns", "target": "arn:aws:sns:<region>:123456789012:eval-alerts"},
            {"type": "webhook", "target": "https://hooks.slack.com/services/..."},
            {"type": "email", "target": "team@example.com"},
        ]
        manager = AlertManager(channels=channels)
    """

    def __init__(self, channels: list[dict] | None = None) -> None:
        self.channels: list[dict] = channels or []

    async def send(self, alert: Alert) -> None:
        """Send a single alert to all configured channels."""
        for channel in self.channels:
            ch_type = channel.get("type", "")
            target = channel.get("target", "")
            try:
                if ch_type == "sns":
                    await self._send_sns(alert, target)
                elif ch_type == "webhook":
                    await self._send_webhook(alert, target)
                elif ch_type == "email":
                    await self._send_email(alert, target)
                else:
                    logger.warning("Unknown alert channel type: %s", ch_type)
            except Exception:
                logger.exception(
                    "Failed to send alert via %s to %s", ch_type, target
                )

    async def send_batch(self, alerts: list[Alert]) -> None:
        """Send multiple alerts to all configured channels."""
        for alert in alerts:
            await self.send(alert)

    # ------------------------------------------------------------------
    # Channel implementations
    # ------------------------------------------------------------------

    async def _send_sns(self, alert: Alert, topic_arn: str) -> None:
        """Publish an alert to an Amazon SNS topic."""
        client = boto3.client("sns")
        subject = f"[{alert.severity.upper()}] Regression: {alert.metric_name}"
        # SNS subject max is 100 chars
        subject = subject[:100]

        client.publish(
            TopicArn=topic_arn,
            Subject=subject,
            Message=self._format_message(alert),
        )
        logger.info("Alert sent to SNS topic %s", topic_arn)

    async def _send_webhook(self, alert: Alert, url: str) -> None:
        """POST an alert payload to an HTTP webhook URL."""
        payload = json.dumps(
            {
                "severity": alert.severity,
                "metric_name": alert.metric_name,
                "baseline_value": alert.baseline_value,
                "current_value": alert.current_value,
                "pct_change": alert.pct_change,
                "message": alert.message,
                "timestamp": alert.timestamp.isoformat(),
            }
        ).encode("utf-8")

        req = urllib.request.Request(
            url,
            data=payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10) as resp:
            logger.info(
                "Alert sent to webhook %s (status %s)", url, resp.status
            )

    async def _send_email(self, alert: Alert, email: str) -> None:
        """Send an alert email via an SNS topic subscription.

        This creates a temporary SNS topic, subscribes the email address,
        and publishes the alert. In practice, you would pre-configure an
        SNS topic with email subscriptions. This implementation publishes
        to a conventional topic ARN derived from the email domain.
        """
        client = boto3.client("sns")
        subject = f"[{alert.severity.upper()}] Regression: {alert.metric_name}"
        subject = subject[:100]

        try:
            # Try to find or create a topic for email alerts
            response = client.create_topic(Name="eval-regression-email-alerts")
            topic_arn = response["TopicArn"]

            # Subscribe the email (idempotent — SNS won't duplicate)
            client.subscribe(
                TopicArn=topic_arn,
                Protocol="email",
                Endpoint=email,
            )

            client.publish(
                TopicArn=topic_arn,
                Subject=subject,
                Message=self._format_message(alert),
            )
            logger.info("Alert email queued for %s via SNS", email)
        except Exception:
            logger.exception("Failed to send email alert to %s", email)
            raise

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    @staticmethod
    def _format_message(alert: Alert) -> str:
        """Format an alert into a human-readable message string."""
        return (
            f"Evaluation Regression Alert\n"
            f"===========================\n"
            f"Severity:  {alert.severity.upper()}\n"
            f"Metric:    {alert.metric_name}\n"
            f"Baseline:  {alert.baseline_value:.4f}\n"
            f"Current:   {alert.current_value:.4f}\n"
            f"Change:    {alert.pct_change:+.2f}%\n"
            f"Timestamp: {alert.timestamp.isoformat()}\n"
            f"\n{alert.message}"
        )
