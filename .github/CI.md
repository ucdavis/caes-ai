# GitHub automation

Pull requests and manual CI runs use [ci.yml](workflows/ci.yml) directly. CI
installs Node.js, npm 11.19.1 and .NET. It runs the application builds and the
checks behind `npm run check` in separate steps. It also packs all three
publishable libraries.

The **Test JavaScript packages and PostgreSQL persistence** step runs
`npm run test:js`. The job sets `CAES_AI_TEST_DATABASE_URL` to connect the
[AI server persistence tests](../apps/ai-server/README.md#tests-and-administration) to its temporary PostgreSQL service.
The tests apply the checked-in migrations and write/read real rows. Other suites
use in-memory dependencies, SQLite or local test servers. No live OpenAI credential
or demo bootstrap is needed. See the [test overview](../tests/README.md) for details.

[publish-packages.yml](workflows/publish-packages.yml) is a separate, manually
dispatched workflow restricted to `main`. It calls the same CI workflow before
publishing, checks the requested beta version, retains package artifacts, and uses
registry trusted publishing in the `package-publishing` environment. npm and NuGet
can be selected separately. See [registry setup](../docs/package-releases.md).

CI also compiles the Azure Bicep templates and runs **Verify the App Service package
against PostgreSQL**. That check unpacks the server ZIP, starts its production
entry point, verifies authentication and commit metadata, and restarts it to
confirm that the configured signing key stays stable.

**Test Azure deployment scripts without cloud access** checks bootstrap and
promotion against simulated Azure and GitHub CLI responses.

[Deploy Azure test](workflows/deploy-azure-test.yml) calls CI with
`retain_server_zip` enabled. CI returns the tested ZIP's artifact ID to the
deploy job. See the [Azure guide](../infrastructure/azure/README.md#deploy)
for automatic deployments from `main`, manual configuration and retries.

[Configure Azure production](workflows/configure-azure-production.yml) runs on
manual dispatch from `main`. The default operation previews infrastructure.
CI compiles the shared templates and evaluates both targets offline, including
cross-environment rejection. See [production setup](../infrastructure/azure/README.md#production-setup).

[Promote TEST to production](workflows/promote-azure-production.yml) takes a
successful TEST run ID. The team reviews the commit and artifact in GitHub
before the production job deploys the verified ZIP.
See [production promotion](../infrastructure/azure/README.md#promote-a-test-release-to-production).
