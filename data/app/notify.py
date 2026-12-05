"""Alert delivery: email over SMTP and HTTP webhooks."""

from __future__ import annotations

import ipaddress
import json
import logging
import os
import smtplib
import socket
import ssl
import urllib.error
import urllib.request
from email.message import EmailMessage
from urllib.parse import urlparse

log = logging.getLogger("openticker.notify")

SMTP_HOST = os.environ.get("SMTP_HOST", "").strip()
SMTP_PORT = int(os.environ.get("SMTP_PORT", "587") or 587)
SMTP_USER = os.environ.get("SMTP_USER", "").strip()
SMTP_PASSWORD = os.environ.get("SMTP_PASSWORD", "")
SMTP_FROM = os.environ.get("SMTP_FROM", "").strip() or SMTP_USER
SMTP_SECURITY = os.environ.get("SMTP_SECURITY", "starttls").lower()  # starttls | ssl | none
SMTP_VERIFY = os.environ.get("SMTP_VERIFY_TLS", "true").lower() not in ("0", "false", "no")

# Webhook targets. Private addresses are allowed by default (Home Assistant on the LAN is
# the usual target); set WEBHOOK_ALLOW_PRIVATE=false to refuse them, or list the only
# hosts allowed in WEBHOOK_ALLOWED_HOSTS.
WEBHOOK_ALLOW_PRIVATE = os.environ.get("WEBHOOK_ALLOW_PRIVATE", "true").lower() not in ("0", "false", "no")
WEBHOOK_ALLOWED_HOSTS = {h.strip().lower() for h in os.environ.get("WEBHOOK_ALLOWED_HOSTS", "").split(",") if h.strip()}


def email_enabled() -> bool:
    return bool(SMTP_HOST and SMTP_FROM)


def send_email(to: str, subject: str, body: str) -> None:
    if not email_enabled():
        raise RuntimeError("email is not configured on this server (SMTP_HOST / SMTP_FROM)")
    msg = EmailMessage()
    msg["From"] = SMTP_FROM
    msg["To"] = to
    msg["Subject"] = subject
    msg.set_content(body)
    ctx = ssl.create_default_context()
    if not SMTP_VERIFY:
        ctx.check_hostname = False
        ctx.verify_mode = ssl.CERT_NONE
    if SMTP_SECURITY == "ssl":
        server: smtplib.SMTP = smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, context=ctx, timeout=20)
    else:
        server = smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=20)
    with server:
        if SMTP_SECURITY == "starttls":
            server.starttls(context=ctx)
        if SMTP_USER:
            server.login(SMTP_USER, SMTP_PASSWORD)
        server.send_message(msg)


def check_webhook_url(url: str) -> None:
    p = urlparse(url)
    if p.scheme not in ("http", "https") or not p.hostname:
        raise ValueError("Webhook URL must start with http:// or https://")
    host = p.hostname.lower()
    if WEBHOOK_ALLOWED_HOSTS and host not in WEBHOOK_ALLOWED_HOSTS:
        raise ValueError(f"Webhooks to {host} are not allowed on this server")
    if not WEBHOOK_ALLOW_PRIVATE:
        try:
            infos = socket.getaddrinfo(host, p.port or (443 if p.scheme == "https" else 80))
        except socket.gaierror as exc:
            raise ValueError(f"Can't resolve {host}") from exc
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
                raise ValueError("Webhooks to private addresses are not allowed on this server")


def send_webhook(url: str, message: str) -> int:
    """POST the message, the way TradingView does: as application/json when the message is
    valid JSON (so it can carry a Home Assistant / Discord payload), else as text/plain."""
    check_webhook_url(url)
    try:
        json.loads(message)
        ctype = "application/json"
    except ValueError:
        ctype = "text/plain; charset=utf-8"
    req = urllib.request.Request(
        url, data=message.encode("utf-8"), method="POST", headers={"Content-Type": ctype, "User-Agent": "OpenTicker-alerts"}
    )
    last: Exception | None = None
    for _ in range(3):
        try:
            with urllib.request.urlopen(req, timeout=10) as resp:  # noqa: S310 - scheme checked above
                return resp.status
        except urllib.error.HTTPError as exc:
            if exc.code < 500:
                raise RuntimeError(f"HTTP {exc.code}") from exc
            last = exc
        except Exception as exc:  # noqa: BLE001
            last = exc
    raise RuntimeError(str(last))
