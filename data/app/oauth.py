"""OAuth 2.1 authorization server for the MCP endpoint (/mcp), so Claude (or another MCP
client) can connect to a user's OpenTicker account.

- Discovery: protected resource metadata (RFC 9728) and authorization server metadata (RFC 8414).
- Clients register themselves (dynamic client registration, RFC 7591). Only redirect URIs
  of Claude and loopback addresses (Claude Code) are accepted, plus OPENTICKER_OAUTH_REDIRECTS.
- Authorization code flow with PKCE S256; the user signs in with their OpenTicker account and
  approves on a consent page. Scopes: `read`, and `write` (watchlists, alerts, scripts).
- Access tokens last an hour; refresh tokens are rotated on every use, and replaying an old
  one revokes the connection. Tokens are stored hashed.
- Users see and revoke their connections in Account → Connected apps.
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import html
import json
import os
import secrets
import time
from collections import defaultdict
from typing import Annotated
from urllib.parse import unquote, urlencode, urlsplit

from fastapi import APIRouter, Form, HTTPException, Request, Response
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse

from . import auth
from .auth import COOKIE, SESSION_TTL, User, _token_hash, check_origin, start_session
from .state import INTERNAL_TOKEN, store

ACCESS_TTL = 3600.0
REFRESH_TTL = float(os.environ.get("OPENTICKER_OAUTH_REFRESH_DAYS", "90")) * 86400
CODE_TTL = 300.0
REPLAY_GRACE = 30.0  # a refresh token used twice within this window is a retry, not theft
SCOPES = ("read", "write")
MCP_PATH = "/mcp"

CLAUDE_REDIRECTS = {"https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"}
EXTRA_REDIRECTS = {u.strip() for u in os.environ.get("OPENTICKER_OAUTH_REDIRECTS", "").split(",") if u.strip()}

router = APIRouter()
api = APIRouter(prefix="/api/oauth")


# ------------------------------------------------------------------ helpers


def base_url(request: Request) -> str:
    """This server's public URL, as clients see it: OPENTICKER_PUBLIC_URL, else the request's host."""
    env = os.environ.get("OPENTICKER_PUBLIC_URL", "").strip().rstrip("/")
    if env:
        return env
    proto = request.headers.get("x-forwarded-proto", request.url.scheme).split(",")[0].strip()
    host = request.headers.get("x-forwarded-host") or request.headers.get("host") or request.url.netloc
    return f"{proto}://{host.split(',')[0].strip()}"


def resource_url(request: Request) -> str:
    return base_url(request) + MCP_PATH


def metadata_url(request: Request) -> str:
    return base_url(request) + "/.well-known/oauth-protected-resource" + MCP_PATH


def _same_resource(a: str | None, b: str) -> bool:
    return a is None or a.rstrip("/") == b.rstrip("/")


def _hash(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def _loopback(uri: str) -> bool:
    p = urlsplit(uri)
    return p.scheme == "http" and p.hostname in ("localhost", "127.0.0.1", "::1")


def redirect_allowed(uri: str) -> bool:
    """Where codes may be sent: Claude's callback, loopback (Claude Code), and configured extras."""
    if uri in CLAUDE_REDIRECTS or uri in EXTRA_REDIRECTS:
        return True
    return _loopback(uri) and not urlsplit(uri).fragment


def redirect_matches(registered: list[str], uri: str) -> bool:
    """Exact match, except that loopback redirects match on any port (RFC 8252 §7.3)."""
    if uri in registered:
        return True
    if not _loopback(uri):
        return False
    p = urlsplit(uri)
    for r in registered:
        q = urlsplit(r)
        if _loopback(r) and (q.scheme, q.hostname, q.path or "/", q.query) == (p.scheme, p.hostname, p.path or "/", p.query):
            return True
    return False


def _scope(requested: str | None) -> list[str]:
    """Requested scopes we know (offline_access is implied: refresh tokens are always issued)."""
    want = set((requested or "").split()) or set(SCOPES)
    return [s for s in SCOPES if s in want] or ["read"]


def _ip(request: Request) -> str:
    return request.headers.get("x-forwarded-for", request.client.host if request.client else "?").split(",")[0].strip()


def _csrf(session_hash: str, client_id: str) -> str:
    return hmac.new(INTERNAL_TOKEN.encode(), f"oauth|{session_hash}|{client_id}".encode(), hashlib.sha256).hexdigest()


def _session_user(request: Request) -> tuple[dict, str] | None:
    token = request.cookies.get(COOKIE)
    if not token:
        return None
    h = _token_hash(token)
    u = store.session_user(h, SESSION_TTL)
    return (u, h) if u and not u["disabled"] else None


def _no_store(resp: Response) -> Response:
    resp.headers["Cache-Control"] = "no-store"
    resp.headers["Pragma"] = "no-cache"
    return resp


def _token_error(error: str, desc: str, status: int = 400) -> Response:
    return _no_store(JSONResponse({"error": error, "error_description": desc}, status_code=status))


# ------------------------------------------------------------------ discovery


def _resource_metadata(request: Request) -> dict:
    return {
        "resource": resource_url(request),
        "authorization_servers": [base_url(request)],
        "scopes_supported": list(SCOPES),
        "bearer_methods_supported": ["header"],
        "resource_name": "OpenTicker",
        "resource_documentation": "https://github.com/ezPappi/OpenTicker",
    }


@router.get("/.well-known/oauth-protected-resource")
@router.get("/.well-known/oauth-protected-resource/mcp")
def protected_resource(request: Request) -> Response:
    return JSONResponse(_resource_metadata(request), headers={"Access-Control-Allow-Origin": "*"})


@router.get("/.well-known/oauth-authorization-server")
@router.get("/.well-known/openid-configuration")
def authorization_server(request: Request) -> Response:
    b = base_url(request)
    return JSONResponse(
        {
            "issuer": b,
            "authorization_endpoint": f"{b}/api/oauth/authorize",
            "token_endpoint": f"{b}/api/oauth/token",
            "registration_endpoint": f"{b}/api/oauth/register",
            "revocation_endpoint": f"{b}/api/oauth/revoke",
            "scopes_supported": [*SCOPES, "offline_access"],
            "response_types_supported": ["code"],
            "response_modes_supported": ["query"],
            "grant_types_supported": ["authorization_code", "refresh_token"],
            "code_challenge_methods_supported": ["S256"],
            "token_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
            "revocation_endpoint_auth_methods_supported": ["none", "client_secret_post", "client_secret_basic"],
            "authorization_response_iss_parameter_supported": True,
            "service_documentation": "https://github.com/ezPappi/OpenTicker",
        },
        headers={"Access-Control-Allow-Origin": "*"},
    )


# ------------------------------------------------------------------ registration (RFC 7591)

_registrations: dict[str, list[float]] = defaultdict(list)


@api.post("/register")
async def register(request: Request) -> Response:
    ip = _ip(request)
    now = time.time()
    _registrations[ip] = [t for t in _registrations[ip] if now - t < 3600]
    if len(_registrations[ip]) >= 30:
        return _token_error("invalid_client_metadata", "Too many registrations; try again later", 429)
    try:
        body = await request.json()
    except ValueError:
        return _token_error("invalid_client_metadata", "The body must be JSON")
    if not isinstance(body, dict):
        return _token_error("invalid_client_metadata", "The body must be a JSON object")
    uris = body.get("redirect_uris")
    if not isinstance(uris, list) or not uris or not all(isinstance(u, str) for u in uris) or len(uris) > 10:
        return _token_error("invalid_redirect_uri", "redirect_uris must be a list of URLs")
    bad = [u for u in uris if not redirect_allowed(u)]
    if bad:
        return _token_error(
            "invalid_redirect_uri",
            f"Redirect URI not allowed here: {bad[0]} (ask the OpenTicker admin to add it to OPENTICKER_OAUTH_REDIRECTS)",
        )
    grants = body.get("grant_types") or ["authorization_code", "refresh_token"]
    if not isinstance(grants, list) or "authorization_code" not in grants:
        return _token_error("invalid_client_metadata", "grant_types must include authorization_code")
    method = body.get("token_endpoint_auth_method") or "none"
    if method not in ("none", "client_secret_post", "client_secret_basic"):
        return _token_error("invalid_client_metadata", f"Unsupported token_endpoint_auth_method {method}")
    name = str(body.get("client_name") or "MCP client")[:80]
    secret = secrets.token_urlsafe(32) if method != "none" else None
    client = store.oauth_client_create(name, uris, _hash(secret) if secret else None)
    _registrations[ip].append(now)
    out = {
        "client_id": client["id"],
        "client_id_issued_at": int(client["created"]),
        "client_name": name,
        "redirect_uris": uris,
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": method,
        "scope": " ".join(SCOPES),
    }
    if secret:
        out.update(client_secret=secret, client_secret_expires_at=0)
    return _no_store(JSONResponse(out, status_code=201))


# ------------------------------------------------------------------ authorization


_PAGE = """<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="dark light">
<title>{title} · OpenTicker</title>
<style>
:root {{ color-scheme: dark; --bg:#131722; --card:#1e222d; --line:#2a2e39; --text:#d1d4dc; --muted:#868993; --accent:#2962ff; }}
* {{ box-sizing: border-box; }}
body {{ margin:0; min-height:100vh; display:grid; place-items:center; background:var(--bg); color:var(--text);
  font:15px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; padding:16px; }}
main {{ width:100%; max-width:420px; background:var(--card); border:1px solid var(--line); border-radius:10px; padding:24px; }}
h1 {{ font-size:19px; margin:0 0 14px; }}
p {{ margin:0 0 12px; }}
.muted {{ color:var(--muted); font-size:13px; }}
.host {{ font-weight:600; color:#fff; word-break:break-all; }}
.warn {{ background:#3a2a10; border:1px solid #6b4e1a; border-radius:6px; padding:8px 10px; font-size:13px; }}
.err {{ background:#3a1414; border:1px solid #7a2626; border-radius:6px; padding:8px 10px; font-size:13px; }}
label {{ display:block; margin:10px 0 4px; font-size:13px; color:var(--muted); }}
input[type=text], input[type=password] {{ width:100%; padding:9px 10px; border-radius:6px; border:1px solid var(--line);
  background:var(--bg); color:var(--text); font-size:15px; }}
.scope {{ display:flex; gap:10px; align-items:flex-start; padding:10px 0; border-top:1px solid var(--line); }}
.scope input {{ margin-top:3px; width:16px; height:16px; }}
.scope b {{ display:block; color:#fff; font-weight:600; }}
.row {{ display:flex; gap:10px; margin-top:18px; }}
button {{ flex:1; padding:10px; border-radius:6px; border:1px solid var(--line); background:transparent; color:var(--text);
  font-size:15px; cursor:pointer; }}
button.primary {{ background:var(--accent); border-color:var(--accent); color:#fff; font-weight:600; }}
a {{ color:#5b8cff; }}
</style></head><body><main>{body}</main></body></html>"""


def _page(title: str, body: str, status: int = 200) -> HTMLResponse:
    resp = HTMLResponse(_PAGE.format(title=html.escape(title), body=body), status_code=status)
    resp.headers["X-Frame-Options"] = "DENY"
    resp.headers["Content-Security-Policy"] = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'"
    resp.headers["Referrer-Policy"] = "same-origin"  # "no-referrer" would make the form's Origin "null"
    return _no_store(resp)  # type: ignore[return-value]


def _error_page(msg: str) -> HTMLResponse:
    return _page("Can't connect", f"<h1>Can't connect</h1><p class='err'>{html.escape(msg)}</p>", 400)


def _hidden(params: dict) -> str:
    return "".join(
        f'<input type="hidden" name="{html.escape(k)}" value="{html.escape(v)}">' for k, v in params.items() if v is not None
    )


_AUTH_PARAMS = ("response_type", "client_id", "redirect_uri", "code_challenge", "code_challenge_method", "state", "scope", "resource")


def _redirect_with(uri: str, **params: str | None) -> RedirectResponse:
    q = urlencode({k: v for k, v in params.items() if v is not None})
    return RedirectResponse(uri + ("&" if urlsplit(uri).query else "?") + q, status_code=303)


def _check_request(request: Request, p: dict) -> tuple[dict | None, Response | None]:
    """Validate an authorization request: errors about the client or redirect are shown here
    (never redirected to an unverified URI); the rest go back to the client."""
    client = store.oauth_client(p.get("client_id") or "")
    if not client:
        return None, _error_page("Unknown client. Remove the connector in Claude and add it again.")
    uri = p.get("redirect_uri") or (client["redirect_uris"][0] if len(client["redirect_uris"]) == 1 else "")
    if not uri or not redirect_matches(client["redirect_uris"], uri):
        return None, _error_page("The redirect address doesn't match the one this client registered.")
    p["redirect_uri"] = uri
    iss = base_url(request)
    if p.get("response_type") != "code":
        return None, _redirect_with(uri, error="unsupported_response_type", state=p.get("state"), iss=iss)
    if not p.get("code_challenge") or p.get("code_challenge_method") != "S256":
        return None, _redirect_with(uri, error="invalid_request", error_description="PKCE with S256 is required",
                                    state=p.get("state"), iss=iss)
    if not _same_resource(p.get("resource"), resource_url(request)):
        return None, _redirect_with(uri, error="invalid_target", error_description="Unknown resource",
                                    state=p.get("state"), iss=iss)
    return client, None


def _login_page(p: dict, error: str = "", username: str = "") -> HTMLResponse:
    host = urlsplit(p.get("redirect_uri") or "").hostname or "?"
    err = f"<p class='err'>{html.escape(error)}</p>" if error else ""
    body = f"""<h1>Sign in to OpenTicker</h1>
<p class="muted">to connect it to <span class="host">{html.escape(host)}</span></p>{err}
<form method="post" action="/api/oauth/login" autocomplete="on">{_hidden(p)}
<label for="u">Username</label><input id="u" type="text" name="username" value="{html.escape(username)}" autocomplete="username" autocapitalize="none" required autofocus>
<label for="pw">Password</label><input id="pw" type="password" name="password" autocomplete="current-password" required>
<div class="row"><button class="primary" type="submit">Sign in</button></div></form>"""
    return _page("Sign in", body, 401 if error else 200)


def _consent_page(request: Request, p: dict, client: dict, user: dict, session_hash: str) -> HTMLResponse:
    host = urlsplit(p["redirect_uri"]).hostname or "?"
    loopback = _loopback(p["redirect_uri"])
    want = _scope(p.get("scope"))
    name = client["name"]
    warn = (
        "<p class='warn'>This sends the approval to a program on your own computer (for example Claude Code). "
        "Only continue if you started this yourself.</p>"
        if loopback
        else ""
    )
    write_checked = " checked" if "write" in want else ""
    body = f"""<h1>Connect {html.escape(name)} to OpenTicker?</h1>
<p><span class="host">{html.escape(host)}</span> wants to use your OpenTicker account
<b>{html.escape(user['username'])}</b>.</p>{warn}
<form method="post" action="/api/oauth/authorize">{_hidden(p)}
<input type="hidden" name="csrf" value="{_csrf(session_hash, client['id'])}">
<div class="scope"><input type="checkbox" checked disabled><span><b>Read</b>
<span class="muted">Prices, chart data, fundamentals, your watchlists, alerts, layouts and Pine scripts.</span></span></div>
<div class="scope"><input id="w" type="checkbox" name="write" value="1"{write_checked}><label for="w" style="margin:0;color:inherit;font-size:inherit">
<b>Change</b><span class="muted">Add and remove watchlist symbols and tabs, create, pause and delete alerts, save Pine scripts.</span></label></div>
<div class="row"><button type="submit" name="decision" value="deny">Cancel</button>
<button class="primary" type="submit" name="decision" value="allow">Allow</button></div></form>
<p class="muted" style="margin-top:14px">You can disconnect it at any time in OpenTicker → Account → Connected apps.</p>"""
    return _page("Connect", body)


@api.get("/authorize")
def authorize(request: Request) -> Response:
    p = {k: request.query_params.get(k) for k in _AUTH_PARAMS}
    client, err = _check_request(request, p)
    if err:
        return err
    s = _session_user(request)
    if not s:
        return _login_page(p)
    return _consent_page(request, p, client, s[0], s[1])  # type: ignore[arg-type]


@api.post("/login")
def login(
    request: Request,
    username: Annotated[str, Form()] = "",
    password: Annotated[str, Form()] = "",
    response_type: Annotated[str | None, Form()] = None,
    client_id: Annotated[str | None, Form()] = None,
    redirect_uri: Annotated[str | None, Form()] = None,
    code_challenge: Annotated[str | None, Form()] = None,
    code_challenge_method: Annotated[str | None, Form()] = None,
    state: Annotated[str | None, Form()] = None,
    scope: Annotated[str | None, Form()] = None,
    resource: Annotated[str | None, Form()] = None,
) -> Response:
    check_origin(request)
    p = {
        "response_type": response_type, "client_id": client_id, "redirect_uri": redirect_uri,
        "code_challenge": code_challenge, "code_challenge_method": code_challenge_method,
        "state": state, "scope": scope, "resource": resource,
    }
    client, err = _check_request(request, p)
    if err:
        return err
    ip = _ip(request)
    key = f"{ip}|{username.lower()}"
    if auth._throttled(key) or auth._throttled(ip):
        return _login_page(p, "Too many failed attempts. Try again in a few minutes.", username)
    u = store.user_by_name(username)
    ok = auth.verify_password(password, u["password_hash"] if u else auth._DUMMY_HASH)
    if not u or not ok or u["disabled"]:
        auth._fails[key].append(time.time())
        auth._fails[ip].append(time.time())
        return _login_page(p, "Wrong username or password", username)
    auth._fails.pop(key, None)
    resp = RedirectResponse("/api/oauth/authorize?" + urlencode({k: v for k, v in p.items() if v is not None}), 303)
    start_session(request, resp, u["id"])
    return resp


@api.post("/authorize")
def authorize_post(
    request: Request,
    csrf: Annotated[str, Form()] = "",
    decision: Annotated[str, Form()] = "",
    write: Annotated[str | None, Form()] = None,
    response_type: Annotated[str | None, Form()] = None,
    client_id: Annotated[str | None, Form()] = None,
    redirect_uri: Annotated[str | None, Form()] = None,
    code_challenge: Annotated[str | None, Form()] = None,
    code_challenge_method: Annotated[str | None, Form()] = None,
    state: Annotated[str | None, Form()] = None,
    scope: Annotated[str | None, Form()] = None,
    resource: Annotated[str | None, Form()] = None,
) -> Response:
    check_origin(request)
    p = {
        "response_type": response_type, "client_id": client_id, "redirect_uri": redirect_uri,
        "code_challenge": code_challenge, "code_challenge_method": code_challenge_method,
        "state": state, "scope": scope, "resource": resource,
    }
    client, err = _check_request(request, p)
    if err:
        return err
    s = _session_user(request)
    if not s:
        return _login_page(p)
    user, session_hash = s
    if not hmac.compare_digest(csrf, _csrf(session_hash, client["id"])):  # type: ignore[index]
        return _error_page("The page expired. Go back to Claude and try connecting again.")
    iss = base_url(request)
    if decision != "allow":
        return _redirect_with(p["redirect_uri"], error="access_denied", state=state, iss=iss)
    granted = ["read"] + (["write"] if write else [])
    code = secrets.token_urlsafe(32)
    store.oauth_code_create(
        _hash(code), client["id"], user["id"], p["redirect_uri"], code_challenge or "",  # type: ignore[index]
        " ".join(granted), resource or resource_url(request), CODE_TTL,
    )
    return _redirect_with(p["redirect_uri"], code=code, state=state, iss=iss)


# ------------------------------------------------------------------ tokens


def _client_auth(request: Request, form: dict) -> tuple[dict | None, Response | None]:
    cid, secret = form.get("client_id"), form.get("client_secret")
    hdr = request.headers.get("authorization", "")
    if hdr.lower().startswith("basic "):
        try:
            raw = base64.b64decode(hdr[6:]).decode()
            cid, secret = (unquote(x) for x in raw.split(":", 1))
        except Exception:  # noqa: BLE001
            return None, _token_error("invalid_client", "Bad Basic credentials", 401)
    client = store.oauth_client(cid or "")
    if not client:
        return None, _token_error("invalid_client", "Unknown client", 401)
    if client["secret_hash"] and not (secret and hmac.compare_digest(_hash(secret), client["secret_hash"])):
        return None, _token_error("invalid_client", "Wrong client secret", 401)
    return client, None


def _issue(gid: str, scope: str) -> Response:
    access, refresh = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    store.oauth_token_create(_hash(access), gid, "access", ACCESS_TTL)
    store.oauth_token_create(_hash(refresh), gid, "refresh", REFRESH_TTL)
    return _no_store(
        JSONResponse(
            {
                "access_token": access,
                "token_type": "Bearer",
                "expires_in": int(ACCESS_TTL),
                "refresh_token": refresh,
                "scope": scope,
            }
        )
    )


@api.post("/token")
async def token(request: Request) -> Response:
    try:
        form = {k: v for k, v in (await request.form()).items() if isinstance(v, str)}
    except Exception:  # noqa: BLE001
        return _token_error("invalid_request", "Send the form as application/x-www-form-urlencoded")
    client, err = _client_auth(request, form)
    if err:
        return err
    grant = form.get("grant_type")
    store.oauth_purge()
    if grant == "authorization_code":
        row = store.oauth_code_take(_hash(form.get("code", "")))
        if not row or row["client_id"] != client["id"]:  # type: ignore[index]
            return _token_error("invalid_grant", "The code is unknown, used or expired")
        uri = form.get("redirect_uri")
        if uri is not None and uri != row["redirect_uri"]:
            return _token_error("invalid_grant", "redirect_uri doesn't match the authorization request")
        verifier = form.get("code_verifier", "")
        calc = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
        if not verifier or not hmac.compare_digest(calc, row["challenge"]):
            return _token_error("invalid_grant", "PKCE verification failed")
        if not _same_resource(form.get("resource"), row["resource"] or resource_url(request)):
            return _token_error("invalid_target", "Unknown resource")
        gid = store.oauth_grant_create(client["id"], row["user_id"], row["scope"], row["resource"])  # type: ignore[index]
        return _issue(gid, row["scope"])
    if grant == "refresh_token":
        h = _hash(form.get("refresh_token", ""))
        row = store.oauth_token(h, "refresh")
        if not row or row["client_id"] != client["id"] or row["disabled"]:  # type: ignore[index]
            return _token_error("invalid_grant", "The refresh token is unknown, revoked or expired")
        if not store.oauth_token_use(h):
            # Replayed: a stolen copy, or a client retrying. Retries are close together.
            if row["used"] and time.time() - row["used"] > REPLAY_GRACE:
                store.oauth_grant_delete(row["grant_id"])
            return _token_error("invalid_grant", "The refresh token was already used")
        scope = row["scope"]
        if form.get("scope"):
            narrower = [s for s in _scope(form["scope"]) if s in scope.split()]
            scope = " ".join(narrower) or scope
        return _issue(row["grant_id"], scope)
    return _token_error("unsupported_grant_type", "Use authorization_code or refresh_token")


@api.post("/revoke")
async def revoke(request: Request) -> Response:
    form = {k: v for k, v in (await request.form()).items() if isinstance(v, str)}
    client, err = _client_auth(request, form)
    if err:
        return err
    h = _hash(form.get("token", ""))
    for kind in ("refresh", "access"):
        row = store.oauth_token(h, kind)
        if row and row["client_id"] == client["id"]:  # type: ignore[index]
            if kind == "refresh":
                store.oauth_grant_delete(row["grant_id"])
            else:
                store.oauth_token_delete(h)
    return _no_store(Response(status_code=200))


# ------------------------------------------------------------------ resource server side


def verify(token: str, request: Request) -> dict | None:
    """The user behind a bearer token, with `scopes` and `grant_id`; None if it isn't valid."""
    row = store.oauth_token(_hash(token), "access")
    if not row or row["disabled"]:
        return None
    if not _same_resource(row["resource"], resource_url(request)):
        return None
    if time.time() - (row["last_used"] or 0) > 60:
        store.oauth_grant_touch(row["grant_id"])
    user = store.user_get(row["user_id"])
    if not user:
        return None
    user = dict(user)
    user["scopes"] = row["scope"].split()
    user["grant_id"] = row["grant_id"]
    return user


def challenge_headers(request: Request, error: str | None = None) -> dict:
    parts = [f'resource_metadata="{metadata_url(request)}"', f'scope="{" ".join(SCOPES)}"']
    if error:
        parts.insert(0, f'error="{error}"')
    return {"WWW-Authenticate": "Bearer " + ", ".join(parts)}


# ------------------------------------------------------------------ the user's connections


def _connection(g: dict) -> dict:
    uris = json.loads(g["redirect_uris"]) if isinstance(g["redirect_uris"], str) else g["redirect_uris"]
    hosts = sorted({urlsplit(u).hostname or "" for u in uris})
    return {
        "id": g["id"],
        "client": g["client"],
        "host": ", ".join(hosts),
        "scopes": g["scope"].split(),
        "created": g["created"],
        "lastUsed": g["last_used"],
    }


@api.get("/connections")
def connections(user: User) -> list[dict]:
    store.oauth_purge()
    return [_connection(g) for g in store.oauth_grants_for(user["id"])]


@api.delete("/connections/{gid}")
def disconnect(gid: str, user: User) -> dict:
    if not store.oauth_grant_delete(gid, user["id"]):
        raise HTTPException(404, "no such connection")
    return {"ok": True}


router.include_router(api)
