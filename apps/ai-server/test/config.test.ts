import { beforeEach, describe, expect, it, vi } from "vitest";

import { loadConfig } from "../src/config.js";
import { stubServerEnvironment } from "./helpers/server-environment.js";

beforeEach(stubServerEnvironment);

describe("GitHub MCP configuration", () => {
  it.each([
    [undefined, undefined],
    ["   ", undefined],
    ["  synthetic-github-token  ", "synthetic-github-token"],
  ])("reads the token from %j", (value, expected) => {
    vi.stubEnv("CAES_AI_GITHUB_MCP_TOKEN", value);

    expect(loadConfig().githubMcpToken).toBe(expected);
  });
});

describe("validator cache configuration", () => {
  it.each([[undefined, 320], ["", 320], ["1000", 1000], ["0", 0]] as const)(
    "reads a per-process budget of %s", (value, expected) => {
      vi.stubEnv("CAES_AI_MAX_CACHED_TOOLS", value);
      expect(loadConfig().maximumCachedTools).toBe(expected);
    },
  );
});
