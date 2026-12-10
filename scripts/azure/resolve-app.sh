#!/usr/bin/env bash
set -euo pipefail

target=$(jq -ce --arg env "${1:?Specify test or production}" '.environments[$env] // empty' infrastructure/azure/targets.json)
jq -e --arg sub "$AZURE_SUBSCRIPTION_ID" --arg group "$RESOURCE_GROUP" \
  '.subscription == $sub and .resourceGroup == $group' <<< "$target" >/dev/null
plan=$(jq -r '"/subscriptions/\(.subscription)/resourceGroups/\(.planResourceGroup)/providers/Microsoft.Web/serverfarms/\(.planName)"' <<< "$target")

az webapp list --subscription "$AZURE_SUBSCRIPTION_ID" --resource-group "$RESOURCE_GROUP" \
  --query "[?tags.application=='caes-ai' && tags.environment=='$1'].{name:name,host:defaultHostName,plan:not_null(appServicePlanId, serverFarmId)}" -o json |
  jq -ce --arg plan "$plan" '
    if length != 1 then error("Expected one tagged CAES AI App Service in the target group.")
    elif (.[0].plan | ascii_downcase) != ($plan | ascii_downcase) then error("Unexpected App Service plan.")
    else .[0] end'
