#!/usr/bin/env bash
# The architecture check: fails any change that crosses a boundary written in ARCHITECTURE.md.
# CI runs it on every push (.github/workflows/step-20.yml); run it yourself with: npm run check:architecture
#
# Each rule below is a search over the source for a thing that may exist only in certain files. If the
# thing turns up anywhere else the check prints the rule, the file and the line, and exits 1.
# It exits 2, and never passes, if a folder it needs is missing or a search itself fails.
#
# WHAT IT CANNOT CATCH (it reads text; it does not understand code):
#   - the same thing under another name: `import { Client as C } from "pg"` is caught, but a driver
#     reached through a re-export in an allowed file, or a connection string built from pieces, is not;
#   - what a rule allows being misused inside an allowed file (db.ts opening a transaction without
#     setting the tenant): test/rls.test.ts and test/tenancy/* catch that, by running it;
#   - code outside the folders it searches (scripts/ and test/ are allowed to use the driver and secrets);
#   - a rule that says "never" about something spelled in a way the pattern does not match.
# So it is a fence, not a proof: the tests are the proof. Never change a rule and the code it
# governs in the same change.
set -u -o pipefail
cd "$(dirname "$0")/.."

for dir in src src/tools src/widgets widgets; do
  if [ ! -d "$dir" ]; then
    echo "ARCHITECTURE CHECK ERROR: the folder $dir is missing, so its rules cannot be checked." >&2
    exit 2
  fi
done

violations=0

# rule "name" "pattern" "files that may contain it (regex on the path)" "lines to ignore (regex on the text, or -)" folder...
rule() {
  local name=$1 pattern=$2 allowed=$3 skip=$4
  shift 4
  local hits rc
  hits=$(grep -rnE --include='*.ts' --include='*.tsx' -e "$pattern" "$@" 2>/dev/null)
  rc=$?
  if [ "$rc" -gt 1 ]; then
    echo "ARCHITECTURE CHECK ERROR: the search for rule \"$name\" failed." >&2
    exit 2
  fi
  [ "$rc" -eq 1 ] && return 0
  # Comments may talk about anything; only code counts.
  hits=$(printf '%s\n' "$hits" | grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)')
  [ "$allowed" != "-" ] && hits=$(printf '%s\n' "$hits" | grep -vE "^($allowed):")
  [ "$skip" != "-" ] && hits=$(printf '%s\n' "$hits" | grep -vE "$skip")
  hits=$(printf '%s\n' "$hits" | sed '/^$/d')
  if [ -n "$hits" ]; then
    echo "BROKEN RULE: $name"
    printf '%s\n' "$hits" | sed 's/^/    /' | cut -c1-200
    violations=$((violations + 1))
  fi
}

# 1. Data access
rule "R1 only src/db.ts imports the Postgres driver (type-only imports are fine)" \
  "from [\"']pg[\"']" "src/db\.ts" "import type" src
rule "R2 only src/db.ts opens or ends a transaction" \
  "[\"'\`](BEGIN|COMMIT|ROLLBACK)" "src/db\.ts" - src
rule "R3 only src/tenant.ts sets the tenant for a transaction (set_config)" \
  "set_config\(" "src/tenant\.ts" - src
rule "R4 tools, widgets and screens never use a bare database connection" \
  "withClient\b|from [\"'][./]*/db[\"']" "-" "(forTenant|withDatabaseErrors|forEnvelope)" src/tools src/widgets widgets

# 2. Tenant names
rule "R5 KV keys are built by the tenant helpers, never written by hand" \
  "SETTINGS_KV\.(get|put|delete)\(\s*[\"'\`]" "-" - src
rule "R6 only src/settings.ts touches the settings cache" \
  "SETTINGS_KV\." "src/settings\.ts" - src
rule "R7 Durable Object names are built by tenantObjectName, only in src/state/user-object.ts and src/state/company-usage.ts" \
  "idFromName\(" "src/state/user-object\.ts|src/state/company-usage\.ts" - src
rule "R8 ... and from nothing else than tenantObjectName" \
  "idFromName\([^t]" "-" - src
# R9 reads each tool file down to its output schema, so an id in an ANSWER (a member list names its people) is
# fine and an id in the INPUT is not.
for f in src/tools/*.ts; do
  hits=$(awk '/outputSchema[[:space:]]*=/ { exit } { print FILENAME ":" FNR ":" $0 }' "$f" \
    | grep -E ':[0-9]+:' | grep -vE ':[0-9]+:[[:space:]]*(//|\*|/\*)' \
    | grep -E "\b(org_id|orgId|tenant_id|tenantId|company_id|companyId|user_id|userId)[[:space:]]*:[[:space:]]*z\.")
  if [ -n "$hits" ]; then
    echo "BROKEN RULE: R9 no tool takes a company or user id as input"
    printf '%s\n' "$hits" | sed 's/^/    /' | cut -c1-200
    violations=$((violations + 1))
  fi
done

# 3. Secrets, tokens, logs
rule "R10 BETTER_AUTH_SECRET is read only by sign-in and the webhook key derivation" \
  "BETTER_AUTH_SECRET" "src/auth\.ts|src/events/webhook\.ts" - src
rule "R11 CONFIRMATION_KEY is read only by the confirmation module" \
  "CONFIRMATION_KEY" "src/security/confirm\.ts" - src
rule "R12 no code forwards a user's token" \
  "authInfo\??\.token" "-" - src
rule "R13 only src/log.ts writes to the console" \
  "\bconsole\." "src/log\.ts|src/widgets/built\.ts" - src

# 4. The gate and the screens
rule "R14 only src/server.ts builds the MCP server, so every tool goes through the gate" \
  "new McpServer\(" "src/server\.ts" - src
rule "R15 no screen puts text into the page as HTML" \
  "dangerouslySetInnerHTML|\.innerHTML[[:space:]]*=|insertAdjacentHTML" "-" - widgets
rule "R16 Stripe keys are read only by src/billing/stripe.ts" \
  "STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET" "src/billing/stripe\.ts" - src
rule "R17 only src/billing/webhook.ts verifies Stripe webhook signatures" \
  "verifyStripeSignature\(" "src/billing/(webhook|stripe)\.ts" - src
rule "R18 only src/billing/usage.ts touches the company usage counter" \
  "companyUsage\(|consumeCompanyUsage\(" "src/billing/usage\.ts|src/state/company-usage\.ts" - src

if [ "$violations" -gt 0 ]; then
  echo
  echo "The architecture check FAILED: $violations rule(s) broken. See ARCHITECTURE.md for what each rule protects." >&2
  exit 1
fi
echo "Architecture check passed: 18 rules, no boundary crossed."
