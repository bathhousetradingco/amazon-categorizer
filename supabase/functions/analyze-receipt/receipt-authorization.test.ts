import { assertEquals, assertThrows } from "jsr:@std/assert";
import { HttpError } from "../_shared/http.ts";
import {
  authorizeOwnedReceiptPath,
  classifyReceiptPathBinding,
  normalizeReceiptPath,
  resolveOwnedReceiptPath,
} from "./receipt-authorization.ts";

const USER_A_ID = "11111111-1111-4111-8111-111111111111";
const USER_B_ID = "22222222-2222-4222-8222-222222222222";
const TRANSACTION_A_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TRANSACTION_B_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const PENDING_A_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const OBJECT_VERSION_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";

Deno.test("resolveOwnedReceiptPath uses the owned transaction receipt when the request omits a path", () => {
  assertEquals(
    resolveOwnedReceiptPath("user-a/transactions/owned-receipt.pdf"),
    "user-a/transactions/owned-receipt.pdf",
  );
});

Deno.test("resolveOwnedReceiptPath returns the stored path when an equivalent path is supplied", () => {
  const storedUrl =
    "https://project.supabase.co/storage/v1/object/public/receipts/user-a/owned%20receipt.pdf";

  assertEquals(
    resolveOwnedReceiptPath(storedUrl, "user-a/owned receipt.pdf"),
    "user-a/owned receipt.pdf",
  );
});

Deno.test("resolveOwnedReceiptPath rejects a mismatched caller-supplied path", () => {
  const error = assertThrows(
    () =>
      resolveOwnedReceiptPath(
        "user-a/transactions/owned-receipt.pdf",
        "user-a/transactions/different-receipt.pdf",
      ),
    HttpError,
    "does not match",
  );

  assertEquals(error.status, 400);
});

Deno.test("resolveOwnedReceiptPath rejects a guessed receipt path belonging to another user", () => {
  const error = assertThrows(
    () =>
      resolveOwnedReceiptPath(
        "user-a/transactions/owned-receipt.pdf",
        "user-b/transactions/private-receipt.pdf",
      ),
    HttpError,
    "does not match",
  );

  assertEquals(error.status, 400);
});

Deno.test("normalizeReceiptPath supports signed Supabase receipt URLs without trusting their token", () => {
  assertEquals(
    normalizeReceiptPath(
      "https://project.supabase.co/storage/v1/object/sign/receipts/user-a/receipt.pdf?token=secret",
    ),
    "user-a/receipt.pdf",
  );
});

Deno.test("classifyReceiptPathBinding accepts current and legacy paths bound to the owned transaction id", () => {
  assertEquals(
    classifyReceiptPathBinding(
      `receipts/${TRANSACTION_A_ID}-${OBJECT_VERSION_ID}.jpg`,
      TRANSACTION_A_ID,
      USER_A_ID,
    ),
    { kind: "transaction" },
  );
  assertEquals(
    classifyReceiptPathBinding(
      `receipts/${TRANSACTION_A_ID}.pdf`,
      TRANSACTION_A_ID,
      USER_A_ID,
    ),
    { kind: "transaction" },
  );
});

Deno.test("classifyReceiptPathBinding rejects a direct path bound to another transaction", () => {
  assertEquals(
    classifyReceiptPathBinding(
      `receipts/${TRANSACTION_B_ID}-${OBJECT_VERSION_ID}.jpg`,
      TRANSACTION_A_ID,
      USER_A_ID,
    ),
    null,
  );
});

Deno.test("classifyReceiptPathBinding rejects a pending path under another user", () => {
  assertEquals(
    classifyReceiptPathBinding(
      `receipts/pending/${USER_B_ID}/${PENDING_A_ID}.pdf`,
      TRANSACTION_A_ID,
      USER_A_ID,
    ),
    null,
  );
});

Deno.test("authorizeOwnedReceiptPath requires the exact owned matched pending receipt row", async () => {
  const storedReceiptUrl = `receipts/pending/${USER_A_ID}/${PENDING_A_ID}.pdf`;
  const query = createPendingReceiptQuery({ id: PENDING_A_ID });
  const receiptPath = await authorizeOwnedReceiptPath(query.client, {
    storedReceiptUrl,
    transactionId: TRANSACTION_A_ID,
    userId: USER_A_ID,
  });

  assertEquals(receiptPath, storedReceiptUrl);
  assertEquals(query.filters, [
    ["id", PENDING_A_ID],
    ["user_id", USER_A_ID],
    ["matched_transaction_id", TRANSACTION_A_ID],
    ["status", "matched"],
    ["receipt_url", storedReceiptUrl],
  ]);
});

Deno.test("authorizeOwnedReceiptPath rejects a guessed same-user pending key with no exact match", async () => {
  const storedReceiptUrl = `receipts/pending/${USER_A_ID}/${PENDING_A_ID}.pdf`;
  const query = createPendingReceiptQuery(null);

  await assertHttpError(
    () =>
      authorizeOwnedReceiptPath(query.client, {
        storedReceiptUrl,
        transactionId: TRANSACTION_A_ID,
        userId: USER_A_ID,
      }),
    403,
  );
});

Deno.test("authorizeOwnedReceiptPath rejects a persisted cross-user guessed key before querying storage metadata", async () => {
  const query = createPendingReceiptQuery({ id: PENDING_A_ID });

  await assertHttpError(
    () =>
      authorizeOwnedReceiptPath(query.client, {
        storedReceiptUrl: `receipts/pending/${USER_B_ID}/${PENDING_A_ID}.pdf`,
        transactionId: TRANSACTION_A_ID,
        userId: USER_A_ID,
      }),
    403,
  );
  assertEquals(query.filters, []);
});

function createPendingReceiptQuery(result: { id: string } | null) {
  const filters: Array<[string, string]> = [];
  const builder = {
    select() {
      return this;
    },
    eq(column: string, value: string) {
      filters.push([column, value]);
      return this;
    },
    maybeSingle() {
      return Promise.resolve({ data: result, error: null });
    },
  };

  return {
    filters,
    client: {
      from(table: string) {
        assertEquals(table, "pending_receipts");
        return builder;
      },
    },
  };
}

async function assertHttpError(
  operation: () => Promise<unknown>,
  expectedStatus: number,
) {
  try {
    await operation();
    throw new Error("Expected an HttpError");
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    assertEquals(error.status, expectedStatus);
  }
}
