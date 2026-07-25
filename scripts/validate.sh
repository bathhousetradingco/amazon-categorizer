#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."

echo "Checking browser app syntax..."
node --check assets/app.js
node --check assets/app-domain.js

echo "Checking Supabase Edge Functions..."
deno check supabase/functions/**/*.ts

echo "Running Supabase function tests..."
deno test supabase/functions/**/*.test.ts

echo "Running browser domain tests..."
node --test tests/*.test.mjs

echo "Checking staged/working-tree whitespace..."
git diff --check

echo "Validation complete."
