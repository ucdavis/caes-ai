import { onTestFinished, vi } from "vitest";

export function stubServerEnvironment() {
  for (const name of Object.keys(process.env)) {
    if (/^(CAES_AI_|OPENAI_|AZURE_OPENAI_|AWS_)/.test(name)) {
      vi.stubEnv(name, undefined);
    }
  }
  vi.stubEnv("OPENAI_API_KEY", "unused-test-key");
  vi.stubEnv("DATABASE_URL", "postgresql://unused.test/caes-ai");
  onTestFinished(() => { vi.unstubAllEnvs(); });
}
