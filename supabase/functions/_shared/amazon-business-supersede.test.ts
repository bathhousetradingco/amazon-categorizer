import { assertEquals } from "jsr:@std/assert";
import {
  amazonOrderIdsWithReceiptEvidence,
  chooseAmazonPlaidVisibleRepresentation,
  filterAmazonPlaidCandidatesWithoutReceiptEvidence,
  findAmazonPlaidSupersedeMatches,
  findAmazonPlaidSupersedeMatchesWithPersistedPairs,
  partitionTransactionsByReceiptEvidence,
  resolveAmazonPlaidSupersedeMode,
  sourceRestorePatch,
  sourceSupersedePatch,
} from "./amazon-business-supersede.ts";

Deno.test("resolveAmazonPlaidSupersedeMode defaults to matched-only", () => {
  assertEquals(resolveAmazonPlaidSupersedeMode(undefined), "matched");
  assertEquals(resolveAmazonPlaidSupersedeMode("unexpected-value"), "matched");
});

Deno.test("resolveAmazonPlaidSupersedeMode requires an explicit broad opt-in", () => {
  assertEquals(resolveAmazonPlaidSupersedeMode("all"), "all");
  assertEquals(resolveAmazonPlaidSupersedeMode("off"), "off");
  assertEquals(resolveAmazonPlaidSupersedeMode(undefined, true), "all");
});

Deno.test("receipt-bearing Amazon Plaid candidates remain visible", () => {
  const baseCandidate = {
    date: "2026-01-06",
    amount: 80.53,
    name: "Amazon",
    merchant_name: "Amazon",
  };
  const candidates = [
    { ...baseCandidate, id: "safe-to-supersede" },
    {
      ...baseCandidate,
      id: "attached-receipt",
      receipt_url: "receipts/amazon-order.pdf",
    },
    {
      ...baseCandidate,
      id: "verified-receipt",
      receipt_verified: true,
    },
    {
      ...baseCandidate,
      id: "verification-timestamp",
      receipt_verified_at: "2026-01-07T12:00:00Z",
    },
    {
      ...baseCandidate,
      id: "verification-owner",
      receipt_verified_by: "00000000-0000-0000-0000-000000000001",
    },
  ];

  assertEquals(
    filterAmazonPlaidCandidatesWithoutReceiptEvidence(candidates).map((row) =>
      row.id
    ),
    ["safe-to-supersede"],
  );
});

Deno.test("Amazon supersede does not strand a matched receipt inbox row", () => {
  const candidates = [
    {
      id: "plain-candidate",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
      merchant_name: "Amazon",
    },
    {
      id: "linked-inbox-receipt",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
      merchant_name: "Amazon",
    },
  ];

  assertEquals(
    filterAmazonPlaidCandidatesWithoutReceiptEvidence(
      candidates,
      new Set(["linked-inbox-receipt"]),
    ).map((row) => row.id),
    ["plain-candidate"],
  );
});

Deno.test("receipt evidence is prioritized without losing receipt-free candidates", () => {
  const candidates = [
    {
      id: "plain-candidate",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
    },
    {
      id: "direct-receipt",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
      receipt_url: "receipts/order.pdf",
    },
    {
      id: "matched-inbox",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
    },
  ];

  const partition = partitionTransactionsByReceiptEvidence(
    candidates,
    ["matched-inbox"],
  );

  assertEquals(
    partition.withReceiptEvidence.map((candidate) => candidate.id),
    ["direct-receipt", "matched-inbox"],
  );
  assertEquals(
    partition.withoutReceiptEvidence.map((candidate) => candidate.id),
    ["plain-candidate"],
  );

  const matches = findAmazonPlaidSupersedeMatches(
    [
      ...partition.withReceiptEvidence,
      ...partition.withoutReceiptEvidence,
    ],
    [{
      order_id: "order-1",
      order_date: "2026-01-06",
      amount: 80.53,
    }],
  );
  assertEquals(matches[0]?.transaction_id, "direct-receipt");
});

Deno.test("an Amazon order is protected when any line has receipt evidence", () => {
  const lineTransactions = [
    {
      id: "line-a",
      amazon_business_order_id: "order-direct",
      receipt_verified_at: "2026-01-07T12:00:00Z",
    },
    {
      id: "line-b",
      amazon_business_order_id: "order-plain",
    },
    {
      id: "line-c",
      amazon_business_order_id: "order-inbox",
    },
  ];

  assertEquals(
    Array.from(
      amazonOrderIdsWithReceiptEvidence(lineTransactions, ["line-c"]),
    ).sort(),
    ["order-direct", "order-inbox"],
  );
});

Deno.test("source visibility patches never overwrite user accounting decisions", () => {
  assertEquals(
    sourceSupersedePatch(
      "amazon_plaid_receipt_evidence",
      "2026-01-07T12:00:00Z",
    ),
    {
      superseded_by_source: "amazon_plaid_receipt_evidence",
      superseded_at: "2026-01-07T12:00:00Z",
    },
  );
  assertEquals(sourceRestorePatch(), {
    superseded_by_source: null,
    superseded_at: null,
  });
});

Deno.test("Amazon and Plaid reconciliation always keeps item-level Amazon lines visible", () => {
  assertEquals(
    chooseAmazonPlaidVisibleRepresentation(false, false),
    "amazon_lines",
  );
  assertEquals(
    chooseAmazonPlaidVisibleRepresentation(false, true),
    "amazon_lines",
  );
  assertEquals(
    chooseAmazonPlaidVisibleRepresentation(true, false),
    "amazon_lines",
  );
  assertEquals(
    chooseAmazonPlaidVisibleRepresentation(true, true),
    "amazon_lines",
  );
});

Deno.test("findAmazonPlaidSupersedeMatches matches Amazon order totals to later Plaid charges", () => {
  const matches = findAmazonPlaidSupersedeMatches(
    [{
      id: "txn-1",
      date: "2026-01-06",
      amount: 80.53,
      name: "AMAZON MKT* EP6CK1NW3",
      merchant_name: "Amazon",
    }],
    [
      {
        order_id: "order-1",
        order_date: "2025-12-31T00:00:00Z",
        amount: 15.99,
      },
      {
        order_id: "order-1",
        order_date: "2025-12-31T00:00:00Z",
        amount: 19.99,
      },
      {
        order_id: "order-1",
        order_date: "2025-12-31T00:00:00Z",
        amount: 25.99,
      },
      {
        order_id: "order-1",
        order_date: "2025-12-31T00:00:00Z",
        amount: 17.99,
      },
    ],
  );

  assertEquals(matches, [{
    transaction_id: "txn-1",
    order_id: "order-1",
    plaid_amount: 80.53,
    order_amount: 79.96,
    difference: 0.57,
    date_delta_days: 6,
  }]);
});

Deno.test("findAmazonPlaidSupersedeMatches ignores non-Amazon Plaid charges", () => {
  const matches = findAmazonPlaidSupersedeMatches(
    [{
      id: "txn-1",
      date: "2026-01-06",
      amount: 80.53,
      name: "Target",
      merchant_name: "Target",
    }],
    [{ order_id: "order-1", order_date: "2026-01-05", amount: 80.53 }],
  );

  assertEquals(matches, []);
});

Deno.test("findAmazonPlaidSupersedeMatches skips orders outside the amount tolerance", () => {
  const matches = findAmazonPlaidSupersedeMatches(
    [{
      id: "txn-1",
      date: "2026-01-06",
      amount: 80.53,
      name: "Amazon",
      merchant_name: "Amazon",
    }],
    [{ order_id: "order-1", order_date: "2026-01-05", amount: 60 }],
  );

  assertEquals(matches, []);
});

Deno.test("findAmazonPlaidSupersedeMatches does not reuse one Amazon order for multiple Plaid charges", () => {
  const matches = findAmazonPlaidSupersedeMatches(
    [
      {
        id: "txn-1",
        date: "2026-01-06",
        amount: 80.53,
        name: "Amazon",
        merchant_name: "Amazon",
      },
      {
        id: "txn-2",
        date: "2026-01-06",
        amount: 80.53,
        name: "Amazon",
        merchant_name: "Amazon",
      },
    ],
    [{ order_id: "order-1", order_date: "2026-01-05", amount: 80.53 }],
  );

  assertEquals(matches.length, 1);
  assertEquals(matches[0].transaction_id, "txn-1");
});

Deno.test("persisted Amazon pairs cannot swap across similar orders on repeat sync", () => {
  const candidates = [
    {
      id: "charge-y",
      date: "2026-01-06",
      amount: 50,
      name: "Amazon",
    },
    {
      id: "charge-x",
      date: "2026-01-06",
      amount: 50,
      name: "Amazon",
    },
  ];
  const orderLines = [
    { order_id: "order-a", order_date: "2026-01-05", amount: 50 },
    { order_id: "order-b", order_date: "2026-01-05", amount: 50 },
  ];

  assertEquals(
    findAmazonPlaidSupersedeMatchesWithPersistedPairs(
      candidates,
      orderLines,
      [
        { order_id: "order-a", transaction_id: "charge-x" },
        { order_id: "order-b", transaction_id: "charge-y" },
      ],
    ).map((match) => [match.order_id, match.transaction_id]),
    [
      ["order-a", "charge-x"],
      ["order-b", "charge-y"],
    ],
  );
});

Deno.test("persisted Amazon pairs carry forward beyond initial match tolerance", () => {
  const matches = findAmazonPlaidSupersedeMatchesWithPersistedPairs(
    [{
      id: "charge-1",
      date: "2026-01-06",
      amount: 100,
      name: "Amazon",
    }],
    [{ order_id: "order-1", order_date: "2026-01-05", amount: 80 }],
    [{ order_id: "order-1", transaction_id: "charge-1" }],
  );

  assertEquals(matches, [{
    transaction_id: "charge-1",
    order_id: "order-1",
    plaid_amount: 100,
    order_amount: 80,
    difference: 20,
    date_delta_days: 1,
  }]);
});
