import { HttpError } from "../_shared/http.ts";

const UUID_PATTERN =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const RECEIPT_EXTENSION_PATTERN = "[a-z0-9]{1,10}";

export function normalizeReceiptPath(value: string): string {
  const trimmed = String(value || "").trim();
  if (!trimmed) return "";

  if (!/^https?:\/\//i.test(trimmed)) {
    return trimmed.replace(/^\/+/, "");
  }

  try {
    const url = new URL(trimmed);
    const storageMarkers = [
      "/storage/v1/object/public/receipts/",
      "/storage/v1/object/sign/receipts/",
      "/storage/v1/object/authenticated/receipts/",
    ];
    const marker = storageMarkers.find((candidate) =>
      url.pathname.includes(candidate)
    );

    if (marker) {
      const markerIndex = url.pathname.indexOf(marker);
      return decodeURIComponent(
        url.pathname.slice(markerIndex + marker.length),
      ).replace(/^\/+/, "");
    }

    return decodeURIComponent(url.pathname.split("/").pop() || "").replace(
      /^\/+/,
      "",
    );
  } catch {
    return trimmed;
  }
}

/**
 * Resolves the only receipt object that may be signed for OCR.
 *
 * The transaction has already been scoped to the authenticated user before
 * this function is called, so its stored receipt URL is authoritative. A path
 * supplied by the caller is accepted only as a backwards-compatible
 * consistency check and is never returned in place of the owned path.
 */
export function resolveOwnedReceiptPath(
  storedReceiptUrl: string,
  suppliedReceiptUrl = "",
): string {
  const ownedReceiptPath = normalizeReceiptPath(storedReceiptUrl);
  if (!ownedReceiptPath) {
    throw new HttpError(404, "No receipt attached");
  }

  const suppliedValue = String(suppliedReceiptUrl || "").trim();
  if (suppliedValue) {
    const suppliedReceiptPath = normalizeReceiptPath(suppliedValue);
    if (!suppliedReceiptPath || suppliedReceiptPath !== ownedReceiptPath) {
      throw new HttpError(
        400,
        "Receipt path does not match the transaction's attached receipt",
      );
    }
  }

  return ownedReceiptPath;
}

export type ReceiptPathBinding =
  | { kind: "transaction" }
  | { kind: "pending_receipt"; pendingReceiptId: string };

export function classifyReceiptPathBinding(
  receiptPath: string,
  transactionId: string,
  userId: string,
): ReceiptPathBinding | null {
  const normalizedPath = normalizeReceiptPath(receiptPath);
  const normalizedTransactionId = String(transactionId || "").trim();
  const normalizedUserId = String(userId || "").trim();

  if (
    !normalizedPath ||
    !normalizedTransactionId ||
    !normalizedUserId
  ) {
    return null;
  }

  const transactionPattern = new RegExp(
    `^receipts/${
      escapeRegExp(normalizedTransactionId)
    }(?:-${UUID_PATTERN})?\\.${RECEIPT_EXTENSION_PATTERN}$`,
    "i",
  );
  if (transactionPattern.test(normalizedPath)) {
    return { kind: "transaction" };
  }

  const pendingPattern = new RegExp(
    `^receipts/pending/${
      escapeRegExp(normalizedUserId)
    }/(${UUID_PATTERN})\\.${RECEIPT_EXTENSION_PATTERN}$`,
    "i",
  );
  const pendingMatch = normalizedPath.match(pendingPattern);
  if (pendingMatch) {
    return {
      kind: "pending_receipt",
      pendingReceiptId: pendingMatch[1].toLowerCase(),
    };
  }

  return null;
}

export async function authorizeOwnedReceiptPath(
  serviceClient: any,
  {
    storedReceiptUrl,
    suppliedReceiptUrl = "",
    transactionId,
    userId,
  }: {
    storedReceiptUrl: string;
    suppliedReceiptUrl?: string;
    transactionId: string;
    userId: string;
  },
): Promise<string> {
  const receiptPath = resolveOwnedReceiptPath(
    storedReceiptUrl,
    suppliedReceiptUrl,
  );
  const binding = classifyReceiptPathBinding(
    receiptPath,
    transactionId,
    userId,
  );

  if (!binding) {
    throw new HttpError(
      403,
      "The attached receipt is not authorized for analysis",
    );
  }

  if (binding.kind === "transaction") {
    return receiptPath;
  }

  const { data, error } = await serviceClient
    .from("pending_receipts")
    .select("id")
    .eq("id", binding.pendingReceiptId)
    .eq("user_id", userId)
    .eq("matched_transaction_id", transactionId)
    .eq("status", "matched")
    .eq("receipt_url", storedReceiptUrl)
    .maybeSingle();

  if (error) {
    throw new HttpError(
      500,
      "Failed to verify receipt ownership",
      error,
    );
  }
  if (!data?.id) {
    throw new HttpError(
      403,
      "The attached receipt is not authorized for analysis",
    );
  }

  return receiptPath;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
