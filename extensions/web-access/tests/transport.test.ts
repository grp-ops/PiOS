import { describe, expect, test } from "bun:test";
import { createServer } from "node:http";

import {
  boundedHttpRequest,
  defaultRequestBackend,
  isPublicIpAddress,
  TransportError,
  type HostResolver,
  type OpenRequestInput,
  type OpenResponse,
  type RequestBackend,
} from "../transport.ts";

const PUBLIC_V4 = { address: "93.184.216.34", family: 4 as const };
const PUBLIC_V6 = { address: "2606:4700:4700::1111", family: 6 as const };

function resolverFor(
  values: Readonly<Record<string, readonly { address: string; family: 4 | 6 }[]>>,
): HostResolver {
  return async (hostname) => values[hostname] ?? [PUBLIC_V4];
}

function response(
  status: number,
  options: {
    headers?: Readonly<Record<string, string>>;
    chunks?: readonly (string | Uint8Array)[];
  } = {},
): OpenResponse & { cancelled: boolean } {
  const state: OpenResponse & { cancelled: boolean } = {
    status,
    headers: options.headers ?? {},
    cancelled: false,
    body: (async function* () {
      for (const chunk of options.chunks ?? []) {
        yield typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
      }
    })(),
    cancel() {
      state.cancelled = true;
    },
  };
  return state;
}

const baseInput = {
  url: "https://example.com/page",
  maxBytes: 1024,
  timeoutMs: 1_000,
} as const;

describe("public destination policy", () => {
  test.each([
    ["8.8.8.8", true],
    ["93.184.216.34", true],
    ["127.0.0.1", false],
    ["10.0.0.1", false],
    ["100.64.0.1", false],
    ["169.254.1.1", false],
    ["172.16.0.1", false],
    ["192.168.1.1", false],
    ["192.0.2.1", false],
    ["224.0.0.1", false],
    ["2606:4700:4700::1111", true],
    ["::1", false],
    ["::127.0.0.1", false],
    ["::ffff:127.0.0.1", false],
    ["::ffff:8.8.8.8", false],
    ["2001:2::1", false],
    ["2001:20::1", false],
    ["2002:7f00:1::", false],
    ["3fff::1", false],
    ["fc00::1", false],
    ["fe80::1", false],
    ["fe80::1%eth0", false],
    ["fec0::1", false],
    ["2001:db8::1", false],
  ] as const)("classifies %s", (address, expected) => {
    expect(isPublicIpAddress(address)).toBe(expected);
  });

  test("blocks a direct private literal before opening a request", async () => {
    let opened = 0;
    await expect(
      boundedHttpRequest(
        { ...baseInput, url: "http://127.0.0.1/private" },
        {
          openRequest: async () => {
            opened += 1;
            return response(200);
          },
        },
      ),
    ).rejects.toMatchObject({ code: "blocked-address" });
    expect(opened).toBe(0);
  });

  test("rejects a DNS answer set containing any non-public address", async () => {
    let opened = 0;
    await expect(
      boundedHttpRequest(baseInput, {
        resolveHost: async () => [PUBLIC_V4, { address: "10.0.0.8", family: 4 }],
        openRequest: async () => {
          opened += 1;
          return response(200);
        },
      }),
    ).rejects.toMatchObject({ code: "blocked-address" });
    expect(opened).toBe(0);
  });

  test("pins the backend connection to an approved resolved address", async () => {
    const opened: OpenRequestInput[] = [];
    const result = await boundedHttpRequest(baseInput, {
      resolveHost: async () => [PUBLIC_V6],
      openRequest: async (input) => {
        opened.push(input);
        return response(200, { chunks: ["ok"] });
      },
    });
    expect(new TextDecoder().decode(result.body)).toBe("ok");
    expect(opened).toHaveLength(1);
    expect(opened[0]?.address).toEqual(PUBLIC_V6);
  });

  test("the Node backend connects to the pinned address while preserving the URL host", async () => {
    let receivedHost = "";
    const server = createServer((request, response) => {
      receivedHost = request.headers.host ?? "";
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("backend ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("missing test port");
      const opened = await defaultRequestBackend({
        url: new URL(`http://public.example:${address.port}/page`),
        method: "GET",
        headers: {},
        signal: new AbortController().signal,
        address: { address: "127.0.0.1", family: 4 },
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of opened.body) chunks.push(chunk);
      expect(new TextDecoder().decode(Buffer.concat(chunks))).toBe("backend ok");
      expect(receivedHost).toBe(`public.example:${address.port}`);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });

  test("does not reuse a socket approved for a different pinned address", async () => {
    const first = createServer((_request, response) => response.end("first"));
    const second = createServer((_request, response) => response.end("second"));
    await new Promise<void>((resolve) => first.listen(0, "127.0.0.1", resolve));
    const firstAddress = first.address();
    if (!firstAddress || typeof firstAddress === "string") throw new Error("missing test port");
    await new Promise<void>((resolve) =>
      second.listen(firstAddress.port, "127.0.0.2", resolve),
    );
    const read = async (address: string) => {
      const opened = await defaultRequestBackend({
        url: new URL(`http://pool.example:${firstAddress.port}/`),
        method: "GET",
        headers: {},
        signal: new AbortController().signal,
        address: { address, family: 4 },
      });
      const chunks: Uint8Array[] = [];
      for await (const chunk of opened.body) chunks.push(chunk);
      return new TextDecoder().decode(Buffer.concat(chunks));
    };
    try {
      expect(await read("127.0.0.1")).toBe("first");
      expect(await read("127.0.0.2")).toBe("second");
    } finally {
      await Promise.all(
        [first, second].map(
          (server) =>
            new Promise<void>((resolve, reject) =>
              server.close((error) => (error ? reject(error) : resolve())),
            ),
        ),
      );
    }
  });

  test("validates every redirect target before the next connection", async () => {
    let opened = 0;
    const first = response(302, { headers: { location: "https://private.test/secret" } });
    await expect(
      boundedHttpRequest(baseInput, {
        resolveHost: resolverFor({
          "example.com": [PUBLIC_V4],
          "private.test": [{ address: "192.168.1.9", family: 4 }],
        }),
        openRequest: async () => {
          opened += 1;
          return first;
        },
      }),
    ).rejects.toMatchObject({ code: "blocked-address" });
    expect(opened).toBe(1);
    expect(first.cancelled).toBe(true);
  });

  test("rejects HTTPS downgrade and credential-bearing URLs", async () => {
    let opened = 0;
    const downgrade = response(302, {
      headers: { location: "http://example.com/next" },
    });
    await expect(
      boundedHttpRequest(baseInput, {
        resolveHost: async () => [PUBLIC_V4],
        openRequest: async () => {
          opened += 1;
          return downgrade;
        },
      }),
    ).rejects.toMatchObject({ code: "redirect" });
    expect(opened).toBe(1);
    expect(downgrade.cancelled).toBe(true);

    await expect(
      boundedHttpRequest(
        { ...baseInput, url: "https://user:secret@example.com/" },
        { resolveHost: async () => [PUBLIC_V4] },
      ),
    ).rejects.toMatchObject({ code: "invalid-url" });
  });

  test("strips authorization across origins and applies POST redirect semantics", async () => {
    const opened: OpenRequestInput[] = [];
    const backend: RequestBackend = async (input) => {
      opened.push(input);
      return opened.length === 1
        ? response(302, { headers: { location: "https://other.example/result" } })
        : response(200, { chunks: ["done"] });
    };
    await boundedHttpRequest(
      {
        ...baseInput,
        method: "POST",
        headers: {
          authorization: "Bearer sentinel-secret",
          "content-type": "application/json",
        },
        body: "{}",
      },
      { resolveHost: async () => [PUBLIC_V4], openRequest: backend },
    );
    expect(opened).toHaveLength(2);
    expect(opened[1]?.method).toBe("GET");
    expect(opened[1]?.body).toBeUndefined();
    expect(opened[1]?.headers.authorization).toBeUndefined();
    expect(opened[1]?.headers["content-type"]).toBeUndefined();
  });
});

describe("bounded transport", () => {
  test("rejects declared overflow and cancels before reading", async () => {
    const oversized = response(200, {
      headers: { "content-length": "1025" },
      chunks: ["must not be needed"],
    });
    await expect(
      boundedHttpRequest(baseInput, {
        resolveHost: async () => [PUBLIC_V4],
        openRequest: async () => oversized,
      }),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(oversized.cancelled).toBe(true);
  });

  test("stops and cancels as soon as streamed bytes cross the cap", async () => {
    const oversized = response(200, {
      chunks: [new Uint8Array(800), new Uint8Array(225), new Uint8Array(20)],
    });
    await expect(
      boundedHttpRequest(baseInput, {
        resolveHost: async () => [PUBLIC_V4],
        openRequest: async () => oversized,
      }),
    ).rejects.toMatchObject({ code: "response-too-large" });
    expect(oversized.cancelled).toBe(true);
  });

  test("maps deadline and caller cancellation distinctly before headers", async () => {
    const waitingBackend: RequestBackend = ({ signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      });

    await expect(
      boundedHttpRequest(
        { ...baseInput, timeoutMs: 10 },
        { resolveHost: async () => [PUBLIC_V4], openRequest: waitingBackend },
      ),
    ).rejects.toMatchObject({ code: "timeout" });

    const controller = new AbortController();
    const pending = boundedHttpRequest(
      { ...baseInput, signal: controller.signal },
      { resolveHost: async () => [PUBLIC_V4], openRequest: waitingBackend },
    );
    controller.abort(new Error("test abort"));
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
  });

  test("enforces timeout and cancellation while the body iterator is stalled", async () => {
    const makeStalled = () => {
      const stalled = response(200);
      Object.assign(stalled, {
        body: (async function* () {
          yield new TextEncoder().encode("partial");
          await new Promise(() => undefined);
        })(),
      });
      return stalled;
    };

    const timed = makeStalled();
    await expect(
      boundedHttpRequest(
        { ...baseInput, timeoutMs: 10 },
        { resolveHost: async () => [PUBLIC_V4], openRequest: async () => timed },
      ),
    ).rejects.toMatchObject({ code: "timeout" });
    expect(timed.cancelled).toBe(true);

    const cancelled = makeStalled();
    const controller = new AbortController();
    const pending = boundedHttpRequest(
      { ...baseInput, signal: controller.signal },
      { resolveHost: async () => [PUBLIC_V4], openRequest: async () => cancelled },
    );
    setTimeout(() => controller.abort(new Error("test abort")), 5);
    await expect(pending).rejects.toMatchObject({ code: "cancelled" });
    expect(cancelled.cancelled).toBe(true);
  });

  test("can discard a non-success body before declared or streamed overflow", async () => {
    const rejected = response(403, {
      headers: { "content-length": "999999", "cf-mitigated": "challenge" },
      chunks: [new Uint8Array(999999)],
    });
    const result = await boundedHttpRequest(
      { ...baseInput, discardNonSuccessfulBody: true },
      { resolveHost: async () => [PUBLIC_V4], openRequest: async () => rejected },
    );
    expect(result.status).toBe(403);
    expect(result.body).toHaveLength(0);
    expect(rejected.cancelled).toBe(true);
  });

  test("enforces the redirect limit", async () => {
    let opened = 0;
    await expect(
      boundedHttpRequest(
        { ...baseInput, maxRedirects: 1 },
        {
          resolveHost: async () => [PUBLIC_V4],
          openRequest: async () => {
            opened += 1;
            return response(302, { headers: { location: `/hop-${opened}` } });
          },
        },
      ),
    ).rejects.toEqual(expect.any(TransportError));
    expect(opened).toBe(2);
  });
});
