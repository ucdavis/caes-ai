/* global fetch, AbortSignal */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { log } from "node:console";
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
const [, prefix, number] = current.match(beta);
const next = prefix + "-beta." + (Number(number) + 1);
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
    log(aligned ? "Next coordinated beta " + next : "Check the pending release or partial publication before preparing another beta.");
  } else {
    assert.ok(aligned, "Registry versions must match the checked-in beta");
  }

  if (command === "prepare") {
    assert.equal(expected, next, "Run npm run release:version -- " + next);
    assert.ok(notes.length, "Add a changeset before preparing a beta");
    assert.equal(JSON.parse(read(".changeset/pre.json")).tag, "beta");
    execFileSync("changeset", ["version"], { stdio: "inherit" });
    for (const pkg of manifests()) assert.equal(pkg.version, next, pkg.name + " version");
    const [version, suffix] = next.split("-");
    writeFileSync(sdk, read(sdk)
      .replace(/<VersionPrefix>[^<]+/, "<VersionPrefix>" + version)
      .replace(/<VersionSuffix>[^<]+/, "<VersionSuffix>" + suffix));
    execFileSync("npm", ["install", "--package-lock-only", "--ignore-scripts", "--no-audit"], { stdio: "inherit" });
    log("Prepared", checkedVersion());
  }
} else {
  throw new Error("Expected status, check, prepare or published");
}
