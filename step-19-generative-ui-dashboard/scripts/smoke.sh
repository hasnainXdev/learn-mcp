#!/usr/bin/env bash
# A smoke test of a DEPLOYED server: is it up, does it ask for sign-in, does it publish its discovery
# documents. It runs after every deploy in CI and by hand:
#
#   npm run smoke -- https://learn-mcp-step-19-staging.tryfrelancer23.workers.dev
#
# It needs no token and no secret, and it changes nothing. It fails (exit 1) on the first thing wrong.
# What it cannot tell you: that a tool works. That is the tests, the evals and TEST-PLAN.md.
set -u
base="${1:-}"
if [ -z "$base" ]; then echo "usage: bash scripts/smoke.sh https://your-worker.example.workers.dev" >&2; exit 2; fi
base="${base%/}"
case "$base" in https://*) ;; *) echo "The address must start with https://" >&2; exit 2 ;; esac

fail() { echo "SMOKE TEST FAILED: $1" >&2; exit 1; }
status() { curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$@"; }

# The very first request to a fresh version can be slow; try each check up to three times.
retry() { local want=$1; shift; local got; for _ in 1 2 3; do got=$(status "$@"); [ "$got" = "$want" ] && return 0; sleep 3; done; echo "$got"; return 1; }

got=$(retry 200 "$base/health") || fail "GET /health answered $got, expected 200"
echo "ok   /health answers 200"

got=$(retry 401 -X POST -H 'content-type: application/json' -d '{}' "$base/mcp") || fail "POST /mcp without a token answered $got, expected 401"
echo "ok   /mcp refuses a request with no token (401)"

challenge=$(curl -s -i --max-time 20 -X POST -H 'content-type: application/json' -d '{}' "$base/mcp" | tr -d '\r' | grep -i '^www-authenticate:')
echo "$challenge" | grep -q "oauth-protected-resource" || fail "the 401 does not point at the protected-resource document"
echo "ok   the 401 tells a client where to sign in"

meta=$(curl -s --max-time 20 "$base/.well-known/oauth-protected-resource/mcp")
echo "$meta" | grep -q "\"resource\":\"$base/mcp\"" || fail "the protected-resource document names a different address than $base/mcp"
echo "ok   /.well-known/oauth-protected-resource names $base/mcp"

got=$(retry 200 "$base/.well-known/oauth-authorization-server/api/auth") || fail "the authorization-server document answered $got, expected 200"
echo "ok   the authorization-server document is published"

echo "Smoke test passed for $base"
