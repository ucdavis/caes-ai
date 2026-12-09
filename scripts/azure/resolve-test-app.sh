#!/usr/bin/env bash
set -euo pipefail

az webapp list --subscription "$AZURE_SUBSCRIPTION_ID" --resource-group "$RESOURCE_GROUP" \
  --query "[?tags.application=='caes-ai' && tags.environment=='test'].{name:name,host:defaultHostName,plan:not_null(appServicePlanId, serverFarmId)}" -o json |
  jq -ce --arg plan '/subscriptions/105dede4-4731-492e-8c28-5121226319b0/resourcegroups/default-web-westus/providers/microsoft.web/serverfarms/defaultplan2' '
    if length != 1 then error("Expected one App Service tagged for CAES AI TEST.")
    elif (.[0].plan | ascii_downcase) != $plan then error("The TEST app must use DefaultPlan2.")
    else .[0] end'
