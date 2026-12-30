#!/usr/bin/env bash
set -Eeuo pipefail

# Deploy MOTAWERI's committed database migrations and Edge Functions.
# Secrets are read from this local shell and never printed or committed.

required=(SUPABASE_ACCESS_TOKEN SUPABASE_DB_PASSWORD SUPABASE_PROJECT_REF SUPABASE_URL SUPABASE_ANON_KEY SUPABASE_SERVICE_ROLE_KEY MOTAWERI_GITHUB_TOKEN MOTAWERI_ALLOWED_ORIGIN GEMINI_API_KEY)
missing=()
for name in "${required[@]}"; do
  if [[ -z "${!name:-}" ]]; then missing+=("$name"); fi
done
if (("${#missing[@]}" > 0)); then
  printf 'Missing required environment variables: %s\n' "${missing[*]}" >&2
  exit 2
fi

for cmd in supabase gh; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    printf 'Required CLI not found: %s\n' "$cmd" >&2
    exit 2
  fi
done

repo="${GITHUB_REPOSITORY:-mohamedtaher3511-hub/motaweri}"
expected_url="https://${SUPABASE_PROJECT_REF}.supabase.co"
if [[ "$SUPABASE_URL" != "$expected_url" ]]; then
  echo "SUPABASE_URL does not match SUPABASE_PROJECT_REF; refusing to deploy." >&2
  exit 2
fi

echo "Checking GitHub CLI authentication..."
gh auth status >/dev/null

echo "Linking Supabase project..."
supabase link --project-ref "$SUPABASE_PROJECT_REF" --password "$SUPABASE_DB_PASSWORD"

echo "Applying committed database migrations..."
supabase db push --linked --password "$SUPABASE_DB_PASSWORD"

echo "Deploying authenticated Edge Functions..."
supabase functions deploy create-project
supabase functions deploy enqueue-build
supabase functions deploy enqueue-generation
supabase functions deploy workspace-read
supabase functions deploy workspace-action

echo "Configuring Supabase Edge Function secrets..."
supabase secrets set \
  "SUPABASE_ANON_KEY=$SUPABASE_ANON_KEY" \
  "SUPABASE_SERVICE_ROLE_KEY=$SUPABASE_SERVICE_ROLE_KEY" \
  "MOTAWERI_GITHUB_TOKEN=$MOTAWERI_GITHUB_TOKEN" \
  "MOTAWERI_GITHUB_REPOSITORY=$repo" \
  "MOTAWERI_ALLOWED_ORIGIN=$MOTAWERI_ALLOWED_ORIGIN" \
  "GEMINI_API_KEY=$GEMINI_API_KEY"

echo "Configuring GitHub Actions worker secrets..."
printf '%s' "$SUPABASE_URL" | gh secret set SUPABASE_URL --repo "$repo"
printf '%s' "$SUPABASE_ANON_KEY" | gh secret set SUPABASE_ANON_KEY --repo "$repo"
printf '%s' "$SUPABASE_SERVICE_ROLE_KEY" | gh secret set SUPABASE_SERVICE_ROLE_KEY --repo "$repo"
printf '%s' "$GEMINI_API_KEY" | gh secret set GEMINI_API_KEY --repo "$repo"

echo "Deployment setup completed. No secret values were printed."
echo "Next: run the MOTAWERI Supabase Build Worker workflow manually once to verify worker startup."
