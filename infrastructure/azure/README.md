# Azure deployment

TEST and production share the Bicep templates. Each target pins its subscription,
resource group and existing Linux App Service plan in [targets.json](targets.json).
Both run in West US 2. CI deploys the server ZIP to TEST. Operators prepare the
production resources through [Configure Azure production](../../.github/workflows/configure-azure-production.yml).

## Production setup

Production uses `rg-caes-ai-prod` in **UC Davis CAES Production**
(`003283b1-cc5e-417a-b037-01ff3c05537b`). The web app joins the existing
`Shared/Petunia` plan. The dedicated PostgreSQL 17 Flexible Server starts at
Burstable B1ms with 32 GiB of Premium SSD, automatic growth and 35-day backups.
Subsequent workflow runs read its allocated size so they retain any storage
already added by autogrow. It runs in a single zone with HA and geo-redundant
backup disabled.

1. In GitHub, create the `production` environment and restrict deployments to the
   `main` branch. Add `@ucdavis/caesdo-devs` as the required reviewer. One team
   member approves jobs that use this environment, including infrastructure
   previews and applies. Use an administrator's Azure login to preview the identity
   bootstrap. Check the subscription, `rg-caes-ai-prod` and Petunia in the output.

   ```bash
   npm run azure:bootstrap -- production --what-if
   ```

2. After reviewing the preview, apply the bootstrap. It creates the resource group,
   the `id-caes-ai-github-prod` identity and its GitHub federation. It grants
   Contributor on the new group and Web Plan Contributor on Petunia, and saves
   the client ID in the `production` GitHub environment.

   ```bash
   npm run azure:bootstrap -- production --apply
   node scripts/azure/initialize-secrets.mjs production
   ```

3. In the `production` environment, set the provider's `OPENAI_API_KEY`, any
   provider-specific base URL/model settings and the `OTEL_EXPORTER_OTLP_ENDPOINT`
   for production. Set `OTEL_EXPORTER_OTLP_HEADERS` if the collector requires
   authentication. The secret initializer generates a fresh password and signing
   key ring for this environment and preserves them on repeat runs. If the
   team's credential store holds these values, set the production secrets from
   it before running the initializer. Production traces use `caes-ai.production`.
   See the [settings table](#github-environment-settings).

4. Preview the app, database and settings. Review the resource IDs and change
   types in the run log, including which changes Azure could only partially
   evaluate. On first creation, the firewall rules depend on the web app's
   eventual outbound IPs, and the plan role assignment depends on the identity's
   principal ID.

   ```bash
   gh workflow run configure-azure-production.yml --ref main -f operation=preview
   ```

5. After reviewing the preview, dispatch an explicit apply for the same commit.

   ```bash
   gh workflow run configure-azure-production.yml --ref main -f operation=apply \
     -f previewed_commit=FULL_SHA_FROM_PREVIEW
   ```

Repeat the preview and apply for later infrastructure or settings changes. If
`main` advances, preview the new commit first. An apply refreshes the full set
of App Service settings.

### Restore the production database

1. Pause application writes. Restore PostgreSQL to the chosen point in time
   under a new server name in `rg-caes-ai-prod`, West US 2. Wait for the restored
   server to be ready and confirm its name in Azure. [Azure restore guide](https://learn.microsoft.com/en-us/azure/postgresql/backup-restore/concepts-backup-restore)
2. Set `environments.production.postgresServerName` in [targets.json](targets.json)
   to the restored server's short name and merge the change to `main`. Every
   apply uses this name for the server, its firewall rules and the app's
   `DATABASE_URL`. A connection string edited in the portal lasts only until
   the next apply.
3. Run the production preview for that commit. Check that it targets the
   restored server and does not propose creating a new PostgreSQL server.
   Apply the reviewed commit using the production setup steps above.
4. After the apply succeeds, check that `/ready` returns 200. The app can start
   before the restored server's firewall rules exist. If readiness fails,
   verify that the rules allow the app's outbound IPs, restart the production
   web app and check `/ready` again. If it still fails, keep writes paused and
   inspect the startup logs.
5. In the production app container, print only the database hostname and match
   it to the restored server's FQDN.

   ```bash
   node -p 'URL.canParse(process.env.DATABASE_URL) && new URL(process.env.DATABASE_URL).hostname'
   ```

   Verify a record from the chosen recovery point before resuming traffic.
   Repeat the hostname check after the next configuration apply.

## Promote a TEST release to production

1. Open [Deploy Azure test](https://github.com/ucdavis/caes-ai/actions/workflows/deploy-azure-test.yml)
   and choose the successful run containing the release you want. Copy the numeric
   run ID from its URL. Complete the [Walter and rollback checks](https://github.com/ucdavis/caes-ai/issues/37)
   before the first production release.
2. Open [Promote TEST to production](https://github.com/ucdavis/caes-ai/actions/workflows/promote-azure-production.yml),
   choose **Run workflow** on `main` and enter the TEST run ID. The first job
   lists the verified TEST attempt, commit, artifact ID and SHA-256 digest in
   the run summary.
3. A member of `@ucdavis/caesdo-devs` reviews that summary and selects
   **Review deployments → production → Approve and deploy**. The job rechecks the
   candidate and downloads the same ZIP by artifact ID. It verifies the digest
   and packaged commit before signing in to Azure.
4. Check the production job summary for the deployed commit, PostgreSQL readiness,
   session authentication and public signing keys. A failed live check requires
   investigation. To redeploy a previous release, select its verified TEST run
   after confirming that its ZIP works with the current database schema.

If the TEST artifact has expired, run **Deploy Azure test** again and promote
the new run after its live checks pass. Older TEST runs also need their deploy
job logs to identify the artifact. If a TEST run changes during approval,
dispatch a fresh promotion so the team can review the new candidate.

## TEST resources

| Resource | Test configuration |
| --- | --- |
| Existing App Service plan | `DefaultPlan2`, Linux B1, one instance, unchanged |
| App Service | `web-caes-ai-test-<suffix>`, Node 22, HTTPS, Always On, `/ready` health check |
| PostgreSQL Flexible Server | `pg-caes-ai-test-<suffix>`, PostgreSQL 17, `Standard_B1ms`, 1 vCPU, 2 GiB RAM |
| Database storage | 32 GiB, seven-day backups, no HA, no geo-redundant backup, no automatic storage growth |
| Database | `caesai`, startup-managed Drizzle migrations |
| Deployment identity | `id-caes-ai-github-test`, GitHub OIDC, Contributor on the test resource group and Web Plan Contributor on DefaultPlan2 only |

PostgreSQL uses TLS with certificate verification. Its public endpoint permits
only the App Service's possible outbound IP addresses. It does not enable the
all-Azure-services firewall exception or laptop/GitHub runner database access.
The central service applies migrations from inside App Service before listening.
Rerun Bicep if the app's possible outbound addresses change. Full changes to the
firewall address set may leave old rules under incremental ARM deployment; review
and retire obsolete rules through Bicep before any network/topology migration.

The shared B1 plan has limited memory. CAES AI starts one process with a 256 MiB
JavaScript heap ceiling. This is not a cap on total process memory. Check the
shared plan's capacity before load testing; this deployment does not resize it.

## TEST identity setup

Run the TEST bootstrap using Node 22+, Azure CLI with Bicep, and the
GitHub CLI. Sign in with `az login` and `gh auth login`. Your Azure account needs
permission to create the resource group, managed identity, federated credential
and role assignments in the target subscription, including a role assignment on
DefaultPlan2. Contributor plus Role Based Access Control Administrator at the
necessary scopes, or Owner, can perform this setup. Your GitHub account needs
access to set environment variables in `ucdavis/caes-ai`.

Create the `test` GitHub environment and restrict it to `main` before applying.
From the repository root, preview the changes and then apply them:

```bash
npm run azure:bootstrap -- test --what-if
npm run azure:bootstrap -- test --apply
```

The [bootstrap script](../../scripts/azure/bootstrap.mjs) selects an explicit
subscription and checks its tenant without changing your default Azure account.
Preview runs Azure what-if without modifying Azure or GitHub. Apply runs
[bootstrap.bicep](bootstrap.bicep), validates its outputs and saves `AZURE_CLIENT_ID`
in the `test` GitHub environment. It creates `rg-caes-ai-test`, the permanent
managed identity, GitHub OIDC trust and scoped permissions. It does not create the
web app or database, generate secrets, or start the deployment workflow.

Rerunning apply uses the same resource and role assignment identities. If Azure
succeeds but saving the GitHub variable fails, the script reports the client ID;
fix GitHub access and rerun, or save that ID in the environment manually. Do not
run bootstrap concurrently with another bootstrap or deployment to that environment.
Azure what-if may mark the plan role assignment as unsupported because its
principal ID depends on the identity module. Preview is not a permission check.

The permanent deployment identity is a user-assigned managed identity. Bootstrap
uses Azure Resource Manager Bicep and needs no Microsoft Graph app registration
permissions. Its federation is bound to
`repo:ucdavis@573450/caes-ai@1357492545:environment:test`, matching the owner and
repository IDs in GitHub's actual token. Check `sub_claim_prefix` from
`gh api repos/ucdavis/caes-ai/actions/oidc/customization/sub` and the Azure login
step's subject claim when diagnosing a trust mismatch. The API's
`use_immutable_subject: false` does not imply the older name-only format for new
repositories. See [GitHub's OIDC reference](https://docs.github.com/en/actions/reference/security/oidc#immutable-subject-claims).
If GitHub's OIDC subject customization or deployment permissions change, update
the bootstrap Bicep and rerun the script. Ordinary infrastructure and server
changes use **Deploy Azure test**. No separate bootstrap workflow or
`azure-bootstrap` GitHub environment is needed.

## GitHub environment settings

Create the `test` environment and restrict it to `main`. Generate the two
CAES AI-owned secrets without printing them:

```bash
node scripts/azure/initialize-secrets.mjs
```

The helper requires `gh` access to `ucdavis/caes-ai`, writes directly to GitHub
Secrets and preserves existing values. It does not deploy Azure resources.

| Name | Kind | Purpose |
| --- | --- | --- |
| `AZURE_CLIENT_ID` | Variable | Environment-specific deployment identity from bootstrap |
| `POSTGRES_ADMIN_PASSWORD` | Secret | Generated database credential. Keep stable across configuration runs. |
| `CALLBACK_SIGNING_KEYS_JSON` | Secret | Generated version 1 key ring. Keep stable across deployments. |
| `OPENAI_API_KEY` | Secret | Required provider credential, supplied by the service owner |
| `OPENAI_DEFAULT_MODEL` | Optional variable | Defaults to the server's `gpt-5.6-luna` model |
| `OPENAI_ALLOWED_MODELS` | Optional variable | Comma-separated allowlist, defaults to the default model |
| `OPENAI_BASE_URL` | Optional variable | OpenAI API base URL. Leave empty for `https://api.openai.com/v1`. Set `https://us.api.openai.com/v1` when the key belongs to a US data residency project, or every chat fails with a provider error. |
| `CAES_AI_TOOL_TIMEOUT_MS` | Optional variable | Milliseconds to wait for an application tool callback. Leave empty for the server default of 5000. |
| `CAES_AI_MAX_CACHED_TOOLS` | Optional variable | Overrides the [server's validator cache budget](../../README.md#configuration) when the workflow configures App Service. |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | Variable | Trusted OTLP HTTP/protobuf collector. Required in production, optional in TEST. |
| `OTEL_EXPORTER_OTLP_HEADERS` | Optional secret | Collector authorization headers |
| `CAES_AI_GITHUB_MCP_TOKEN` | Optional secret | Fine-grained personal access token with public repository read access only. Leaving it empty keeps GitHub MCP off. |

Providing an OTLP endpoint enables `CAES_AI_OTEL_ENABLED`; leaving it empty keeps
telemetry export disabled. With export enabled, select service `caes-ai.test` in the
collector's backend to inspect [chat concurrency, pool checkout time and provider throttling](../../README.md#provider-reliability-and-telemetry).

A configuration run replaces every app setting with the template's list, so a
setting added by hand in the portal is removed on the next run. Add new settings
to the template and this table instead.

The templates check the selected subscription, tenant and resource group.
The bootstrap also checks the GitHub federation subject. Secure Bicep parameters protect
secret values in deployment history. Parameter files are created with mode 0600
in the runner temporary directory, removed after use and never uploaded.

App Service stores the provider key, database URL and callback key ring as protected
app settings. The startup wrapper loads signing material through a mode-0600
temporary file, removes the environment value before loading telemetry, and deletes
the file once the existing signer has loaded it into memory. Every deployment
receives the same configured key ring, so JWKS and callback verification survive
process and container replacement. This is protected deployment secret storage,
not managed Key Vault signing. Do not regenerate the key ring on each deploy.
Automatic signing-key rotation remains deferred. For a planned rotation, preserve
old keys for verification overlap and update the configured ring through Bicep.

## Deploy

Every push to `main` starts **Deploy Azure test**. Its build job runs the full CI
suite and retains the server ZIP it smoke-tested. The deploy job downloads that
artifact by ID. TEST runs queue so deployments and configuration updates run one
at a time. If the run's commit is the current tip of `main`, the release-order
check passes without querying TEST. For an older application-only run, the
workflow reads the deployed commit from the TEST app's `/health` endpoint.
The queued commit must still be on `main` and must match or descend from the
deployed commit.

For the initial deployment or an intentional infrastructure or app settings change,
dispatch the workflow on `main` with Bicep enabled. This applies the templates
after CI passes and before the ZIP upload. The deploy job checks that the run's
commit is still the tip of `main` before either step. A cancelled deployment can
leave new settings in TEST while `/health` still reports the previous ZIP.

```bash
gh workflow run deploy-azure-test.yml --repo ucdavis/caes-ai --ref main \
  -f configure_infrastructure=true
```

For an application-only redeployment of the current `main`, use the default input.

```bash
gh workflow run deploy-azure-test.yml --repo ucdavis/caes-ai --ref main \
  -f configure_infrastructure=false
```

The deploy job verifies that the target app uses DefaultPlan2, waits for
SCM, uploads the ZIP using Azure OIDC, restarts the app after package activation
and then verifies:

- `/health` reports the exact deployed commit.
- `/ready` can query PostgreSQL after startup migrations.
- Unauthenticated session creation returns 401.
- JWKS is available and contains only public ES256 key material.

The explicit restart handles a first upload racing the empty site's cold start.
App Service can fail to remount the new package into that starting container even
when OneDeploy reports success. Restart runs after package activation, through
Actions, so the new process starts with the complete package already present.

These checks do not call OpenAI or prove an application callback. Register a real
application and perform a complete chat/tool request separately. The Todo example
is not included in this deployment. There is no browser UI in the central service.
An OTLP destination is optional for the test deployment but required before the
first application beta acceptance described in `docs/beta-milestone.md`.

## Local verification and recovery

`npm run pack:server` requires `RELEASE_SHA` and prebuilt server/protocol packages.
Its ZIP contains compiled code, migrations, runtime dependencies and release
metadata. CI unpacks it into an isolated directory and verifies real PostgreSQL
startup, authentication, a stable JWKS after restart and a secret-safe failure
for malformed signing configuration. It also compiles both Bicep templates.

The database tests and package smoke test require the isolated local database
from the root README. They do not read the development `.env` or use a provider key.

Use **Re-run failed jobs** to retry a failed deployment with the successful build
job's artifact. If `main` has advanced since a configuration request, dispatch a
new run on `main` with Bicep enabled. For an application-only retry, dispatch a
fresh run if TEST has advanced past the run or the workflow cannot establish
release order. An expired artifact also requires a fresh run.

An older package must support the database schema left by migrations already
applied. PostgreSQL backups do not back up
GitHub secrets. Preserve access to the deployment secrets before deleting an app
or replacing its configuration. No automatic rollback or resource deletion runs.
