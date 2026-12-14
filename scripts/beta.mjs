/* global fetch, AbortSignal */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { log } from "node:console";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { argv } from "node:process";

const sdk = "packages/UCDavis.CaesAi.AppSdk/UCDavis.CaesAi.AppSdk.csproj";
const packages = ["packages/protocol", "packages/assistant-react"];
const beta = /^(\d+\.\d+\.\d+)-beta\.(\d+)$/;
const read = path => readFileSync(path, "utf8");
const manifests = () => packages.map(path => JSON.parse(read(path + "/package.json")));

function checkedVersion() {
  const [protocol, react] = manifests();
  const project = read(sdk);
  const prefix = project.match(/<VersionPrefix>([^<]+)<\/VersionPrefix>/)?.[1];
  const suffix = project.match(/<VersionSuffix>([^<]+)<\/VersionSuffix>/)?.[1];
  assert.match(protocol.version, beta);
  assert.equal(react.version, protocol.version, "React and protocol versions differ");
  assert.equal(prefix + "-" + suffix, protocol.version, "NuGet and npm versions differ");
  return protocol.version;
}

function plannedVersion() {
  const dir = mkdtempSync(join(tmpdir(), "caes-ai-plan-"));
  try {
    const file = join(dir, "plan.json");
    // Include committed changesets on main as well as new local notes.
    execFileSync("changeset", ["status", "--output", file], { stdio: "inherit" });
    const { releases, preState } = JSON.parse(read(file));
    assert.equal(preState?.mode, "pre", "Changesets must be in prerelease mode");
    assert.equal(preState.tag, "beta");
    const versions = manifests().map(pkg => {
      const release = releases.find(entry => entry.name === pkg.name);
      assert.ok(release, "Missing planned release for " + pkg.name);
      assert.match(release.newVersion, beta);
      return release.newVersion;
    });
    assert.equal(versions[0], versions[1], "Planned npm versions differ");
    return versions[0];
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function registry(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  assert.ok(response.ok, url + " returned HTTP " + response.status);
  return response.json();
}

async function publishedVersions() {
  const entries = await Promise.all(manifests().map(async ({ name }) => {
    const pkg = await registry("https://registry.npmjs.org/" + encodeURIComponent(name) + "/beta");
    return [name + "@beta", pkg.version];
  }));
  const nuget = await registry("https://api.nuget.org/v3-flatcontainer/ucdavis.caesai.appsdk/index.json");
  entries.push(["UCDavis.CaesAi.AppSdk", nuget.versions.filter(v => beta.test(v)).at(-1)]);
  return Object.fromEntries(entries);
}

const [, , command, expected] = argv;
const current = checkedVersion();
const notes = readdirSync(".changeset").filter(file => file.endsWith(".md") && file !== "README.md");

if (command === "check") {
  if (expected !== undefined) assert.equal(current, expected, "Requested beta differs from checkout");
  log(current);
} else if (["status", "prepare", "published"].includes(command)) {
  log("Checked-in version", current);
  log("Pending changesets", notes.length);
  const published = await publishedVersions();
  for (const [name, version] of Object.entries(published)) log(name, version);
  const aligned = Object.values(published).every(version => version === current);
  if (command === "status") {
    if (!aligned) log("Check the pending release or partial publication before preparing another beta.");
    else if (notes.length) log("Next coordinated beta", plannedVersion());
    else log("No pending package changes.");
  } else {
    assert.ok(aligned, "Registry versions must match the checked-in beta");
  }

  if (command === "prepare") {
    assert.ok(notes.length, "Add a changeset before preparing a beta");
    const next = plannedVersion();
    assert.equal(expected, next, "Run npm run release:version -- " + next);
    execFileSync("changeset", ["version"], { stdio: "inherit" });
    for (const pkg of manifests()) assert.equal(pkg.version, next, pkg.name + " version");
    const [version, suffix] = next.split("-");
    writeFileSync(sdk, read(sdk)
      .replace(/<VersionPrefix>[^<]+/, "<VersionPrefix>" + version)
      .replace(/<VersionSuffix>[^<]+/, "<VersionSuffix>" + suffix));
    const refresh = ["install", "--package-lock-only", "--ignore-scripts", "--no-audit"];
    try {
      execFileSync("npm", refresh, { stdio: "inherit" });
    } catch (cause) {
      throw new Error("Versions already advanced. Retry only: npm " + refresh.join(" "), { cause });
    }
    log("Prepared", checkedVersion());
  }
} else {
  throw new Error("Expected status, check, prepare or published");
}
