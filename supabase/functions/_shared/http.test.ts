import { assertEquals, assertRejects } from "jsr:@std/assert";
import { HttpError, parseJsonBody } from "./http.ts";

Deno.test("parseJsonBody accepts a bounded JSON request", async () => {
  const request = new Request("https://example.test", {
    method: "POST",
    body: JSON.stringify({ value: "ok" }),
  });

  assertEquals(await parseJsonBody(request, 128), { value: "ok" });
});

Deno.test("parseJsonBody rejects a declared oversized request before reading", async () => {
  const request = new Request("https://example.test", {
    method: "POST",
    headers: { "content-length": "1000" },
    body: "{}",
  });

  const error = await assertRejects(
    () => parseJsonBody(request, 128),
    HttpError,
  );
  assertEquals(error.status, 413);
});

Deno.test("parseJsonBody rejects a streamed body that exceeds its byte limit", async () => {
  const encoder = new TextEncoder();
  const request = new Request("https://example.test", {
    method: "POST",
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"value":"'));
        controller.enqueue(encoder.encode("x".repeat(200)));
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    }),
  });

  const error = await assertRejects(
    () => parseJsonBody(request, 128),
    HttpError,
  );
  assertEquals(error.status, 413);
});
