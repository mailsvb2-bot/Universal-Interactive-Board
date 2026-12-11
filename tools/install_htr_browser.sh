#!/usr/bin/env bash
set -euo pipefail
# Microsoft product repository is not used by Chromium dependencies.
# Disable only dedicated Microsoft prod source files on ephemeral CI runners.
if [[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_OS:-}" == Linux ]]; then
  for source in /etc/apt/sources.list.d/microsoft-prod.list /etc/apt/sources.list.d/microsoft-prod.sources; do
    if [[ -f "$source" ]] && grep -q 'packages.microsoft.com/ubuntu/24.04/prod' "$source"; then
      sudo mv "$source" "$source.disabled"
    fi
  done
fi
python -m playwright install --with-deps chromium
