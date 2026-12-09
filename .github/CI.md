# GitHub automation

Pull requests and manual CI runs use [ci.yml](workflows/ci.yml) directly. Every
push to `main` runs the same checks as the first job of **Deploy Azure test**. CI installs
Node.js, npm 11.19.1 and .NET, verifies dependencies, then runs application builds,
type, migration, lint and formatting checks, tests and all three local package
commands. These are the same checks available through `npm run check` and
`npm run build`, with separate CI steps so failures are easy to find.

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

**Test Azure bootstrap CLI without cloud access** checks preview, target validation,
deployment failures and GitHub variable updates using fake Azure and GitHub CLIs.

[Deploy Azure test](workflows/deploy-azure-test.yml) deploys the ZIP retained by
the successful build job in the same run. Pushes to `main` deploy automatically.
A manual run on `main` can also apply Bicep and App Service settings before the
upload. See the [Azure guide](../infrastructure/azure/README.md) for first-time
setup, retries and the live service checks.
