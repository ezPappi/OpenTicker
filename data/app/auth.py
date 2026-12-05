"""Local accounts: scrypt password hashes, cookie sessions, admin user management."""

from __future__ import annotations

import base64
import hashlib
import hmac
import os
import re
import secrets
import time
from collections import defaultdict
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

from .state import INTERNAL_TOKEN, store

COOKIE = "pc_session"
SESSION_TTL = float(os.environ.get("OPENTICKER_SESSION_DAYS", "30")) * 86400
COOKIE_SECURE = os.environ.get("OPENTICKER_COOKIE_SECURE", "auto").lower()
USERNAME_RE = re.compile(r"^[A-Za-z0-9._-]{2,32}$")
MIN_PASSWORD = 8
EXTRA_ORIGINS = {o.strip().rstrip("/") for o in os.environ.get("OPENTICKER_ALLOWED_ORIGINS", "").split(",") if o.strip()}

router = APIRouter(prefix="/api")

# ------------------------------------------------------------------ passwords

_N, _R, _P = 2**15, 8, 1


def hash_password(pw: str) -> str:
    salt = secrets.token_bytes(16)
    dk = hashlib.scrypt(pw.encode(), salt=salt, n=_N, r=_R, p=_P, maxmem=128 * 1024 * 1024)
    b = lambda x: base64.b64encode(x).decode()  # noqa: E731
    return f"scrypt${_N}${_R}${_P}${b(salt)}${b(dk)}"


def verify_password(pw: str, stored: str) -> bool:
    try:
        algo, n, r, p, salt, dk = stored.split("$")
        if algo != "scrypt":
            return False
        calc = hashlib.scrypt(
            pw.encode(), salt=base64.b64decode(salt), n=int(n), r=int(r), p=int(p), maxmem=128 * 1024 * 1024
        )
        return hmac.compare_digest(calc, base64.b64decode(dk))
    except Exception:  # noqa: BLE001
        return False


_DUMMY_HASH = hash_password(secrets.token_hex(8))  # equalizes timing for unknown users

# ------------------------------------------------------------------ throttling

_fails: dict[str, list[float]] = defaultdict(list)


def _throttled(key: str) -> bool:
    now = time.time()
    _fails[key] = [t for t in _fails[key] if now - t < 300]
    return len(_fails[key]) >= 8


# ------------------------------------------------------------------ sessions


def _token_hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _secure(request: Request) -> bool:
    if COOKIE_SECURE in ("1", "true", "yes"):
        return True
    if COOKIE_SECURE in ("0", "false", "no"):
        return False
    return request.headers.get("x-forwarded-proto", request.url.scheme) == "https"


def start_session(request: Request, response: Response, uid: int) -> None:
    token = secrets.token_urlsafe(32)
    store.session_create(_token_hash(token), uid, SESSION_TTL)
    response.set_cookie(
        COOKIE, token, max_age=int(SESSION_TTL), httponly=True, samesite="lax", secure=_secure(request), path="/"
    )


def public_user(u: dict) -> dict:
    return {
        "id": u["id"],
        "username": u["username"],
        "email": u.get("email") or "",
        "isAdmin": bool(u["is_admin"]),
        "disabled": bool(u["disabled"]),
        "created": u["created"],
    }


def check_origin(request: Request) -> None:
    """CSRF guard for state-changing requests: same-site cookies, plus the Origin header
    (sent by browsers on every POST/PUT/DELETE, sendBeacon included) must be this host."""
    if request.method in ("GET", "HEAD", "OPTIONS"):
        return
    origin = request.headers.get("origin")
    if not origin:
        return  # non-browser client; it still needs the session cookie
    def hostname(h: str) -> str:
        h = h.split("://", 1)[-1].split("/", 1)[0].lower()
        return h[1:].split("]", 1)[0] if h.startswith("[") else h.rsplit(":", 1)[0]

    hosts = {hostname(h) for h in (request.headers.get("x-forwarded-host"), request.headers.get("host")) if h}
    if hostname(origin) not in hosts and origin.rstrip("/") not in EXTRA_ORIGINS:
        raise HTTPException(403, "cross-origin request refused")


def current_user(request: Request) -> dict:
    check_origin(request)
    token = request.cookies.get(COOKIE)
    if token:
        u = store.session_user(_token_hash(token), SESSION_TTL)
        if u and not u["disabled"]:
            request.state.session_hash = _token_hash(token)
            return u
    raise HTTPException(401, "not logged in")


def admin_user(user: Annotated[dict, Depends(current_user)]) -> dict:
    if not user["is_admin"]:
        raise HTTPException(403, "admins only")
    return user


def user_or_internal(request: Request) -> dict | None:
    """Market data is readable by logged-in users and by the alert engine."""
    tok = request.headers.get("x-internal-token")
    if tok and hmac.compare_digest(tok, INTERNAL_TOKEN):
        return None
    return current_user(request)


def internal_only(request: Request) -> None:
    tok = request.headers.get("x-internal-token") or ""
    if not hmac.compare_digest(tok, INTERNAL_TOKEN):
        raise HTTPException(403, "internal endpoint")


User = Annotated[dict, Depends(current_user)]
Admin = Annotated[dict, Depends(admin_user)]

# ------------------------------------------------------------------ endpoints


class Credentials(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)


def _validate_new(username: str, password: str) -> None:
    if not USERNAME_RE.match(username):
        raise HTTPException(400, "Username: 2–32 letters, digits, dot, dash or underscore")
    if len(password) < MIN_PASSWORD:
        raise HTTPException(400, f"Password must be at least {MIN_PASSWORD} characters")


@router.get("/auth/status")
def auth_status(request: Request) -> dict:
    user = None
    token = request.cookies.get(COOKIE)
    if token:
        u = store.session_user(_token_hash(token), SESSION_TTL)
        if u and not u["disabled"]:
            user = public_user(u)
    return {"setupRequired": store.user_count() == 0, "user": user}


@router.post("/auth/setup")
def auth_setup(body: Credentials, request: Request, response: Response) -> dict:
    check_origin(request)
    if store.user_count() > 0:
        raise HTTPException(409, "already set up")
    _validate_new(body.username, body.password)
    u = store.user_create(body.username, hash_password(body.password), is_admin=True)
    store.claim_orphans(u["id"])
    start_session(request, response, u["id"])
    return {"user": public_user(u)}


@router.post("/auth/login")
def auth_login(body: Credentials, request: Request, response: Response) -> dict:
    check_origin(request)
    ip = request.headers.get("x-forwarded-for", request.client.host if request.client else "?").split(",")[0].strip()
    key = f"{ip}|{body.username.lower()}"
    if _throttled(key) or _throttled(ip):
        raise HTTPException(429, "Too many failed attempts. Try again in a few minutes.")
    u = store.user_by_name(body.username)
    ok = verify_password(body.password, u["password_hash"] if u else _DUMMY_HASH)
    if not u or not ok or u["disabled"]:
        _fails[key].append(time.time())
        _fails[ip].append(time.time())
        raise HTTPException(401, "Wrong username or password")
    _fails.pop(key, None)
    store.sessions_purge()
    start_session(request, response, u["id"])
    return {"user": public_user(u)}


@router.post("/auth/logout")
def auth_logout(request: Request, response: Response) -> dict:
    token = request.cookies.get(COOKIE)
    if token:
        store.session_delete(_token_hash(token))
    response.delete_cookie(COOKIE, path="/")
    return {"ok": True}


class MeUpdate(BaseModel):
    email: str | None = Field(default=None, max_length=200)
    currentPassword: str | None = Field(default=None, max_length=256)
    newPassword: str | None = Field(default=None, max_length=256)


@router.get("/me")
def me(user: User) -> dict:
    return public_user(user)


@router.put("/me")
def me_update(body: MeUpdate, user: User, request: Request) -> dict:
    fields: dict = {}
    if body.email is not None:
        email = body.email.strip()
        if email and not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email):
            raise HTTPException(400, "That email address doesn't look right")
        fields["email"] = email or None
    if body.newPassword:
        if not verify_password(body.currentPassword or "", user["password_hash"]):
            raise HTTPException(400, "Current password is wrong")
        if len(body.newPassword) < MIN_PASSWORD:
            raise HTTPException(400, f"Password must be at least {MIN_PASSWORD} characters")
        fields["password_hash"] = hash_password(body.newPassword)
        store.sessions_delete_user(user["id"], keep=getattr(request.state, "session_hash", None))
    return public_user(store.user_update(user["id"], **fields) or user)


class NewUser(BaseModel):
    username: str = Field(min_length=1, max_length=64)
    password: str = Field(min_length=1, max_length=256)
    isAdmin: bool = False
    email: str | None = Field(default=None, max_length=200)


class UserPatch(BaseModel):
    password: str | None = Field(default=None, max_length=256)
    isAdmin: bool | None = None
    disabled: bool | None = None
    email: str | None = Field(default=None, max_length=200)


@router.get("/users")
def users_list(_: Admin) -> list[dict]:
    return [public_user(u) for u in store.users_list()]


@router.post("/users")
def users_create(body: NewUser, _: Admin) -> dict:
    _validate_new(body.username, body.password)
    if store.user_by_name(body.username):
        raise HTTPException(409, "That username is taken")
    u = store.user_create(body.username, hash_password(body.password), body.isAdmin, (body.email or "").strip() or None)
    return public_user(u)


@router.put("/users/{uid}")
def users_update(uid: int, body: UserPatch, admin: Admin) -> dict:
    u = store.user_get(uid)
    if not u:
        raise HTTPException(404, "no such user")
    fields: dict = {}
    if body.password:
        if len(body.password) < MIN_PASSWORD:
            raise HTTPException(400, f"Password must be at least {MIN_PASSWORD} characters")
        fields["password_hash"] = hash_password(body.password)
    if body.email is not None:
        fields["email"] = body.email.strip() or None
    demoting = (body.isAdmin is False and u["is_admin"]) or (body.disabled is True and u["is_admin"])
    if demoting and store.admin_count() <= 1:
        raise HTTPException(400, "There must be at least one active admin")
    if body.isAdmin is not None:
        fields["is_admin"] = int(body.isAdmin)
    if body.disabled is not None:
        if uid == admin["id"] and body.disabled:
            raise HTTPException(400, "You can't disable yourself")
        fields["disabled"] = int(body.disabled)
    out = store.user_update(uid, **fields)
    if body.password or body.disabled:
        store.sessions_delete_user(uid)
    return public_user(out)  # type: ignore[arg-type]


@router.delete("/users/{uid}")
def users_delete(uid: int, admin: Admin) -> dict:
    if uid == admin["id"]:
        raise HTTPException(400, "You can't delete yourself")
    u = store.user_get(uid)
    if not u:
        raise HTTPException(404, "no such user")
    if u["is_admin"] and store.admin_count() <= 1:
        raise HTTPException(400, "There must be at least one active admin")
    store.user_delete(uid)
    return {"ok": True}
