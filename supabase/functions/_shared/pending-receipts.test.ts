import { assertEquals } from "jsr:@std/assert";
import {
  findPendingReceiptMatches,
  matchPendingReceiptsForUser,
  scorePendingReceiptCandidate,
} from "./pending-receipts.ts";

Deno.test("scorePendingReceiptCandidate matches exact amount date and merchant", () => {
  const score = scorePendingReceiptCandidate(
    {
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Sam's Club",
      purchase_date: "2026-05-24",
      amount: 42.15,
    },
    {
      id: "txn-1",
      user_id: "user-1",
      merchant_name: "SAMS CLUB",
      name: "SAMS CLUB #1234",
      date: "2026-05-24",
      amount: 42.15,
    },
  );

  assertEquals(score?.score, 110);
});

Deno.test("scorePendingReceiptCandidate rejects amount-only receipts", () => {
  const score = scorePendingReceiptCandidate(
    { id: "receipt-1", user_id: "user-1", amount: 42.15 },
    { id: "txn-1", user_id: "user-1", date: "2026-05-24", amount: 42.15 },
  );

  assertEquals(score, null);
});

Deno.test("scorePendingReceiptCandidate allows a posted-date delay when merchant is present", () => {
  const score = scorePendingReceiptCandidate(
    {
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Walmart",
      purchase_date: "2026-05-20",
      amount: 18.72,
    },
    {
      id: "txn-1",
      user_id: "user-1",
      merchant_name: "WALMART SUPERCENTER",
      date: "2026-05-22",
      amount: 18.72,
    },
  );

  assertEquals(score?.score, 98);
});

Deno.test("findPendingReceiptMatches skips ambiguous candidates", () => {
  const matches = findPendingReceiptMatches(
    [{
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Target",
      purchase_date: "2026-05-24",
      amount: 19.99,
    }],
    [
      {
        id: "txn-1",
        user_id: "user-1",
        merchant_name: "Target",
        date: "2026-05-24",
        amount: 19.99,
      },
      {
        id: "txn-2",
        user_id: "user-1",
        merchant_name: "Target",
        date: "2026-05-24",
        amount: 19.99,
      },
    ],
  );

  assertEquals(matches, []);
});

Deno.test("findPendingReceiptMatches selects the clear best transaction", () => {
  const matches = findPendingReceiptMatches(
    [{
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Target",
      purchase_date: "2026-05-24",
      amount: 19.99,
    }],
    [
      {
        id: "txn-1",
        user_id: "user-1",
        merchant_name: "Target",
        date: "2026-05-24",
        amount: 19.99,
      },
      {
        id: "txn-2",
        user_id: "user-1",
        merchant_name: "Walmart",
        date: "2026-05-24",
        amount: 19.99,
      },
    ],
  );

  assertEquals(matches, [{
    pending_receipt_id: "receipt-1",
    transaction_id: "txn-1",
    score: 110,
    reasons: [
      "amount exact",
      "date exact",
      "merchant contains receipt merchant",
    ],
  }]);
});

Deno.test("scorePendingReceiptCandidate rejects impossible calendar dates instead of normalizing them", () => {
  const score = scorePendingReceiptCandidate(
    {
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Target",
      purchase_date: "2026-02-30",
      amount: 19.99,
    },
    {
      id: "txn-1",
      user_id: "user-1",
      merchant_name: "Target",
      date: "2026-03-02",
      amount: 19.99,
    },
  );

  assertEquals(score, null);
});

Deno.test("findPendingReceiptMatches cannot auto-match an impossible date to its normalized date", () => {
  const matches = findPendingReceiptMatches(
    [{
      id: "receipt-1",
      user_id: "user-1",
      merchant_name: "Target",
      purchase_date: "2026-02-30",
      amount: 19.99,
    }],
    [{
      id: "txn-1",
      user_id: "user-1",
      merchant_name: "Target",
      date: "2026-03-02",
      amount: 19.99,
    }],
  );

  assertEquals(matches, []);
});

function selectResult(
  data: unknown[],
  error: unknown = null,
  onRange?: (from: number, to: number) => void,
) {
  let rangeStart: number | null = null;
  let rangeEnd: number | null = null;
  const query = {
    select() {
      return query;
    },
    eq() {
      return query;
    },
    is() {
      return query;
    },
    order() {
      return query;
    },
    limit() {
      return query;
    },
    range(from: number, to: number) {
      rangeStart = from;
      rangeEnd = to;
      onRange?.(from, to);
      return query;
    },
    then(
      onfulfilled?: (value: { data: unknown[]; error: unknown }) => unknown,
      onrejected?: (reason: unknown) => unknown,
    ) {
      const selectedData = rangeStart === null
        ? data
        : data.slice(rangeStart, (rangeEnd ?? rangeStart) + 1);
      return Promise.resolve({ data: selectedData, error }).then(
        onfulfilled,
        onrejected,
      );
    },
  };
  return query;
}

function pendingReceiptFixture() {
  return {
    id: "receipt-1",
    user_id: "user-1",
    receipt_url: "receipts/receipt-1.pdf",
    merchant_name: "Target",
    purchase_date: "2026-05-24",
    amount: 19.99,
    created_at: "2026-05-24T12:00:00Z",
  };
}

function transactionFixture() {
  return {
    id: "transaction-1",
    user_id: "user-1",
    merchant_name: "Target",
    name: "TARGET 1234",
    date: "2026-05-24",
    amount: 19.99,
    receipt_url: null,
    superseded_at: null,
  };
}

Deno.test("matchPendingReceiptsForUser delegates attachment to the atomic RPC", async () => {
  const rpcCalls: Array<{ name: string; parameters: Record<string, unknown> }> =
    [];
  const supabase = {
    from(table: string) {
      if (table === "pending_receipts") {
        return selectResult([pendingReceiptFixture()]);
      }
      if (table === "transactions") {
        return selectResult([transactionFixture()]);
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc(name: string, parameters: Record<string, unknown>) {
      rpcCalls.push({ name, parameters });
      return Promise.resolve({ data: true, error: null });
    },
  };

  const result = await matchPendingReceiptsForUser(supabase, "user-1");

  assertEquals(result.matched, 1);
  assertEquals(result.errors, []);
  assertEquals(rpcCalls, [{
    name: "match_pending_receipt_to_transaction",
    parameters: {
      p_user_id: "user-1",
      p_pending_receipt_id: "receipt-1",
      p_transaction_id: "transaction-1",
      p_match_score: 110,
      p_match_note:
        "amount exact; date exact; merchant contains receipt merchant",
    },
  }]);
});

Deno.test("matchPendingReceiptsForUser considers pending receipts beyond the first page", async () => {
  const pendingReceipts = Array.from({ length: 101 }, (_, index) => ({
    id: `receipt-${String(index + 1).padStart(3, "0")}`,
    user_id: "user-1",
    receipt_url: `receipts/receipt-${index + 1}.pdf`,
    merchant_name: "Target",
    purchase_date: "2026-05-24",
    amount: index === 100 ? 19.99 : 100 + index,
    created_at: new Date(
      Date.UTC(2026, 4, 24) + index * 1_000,
    ).toISOString(),
  }));
  const rangeCalls: Array<[number, number]> = [];
  const rpcCalls: Array<{ name: string; parameters: Record<string, unknown> }> =
    [];
  const supabase = {
    from(table: string) {
      if (table === "pending_receipts") {
        return selectResult(
          pendingReceipts,
          null,
          (from, to) => rangeCalls.push([from, to]),
        );
      }
      if (table === "transactions") {
        return selectResult([transactionFixture()]);
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc(name: string, parameters: Record<string, unknown>) {
      rpcCalls.push({ name, parameters });
      return Promise.resolve({ data: true, error: null });
    },
  };

  const result = await matchPendingReceiptsForUser(supabase, "user-1");

  assertEquals(rangeCalls, [[0, 99], [100, 199]]);
  assertEquals(result.matched, 1);
  assertEquals(result.errors, []);
  assertEquals(result.matches[0]?.pending_receipt_id, "receipt-101");
  assertEquals(
    rpcCalls[0]?.parameters.p_pending_receipt_id,
    "receipt-101",
  );
});

Deno.test("matchPendingReceiptsForUser surfaces atomic RPC failures without claiming a match", async () => {
  const supabase = {
    from(table: string) {
      if (table === "pending_receipts") {
        return selectResult([pendingReceiptFixture()]);
      }
      if (table === "transactions") {
        return selectResult([transactionFixture()]);
      }
      throw new Error(`Unexpected table ${table}`);
    },
    rpc() {
      return Promise.resolve({
        data: null,
        error: { message: "atomic receipt match failed" },
      });
    },
  };

  const result = await matchPendingReceiptsForUser(supabase, "user-1");

  assertEquals(result.matched, 0);
  assertEquals(result.errors, [{
    phase: "transaction_update",
    message: "atomic receipt match failed",
  }]);
});
