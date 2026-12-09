param serverName string
@minLength(1)
param allowedAddresses array

resource server 'Microsoft.DBforPostgreSQL/flexibleServers@2025-08-01' existing = {
  name: serverName
}

resource firewallRules 'Microsoft.DBforPostgreSQL/flexibleServers/firewallRules@2025-08-01' = [for address in allowedAddresses: {
  parent: server
  name: 'app-${replace(address, '.', '-')}'
  properties: { startIpAddress: address, endIpAddress: address }
}]
