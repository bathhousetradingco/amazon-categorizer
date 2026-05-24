import { assertEquals } from "jsr:@std/assert";
import {
  findPendingReceiptMatches,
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
    reasons: ["amount exact", "date exact", "merchant contains receipt merchant"],
  }]);
});
