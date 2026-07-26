import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const AppDomain = require("../assets/app-domain.js");

const {
  READINESS_STATES,
  TAX_TREATMENTS,
  moneyToCents,
  centsToAmount,
  allocateCents,
  calculateSplitBalance,
  isValidSplitAllocation,
  isAccountingExcluded,
  deriveTaxYear,
  parseDateOnlyAsUtc,
  classifyCategoryTaxTreatment,
  assessTransactionReadiness,
  getTransactionReadiness,
  summarizeQueue,
} = AppDomain;

test("money values convert to exact integer cents", () => {
  assert.equal(moneyToCents(12.34), 1234);
  assert.equal(moneyToCents("10.005"), 1001);
  assert.equal(moneyToCents("$1,234.56"), 123456);
  assert.equal(moneyToCents("(42.19)"), -4219);
  assert.equal(moneyToCents("-0.005"), -1);
  assert.equal(moneyToCents("not money"), 0);
  assert.equal(centsToAmount(123456), 1234.56);
});

test("allocation preserves every cent and breaks ties deterministically", () => {
  assert.deepEqual(allocateCents(100, [1, 1, 1]), [34, 33, 33]);
  assert.deepEqual(allocateCents(-5, [1, 1]), [-3, -2]);
  assert.equal(allocateCents(999, [2, 3, 5]).reduce((sum, cents) => sum + cents, 0), 999);
  assert.throws(() => allocateCents(100, [0, 0]), /greater than zero/);
});

test("split balance is calculated entirely in cents", () => {
  assert.deepEqual(
    calculateSplitBalance("$20.00", [{ Amount: "7.25" }, { amount: "12.75" }]),
    {
      totalCents: 2000,
      splitCents: [725, 1275],
      allocatedCents: 2000,
      balanceCents: 0,
      isBalanced: true,
      isUnderAllocated: false,
      isOverAllocated: false,
    }
  );

  const draft = calculateSplitBalance(20, [{ Amount: 9.99 }]);
  assert.equal(draft.balanceCents, 1001);
  assert.equal(draft.isUnderAllocated, true);
});

test("split allocations must each be finite and greater than zero", () => {
  assert.equal(isValidSplitAllocation({ Amount: "0.01" }), true);
  for(const amount of [0, -1, "-50.00", "", "not money", Number.NaN]){
    assert.equal(isValidSplitAllocation({ Amount: amount }), false);
  }

  const assessment = assessTransactionReadiness(
    {
      Amount: 100,
      Date: "2026-03-04",
      Category: "SPLIT",
      Splits: [
        { Amount: 150, Category: "Office Supplies" },
        { Amount: -50, Category: "Advertising & Marketing" },
      ],
      receipt_url: "receipts/example.pdf",
      receipt_verified: true,
    },
    {
      requireReceipt: true,
      requireReceiptVerification: true,
    }
  );

  assert.equal(assessment.state, READINESS_STATES.DRAFT_SPLIT);
  assert.match(assessment.reasons.join(" "), /greater than zero/i);

  const summary = summarizeQueue([{
    Amount: 100,
    Date: "2026-03-04",
    Category: "SPLIT",
    Splits: [
      { Amount: 150, Category: "Inventory - Raw Materials" },
      { Amount: -50, Category: "Advertising & Marketing" },
    ],
  }]);
  assert.equal(summary.treatmentTotalsCents.review, 10000);
  assert.equal(
    summary.treatmentTotalsCents.inventory_asset_until_sold,
    0
  );
  assert.equal(summary.treatmentTotalsCents.current_expense, 0);
});

test("tax year always comes from the transaction date", () => {
  assert.equal(deriveTaxYear({ Date: "2024-12-31" }), 2024);
  assert.equal(deriveTaxYear({ date: "2025-01-01T23:59:59Z" }), 2025);
  assert.equal(deriveTaxYear("06/15/2023"), 2023);
  assert.equal(deriveTaxYear("2025-02-30"), null);
  assert.equal(deriveTaxYear(""), null);
});

test("date-only exports preserve their calendar day in US timezones", () => {
  const previousTimezone = process.env.TZ;
  process.env.TZ = "America/Chicago";
  try{
    const parsed = parseDateOnlyAsUtc("2025-01-01");
    assert.ok(parsed instanceof Date);
    assert.equal(parsed.toISOString(), "2025-01-01T00:00:00.000Z");
    assert.equal(parseDateOnlyAsUtc("2025-02-29"), null);
  } finally {
    if(previousTimezone === undefined) delete process.env.TZ;
    else process.env.TZ = previousTimezone;
  }
});

test("inventory categories are assets that feed later COGS, not current expenses", () => {
  for (const category of [
    "Inventory - Raw Materials",
    "Inventory - Packaging",
    "Inventory - Resale",
    "Inventory - Freight In",
    "COGS - Ingredients",
    "COGS - Shipping from Suppliers",
  ]) {
    const treatment = classifyCategoryTaxTreatment(category);
    assert.equal(treatment.treatment, TAX_TREATMENTS.INVENTORY_ASSET_UNTIL_SOLD);
    assert.equal(treatment.taxGroup, "inventory_cogs_input");
    assert.equal(treatment.feedsCogs, true);
    assert.equal(treatment.isCurrentDeductibleExpense, false);
    assert.match(treatment.recognition, /inventory and COGS calculation/i);
  }

  const rawMaterials = classifyCategoryTaxTreatment("Inventory - Raw Materials");
  assert.equal(rawMaterials.inventoryCostBucket, "raw_materials");
  assert.match(rawMaterials.scheduleCLine, /line 36/i);

  const freightIn = classifyCategoryTaxTreatment("Inventory - Freight In");
  assert.equal(freightIn.inventoryCostBucket, "freight_in");
  assert.match(freightIn.scheduleCLine, /line 39/i);
});

test("current expenses and uncertain categories remain distinct", () => {
  const advertising = classifyCategoryTaxTreatment("Advertising & Marketing");
  assert.equal(advertising.treatment, TAX_TREATMENTS.CURRENT_EXPENSE);
  assert.equal(advertising.isCurrentDeductibleExpense, true);

  const bankFees = classifyCategoryTaxTreatment("Bank Fees");
  assert.equal(bankFees.treatment, TAX_TREATMENTS.CURRENT_EXPENSE);
  assert.equal(bankFees.isCurrentDeductibleExpense, true);

  const equipment = classifyCategoryTaxTreatment("Equipment & Fixed Assets");
  assert.equal(equipment.treatment, TAX_TREATMENTS.REVIEW);
  assert.equal(equipment.isCurrentDeductibleExpense, false);

  const productionSupplies = classifyCategoryTaxTreatment("Production Supplies");
  assert.equal(productionSupplies.treatment, TAX_TREATMENTS.REVIEW);
  assert.equal(productionSupplies.isCurrentDeductibleExpense, false);

  const unknown = classifyCategoryTaxTreatment("Unmapped New Category");
  assert.equal(unknown.treatment, TAX_TREATMENTS.REVIEW);
});

test("readiness distinguishes untouched, incomplete, review, and ready work", () => {
  assert.equal(
    getTransactionReadiness({ Amount: 25, Date: "2026-01-05" }),
    READINESS_STATES.UNPROCESSED
  );

  assert.equal(
    getTransactionReadiness({
      Amount: 25,
      Date: "2026-01-05",
      Category: "SPLIT",
      Splits: [{ Amount: 20, Category: "Office Supplies" }],
    }),
    READINESS_STATES.DRAFT_SPLIT
  );

  assert.equal(
    getTransactionReadiness({
      Amount: 25,
      Date: "2026-01-05",
      Category: "Needs Review",
    }),
    READINESS_STATES.NEEDS_REVIEW
  );

  assert.equal(
    getTransactionReadiness({
      Amount: 25,
      Date: "2026-01-05",
      Category: "Inventory - Raw Materials",
      ReviewStatus: "Inventory / COGS Input",
    }),
    READINESS_STATES.EXPORT_READY
  );
});

test("missing dates and nonpositive purchase amounts can never be export ready", () => {
  const missingDate = assessTransactionReadiness({
    Amount: 25,
    Category: "Office Supplies",
  });
  assert.equal(missingDate.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(missingDate.reasons.join(" "), /book year cannot be determined/i);

  const invalidAmount = assessTransactionReadiness({
    Amount: 0,
    Date: "2026-01-05",
    Category: "Office Supplies",
  });
  assert.equal(invalidAmount.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(invalidAmount.reasons.join(" "), /greater than zero/i);
});

test("balanced splits still require review when a split category is uncertain", () => {
  const assessment = assessTransactionReadiness({
    Amount: "100.00",
    Date: "2025-07-01",
    Category: "SPLIT",
    Splits: [
      { Amount: "70.00", Category: "Inventory - Raw Materials" },
      { Amount: "30.00", Category: "Equipment & Fixed Assets" },
    ],
  });

  assert.equal(assessment.state, READINESS_STATES.NEEDS_REVIEW);
  assert.equal(assessment.balance.isBalanced, true);
  assert.equal(assessment.taxYear, 2025);
  assert.match(assessment.reasons.join(" "), /category-specific/i);
});

test("balanced splits honor line-level review statuses", () => {
  const review = assessTransactionReadiness({
    Amount: "100.00",
    Date: "2025-07-01",
    Category: "SPLIT",
    Splits: [
      {
        Amount: "100.00",
        Category: "Advertising & Marketing",
        ReviewStatus: "Review Required",
      },
    ],
  });
  assert.equal(review.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(review.reasons.join(" "), /split allocations/i);

  const inventoryReady = assessTransactionReadiness({
    Amount: "100.00",
    Date: "2025-07-01",
    Category: "SPLIT",
    Splits: [
      {
        Amount: "100.00",
        Category: "Inventory - Raw Materials",
        ReviewStatus: "Inventory / COGS Input",
      },
    ],
  });
  assert.equal(inventoryReady.state, READINESS_STATES.EXPORT_READY);
});

test("deduction labels cannot contradict category tax treatment", () => {
  const legacyInventory = assessTransactionReadiness({
    Amount: "50.00",
    Date: "2025-07-01",
    Category: "Inventory - Raw Materials",
    DeductionStatus: "Deductible",
  });
  assert.equal(legacyInventory.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(legacyInventory.reasons.join(" "), /conflicts/i);

  const mislabeledExpense = assessTransactionReadiness({
    Amount: "50.00",
    Date: "2025-07-01",
    Category: "Advertising & Marketing",
    DeductionStatus: "Inventory / COGS Input",
  });
  assert.equal(mislabeledExpense.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(mislabeledExpense.reasons.join(" "), /conflicts/i);
});

test("receipt requirements are opt-in and can require verification", () => {
  const transaction = {
    Amount: 15,
    Date: "2026-03-04",
    Category: "Office Supplies",
  };

  assert.equal(getTransactionReadiness(transaction), READINESS_STATES.EXPORT_READY);
  assert.equal(
    getTransactionReadiness(transaction, { requireReceipt: true }),
    READINESS_STATES.NEEDS_REVIEW
  );
  assert.equal(
    getTransactionReadiness(
      { ...transaction, receipt_url: "receipt.pdf" },
      { requireReceipt: true }
    ),
    READINESS_STATES.EXPORT_READY
  );
  assert.equal(
    getTransactionReadiness(
      { ...transaction, receipt_url: "receipt.pdf" },
      { requireReceiptVerification: true }
    ),
    READINESS_STATES.NEEDS_REVIEW
  );
});

test("a pending receipt mutation cannot become export ready", () => {
  for(const pendingField of ["ReceiptVerificationPending", "ReceiptMutationPending"]){
    const assessment = assessTransactionReadiness(
      {
        Amount: 15,
        Date: "2026-03-04",
        Category: "Office Supplies",
        receipt_url: "receipt.pdf",
        receipt_verified: true,
        [pendingField]: true,
      },
      {
        requireReceipt: true,
        requireReceiptVerification: true,
      }
    );

    assert.equal(assessment.state, READINESS_STATES.NEEDS_REVIEW);
    assert.match(assessment.reasons.join(" "), /still saving/i);
  }
});

test("an in-flight category save cannot become export ready", () => {
  const assessment = assessTransactionReadiness(
    {
      Amount: 15,
      Date: "2026-03-04",
      Category: "Office Supplies",
      CategorySavePending: true,
      receipt_url: "receipt.pdf",
      receipt_verified: true,
    },
    {
      requireReceipt: true,
      requireReceiptVerification: true,
    }
  );

  assert.equal(assessment.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(assessment.reasons.join(" "), /category change is still saving/i);
});

test("pending source transactions cannot become export ready", () => {
  const transaction = {
    Date: "2026-07-25",
    Amount: 42,
    Category: "Office Supplies",
    receipt_url: "receipts/transaction.pdf",
    receipt_verified: true,
    Pending: true,
  };

  const assessment = assessTransactionReadiness(transaction, {
    requireReceipt: true,
    requireReceiptVerification: true,
  });
  assert.equal(assessment.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(assessment.reasons.join(" "), /pending settlement/i);
});

test("unreconciled source items remain categorizable but outside accounting", () => {
  const stagedItem = {
    Date: "2026-07-25",
    Amount: 42,
    Category: "Inventory - Raw Materials",
    receipt_url: "receipts/example.pdf",
    receipt_verified: true,
    AccountingExcluded: true,
  };

  assert.equal(isAccountingExcluded(stagedItem), true);
  const assessment = assessTransactionReadiness(stagedItem, {
    requireReceipt: true,
    requireReceiptVerification: true,
  });
  assert.equal(assessment.state, READINESS_STATES.NEEDS_REVIEW);
  assert.match(assessment.reasons.join(" "), /waiting for its bank match/i);

  const summary = summarizeQueue([stagedItem]);
  assert.equal(summary.totalCount, 1);
  assert.equal(summary.totalCents, 0);
  assert.equal(summary.accountingExcludedCount, 1);
  assert.equal(summary.accountingExcludedCents, 4200);
  assert.equal(summary.treatmentTotalsCents.inventory_asset_until_sold, 0);
  assert.deepEqual(summary.taxYearTotalsCents, {});

  const missingReceiptSummary = summarizeQueue([{
    ...stagedItem,
    receipt_url: "",
    receipt_verified: false,
  }]);
  assert.equal(
    missingReceiptSummary.receiptMissingCount,
    0,
    "receipt queues must not include rows whose receipt actions are held for reconciliation"
  );
});

test("queue summary separates workflow and tax-treatment totals", () => {
  const summary = summarizeQueue([
    {
      Amount: "100.00",
      Date: "2025-12-31",
      Category: "Inventory - Raw Materials",
      receipt_url: "raw-materials.pdf",
    },
    {
      Amount: "25.00",
      Date: "2026-01-02",
      Category: "Advertising & Marketing",
    },
    {
      Amount: "40.00",
      Date: "2026-01-03",
      Category: "SPLIT",
      Splits: [
        { Amount: "30.00", Category: "Inventory - Packaging" },
        { Amount: "10.00", Category: "Shipping Supplies" },
      ],
    },
    {
      Amount: "9.00",
      Date: "2026-01-04",
      Category: "Needs Review",
    },
    {
      Amount: "12.00",
      Date: "2026-01-05",
    },
    {
      Amount: "20.00",
      Date: "2026-01-06",
      Category: "SPLIT",
      Splits: [{ Amount: "15.00", Category: "Office Supplies" }],
    },
  ]);

  assert.equal(summary.totalCount, 6);
  assert.equal(summary.totalCents, 20600);
  assert.equal(summary.counts.export_ready, 3);
  assert.equal(summary.counts.needs_review, 1);
  assert.equal(summary.counts.unprocessed, 1);
  assert.equal(summary.counts.draft_split, 1);
  assert.equal(
    summary.treatmentTotalsCents.inventory_asset_until_sold,
    13000
  );
  assert.equal(summary.treatmentTotalsCents.current_expense, 5000);
  assert.equal(summary.treatmentTotalsCents.review, 2600);
  assert.equal(
    Object.values(summary.treatmentTotalsCents).reduce((sum, cents) => sum + cents, 0),
    summary.totalCents
  );
  assert.deepEqual(summary.taxYearTotalsCents, { 2025: 10000, 2026: 10600 });
  assert.equal(summary.receiptMissingCount, 5);
});
