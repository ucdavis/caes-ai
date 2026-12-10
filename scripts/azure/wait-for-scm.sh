#!/usr/bin/env bash
set -euo pipefail

ready_count=0
for _ in {1..30}; do
  status="$(curl --silent --output /dev/null --write-out '%{http_code}' --max-time 10 "https://${WEB_APP_NAME}.scm.azurewebsites.net/api/settings" || true)"
  if [[ "$status" == 200 || "$status" == 401 ]]; then
    ready_count=$((ready_count + 1))
    if (( ready_count >= 2 )); then exit 0; fi
  else
    ready_count=0
  fi
  sleep 5
done
echo 'SCM did not become ready.'
exit 1
