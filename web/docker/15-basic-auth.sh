#!/bin/sh
# Turn on HTTP basic auth when BASIC_AUTH_USER and BASIC_AUTH_PASSWORD are both set.
set -eu
mkdir -p /etc/nginx/auth.d
if [ -n "${BASIC_AUTH_USER:-}" ] && [ -n "${BASIC_AUTH_PASSWORD:-}" ]; then
    hash=$(printf '%s' "$BASIC_AUTH_PASSWORD" | openssl passwd -apr1 -stdin)
    printf '%s:%s\n' "$BASIC_AUTH_USER" "$hash" > /etc/nginx/auth.d/htpasswd
    # nginx workers must read it: group-readable for 'nginx' when that group exists.
    if chown root:nginx /etc/nginx/auth.d/htpasswd 2>/dev/null; then
        chmod 640 /etc/nginx/auth.d/htpasswd
    else
        chmod 644 /etc/nginx/auth.d/htpasswd
    fi
    cat > /etc/nginx/auth.d/auth.inc <<CONF
auth_basic "OpenTicker";
auth_basic_user_file /etc/nginx/auth.d/htpasswd;
CONF
    echo "basic-auth: enabled for user '$BASIC_AUTH_USER'"
else
    : > /etc/nginx/auth.d/auth.inc
    echo "basic-auth: disabled (set BASIC_AUTH_USER and BASIC_AUTH_PASSWORD to enable)"
fi
