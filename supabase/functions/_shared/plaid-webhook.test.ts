import { assert, assertEquals, assertRejects } from "jsr:@std/assert";
import {
  clearPlaidWebhookVerificationKeyCacheForTests,
  PlaidWebhookVerificationError,
  verifyPlaidWebhook,
} from "./plaid-webhook.ts";

const NOW_MS = Date.UTC(2026, 6, 25, 18, 0, 0);
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

type SigningFixture = {
  keyId: string;
  privateKey: CryptoKey;
  publicJwk: JsonWebKey & Record<string, unknown>;
};

async function signingFixture(keyId: string): Promise<SigningFixture> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const publicJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  return {
    keyId,
    privateKey: keyPair.privateKey,
    publicJwk: {
      ...publicJwk,
      alg: "ES256",
      kid: keyId,
      use: "sig",
      created_at: NOW_SECONDS - 3600,
      expired_at: null,
    },
  };
}

async function signedWebhookJwt(
  fixture: SigningFixture,
  rawBody: string,
  options: {
    issuedAt?: number;
    algorithm?: string;
    requestBodyHash?: string;
  } = {},
): Promise<string> {
  const header = encodeJson({
    alg: options.algorithm || "ES256",
    kid: fixture.keyId,
    typ: "JWT",
  });
  const payload = encodeJson({
    iat: options.issuedAt ?? NOW_SECONDS,
    request_body_sha256: options.requestBodyHash ||
      await sha256Hex(rawBody),
  });
  const signingInput = new TextEncoder().encode(`${header}.${payload}`);
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      fixture.privateKey,
      signingInput,
    ),
  );
  assertEquals(signature.length, 64);
  return `${header}.${payload}.${encodeBase64Url(signature)}`;
}

function keyFetcher(
  fixture: SigningFixture,
  onRequest?: (url: string | URL, init?: RequestInit) => void,
) {
  return async (url: string | URL, init?: RequestInit) => {
    onRequest?.(url, init);
    return new Response(
      JSON.stringify({ key: fixture.publicJwk }),
      {
        status: 200,
        headers: { "Content-Type": "application/json" },
      },
    );
  };
}

function verificationParams(
  fixture: SigningFixture,
  signedJwt: string,
  rawBody: string,
  fetcher = keyFetcher(fixture),
) {
  return {
    signedJwt,
    rawBody,
    plaidBase: "https://sandbox.plaid.test",
    plaidClientId: "client-id",
    plaidSecret: "secret",
    fetcher,
    nowMs: NOW_MS,
  };
}

Deno.test("verifyPlaidWebhook validates ES256 signature, age, and exact raw-body hash", async () => {
  clearPlaidWebhookVerificationKeyCacheForTests();
  const fixture = await signingFixture("valid-key");
  const rawBody = JSON.stringify(
    {
      webhook_type: "TRANSACTIONS",
      webhook_code: "SYNC_UPDATES_AVAILABLE",
      item_id: "item-1",
    },
    null,
    2,
  );
  const signedJwt = await signedWebhookJwt(fixture, rawBody);
  let keyRequests = 0;
  const fetcher = keyFetcher(fixture, (url, init) => {
    keyRequests += 1;
    assertEquals(
      String(url),
      "https://sandbox.plaid.test/webhook_verification_key/get",
    );
    assertEquals(
      JSON.parse(String(init?.body)).key_id,
      "valid-key",
    );
  });

  const first = await verifyPlaidWebhook(
    verificationParams(fixture, signedJwt, rawBody, fetcher),
  );
  const second = await verifyPlaidWebhook(
    verificationParams(fixture, signedJwt, rawBody, fetcher),
  );

  assertEquals(first.keyId, "valid-key");
  assertEquals(first.issuedAt, NOW_SECONDS);
  assertEquals(second.requestBodySha256, first.requestBodySha256);
  assertEquals(keyRequests, 1);
});

Deno.test("verifyPlaidWebhook rejects a body changed after signing", async () => {
  clearPlaidWebhookVerificationKeyCacheForTests();
  const fixture = await signingFixture("body-key");
  const rawBody = '{"item_id":"item-1"}';
  const signedJwt = await signedWebhookJwt(fixture, rawBody);

  await assertRejects(
    () =>
      verifyPlaidWebhook(
        verificationParams(
          fixture,
          signedJwt,
          '{"item_id":"different"}',
        ),
      ),
    PlaidWebhookVerificationError,
    "request-body hash does not match",
  );
});

Deno.test("verifyPlaidWebhook rejects stale and future-issued deliveries", async () => {
  for (
    const [keyId, issuedAt, message] of [
      ["stale-key", NOW_SECONDS - 301, "older than five minutes"],
      ["future-key", NOW_SECONDS + 31, "too far in the future"],
    ] as const
  ) {
    clearPlaidWebhookVerificationKeyCacheForTests();
    const fixture = await signingFixture(keyId);
    const rawBody = '{"item_id":"item-1"}';
    const signedJwt = await signedWebhookJwt(fixture, rawBody, { issuedAt });

    await assertRejects(
      () =>
        verifyPlaidWebhook(
          verificationParams(fixture, signedJwt, rawBody),
        ),
      PlaidWebhookVerificationError,
      message,
    );
  }
});

Deno.test("verifyPlaidWebhook rejects non-ES256 JWTs before key lookup", async () => {
  clearPlaidWebhookVerificationKeyCacheForTests();
  const fixture = await signingFixture("algorithm-key");
  const rawBody = '{"item_id":"item-1"}';
  const signedJwt = await signedWebhookJwt(fixture, rawBody, {
    algorithm: "none",
  });
  let keyRequested = false;

  await assertRejects(
    () =>
      verifyPlaidWebhook(
        verificationParams(
          fixture,
          signedJwt,
          rawBody,
          keyFetcher(fixture, () => {
            keyRequested = true;
          }),
        ),
      ),
    PlaidWebhookVerificationError,
    "must use ES256",
  );
  assertEquals(keyRequested, false);
});

Deno.test("verifyPlaidWebhook rejects signatures from a different key", async () => {
  clearPlaidWebhookVerificationKeyCacheForTests();
  const signingKey = await signingFixture("shared-key-id");
  const servedKey = await signingFixture("shared-key-id");
  const rawBody = '{"item_id":"item-1"}';
  const signedJwt = await signedWebhookJwt(signingKey, rawBody);

  await assertRejects(
    () =>
      verifyPlaidWebhook(
        verificationParams(
          servedKey,
          signedJwt,
          rawBody,
          keyFetcher(servedKey),
        ),
      ),
    PlaidWebhookVerificationError,
    "signature is invalid",
  );
});

Deno.test("verifyPlaidWebhook marks verification-key outages retryable", async () => {
  clearPlaidWebhookVerificationKeyCacheForTests();
  const fixture = await signingFixture("outage-key");
  const rawBody = '{"item_id":"item-1"}';
  const signedJwt = await signedWebhookJwt(fixture, rawBody);

  let caught: unknown;
  try {
    await verifyPlaidWebhook(
      verificationParams(
        fixture,
        signedJwt,
        rawBody,
        async () =>
          new Response(
            JSON.stringify({ error_code: "INTERNAL_SERVER_ERROR" }),
            { status: 503 },
          ),
      ),
    );
  } catch (error) {
    caught = error;
  }

  assert(caught instanceof PlaidWebhookVerificationError);
  assertEquals(caught.retryable, true);
});

function encodeJson(value: unknown): string {
  return encodeBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

function encodeBase64Url(value: Uint8Array): string {
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/g, "");
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
