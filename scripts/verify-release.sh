#!/usr/bin/env bash
set -euo pipefail

version=$(node scripts/beta.mjs check)
sources=(--source https://api.nuget.org/v3/index.json)
case "${1:-}" in
  --local)
    packages=("$PWD/artifacts/ucdavis-caes-ai-protocol-$version.tgz" "$PWD/artifacts/ucdavis-caes-ai-assistant-react-$version.tgz")
    sources+=(--source "$PWD/artifacts")
    test -f "artifacts/UCDavis.CaesAi.AppSdk.$version.nupkg"
    ;;
  "")
    node scripts/beta.mjs published
    packages=("@ucdavis/caes-ai-protocol@$version" "@ucdavis/caes-ai-assistant-react@$version")
    ;;
  *) echo "Usage: npm run release:verify [-- --local]" >&2; exit 1 ;;
esac

# Resolve from a clean consumer without the monorepo's workspace links or NuGet packages.
consumer=$(mktemp -d)
trap 'rm -rf "$consumer"' EXIT
cd "$consumer"
echo '{"private":true}' > package.json
npm install --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org "${packages[@]}"
npm ls @ucdavis/caes-ai-protocol @ucdavis/caes-ai-assistant-react
node --input-type=module - "$version" <<'JS'
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAssistantClient } from "@ucdavis/caes-ai-assistant-react";
import { AssistantDrawer } from "@ucdavis/caes-ai-assistant-react/ui";
import { compileToolSchema } from "@ucdavis/caes-ai-protocol";

for (const name of ["protocol", "assistant-react"]) {
  const pkg = JSON.parse(readFileSync(`node_modules/@ucdavis/caes-ai-${name}/package.json`, "utf8"));
  assert.equal(pkg.version, process.argv[2]);
}
assert.equal(typeof createAssistantClient, "function");
assert.ok(AssistantDrawer);
assert.ok(compileToolSchema({ type: "string" })("example"));
JS

cat > Consumer.csproj <<XML
<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <ItemGroup>
    <PackageReference Include="UCDavis.CaesAi.AppSdk" Version="[$version]" />
  </ItemGroup>
</Project>
XML
echo 'public class Consumer { public int Version => UCDavis.CaesAi.AppSdk.CaesAiProtocol.CurrentVersion; }' > Consumer.cs
dotnet restore --no-http-cache --packages "$consumer/packages" "${sources[@]}"
dotnet build --no-restore
