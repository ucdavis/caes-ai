targetScope = 'resourceGroup'

param targetEnvironment 'test' | 'production' = 'test'

@minValue(32)
param postgresStorageSizeGB int = 32

@secure()
@minLength(32)
param postgresAdminPassword string

@secure()
@minLength(1)
param openAiApiKey string

@secure()
@minLength(1)
@description('Version 1 callback key ring JSON. Preserve this secret across deployments.')
param callbackSigningKeysJson string

param defaultModel string = 'gpt-5.6-luna'
param allowedModels string = defaultModel
param otelEndpoint string = ''
@secure()
param otelHeaders string = ''
@secure()
@description('Fine-grained token with public repository read access. Empty leaves GitHub MCP off.')
param githubMcpToken string = ''
@description('OpenAI API base URL. Empty uses https://api.openai.com/v1. A key from a US data residency project needs https://us.api.openai.com/v1.')
param openAiBaseUrl string = ''
@description('Milliseconds to wait for an application tool callback. Empty uses the server default of 5000.')
param toolTimeoutMs string = ''
param maximumCachedTools string = ''

var config = loadJsonContent('targets.json')
var target = config.environments[targetEnvironment]
var guardPassed = (subscription().subscriptionId == target.subscription && tenant().tenantId == config.tenant && resourceGroup().name == target.resourceGroup) || fail('The Azure scope does not match the selected CAES AI environment.')
var location = config.location
var token = take(uniqueString(resourceGroup().id, 'caes-ai'), 6)
var webAppName = 'web-caes-ai-${target.suffix}-${token}'
var postgresName = target.postgresServerName
var tags = { application: 'caes-ai', environment: targetEnvironment }
var postgresLogin = 'caesaiadmin'
var databaseUrl = 'postgresql://${postgresLogin}:${uriComponent(postgresAdminPassword)}@${postgresName}.postgres.database.azure.com:5432/caesai?sslmode=verify-full'

resource sharedPlan 'Microsoft.Web/serverfarms@2024-11-01' existing = {
  name: target.planName
  scope: resourceGroup(target.planResourceGroup)
}

resource webApp 'Microsoft.Web/sites@2024-11-01' = if (guardPassed) {
  name: webAppName
  location: location
  kind: 'app,linux'
  tags: tags
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: sharedPlan.id
    httpsOnly: true
    clientAffinityEnabled: false
    siteConfig: {
      linuxFxVersion: 'NODE|22-lts'
      appCommandLine: 'node scripts/azure/start-server.mjs'
      alwaysOn: true
      ftpsState: 'Disabled'
      minTlsVersion: '1.2'
      scmMinTlsVersion: '1.2'
      http20Enabled: true
      healthCheckPath: '/ready'
      appSettings: [
        { name: 'NODE_ENV', value: 'production' }
        { name: 'NODE_OPTIONS', value: '--max-old-space-size=256' }
        { name: 'WEBSITE_RUN_FROM_PACKAGE', value: '1' }
        { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'false' }
        { name: 'CAES_AI_HOST', value: '0.0.0.0' }
        { name: 'CAES_AI_PORT', value: '8080' }
        { name: 'CAES_AI_PUBLIC_BASE_URL', value: 'https://${webAppName}.azurewebsites.net' }
        { name: 'CAES_AI_CALLBACK_ISSUER', value: 'https://${webAppName}.azurewebsites.net' }
        { name: 'CAES_AI_CALLBACK_SIGNING_KEYS_JSON', value: callbackSigningKeysJson }
        { name: 'OPENAI_API_KEY', value: openAiApiKey }
        { name: 'OPENAI_BASE_URL', value: openAiBaseUrl }
        { name: 'CAES_AI_TOOL_TIMEOUT_MS', value: toolTimeoutMs }
        { name: 'CAES_AI_MAX_CACHED_TOOLS', value: maximumCachedTools }
        { name: 'CAES_AI_GITHUB_MCP_TOKEN', value: githubMcpToken }
        { name: 'OPENAI_DEFAULT_MODEL', value: defaultModel }
        { name: 'OPENAI_ALLOWED_MODELS', value: allowedModels }
        { name: 'DATABASE_URL', value: databaseUrl }
        { name: 'CAES_AI_OTEL_ENABLED', value: empty(otelEndpoint) ? 'false' : 'true' }
        { name: 'OTEL_SERVICE_NAME', value: 'caes-ai.${targetEnvironment}' }
        { name: 'OTEL_RESOURCE_ATTRIBUTES', value: 'deployment.environment.name=${targetEnvironment},service.namespace=caes-ai' }
        { name: 'OTEL_EXPORTER_OTLP_PROTOCOL', value: 'http/protobuf' }
        { name: 'OTEL_EXPORTER_OTLP_ENDPOINT', value: otelEndpoint }
        { name: 'OTEL_EXPORTER_OTLP_HEADERS', value: otelHeaders }
      ]
    }
  }
}

resource ftpPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-11-01' = if (guardPassed) {
  parent: webApp
  name: 'ftp'
  properties: { allow: false }
}

resource scmPolicy 'Microsoft.Web/sites/basicPublishingCredentialsPolicies@2024-11-01' = if (guardPassed) {
  parent: webApp
  name: 'scm'
  properties: { allow: false }
}

module postgres 'modules/postgres.bicep' = if (guardPassed) {
  name: 'postgres-${target.suffix}'
  params: {
    name: postgresName
    location: location
    tags: tags
    storageSizeGB: postgresStorageSizeGB
    backupRetentionDays: target.backupRetentionDays
    storageAutoGrow: target.storageAutoGrow
    administratorLogin: postgresLogin
    administratorPassword: postgresAdminPassword
  }
}

// A new site's outbound IPs are unknown during what-if. Only the firewall rules depend on them.
module firewall 'modules/postgres-firewall.bicep' = if (guardPassed) {
  name: 'postgres-firewall-${target.suffix}'
  params: {
    serverName: postgres!.outputs.serverName
    allowedAddresses: split(webApp!.properties.possibleOutboundIpAddresses, ',')
  }
}

output deploymentGuardPassed bool = guardPassed
output webAppName string = guardPassed ? webApp!.name : ''
output appUrl string = guardPassed ? 'https://${webAppName}.azurewebsites.net' : ''
output postgresServerName string = guardPassed ? postgresName : ''
