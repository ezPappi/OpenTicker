"""Alerts: per-user CRUD, the event log, notifications, and the internal API the alert
engine uses to read active alerts and report fires."""

from __future__ import annotations

import logging
import os
import re
import time
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from typing import Literal

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel, Field

from . import live, markets, notify
from .auth import User, internal_only
from .state import store

log = logging.getLogger("openticker.alerts")
router = APIRouter(prefix="/api")
internal = APIRouter(prefix="/api/internal", dependencies=[Depends(internal_only)])

MAX_ALERTS = int(os.environ.get("OPENTICKER_MAX_ALERTS", "100"))
PUBLIC_URL = os.environ.get("OPENTICKER_PUBLIC_URL", "").rstrip("/")
_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="notify")

PRICE_CONDITIONS = ("crossing", "crossing_up", "crossing_down", "greater_than", "less_than")
CONDITION_TEXT = {
    "crossing": "crossing",
    "crossing_up": "crossing up",
    "crossing_down": "crossing down",
    "greater_than": "greater than",
    "less_than": "less than",
}


class AlertIn(BaseModel):
    name: str = Field(min_length=1, max_length=120)
    symbol: str = Field(min_length=1, max_length=40)
    kind: Literal["price", "pine"]
    condition: str | None = None
    value: float | None = None
    timeframe: str | None = Field(default=None, max_length=8)
    scriptName: str | None = Field(default=None, max_length=120)
    source: str | None = Field(default=None, max_length=500_000)
    inputs: dict = Field(default_factory=dict)
    pineCondition: str | None = Field(default=None, max_length=200)
    frequency: Literal["once", "every_time", "once_per_bar", "once_per_bar_close"] = "once"
    message: str = Field(default="", max_length=4000)
    notifyEmail: bool = False
    notifyWebhook: bool = False
    webhookUrl: str = Field(default="", max_length=2000)
    expires: float | None = None


def _validate(a: AlertIn, user: dict) -> dict:
    d = a.model_dump()
    d["symbol"] = d["symbol"].strip()
    if a.kind == "price":
        if a.condition not in PRICE_CONDITIONS or a.value is None:
            raise HTTPException(400, "Pick a condition and a price")
        if a.frequency not in ("once", "every_time"):
            d["frequency"] = "once"
        for k in ("timeframe", "scriptName", "source", "pineCondition"):
            d[k] = None
        d["inputs"] = {}
    else:
        if not a.source or not a.pineCondition or not a.timeframe:
            raise HTTPException(400, "A Pine alert needs a script, a condition and a timeframe")
        if a.pineCondition != "alert" and not a.pineCondition.startswith("ac:"):
            raise HTTPException(400, "Unknown Pine condition")
        if a.frequency == "every_time":
            d["frequency"] = "once_per_bar"
        d["condition"] = None
        d["value"] = None
    if a.notifyEmail and not user.get("email"):
        raise HTTPException(400, "Add an email address in your account settings first")
    if a.notifyEmail and not notify.email_enabled():
        raise HTTPException(400, "Email is not configured on this server")
    if a.notifyWebhook:
        try:
            notify.check_webhook_url(a.webhookUrl.strip())
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc
        d["webhookUrl"] = a.webhookUrl.strip()
    if a.expires is not None and a.expires < time.time():
        raise HTTPException(400, "The expiry date is in the past")
    return d


def _expire(alerts: list[dict]) -> list[dict]:
    now = time.time()
    for a in alerts:
        if a["status"] == "active" and a.get("expires") and a["expires"] < now:
            store.alert_set_status(a["id"], "expired")
            a["status"] = "expired"
    return alerts


def _owned(aid: str, user: dict) -> dict:
    a = store.alert_get(aid)
    if not a or a["user_id"] != user["id"]:
        raise HTTPException(404, "no such alert")
    return a


def describe(a: dict) -> str:
    if a["kind"] == "price":
        return f"{a['symbol']} {CONDITION_TEXT.get(a['condition'], a['condition'])} {a['value']:g}"
    cond = "any alert() call" if a["pineCondition"] == "alert" else a["pineCondition"][3:]
    return f"{a['symbol']} {a['timeframe']} · {a.get('scriptName') or 'script'}: {cond}"


# ------------------------------------------------------------------ user API


@router.get("/config")
def config(_: User) -> dict:
    return {"email": notify.email_enabled(), "maxAlerts": MAX_ALERTS}


@router.get("/alerts")
def alerts_list(user: User) -> list[dict]:
    return _expire(store.alerts_for(user["id"]))


@router.post("/alerts")
def alerts_create(body: AlertIn, user: User) -> dict:
    if len(store.alerts_for(user["id"])) >= MAX_ALERTS:
        raise HTTPException(400, f"You can have at most {MAX_ALERTS} alerts")
    saved = store.alert_save(user["id"], None, _validate(body, user))
    live.hub.alerts_changed()
    return saved


@router.put("/alerts/{aid}")
def alerts_update(aid: str, body: AlertIn, user: User) -> dict:
    _owned(aid, user)
    saved = store.alert_save(user["id"], aid, _validate(body, user))
    live.hub.alerts_changed()
    return saved


@router.post("/alerts/{aid}/pause")
def alerts_pause(aid: str, user: User) -> dict:
    _owned(aid, user)
    store.alert_set_status(aid, "paused")
    live.hub.alerts_changed()
    return store.alert_get(aid)  # type: ignore[return-value]


@router.post("/alerts/{aid}/resume")
def alerts_resume(aid: str, user: User) -> dict:
    a = _owned(aid, user)
    data = {k: a[k] for k in AlertIn.model_fields if k in a}
    if data.get("expires") and data["expires"] < time.time():
        data["expires"] = None
    saved = store.alert_save(user["id"], aid, data)  # fresh state: no replay of old crossings
    live.hub.alerts_changed()
    return saved


@router.delete("/alerts/{aid}")
def alerts_delete(aid: str, user: User) -> dict:
    _owned(aid, user)
    store.alert_delete(aid)
    live.hub.alerts_changed()
    return {"ok": True}


@router.get("/alerts/events")
def events(user: User, after: int = 0) -> dict:
    return {"events": store.events_for(user["id"], after), "unseen": store.events_unseen(user["id"])}


@router.post("/alerts/events/seen")
def events_seen(user: User) -> dict:
    store.events_mark_seen(user["id"])
    return {"ok": True}


@router.delete("/alerts/events")
def events_clear(user: User) -> dict:
    store.events_clear(user["id"])
    return {"ok": True}


class TestIn(BaseModel):
    channel: Literal["email", "webhook"]
    webhookUrl: str = Field(default="", max_length=2000)


@router.post("/alerts/test")
def alerts_test(body: TestIn, user: User) -> dict:
    msg = f"Test notification from OpenTicker for {user['username']}."
    try:
        if body.channel == "email":
            if not user.get("email"):
                raise HTTPException(400, "Add an email address in your account settings first")
            notify.send_email(user["email"], "OpenTicker test notification", msg)
        else:
            status = notify.send_webhook(body.webhookUrl.strip(), msg)
            return {"ok": True, "detail": f"HTTP {status}"}
    except HTTPException:
        raise
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(502, f"Delivery failed: {exc}") from exc
    return {"ok": True}


# ------------------------------------------------------------------ firing


def _fmt(v: object) -> str:
    if isinstance(v, float):
        return f"{v:.10g}"
    return "" if v is None else str(v)


def render(template: str, a: dict, bar: dict, price: float | None) -> str:
    def iso(ms: object) -> str:
        try:
            return datetime.fromtimestamp(float(ms) / 1000, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
        except (TypeError, ValueError):
            return ""

    values = {
        "ticker": a["symbol"],
        "exchange": markets.venue(a["symbol"])[0],
        "interval": a.get("timeframe") or "",
        "open": _fmt(bar.get("open")),
        "high": _fmt(bar.get("high")),
        "low": _fmt(bar.get("low")),
        "close": _fmt(bar.get("close", price)),
        "price": _fmt(price),
        "volume": _fmt(bar.get("volume")),
        "time": iso(bar.get("time")),
        "timenow": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "alert_name": a["name"],
    }
    return re.sub(r"\{\{\s*([a-zA-Z_]+)\s*\}\}", lambda m: values.get(m.group(1).lower(), m.group(0)), template)


def _deliver(eid: int, a: dict, user: dict, message: str) -> None:
    result: dict = {"app": "ok"}
    if a.get("notifyEmail") and user.get("email"):
        try:
            body = f"{message}\n\nAlert: {a['name']}\nCondition: {describe(a)}\n"
            if PUBLIC_URL:
                body += f"\nOpen OpenTicker: {PUBLIC_URL}\n"
            notify.send_email(user["email"], f"Alert: {a['name']} ({a['symbol']})", body)
            result["email"] = "ok"
        except Exception as exc:  # noqa: BLE001
            log.warning("email for alert %s failed: %s", a["id"], exc)
            result["email"] = f"failed: {exc}"
    if a.get("notifyWebhook") and a.get("webhookUrl"):
        try:
            result["webhook"] = f"HTTP {notify.send_webhook(a['webhookUrl'], message)}"
        except Exception as exc:  # noqa: BLE001
            log.warning("webhook for alert %s failed: %s", a["id"], exc)
            result["webhook"] = f"failed: {exc}"
    store.event_delivery(eid, result)


class FireIn(BaseModel):
    message: str | None = Field(default=None, max_length=4000)
    price: float | None = None
    bar: dict = Field(default_factory=dict)
    state: dict | None = None


class StateIn(BaseModel):
    state: dict


class ErrorIn(BaseModel):
    error: str = Field(max_length=2000)


@internal.get("/alerts")
def internal_alerts() -> list[dict]:
    return [a for a in _expire(store.alerts_active()) if a["status"] == "active"]


@internal.post("/alerts/{aid}/state")
def internal_state(aid: str, body: StateIn) -> dict:
    store.alert_set_state(aid, body.state)
    return {"ok": True}


@internal.post("/alerts/{aid}/fire")
def internal_fire(aid: str, body: FireIn) -> dict:
    a = store.alert_get(aid)
    if not a or a["status"] != "active":
        return {"ok": False, "reason": "inactive"}
    user = store.user_get(a["user_id"])
    if not user or user["disabled"]:
        return {"ok": False, "reason": "user"}
    template = a.get("message") or ""
    if a["kind"] == "pine" and body.message and not template:
        template = body.message  # the script's own alertcondition/alert() message
    elif a["kind"] == "pine" and body.message and "{{plot_message}}" in template:
        template = template.replace("{{plot_message}}", body.message)
    if not template:
        template = f"{describe(a)} — price {{{{close}}}}"
    message = render(template, a, body.bar, body.price)
    store.alert_fired(aid, body.state)
    if a["frequency"] == "once":
        store.alert_set_status(aid, "triggered")
    eid = store.event_add(a["user_id"], aid, a["name"], a["symbol"], message, body.price)
    store.events_trim()
    _pool.submit(_deliver, eid, a, user, message)
    log.info("alert %s (%s) fired: %s", aid, user["username"], message[:200])
    return {"ok": True, "event": eid}


@internal.post("/alerts/{aid}/error")
def internal_error(aid: str, body: ErrorIn) -> dict:
    a = store.alert_get(aid)
    if a and a["status"] == "active":
        store.alert_set_status(aid, "error", body.error)
        store.event_add(a["user_id"], aid, a["name"], a["symbol"], f"Alert stopped: {body.error}", None)
    return {"ok": True}

