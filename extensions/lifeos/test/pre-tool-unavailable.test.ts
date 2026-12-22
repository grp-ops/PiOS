import { afterAll, expect, test } from "bun:test";
import { requestPreToolGuard } from "../src/tool-guards.ts";

const prevPulse = process.env.LIFEOS_PULSE_URL;
const prevPulseUrl = process.env.PULSE_URL;
let server: ReturnType<typeof Bun.serve> | undefined;

afterAll(() => {
  server?.stop(true);
  if (prevPulse === undefined) delete process.env.LIFEOS_PULSE_URL;
  else process.env.LIFEOS_PULSE_URL = prevPulse;
  if (prevPulseUrl === undefined) delete process.env.PULSE_URL;
  else process.env.PULSE_URL = prevPulseUrl;
});

test("an errored or malformed guard verdict never authorizes the call", async () => {
  const answer = (body: unknown) => {
    server?.stop(true);
    server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(body) });
    delete process.env.PULSE_URL;
    process.env.LIFEOS_PULSE_URL = `http://127.0.0.1:${server.port}`;
  };
  for (const body of [
    { ok: true, errors: ["ShellGuards failed"] },
    { ok: true, errors: "ShellGuards failed" },
    { ok: true, errors: null },
    { ok: true, errors: { name: "ShellGuards" } },
    { ok: true, block: { reason: "" } },
    { ok: false },
  ]) {
    answer(body);
    expect((await requestPreToolGuard({ sessionId: "test", toolName: "Bash" })).block?.reason)
      .toContain("unavailable");
  }
});
