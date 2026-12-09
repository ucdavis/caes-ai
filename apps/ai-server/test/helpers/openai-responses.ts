import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { onTestFinished, vi } from "vitest";

import { stubServerEnvironment } from "./server-environment.js";

export async function serveOpenAIResponses(handler: RequestListener) {
  stubServerEnvironment();
  const server = createServer(handler);
  await once(server.listen(0, "127.0.0.1"), "listening");
  onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener.");
  vi.stubEnv("OPENAI_BASE_URL", `http://127.0.0.1:${address.port}/v1`);
}

export function sse(events: Record<string, unknown>[]): string {
  return events.map((event, index) => {
    const data = JSON.stringify({ ...event, sequence_number: index });
    return `event: ${String(event.type)}\ndata: ${data}\n\n`;
  }).join("");
}

export function response(output: unknown[], status = "completed") {
  return {
    id: "resp_test", object: "response", model: "test-model", status, output,
    usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
  };
}

export const answerTurn = sse([
  { type: "response.created", response: response([], "in_progress") },
  { type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: "msg_test", delta: "Done." },
  { type: "response.completed", response: response([{
    type: "message", id: "msg_test", role: "assistant", status: "completed",
    content: [{ type: "output_text", text: "Done.", annotations: [] }],
  }]) },
]);
