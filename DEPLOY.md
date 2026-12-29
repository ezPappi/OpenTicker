# Deploying OpenTicker behind a host nginx

This guide puts OpenTicker on a server that already runs another web app (here called *your existing app*, at app.example.com), next to it and fully separate. Replace `example.com` with your own domain throughout:

| | Existing app | OpenTicker |
|---|---|---|
| Folder | `/docker/…` (as today) | `/docker/openticker` |
| Containers | as today | `openticker-data-1`, `openticker-engine-1`, `openticker-web-1` |
| Host port | e.g. 3000 | **3002**, bound to `127.0.0.1` only |
| Public name | app.example.com | **charts.example.com** |
| TLS | host nginx + Let's Encrypt | the same host nginx + Let's Encrypt |

Nothing in your existing app changes, apart from one new nginx site file. OpenTicker gets its own Docker network and opens no new ports in the firewall.

**What this guide assumes:**
- Debian or Ubuntu.
- nginx installed on the host, proxying to the containers' published ports, with certificates from `certbot`.
- Docker with the Compose v2 plugin.
- You're logged in as a user with sudo.

If any of this doesn't match your server (for example nginx running in a container), see [If your nginx runs in a container](#if-your-nginx-runs-in-a-container).

Budget about **1 GB RAM** while running and about **2–3 GB free RAM while building**. The front-end build is the heavy part.

---

## 1. DNS

At your DNS provider for example.com, add:

| Name | Type | Value |
|---|---|---|
| `charts` | A | the server's IPv4 address (the same as `app`) |
| `charts` | AAAA | the server's IPv6 address, *only if* app.example.com has one too |

Check from your PC:

```bash
dig +short charts.example.com
dig +short app.example.com      # should print the same address
```

Wait until both match before you run certbot (step 7).

## 2. Check the server

```bash
docker compose version          # must say v2.x
sudo ss -ltnp | grep -E ':3002\b' || echo "port 3002 is free"
free -h                         # want ~2-3 GB available for the build
df -h /docker                   # images + build cache need ~3 GB
```

If port 3002 is taken, pick another one (3003, …) and use it in **both** `.env` (step 4) and the nginx file (step 6).

If the server has little RAM, add swap for the build:

```bash
sudo fallocate -l 4G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
```

## 3. Copy the project to the server

From your PC, in the folder where `openticker.zip` is:

```bash
scp openticker.zip <user>@<server>:/tmp/
```

On the server:

```bash
cd /docker
sudo unzip /tmp/openticker.zip        # creates /docker/openticker
sudo chown -R "$USER": /docker/openticker
cd /docker/openticker

# The database lives here. The containers run as uid 10001.
mkdir -p var backups
sudo chown 10001:10001 var
sudo chmod 750 var
```

## 4. Configure `.env`

```bash
cp .env.example .env
chmod 600 .env
openssl rand -base64 18        # use this as the admin password, and save it in your password manager
nano .env
```

Set these values and leave the rest at their defaults:

```ini
OPENTICKER_BIND=127.0.0.1
OPENTICKER_PORT=3002
OPENTICKER_PUBLIC_URL=https://charts.example.com

OPENTICKER_ADMIN_USER=admin
OPENTICKER_ADMIN_PASSWORD=<the password from openssl>

OPENTICKER_DATA_PATH=/docker/openticker/var
OPENTICKER_SOURCE=yahoo

# Email alerts. Use a mailbox on your own mail server.
SMTP_HOST=mail.example.com
SMTP_PORT=587
SMTP_SECURITY=starttls
SMTP_USER=<mailbox login, e.g. alerts@example.com>
SMTP_PASSWORD=<mailbox password>
SMTP_FROM=OpenTicker <alerts@example.com>
```

**Notes:**
- **Admin account:** `OPENTICKER_ADMIN_USER`/`_PASSWORD` create the admin on the first start. Nobody on the internet can then see the "create the first account" screen. After the first start they're ignored, and step 9 removes them again.
- **Sender address:** use whatever server and mailbox actually handles mail for the sender's domain. The From domain needs SPF (and ideally DKIM) that allows that server, or alert emails will land in spam. A mailbox like `alerts@example.com` on the same server as `info@example.com` is the simplest choice.
- **Port 465:** if your mail server only offers implicit TLS, use `SMTP_PORT=465` and `SMTP_SECURITY=ssl`.
- **Leaving email out:** leave `SMTP_HOST` empty to start without email. You can add it later and run `docker compose up -d` again.

## 5. Build and start

```bash
cd /docker/openticker
docker compose up -d --build        # first build: 3-10 minutes
docker compose ps                   # wait until data and web show "healthy"
docker compose logs --tail=50 data engine
```

You should see `created admin account 'admin' from the environment` and `alert engine: http://data:8000, every 15s, …`.

Test locally on the server:

```bash
curl -s http://127.0.0.1:3002/healthz                 # -> ok
curl -s http://127.0.0.1:3002/api/auth/status         # -> {"setupRequired":false,"user":null}
```

Check that the server can get prices from Yahoo. Some cloud IP ranges get throttled, so it's worth confirming:

```bash
docker compose exec data python -c "import yfinance as yf; print(yf.Ticker('EQNR.OL').history(period='5d')[['Close']])"
```

A small table of closing prices means everything is fine. If you get errors or an empty table, see [Troubleshooting](#troubleshooting).

## 6. Add the nginx site

```bash
sudo cp /docker/openticker/deploy/nginx-site.conf /etc/nginx/sites-available/charts.example.com
sudo ln -s /etc/nginx/sites-available/charts.example.com /etc/nginx/sites-enabled/
sudo nginx -t && sudo systemctl reload nginx
```

If your server keeps sites in `/etc/nginx/conf.d/*.conf` instead (look at how app.example.com is set up: `grep -rl app.example.com /etc/nginx`), copy the file to `/etc/nginx/conf.d/charts.example.com.conf` instead.

Check over plain HTTP from your PC: `http://charts.example.com` should show the OpenTicker login page.

## 7. HTTPS certificate

```bash
sudo certbot --nginx -d charts.example.com --redirect
sudo certbot renew --dry-run
```

Certbot adds the `listen 443 ssl` lines and the HTTP → HTTPS redirect to the file from step 6. Renewal is handled by the same timer that renews app.example.com.

Once HTTPS works, you can add HSTS: put this line in the `server` block with `listen 443` in `/etc/nginx/sites-available/charts.example.com`, then `sudo nginx -t && sudo systemctl reload nginx`:

```nginx
add_header Strict-Transport-Security "max-age=31536000" always;
```

## 8. First login

1. Open **https://charts.example.com** and log in as `admin` with the generated password.
2. Click the person icon (bottom right) → **Account**:
   - Enter your email under **Notifications** → **Save** → **Send test email**. It should arrive within a minute.
   - Under **Users**, add the other users (8+ character passwords). Tick **Admin** only for people who should manage users.
3. Optionally, change your password to one you choose under **Password**.

Test an alert end to end:
1. Click **Alert** in the top bar. Choose **Greater than** with a value below the current price, tick **Email**, and click **Create**.
2. Within about 15–30 seconds you should get a toast, an entry in the Alerts panel's **Log**, and an email.
3. Delete the test alert.

## 9. Remove the admin password from `.env`

The admin account now exists in the database, so the password doesn't need to stay in a file:

```bash
cd /docker/openticker
sed -i 's/^OPENTICKER_ADMIN_PASSWORD=.*/OPENTICKER_ADMIN_PASSWORD=/' .env
docker compose up -d          # recreates the data container without the variable
```

## 10. Backups

`deploy/backup.sh` makes consistent copies of both databases while the app keeps running: `openticker.db` (users, scripts, layouts, alerts) and `archive.db` (intraday history older than Yahoo's window, which can't be downloaded again). It writes `/docker/openticker/backups/{openticker,archive}-YYYYmmdd-HHMM.db.gz` and keeps 14 days.

```bash
sudo /docker/openticker/deploy/backup.sh      # test once
sudo crontab -e
```

Add this line to run it at 03:15 every night:

```cron
15 3 * * * /docker/openticker/deploy/backup.sh >> /var/log/openticker-backup.log 2>&1
```

**Add `/docker/openticker/backups` (and `/docker/openticker/.env`) to your off-site backup job.** Those files are all you need to rebuild the service.

**Restore:**

```bash
cd /docker/openticker && docker compose down
gunzip -c backups/openticker-<date>.db.gz | sudo tee var/openticker.db >/dev/null
gunzip -c backups/archive-<date>.db.gz   | sudo tee var/archive.db >/dev/null
sudo rm -f var/*.db-wal var/*.db-shm
sudo chown 10001:10001 var/*.db
docker compose up -d
```

## 11. Updating to a new version

```bash
sudo /docker/openticker/deploy/backup.sh
cd /docker
sudo unzip -o /tmp/openticker.zip -x 'openticker/.env'      # keeps your .env; var/ and backups/ aren't in the zip
cd /docker/openticker
docker compose up -d --build
docker image prune -f
```

## 12. Day-to-day

```bash
cd /docker/openticker
docker compose ps                       # status
docker compose logs -f --tail=100 data  # data service: logins, Yahoo, alert deliveries
docker compose logs -f engine           # alert evaluation: "fired …", "error …"
docker compose restart engine           # e.g. after a Yahoo hiccup
docker compose down                     # stop (data stays in var/)
```

Resource use is roughly 150 MB for `data`, 100–300 MB for `engine` (depending on the number of Pine alerts) and about 10 MB for `web`.

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| **502 Bad Gateway** on charts.example.com | Containers not running, or the port in nginx ≠ `OPENTICKER_PORT`. Check `docker compose ps` and `curl 127.0.0.1:3002/healthz`. |
| **Login fails with "cross-origin request refused"** | Something between the browser and OpenTicker rewrites the `Host` header. Keep `proxy_set_header Host $host;` in the host nginx file, or set `OPENTICKER_ALLOWED_ORIGINS=https://charts.example.com` in `.env` and run `docker compose up -d`. |
| **Login works, but you're logged out on the next click** | The browser refuses the cookie. Make sure you use `https://` and that the host nginx sends `X-Forwarded-Proto $scheme` (it's in the file from step 6). |
| **Charts are empty, or `data` logs show 401/429 "Too Many Requests" from Yahoo** | Yahoo is throttling the server's IP. Wait a while, then `docker compose restart data`. If it keeps happening, update `yfinance` in `data/requirements.txt` to the newest version and rebuild with `docker compose up -d --build data`. `OPENTICKER_SOURCE=demo` keeps the app usable meanwhile. |
| **"Send test email" fails** | The error text says why: authentication, TLS mode, or the server refusing the sender. Check `SMTP_*`. If the mail server uses a self-signed certificate, set `SMTP_VERIFY_TLS=false` in `.env` and run `docker compose up -d`. |
| **Emails arrive in spam** | Fix SPF/DKIM for the `SMTP_FROM` domain. |
| **No LIVE badge in the watchlist** | The host nginx must pass the WebSocket upgrade for `/api/stream` (see *Updating to live prices*). `docker compose logs data \| grep -i stream` shows whether the data container reaches Yahoo's stream (`connected to the Yahoo price stream`). In the browser console, `opentickerLive.live` is `true` while prices stream. |
| **Company panel → Filings says the data source did not answer** | The SEC refuses requests without a contact address. OpenTicker uses the address in `SMTP_FROM`. Without email set up, add `SEC_USER_AGENT=OpenTicker you@example.com` to `.env` and run `docker compose up -d data`. `docker compose logs data | grep fundamentals` shows the error. |
| **Alerts never fire, and the engine log says "waiting for /data/internal.token"** | The `var/` folder must belong to uid 10001: `sudo chown -R 10001:10001 /docker/openticker/var && docker compose restart`. |
| **An alert shows "Stopped"** | Its Pine script failed on the server. Hover the alert to see the error, fix the script, then edit and save the alert (or press ▶). |
| **The build is killed (exit 137)** | Out of memory during `npm run build`. Add swap (step 2) and run the build again. |
| **Claude says "Couldn't reach the MCP server"** | Claude's servers (`160.79.104.0/21`) must reach `https://charts.example.com/mcp` over the internet. `curl -si https://charts.example.com/mcp -X POST` from outside should answer **401** with a `WWW-Authenticate: Bearer resource_metadata=…` header, and `curl -s https://charts.example.com/.well-known/oauth-protected-resource/mcp` should show `"resource":"https://charts.example.com/mcp"`. If it shows `http://`, the host nginx isn't sending `X-Forwarded-Proto $scheme`; or set `OPENTICKER_PUBLIC_URL=https://charts.example.com` in `.env` and run `docker compose up -d data`. A firewall or fail2ban rule that blocks unknown IPs also blocks Claude. |
| **Claude says "Authorization with the MCP server failed"** | `docker compose logs data \| grep oauth` shows the failing step. Remove the connector in Claude and add it again (that registers a fresh client). |
| **A user forgot their password** | An admin opens Account → Users → **Reset password**. |
| **You forgot the admin password** | `docker compose exec data python -c "from app.auth import hash_password; from app.state import store; u=store.user_by_name('admin'); store.user_update(u['id'], password_hash=hash_password('NewPassword123'))"`, then log in and change it. |

## Connecting Claude (December 2026)

Nothing to configure: after updating, each user adds `https://charts.example.com/mcp` in Claude under **Settings → Connectors → Add custom connector** and signs in with their OpenTicker account (README → *Connect Claude*). The host nginx file needs no change — everything goes through `location /` to the web container, which routes `/mcp`, `/.well-known/oauth-*` and `/api/oauth/*` to the data service. If you set `OPENTICKER_PUBLIC_URL`, it must be `https://charts.example.com` (no trailing slash): it becomes the connector's address.

## If your nginx runs in a container

If the reverse proxy is itself a Docker container, it can't reach `127.0.0.1:3002` on the host. Instead:

1. Put OpenTicker's `web` service on the proxy's Docker network. Add this to `docker-compose.yml` (replace `proxy` with the name of your proxy's network, from `docker network ls`):

   ```yaml
   services:
     web:
       networks: [default, proxy]
   networks:
     proxy:
       external: true
   ```

2. In the proxy config, use `proxy_pass http://openticker-web-1:80;` instead of `http://127.0.0.1:3002`. Keep the `proxy_set_header` lines.
3. Remove the `ports:` section from `web`, since it no longer needs a host port.

## Updating to live prices (December 2026)

Live prices use a WebSocket at `/api/stream`. The nginx inside the web container is already
set up for it, but **the host nginx in front of charts.example.com must pass the WebSocket
upgrade through**. Add this block to `/etc/nginx/sites-available/charts.example.com`, inside the
`server { … }` block that has `listen 443 ssl` (the one certbot created), *above* the existing
`location / { … }`, using the same port as that `location /`:

```nginx
    location = /api/stream {
        proxy_pass http://127.0.0.1:3003;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
        proxy_buffering off;
    }
```

Then `sudo nginx -t && sudo systemctl reload nginx`. Without it everything still works,
just without live prices (the browser falls back to polling). Check: open the Watchlist —
a green **LIVE** badge appears next to "Symbol" while prices stream.
