import { fetchWithTimeout } from "./fetch.ts";

const PLAID_WEBHOOK_MAX_AGE_SECONDS = 5 * 60;
const PLAID_WEBHOOK_FUTURE_SKEW_SECONDS = 30;

type PlaidWebhookJwtHeader = {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
};

type PlaidWebhookJwtPayload = {
  iat?: unknown;
  exp?: unknown;
  nbf?: unknown;
  request_body_sha256?: unknown;
};

type PlaidWebhookJwk = JsonWebKey & {
  alg?: string;
  crv?: string;
  expired_at?: number | null;
  kid?: string;
  kty?: string;
  use?: string;
};

type PlaidWebhookVerificationParams = {
  signedJwt: string;
  rawBody: string;
  plaidBase: string;
  plaidClientId: string;
  plaidSecret: string;
  fetcher?: typeof fetchWithTimeout;
  nowMs?: number;
};

type PlaidWebhookVerificationResult = {
  keyId: string;
  issuedAt: number;
  requestBodySha256: string;
};

type CachedPlaidVerificationKey = {
  cryptoKey: CryptoKey;
  expiredAt: number | null;
};

const plaidVerificationKeyCache = new Map<
  string,
  CachedPlaidVerificationKey
>();

export class PlaidWebhookVerificationError extends Error {
  constructor(
    message: string,
    public readonly retryable = false,
  ) {
    super(message);
    this.name = "PlaidWebhookVerificationError";
  }
}

export async function verifyPlaidWebhook(
  params: PlaidWebhookVerificationParams,
): Promise<PlaidWebhookVerificationResult> {
  const signedJwt = String(params.signedJwt || "").trim();
  if (!signedJwt) {
    throw new PlaidWebhookVerificationError(
      "Missing Plaid-Verification header",
    );
  }

  const jwtParts = signedJwt.split(".");
  if (
    jwtParts.length !== 3 ||
    jwtParts.some((part) => !part || !/^[A-Za-z0-9_-]+$/.test(part))
  ) {
    throw new PlaidWebhookVerificationError(
      "Malformed Plaid-Verification JWT",
    );
  }

  const header = decodeJwtJson<PlaidWebhookJwtHeader>(
    jwtParts[0],
    "header",
  );
  if (header.alg !== "ES256") {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT must use ES256",
    );
  }
  const keyId = typeof header.kid === "string" ? header.kid.trim() : "";
  if (!keyId) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT is missing its key id",
    );
  }

  const nowSeconds = Math.floor((params.nowMs ?? Date.now()) / 1000);
  const verificationKey = await getPlaidWebhookVerificationKey({
    plaidBase: params.plaidBase,
    plaidClientId: params.plaidClientId,
    plaidSecret: params.plaidSecret,
    keyId,
    nowSeconds,
    fetcher: params.fetcher ?? fetchWithTimeout,
  });

  const signature = decodeBase64Url(jwtParts[2]);
  if (signature.length !== 64) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT has an invalid ES256 signature",
    );
  }
  const signingInput = new TextEncoder().encode(
    `${jwtParts[0]}.${jwtParts[1]}`,
  );
  let signatureValid = false;
  try {
    signatureValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      verificationKey,
      signature,
      signingInput,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT signature is invalid",
    );
  }

  const payload = decodeJwtJson<PlaidWebhookJwtPayload>(
    jwtParts[1],
    "payload",
  );
  const issuedAt = Number(payload.iat);
  if (!Number.isSafeInteger(issuedAt)) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT is missing a valid issued-at time",
    );
  }
  if (issuedAt < nowSeconds - PLAID_WEBHOOK_MAX_AGE_SECONDS) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT is older than five minutes",
    );
  }
  if (issuedAt > nowSeconds + PLAID_WEBHOOK_FUTURE_SKEW_SECONDS) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT was issued too far in the future",
    );
  }

  if (
    payload.exp !== undefined &&
    (!Number.isSafeInteger(Number(payload.exp)) ||
      Number(payload.exp) <= nowSeconds)
  ) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT has expired",
    );
  }
  if (
    payload.nbf !== undefined &&
    (!Number.isSafeInteger(Number(payload.nbf)) ||
      Number(payload.nbf) > nowSeconds + PLAID_WEBHOOK_FUTURE_SKEW_SECONDS)
  ) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT is not active yet",
    );
  }

  const claimedBodyHash = typeof payload.request_body_sha256 === "string"
    ? payload.request_body_sha256.toLowerCase()
    : "";
  if (!/^[a-f0-9]{64}$/.test(claimedBodyHash)) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT is missing a valid request-body hash",
    );
  }

  const bodyHash = await sha256Hex(params.rawBody);
  if (!constantTimeEqualAscii(bodyHash, claimedBodyHash)) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook request-body hash does not match",
    );
  }

  return {
    keyId,
    issuedAt,
    requestBodySha256: bodyHash,
  };
}

export function clearPlaidWebhookVerificationKeyCacheForTests(): void {
  plaidVerificationKeyCache.clear();
}

async function getPlaidWebhookVerificationKey(params: {
  plaidBase: string;
  plaidClientId: string;
  plaidSecret: string;
  keyId: string;
  nowSeconds: number;
  fetcher: typeof fetchWithTimeout;
}): Promise<CryptoKey> {
  if (
    !params.plaidBase ||
    !params.plaidClientId ||
    !params.plaidSecret
  ) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook verification is not configured",
      true,
    );
  }

  const cacheKey = `${params.plaidBase}|${params.keyId}`;
  const cached = plaidVerificationKeyCache.get(cacheKey);
  if (
    cached &&
    (cached.expiredAt === null || cached.expiredAt > params.nowSeconds)
  ) {
    return cached.cryptoKey;
  }
  plaidVerificationKeyCache.delete(cacheKey);

  let response: Response;
  let responseBody: any;
  try {
    response = await params.fetcher(
      `${params.plaidBase}/webhook_verification_key/get`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          client_id: params.plaidClientId,
          secret: params.plaidSecret,
          key_id: params.keyId,
        }),
      },
    );
    responseBody = await response.json();
  } catch (error: any) {
    throw new PlaidWebhookVerificationError(
      error?.message || "Unable to retrieve Plaid webhook verification key",
      true,
    );
  }

  if (!response.ok || responseBody?.error || !responseBody?.key) {
    const message = responseBody?.error_message ||
      responseBody?.error_code ||
      `Plaid verification-key request failed (${response.status})`;
    throw new PlaidWebhookVerificationError(
      message,
      response.status === 429 || response.status >= 500,
    );
  }

  const jwk = responseBody.key as PlaidWebhookJwk;
  if (
    jwk.alg !== "ES256" ||
    jwk.kty !== "EC" ||
    jwk.crv !== "P-256" ||
    jwk.kid !== params.keyId ||
    jwk.use !== "sig"
  ) {
    throw new PlaidWebhookVerificationError(
      "Plaid returned an incompatible webhook verification key",
    );
  }

  const expiredAt = jwk.expired_at === null ||
      jwk.expired_at === undefined
    ? null
    : Number(jwk.expired_at);
  if (
    expiredAt !== null &&
    (!Number.isSafeInteger(expiredAt) || expiredAt <= params.nowSeconds)
  ) {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook verification key has expired",
    );
  }

  let cryptoKey: CryptoKey;
  try {
    cryptoKey = await crypto.subtle.importKey(
      "jwk",
      jwk,
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
  } catch {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook verification key is invalid",
    );
  }

  plaidVerificationKeyCache.set(cacheKey, { cryptoKey, expiredAt });
  return cryptoKey;
}

function decodeJwtJson<T>(segment: string, label: string): T {
  try {
    const json = new TextDecoder().decode(decodeBase64Url(segment));
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("JWT segment is not an object");
    }
    return parsed as T;
  } catch {
    throw new PlaidWebhookVerificationError(
      `Plaid webhook JWT ${label} is invalid`,
    );
  }
}

function decodeBase64Url(value: string): Uint8Array<ArrayBuffer> {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padding = "=".repeat((4 - normalized.length % 4) % 4);
    const binary = atob(`${normalized}${padding}`);
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) {
      bytes[index] = binary.charCodeAt(index);
    }
    return bytes;
  } catch {
    throw new PlaidWebhookVerificationError(
      "Plaid webhook JWT contains invalid base64url",
    );
  }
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

function constantTimeEqualAscii(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

type WebhookRepairParams = {
  plaidBase: string;
  plaidClientId: string;
  plaidSecret: string;
  supabaseUrl: string;
  accessToken: string;
};

type WebhookRepairResult = {
  webhookUrl: string;
  updated: boolean;
};

export function resolvePlaidWebhookUrl(supabaseUrl: string): string {
  return Deno.env.get("PLAID_WEBHOOK_URL") ||
    `${supabaseUrl}/functions/v1/plaid-webhook`;
}

export async function ensurePlaidItemWebhook(
  params: WebhookRepairParams,
): Promise<WebhookRepairResult> {
  const webhookUrl = resolvePlaidWebhookUrl(params.supabaseUrl);

  const webhookRes = await fetchWithTimeout(
    `${params.plaidBase}/item/webhook/update`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_id: params.plaidClientId,
        secret: params.plaidSecret,
        access_token: params.accessToken,
        webhook: webhookUrl,
      }),
    },
  );

  const webhookData = await webhookRes.json();

  if (!webhookRes.ok || webhookData.error) {
    throw new Error(
      `Plaid webhook update failed: ${
        webhookData?.error_message || webhookData?.error_code ||
        webhookRes.status
      }`,
    );
  }

  return { webhookUrl, updated: true };
}
