(function attachAppDomain(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  if (root) {
    root.AppDomain = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function createAppDomain() {
  "use strict";

  const READINESS_STATES = Object.freeze({
    UNPROCESSED: "unprocessed",
    DRAFT_SPLIT: "draft_split",
    NEEDS_REVIEW: "needs_review",
    EXPORT_READY: "export_ready",
  });

  const TAX_TREATMENTS = Object.freeze({
    INVENTORY_ASSET_UNTIL_SOLD: "inventory_asset_until_sold",
    CURRENT_EXPENSE: "current_expense",
    REVIEW: "review",
  });

  const CATEGORY_ALIASES = Object.freeze({
    "COGS - Ingredients": "Inventory - Raw Materials",
    "COGS - Packaging": "Inventory - Packaging",
    "COGS - Resale Inventory": "Inventory - Resale",
    "COGS - Resell Inventory": "Inventory - Resale",
    "COGS - Shipping from Suppliers": "Inventory - Freight In",
    "COGS - Production Supplies": "Production Supplies",
    Software: "Software & Subscriptions",
    Advertising: "Advertising & Marketing",
    Gas: "Vehicle / Fuel",
    Fuel: "Vehicle / Fuel",
    Equipment: "Equipment & Fixed Assets",
    Meals: "Meals & Refreshments",
    Meal: "Meals & Refreshments",
    "Other Interest": "Interest Expense",
    "Office / Admin": "Office Supplies",
    "NO CATEGORY": "Needs Review",
    "Merchant Processing Fees": "Commissions & Merchant Fees",
    "Bank Service Fees": "Bank Fees",
    "Line Items": "Sales Tax Paid",
  });

  const INVENTORY_CATEGORIES = new Set([
    "Inventory - Raw Materials",
    "Inventory - Packaging",
    "Inventory - Resale",
    "Inventory - Freight In",
  ]);

  const CURRENT_EXPENSE_CATEGORIES = new Set([
    "Shipping Supplies",
    "Shipping to Customers",
    "Advertising & Marketing",
    "Commissions & Merchant Fees",
    "Bank Fees",
    "Software & Subscriptions",
    "Insurance",
    "Utilities",
    "Office Supplies",
    "Professional Services",
    "Taxes & Licenses",
    "Interest Expense",
  ]);

  const REVIEW_CATEGORIES = new Set([
    "Production Supplies",
    "Equipment & Fixed Assets",
    "Meals & Refreshments",
    "Vehicle / Fuel",
    "Sales Tax Paid",
    "Needs Review",
  ]);

  const INVENTORY_COST_BUCKETS = Object.freeze({
    "Inventory - Raw Materials": Object.freeze({
      bucket: "raw_materials",
      scheduleCLine: "Schedule C Part III, line 36",
    }),
    "Inventory - Packaging": Object.freeze({
      bucket: "product_packaging",
      scheduleCLine: "Schedule C Part III, line 39",
    }),
    "Inventory - Resale": Object.freeze({
      bucket: "resale_merchandise",
      scheduleCLine: "Schedule C Part III, line 36",
    }),
    "Inventory - Freight In": Object.freeze({
      bucket: "freight_in",
      scheduleCLine: "Schedule C Part III, line 39",
    }),
  });

  function normalizeCategoryName(value) {
    const name = String(value == null ? "" : value).trim();
    return CATEGORY_ALIASES[name] || name;
  }

  /**
   * Converts a currency amount to integer cents without relying on binary
   * floating-point multiplication. Invalid or blank values intentionally
   * become zero so queue summaries remain deterministic.
   */
  function moneyToCents(value) {
    if (value == null || value === "") return 0;
    if (typeof value === "bigint") return toSafeInteger(value * 100n);

    let source = String(value).trim();
    if (!source) return 0;

    let negative = false;
    if (/^\(.*\)$/.test(source)) {
      negative = true;
      source = source.slice(1, -1);
    }

    source = source.replace(/[$,\s]/g, "");
    const match = source.match(/^([+-])?(\d*)(?:\.(\d*))?$/);

    if (!match || (!match[2] && !match[3])) {
      const numericValue = Number(source);
      if (!Number.isFinite(numericValue)) return 0;
      return Math.round((numericValue + Math.sign(numericValue) * Number.EPSILON) * 100);
    }

    if (match[1] === "-") negative = !negative;
    const whole = BigInt(match[2] || "0");
    const fraction = match[3] || "";
    const hundredths = BigInt((fraction + "00").slice(0, 2));
    const shouldRoundUp = Number((fraction + "000").charAt(2)) >= 5;
    let cents = (whole * 100n) + hundredths + (shouldRoundUp ? 1n : 0n);
    if (negative) cents *= -1n;
    return toSafeInteger(cents);
  }

  function toSafeInteger(value) {
    const numberValue = Number(value);
    if (!Number.isSafeInteger(numberValue)) {
      throw new RangeError("Currency value exceeds JavaScript's safe integer range.");
    }
    return numberValue;
  }

  function centsToAmount(cents) {
    const value = Number(cents);
    if (!Number.isSafeInteger(value)) return 0;
    return value / 100;
  }

  /**
   * Allocates an integer number of cents proportionally. Largest remainders
   * receive the leftover pennies, so the returned values always sum exactly.
   */
  function allocateCents(totalCents, weights) {
    const total = Number(totalCents);
    if (!Number.isSafeInteger(total)) {
      throw new TypeError("totalCents must be a safe integer.");
    }
    if (!Array.isArray(weights) || !weights.length) return [];

    const normalizedWeights = weights.map((weight) => {
      const numericWeight = Number(weight);
      if (!Number.isFinite(numericWeight) || numericWeight < 0) {
        throw new TypeError("Allocation weights must be finite, non-negative numbers.");
      }
      return numericWeight;
    });
    const weightTotal = normalizedWeights.reduce((sum, weight) => sum + weight, 0);
    if (weightTotal <= 0) {
      throw new RangeError("At least one allocation weight must be greater than zero.");
    }

    const sign = total < 0 ? -1 : 1;
    const absoluteTotal = Math.abs(total);
    const shares = normalizedWeights.map((weight, index) => {
      const exact = (absoluteTotal * weight) / weightTotal;
      return {
        index,
        cents: Math.floor(exact),
        remainder: exact - Math.floor(exact),
      };
    });

    let remaining = absoluteTotal - shares.reduce((sum, share) => sum + share.cents, 0);
    const remainderOrder = shares
      .slice()
      .sort((left, right) => right.remainder - left.remainder || left.index - right.index);
    for (let index = 0; index < remaining; index += 1) {
      remainderOrder[index % remainderOrder.length].cents += 1;
    }

    return shares
      .sort((left, right) => left.index - right.index)
      .map((share) => share.cents * sign);
  }

  function getAmountValue(value) {
    if (value && typeof value === "object") {
      if (Object.prototype.hasOwnProperty.call(value, "Amount")) return value.Amount;
      if (Object.prototype.hasOwnProperty.call(value, "amount")) return value.amount;
    }
    return value;
  }

  function calculateSplitBalance(transactionAmount, splits) {
    const totalCents = moneyToCents(getAmountValue(transactionAmount));
    const splitCents = Array.isArray(splits)
      ? splits.map((split) => moneyToCents(getAmountValue(split)))
      : [];
    const allocatedCents = splitCents.reduce((sum, cents) => sum + cents, 0);
    const balanceCents = totalCents - allocatedCents;

    return Object.freeze({
      totalCents,
      splitCents: Object.freeze(splitCents),
      allocatedCents,
      balanceCents,
      isBalanced: balanceCents === 0,
      isUnderAllocated: Math.abs(allocatedCents) < Math.abs(totalCents),
      isOverAllocated: Math.abs(allocatedCents) > Math.abs(totalCents),
    });
  }

  /**
   * Returns the tax year represented by a transaction's own date. It never
   * substitutes the current calendar year, because that would silently move
   * historical purchases into the wrong tax period.
   */
  function deriveTaxYear(transactionOrDate) {
    const value = transactionOrDate && typeof transactionOrDate === "object"
      ? transactionOrDate.Date
        || transactionOrDate.date
        || transactionOrDate.TransactionDate
        || transactionOrDate.transaction_date
      : transactionOrDate;
    if (value == null || value === "") return null;

    const source = String(value).trim();
    const isoMatch = source.match(/^(\d{4})-(\d{2})-(\d{2})(?:T|$)/);
    if (isoMatch) {
      const year = Number(isoMatch[1]);
      const month = Number(isoMatch[2]);
      const day = Number(isoMatch[3]);
      const validDate = new Date(Date.UTC(year, month - 1, day));
      if (
        validDate.getUTCFullYear() === year
        && validDate.getUTCMonth() === month - 1
        && validDate.getUTCDate() === day
      ) {
        return year;
      }
      return null;
    }

    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.getFullYear();
  }

  function parseDateOnlyAsUtc(value) {
    const source = String(value == null ? "" : value).trim();
    const match = source.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!match) return null;

    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      parsed.getUTCFullYear() !== year
      || parsed.getUTCMonth() !== month - 1
      || parsed.getUTCDate() !== day
    ) {
      return null;
    }
    return parsed;
  }

  /**
   * Inventory purchases are inputs to the eventual COGS calculation. They are
   * deliberately classified as assets until sold/consumed, never as an
   * immediate deductible expense or already-recognized COGS.
   */
  function classifyCategoryTaxTreatment(categoryName) {
    const category = normalizeCategoryName(categoryName);

    if (INVENTORY_CATEGORIES.has(category)) {
      const inventoryCost = INVENTORY_COST_BUCKETS[category];
      return Object.freeze({
        category,
        treatment: TAX_TREATMENTS.INVENTORY_ASSET_UNTIL_SOLD,
        taxGroup: "inventory_cogs_input",
        inventoryCostBucket: inventoryCost.bucket,
        scheduleCLine: inventoryCost.scheduleCLine,
        feedsCogs: true,
        isCurrentDeductibleExpense: false,
        recognition: "Recognize through the period-end inventory and COGS calculation when sold or consumed.",
      });
    }

    if (CURRENT_EXPENSE_CATEGORIES.has(category)) {
      return Object.freeze({
        category,
        treatment: TAX_TREATMENTS.CURRENT_EXPENSE,
        taxGroup: "operating_expense",
        feedsCogs: false,
        isCurrentDeductibleExpense: true,
        recognition: "Current-period business expense, subject to ordinary substantiation and tax review.",
      });
    }

    return Object.freeze({
      category: category || "Needs Review",
      treatment: TAX_TREATMENTS.REVIEW,
      taxGroup: "review",
      feedsCogs: false,
      isCurrentDeductibleExpense: false,
      recognition: REVIEW_CATEGORIES.has(category)
        ? "Review the category-specific tax treatment before export."
        : "No approved tax treatment is mapped for this category.",
    });
  }

  function getTransactionCategory(transaction) {
    return transaction && (
      transaction.Category
      || transaction.category
    );
  }

  function getTransactionSplits(transaction) {
    const splits = transaction && (transaction.Splits || transaction.splits);
    return Array.isArray(splits) ? splits : [];
  }

  function isValidSplitAllocation(split) {
    return moneyToCents(getAmountValue(split)) > 0;
  }

  function hasReceipt(transaction) {
    if (!transaction) return false;
    return Boolean(
      transaction.receipt_url
      || transaction.receiptUrl
      || transaction.ReceiptUrl
      || transaction["Receipt Attached"] === "Yes"
      || transaction.receipt_attached === true
    );
  }

  function isReceiptVerified(transaction) {
    if (!transaction) return false;
    const value = transaction.receipt_verified
      ?? transaction.receiptVerified
      ?? transaction.ReceiptVerified;
    if (value === true) return true;
    return ["verified", "approved", "matched"].includes(String(value || "").trim().toLowerCase());
  }

  function isReceiptVerificationPending(transaction) {
    if (!transaction) return false;
    return transaction.ReceiptVerificationPending === true
      || transaction.receipt_verification_pending === true
      || transaction.ReceiptMutationPending === true
      || transaction.receipt_mutation_pending === true;
  }

  function isAccountingExcluded(transaction) {
    return transaction?.AccountingExcluded === true
      || transaction?.accounting_excluded === true;
  }

  function hasExplicitReviewFlag(transaction) {
    const values = getReviewStatusValues(transaction);
    const accepted = new Set([
      "deductible",
      "inventory / cogs input",
      "approved",
      "verified",
      "ready",
      "complete",
    ]);
    return values.some((value) => !accepted.has(value));
  }

  function getReviewStatusValues(transaction) {
    if (!transaction) return [];
    return [
      transaction.ReviewStatus,
      transaction.review_status,
      transaction.DeductionStatus,
      transaction.deduction_status,
    ]
      .filter((value) => value != null && String(value).trim())
      .map((value) => String(value).trim().toLowerCase());
  }

  function hasTaxTreatmentStatusConflict(transaction, treatment) {
    const values = getReviewStatusValues(transaction);
    if (!values.length) return false;
    if (
      treatment.treatment === TAX_TREATMENTS.INVENTORY_ASSET_UNTIL_SOLD
      && values.includes("deductible")
    ) {
      return true;
    }
    if (
      treatment.treatment !== TAX_TREATMENTS.INVENTORY_ASSET_UNTIL_SOLD
      && values.includes("inventory / cogs input")
    ) {
      return true;
    }
    return false;
  }

  function assessTransactionReadiness(transaction, options) {
    const settings = {
      requireReceipt: false,
      requireReceiptVerification: false,
      ...options,
    };
    const splits = getTransactionSplits(transaction);
    const category = normalizeCategoryName(getTransactionCategory(transaction));
    const isSplit = splits.length > 0 || category === "SPLIT";
    const reasons = [];
    let balance = null;
    let treatments = [];
    const accountingExclusionReason = isAccountingExcluded(transaction)
      ? "Source item is visible for categorization but excluded from accounting until reconciliation is complete."
      : "";

    if (isSplit) {
      balance = calculateSplitBalance(getAmountValue(transaction), splits);
      if (!splits.length) reasons.push("Split transaction has no allocations.");
      if (splits.length && splits.some((split) => !isValidSplitAllocation(split))) {
        reasons.push("Every split allocation must be a valid amount greater than zero.");
      }
      if (splits.length && !balance.isBalanced) {
        reasons.push(`Split allocations are out of balance by ${balance.balanceCents} cents.`);
      }

      treatments = splits.map((split) => classifyCategoryTaxTreatment(
        split && (split.Category || split.category)
      ));
      if (treatments.some((treatment) => !treatment.category || treatment.category === "Needs Review")) {
        reasons.push("One or more split allocations do not have a final category.");
      }

      if (reasons.length) {
        return readinessAssessment(
          READINESS_STATES.DRAFT_SPLIT,
          accountingExclusionReason ? [...reasons, accountingExclusionReason] : reasons,
          balance,
          treatments,
          transaction
        );
      }
    } else if (!category) {
      return readinessAssessment(
        READINESS_STATES.UNPROCESSED,
        [
          "Transaction does not have a category.",
          ...(accountingExclusionReason ? [accountingExclusionReason] : []),
        ],
        balance,
        treatments,
        transaction
      );
    } else {
      treatments = [classifyCategoryTaxTreatment(category)];
    }

    if (accountingExclusionReason) reasons.push(accountingExclusionReason);
    if (deriveTaxYear(transaction) === null) {
      reasons.push("Transaction date is missing or invalid; book year cannot be determined.");
    }
    if (moneyToCents(getAmountValue(transaction)) <= 0) {
      reasons.push("Purchase amount must be greater than zero.");
    }
    if (
      transaction?.Pending === true ||
      transaction?.pending === true ||
      transaction?.SourcePending === true
    ) {
      reasons.push("Source transaction is still pending settlement.");
    }
    if (treatments.some((tax) => tax.treatment === TAX_TREATMENTS.REVIEW)) {
      reasons.push("Category-specific tax treatment requires review.");
    }
    if (
      splits.some((split, index) =>
        hasTaxTreatmentStatusConflict(split, treatments[index])
      )
    ) {
      reasons.push("One or more split deduction statuses conflicts with its category tax treatment.");
    }
    if (
      !splits.length
      && treatments[0]
      && hasTaxTreatmentStatusConflict(transaction, treatments[0])
    ) {
      reasons.push("Deduction status conflicts with the category tax treatment.");
    }
    if (splits.some((split) => hasExplicitReviewFlag(split))) {
      reasons.push("One or more split allocations has an unresolved review or deduction status.");
    }
    if (hasExplicitReviewFlag(transaction)) {
      reasons.push("Transaction has an unresolved review or deduction status.");
    }
    if (
      transaction?.CategorySavePending === true
      || transaction?.category_save_pending === true
    ) {
      reasons.push("Category change is still saving.");
    }
    if (settings.requireReceipt && !hasReceipt(transaction)) {
      reasons.push("Receipt is required but not attached.");
    }
    if (isReceiptVerificationPending(transaction)) {
      reasons.push("Receipt verification change is still saving.");
    }
    if (settings.requireReceiptVerification && !isReceiptVerified(transaction)) {
      reasons.push("Receipt has not been verified.");
    }

    return readinessAssessment(
      reasons.length ? READINESS_STATES.NEEDS_REVIEW : READINESS_STATES.EXPORT_READY,
      reasons,
      balance,
      treatments,
      transaction
    );
  }

  function readinessAssessment(state, reasons, balance, treatments, transaction) {
    return Object.freeze({
      state,
      reasons: Object.freeze(reasons.slice()),
      balance,
      treatments: Object.freeze(treatments.slice()),
      taxYear: deriveTaxYear(transaction),
    });
  }

  function getTransactionReadiness(transaction, options) {
    return assessTransactionReadiness(transaction, options).state;
  }

  function summarizeQueue(transactions, options) {
    const rows = Array.isArray(transactions) ? transactions : [];
    const counts = createReadinessBuckets();
    const totalsCents = createReadinessBuckets();
    const treatmentTotalsCents = {
      [TAX_TREATMENTS.INVENTORY_ASSET_UNTIL_SOLD]: 0,
      [TAX_TREATMENTS.CURRENT_EXPENSE]: 0,
      [TAX_TREATMENTS.REVIEW]: 0,
    };
    const taxYearTotalsCents = {};
    let receiptMissingCount = 0;
    let accountingExcludedCount = 0;
    let accountingExcludedCents = 0;

    rows.forEach((transaction) => {
      const assessment = assessTransactionReadiness(transaction, options);
      const transactionCents = moneyToCents(getAmountValue(transaction));
      counts[assessment.state] += 1;
      if (isAccountingExcluded(transaction)) {
        accountingExcludedCount += 1;
        accountingExcludedCents += transactionCents;
        return;
      }
      if (!hasReceipt(transaction)) receiptMissingCount += 1;
      totalsCents[assessment.state] += transactionCents;

      const taxYear = assessment.taxYear;
      if (taxYear != null) {
        taxYearTotalsCents[taxYear] = (taxYearTotalsCents[taxYear] || 0) + transactionCents;
      }

      const splits = getTransactionSplits(transaction);
      if (splits.length) {
        if (splits.some((split) => !isValidSplitAllocation(split))) {
          // Do not let compensating negative/zero allocations distort tax
          // buckets even when their net happens to equal the purchase.
          treatmentTotalsCents[TAX_TREATMENTS.REVIEW] += transactionCents;
        } else {
          splits.forEach((split) => {
            const treatment = classifyCategoryTaxTreatment(split.Category || split.category);
            treatmentTotalsCents[treatment.treatment] += moneyToCents(getAmountValue(split));
          });
          // Keep treatment totals reconciled to the source transaction. Any
          // unallocated (or overallocated) split balance remains in review
          // instead of disappearing into a misleading category total.
          treatmentTotalsCents[TAX_TREATMENTS.REVIEW] += calculateSplitBalance(
            getAmountValue(transaction),
            splits
          ).balanceCents;
        }
      } else {
        const treatment = classifyCategoryTaxTreatment(getTransactionCategory(transaction));
        treatmentTotalsCents[treatment.treatment] += transactionCents;
      }
    });

    return Object.freeze({
      totalCount: rows.length,
      totalCents: rows.reduce(
        (sum, transaction) => sum + (
          isAccountingExcluded(transaction)
            ? 0
            : moneyToCents(getAmountValue(transaction))
        ),
        0
      ),
      counts: Object.freeze(counts),
      totalsCents: Object.freeze(totalsCents),
      treatmentTotalsCents: Object.freeze(treatmentTotalsCents),
      taxYearTotalsCents: Object.freeze(taxYearTotalsCents),
      receiptMissingCount,
      accountingExcludedCount,
      accountingExcludedCents,
    });
  }

  function createReadinessBuckets() {
    return {
      [READINESS_STATES.UNPROCESSED]: 0,
      [READINESS_STATES.DRAFT_SPLIT]: 0,
      [READINESS_STATES.NEEDS_REVIEW]: 0,
      [READINESS_STATES.EXPORT_READY]: 0,
    };
  }

  return Object.freeze({
    READINESS_STATES,
    TAX_TREATMENTS,
    normalizeCategoryName,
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
  });
});
