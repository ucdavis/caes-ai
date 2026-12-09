targetScope = 'subscription'

param targetEnvironment 'test' | 'production' = 'test'

@description('Immutable GitHub owner and repository IDs bind the identity to this repository and environment.')
param federatedSubject string = 'repo:ucdavis@573450/caes-ai@1357492545:environment:${targetEnvironment}'

var config = loadJsonContent('targets.json')
var target = config.environments[targetEnvironment]
var expectedSubject = 'repo:ucdavis@573450/caes-ai@1357492545:environment:${targetEnvironment}'
var guardPassed = (subscription().subscriptionId == target.subscription && tenant().tenantId == config.tenant && federatedSubject == expectedSubject) || fail('The subscription, tenant or GitHub subject does not match the selected CAES AI environment.')

resource group 'Microsoft.Resources/resourceGroups@2024-03-01' = if (guardPassed) {
  name: target.resourceGroup
  location: config.location
  tags: { application: 'caes-ai', environment: targetEnvironment }
}

module identity 'modules/deployment-identity.bicep' = if (guardPassed) {
  name: 'caes-ai-${target.suffix}-identity'
  scope: group
  params: { federatedSubject: federatedSubject, suffix: target.suffix, environmentName: targetEnvironment }
}

// Plan access is restricted to the one user-selected plan, not its resource group.
module planAccess 'modules/plan-access.bicep' = if (guardPassed) {
  name: 'caes-ai-${target.suffix}-plan-access'
  scope: resourceGroup(target.planResourceGroup)
  params: { principalId: identity!.outputs.principalId, planName: target.planName }
}

output deploymentGuardPassed bool = guardPassed
output clientId string = guardPassed ? identity!.outputs.clientId : ''
output resourceGroup string = guardPassed ? group!.name : ''
