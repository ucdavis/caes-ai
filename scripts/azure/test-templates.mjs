// Exercise the Bicep CLI offline with synthetic values. The snapshots live outside the checkout.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';
import config from '../../infrastructure/azure/targets.json' with { type: 'json' };

const cli = process.argv[2] || 'bicep';
const templates = fileURLToPath(new URL('../../infrastructure/azure/', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'caes-ai-bicep-'));
const tenant = 'a8046f64-66c0-4f00-9046-c8daf92ff62b';
const test = {
  subscription: '105dede4-4731-492e-8c28-5121226319b0',
  group: 'rg-caes-ai-test',
  app: 'web-caes-ai-test-xnwral',
  publicBaseUrl: 'https://caes-ai-test.ucdavis.edu',
  database: 'pg-caes-ai-test-xnwral',
  plan: 'Default-Web-WestUS/providers/Microsoft.Web/serverfarms/DefaultPlan2',
};
const production = {
  subscription: '003283b1-cc5e-417a-b037-01ff3c05537b',
  group: 'rg-caes-ai-prod',
  app: 'web-caes-ai-prod-l43d46',
  publicBaseUrl: 'https://caes-ai.ucdavis.edu',
  database: config.environments.production.postgresServerName,
  plan: 'Shared/providers/Microsoft.Web/serverfarms/Petunia',
};

function snapshot(template, env, scope, { reject, subject, tenantId = tenant } = {}) {
  const parameters = [`using '${relative(temp, join(templates, template + '.bicep'))}'`];
  // Existing TEST clients omit the environment and must continue to target TEST.
  if (env === 'production') parameters.push("param targetEnvironment = 'production'");
  if (subject) parameters.push(`param federatedSubject = '${subject}'`);
  if (template === 'main') parameters.push(
    "param postgresAdminPassword = 'synthetic-test-parameter-at-least-32-characters'",
    "param openAiApiKey = 'synthetic'", "param callbackSigningKeysJson = 'synthetic'",
  );
  const file = join(temp, 'case.bicepparam');
  writeFileSync(file, parameters.join('\n') + '\n');
  const args = ['snapshot', file, '--subscription-id', scope.subscription, '--tenant-id', tenantId, '--location', 'westus2'];
  if (template === 'main') args.push('--resource-group', scope.group);
  const run = spawnSync(cli, args, { encoding: 'utf8' });
  if (run.error) throw run.error;
  if (reject) {
    assert.notEqual(run.status, 0, 'Cross-environment deployment should have failed');
    assert.match(run.stderr + run.stdout, /does not match the selected CAES AI environment/);
    return;
  }
  assert.equal(run.status, 0, run.stderr + run.stdout);
  return JSON.parse(readFileSync(join(temp, 'case.snapshot.json'), 'utf8')).predictedResources;
}

try {
  for (const [env, scope, other] of [['test', test, production], ['production', production, test]]) {
    const base = '/subscriptions/' + scope.subscription + '/resourceGroups/';
    const bootstrap = snapshot('bootstrap', env, scope);
    assert.ok(bootstrap.some(r => r.id === base + scope.group));
    const federation = bootstrap.find(r => r.type.endsWith('/federatedIdentityCredentials'));
    assert.equal(federation.properties.subject, 'repo:ucdavis@573450/caes-ai@1357492545:environment:' + env);

    const resources = snapshot('main', env, scope);
    const app = resources.find(r => r.type === 'Microsoft.Web/sites');
    const db = resources.find(r => r.type.endsWith('/flexibleServers'));
    assert.equal(app.name, scope.app);
    assert.equal(db.name, scope.database);
    assert.equal(app.properties.serverFarmId, base + scope.plan);
    assert.equal(app.tags.environment, env);
    const settings = Object.fromEntries(app.properties.siteConfig.appSettings.map(({ name, value }) => [name, value]));
    // Bicep resolves the server name but keeps the secure password as an ARM expression.
    assert.ok(settings.DATABASE_URL.includes(scope.database), 'DATABASE_URL must reference the configured server');
    assert.equal(settings.CAES_AI_PUBLIC_BASE_URL, scope.publicBaseUrl);
    assert.equal(settings.CAES_AI_CALLBACK_ISSUER, scope.publicBaseUrl);
    assert.equal(settings.OTEL_SERVICE_NAME, `caes-ai.${env}`);
    assert.equal(db.sku.name, 'Standard_B1ms');
    assert.equal(db.properties.storage.storageSizeGB, 32);
    assert.equal(db.properties.highAvailability.mode, 'Disabled');
    assert.equal(db.properties.backup.backupRetentionDays, env === 'test' ? 7 : 35);
    assert.equal(db.properties.storage.autoGrow, env === 'test' ? 'Disabled' : 'Enabled');
    assert.ok(resources.every(r => r.id.startsWith(base + scope.group + '/')));

    for (const template of ['bootstrap', 'main']) snapshot(template, env, other, { reject: true });
    snapshot('main', env, { ...scope, group: other.group }, { reject: true });
    snapshot('bootstrap', env, scope, { reject: true, tenantId: '11111111-1111-1111-1111-111111111111' });
    snapshot('bootstrap', env, scope, { reject: true, subject: federation.properties.subject + '-other' });
  }
  process.stdout.write('Verified TEST and production deployment targets and cross-environment rejection.\n');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
