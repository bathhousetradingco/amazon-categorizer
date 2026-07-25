export type AmazonOrderLineForMatch = {
  order_id: string;
  order_date: string | null;
  amount: number | null;
};

export type PlaidAmazonCandidate = {
  id: string;
  date: string | null;
  amount: number | null;
  name?: string | null;
  merchant_name?: string | null;
  receipt_url?: string | null;
  receipt_verified?: boolean | null;
  receipt_verified_at?: string | null;
  receipt_verified_by?: string | null;
  superseded_by_source?: string | null;
  review_status?: string | null;
  review_note?: string | null;
};

export type AmazonLineReceiptCandidate = {
  id: string;
  amazon_business_order_id?: string | null;
  receipt_url?: string | null;
  receipt_verified?: boolean | null;
  receipt_verified_at?: string | null;
  receipt_verified_by?: string | null;
};

export type AmazonPlaidSupersedeMatch = {
  transaction_id: string;
  order_id: string;
  plaid_amount: number;
  order_amount: number;
  difference: number;
  date_delta_days: number;
};

export type PersistedAmazonPlaidPair = {
  order_id: string;
  transaction_id: string;
};

export type AmazonPlaidSupersedeMode = "off" | "matched" | "all";
export type AmazonPlaidVisibleRepresentation = "amazon_lines";

type AmazonOrderGroup = {
  order_id: string;
  order_date: string;
  amount_cents: number;
};

const MATCH_DATE_WINDOW_DAYS = 14;
const MATCH_TOLERANCE_FLOOR_CENTS = 100;
const MATCH_TOLERANCE_PERCENT = 0.03;

export function resolveAmazonPlaidSupersedeMode(
  configuredMode: unknown,
  legacyBroadEnabled = false,
): AmazonPlaidSupersedeMode {
  if (legacyBroadEnabled) return "all";

  const normalized = String(configuredMode || "").trim().toLowerCase();
  if (normalized === "off" || normalized === "all") return normalized;

  // Matched-only is the safe default. Unknown or missing values must never
  // silently hide every Amazon-looking Plaid transaction.
  return "matched";
}

export function filterAmazonPlaidCandidatesWithoutReceiptEvidence(
  candidates: PlaidAmazonCandidate[],
  matchedReceiptTransactionIds: Iterable<string> = [],
): PlaidAmazonCandidate[] {
  return partitionTransactionsByReceiptEvidence(
    candidates,
    matchedReceiptTransactionIds,
  ).withoutReceiptEvidence;
}

export function partitionTransactionsByReceiptEvidence<
  T extends {
    id: string;
    receipt_url?: string | null;
    receipt_verified?: boolean | null;
    receipt_verified_at?: string | null;
    receipt_verified_by?: string | null;
  },
>(
  transactions: T[],
  matchedReceiptTransactionIds: Iterable<string> = [],
): {
  withReceiptEvidence: T[];
  withoutReceiptEvidence: T[];
} {
  const inboxReceiptTransactionIds = normalizedIdSet(
    matchedReceiptTransactionIds,
  );
  const withReceiptEvidence: T[] = [];
  const withoutReceiptEvidence: T[] = [];

  for (const transaction of transactions) {
    if (
      hasTransactionReceiptEvidence(transaction, inboxReceiptTransactionIds)
    ) {
      withReceiptEvidence.push(transaction);
    } else {
      withoutReceiptEvidence.push(transaction);
    }
  }

  return { withReceiptEvidence, withoutReceiptEvidence };
}

export function hasTransactionReceiptEvidence(
  transaction: {
    id: string;
    receipt_url?: string | null;
    receipt_verified?: boolean | null;
    receipt_verified_at?: string | null;
    receipt_verified_by?: string | null;
  },
  matchedReceiptTransactionIds: Iterable<string> = [],
): boolean {
  const transactionId = String(transaction.id || "").trim();
  if (!transactionId) return false;

  const inboxReceiptTransactionIds = matchedReceiptTransactionIds instanceof Set
    ? matchedReceiptTransactionIds
    : normalizedIdSet(matchedReceiptTransactionIds);

  return (
    inboxReceiptTransactionIds.has(transactionId) ||
    hasText(transaction.receipt_url) ||
    transaction.receipt_verified === true ||
    hasText(transaction.receipt_verified_at) ||
    hasText(transaction.receipt_verified_by)
  );
}

export function amazonOrderIdsWithReceiptEvidence(
  transactions: AmazonLineReceiptCandidate[],
  matchedReceiptTransactionIds: Iterable<string> = [],
): Set<string> {
  const inboxReceiptTransactionIds = normalizedIdSet(
    matchedReceiptTransactionIds,
  );
  const orderIds = new Set<string>();

  for (const transaction of transactions) {
    if (
      !hasTransactionReceiptEvidence(transaction, inboxReceiptTransactionIds)
    ) {
      continue;
    }

    const orderId = String(transaction.amazon_business_order_id || "").trim();
    if (orderId) orderIds.add(orderId);
  }

  return orderIds;
}

export function sourceSupersedePatch(
  source: string,
  supersededAt: string,
): {
  superseded_by_source: string;
  superseded_at: string;
} {
  return {
    superseded_by_source: source,
    superseded_at: supersededAt,
  };
}

export function sourceRestorePatch(): {
  superseded_by_source: null;
  superseded_at: null;
} {
  return {
    superseded_by_source: null,
    superseded_at: null,
  };
}

export function chooseAmazonPlaidVisibleRepresentation(
  _plaidHasReceiptEvidence: boolean,
  _amazonOrderHasReceiptEvidence: boolean,
): AmazonPlaidVisibleRepresentation {
  // Amazon is linked specifically to expose categorizable item-level facts.
  // Receipt evidence on the aggregate bank row is retained for audit, but it
  // never replaces the Amazon lines as the visible representation.
  return "amazon_lines";
}

export function findAmazonPlaidSupersedeMatches(
  candidates: PlaidAmazonCandidate[],
  orderLines: AmazonOrderLineForMatch[],
): AmazonPlaidSupersedeMatch[] {
  const groups = buildAmazonOrderGroups(orderLines);
  const usedOrderIds = new Set<string>();
  const matches: AmazonPlaidSupersedeMatch[] = [];

  for (const candidate of candidates) {
    if (!isLikelyAmazonPlaidTransaction(candidate)) continue;

    const plaidAmountCents = toCents(candidate.amount);
    const plaidDate = parseDateOnly(candidate.date);
    if (plaidAmountCents === null || !plaidDate) continue;

    const options = groups
      .filter((group) => !usedOrderIds.has(group.order_id))
      .map((group) => {
        const dateDeltaDays = Math.abs(
          daysBetween(plaidDate, parseDateOnly(group.order_date)!),
        );
        const differenceCents = Math.abs(plaidAmountCents - group.amount_cents);
        const toleranceCents = Math.max(
          MATCH_TOLERANCE_FLOOR_CENTS,
          Math.round(plaidAmountCents * MATCH_TOLERANCE_PERCENT),
        );
        return {
          group,
          dateDeltaDays,
          differenceCents,
          toleranceCents,
          score: differenceCents + (dateDeltaDays * 10),
        };
      })
      .filter((option) =>
        option.dateDeltaDays <= MATCH_DATE_WINDOW_DAYS &&
        option.differenceCents <= option.toleranceCents
      )
      .sort((a, b) => a.score - b.score);

    const best = options[0];
    if (!best) continue;
    const second = options[1];
    if (second && second.score === best.score) continue;

    usedOrderIds.add(best.group.order_id);
    matches.push({
      transaction_id: candidate.id,
      order_id: best.group.order_id,
      plaid_amount: centsToMoney(plaidAmountCents),
      order_amount: centsToMoney(best.group.amount_cents),
      difference: centsToMoney(best.differenceCents),
      date_delta_days: best.dateDeltaDays,
    });
  }

  return matches;
}

export function findAmazonPlaidSupersedeMatchesWithPersistedPairs(
  candidates: PlaidAmazonCandidate[],
  orderLines: AmazonOrderLineForMatch[],
  persistedPairs: PersistedAmazonPlaidPair[],
): AmazonPlaidSupersedeMatch[] {
  const groups = new Map(
    buildAmazonOrderGroups(orderLines).map((group) => [group.order_id, group]),
  );
  const candidatesById = new Map(
    candidates.map((candidate) => [candidate.id, candidate]),
  );
  const usedOrderIds = new Set<string>();
  const usedTransactionIds = new Set<string>();
  const persistedMatches: AmazonPlaidSupersedeMatch[] = [];

  for (const pair of persistedPairs) {
    const orderId = String(pair.order_id || "").trim();
    const transactionId = String(pair.transaction_id || "").trim();
    if (
      !orderId || !transactionId || usedOrderIds.has(orderId) ||
      usedTransactionIds.has(transactionId)
    ) {
      continue;
    }

    const group = groups.get(orderId);
    const candidate = candidatesById.get(transactionId);
    const plaidAmountCents = toCents(candidate?.amount);
    const plaidDate = parseDateOnly(candidate?.date);
    const orderDate = parseDateOnly(group?.order_date);
    if (
      !group || !candidate || plaidAmountCents === null || !plaidDate ||
      !orderDate
    ) {
      continue;
    }

    usedOrderIds.add(orderId);
    usedTransactionIds.add(transactionId);
    persistedMatches.push({
      transaction_id: transactionId,
      order_id: orderId,
      plaid_amount: centsToMoney(plaidAmountCents),
      order_amount: centsToMoney(group.amount_cents),
      difference: centsToMoney(
        Math.abs(plaidAmountCents - group.amount_cents),
      ),
      date_delta_days: daysBetween(plaidDate, orderDate),
    });
  }

  const newMatches = findAmazonPlaidSupersedeMatches(
    candidates.filter((candidate) => !usedTransactionIds.has(candidate.id)),
    orderLines.filter((line) => !usedOrderIds.has(line.order_id)),
  );
  return [...persistedMatches, ...newMatches];
}

function buildAmazonOrderGroups(
  orderLines: AmazonOrderLineForMatch[],
): AmazonOrderGroup[] {
  const groups = new Map<string, AmazonOrderGroup>();

  for (const line of orderLines) {
    const orderId = String(line.order_id || "").trim();
    const orderDate = toDateOnly(line.order_date);
    const amountCents = toCents(line.amount);
    if (!orderId || !orderDate || amountCents === null || amountCents <= 0) {
      continue;
    }

    const current = groups.get(orderId) || {
      order_id: orderId,
      order_date: orderDate,
      amount_cents: 0,
    };
    current.amount_cents += amountCents;
    if (orderDate < current.order_date) current.order_date = orderDate;
    groups.set(orderId, current);
  }

  return Array.from(groups.values()).filter((group) => group.amount_cents > 0);
}

function isLikelyAmazonPlaidTransaction(
  transaction: PlaidAmazonCandidate,
): boolean {
  const name = normalizeText(transaction.name);
  const merchant = normalizeText(transaction.merchant_name);
  return `${name} ${merchant}`.includes("amazon");
}

function normalizeText(value: unknown): string {
  return String(value || "").trim().toLowerCase();
}

function normalizedIdSet(ids: Iterable<string>): Set<string> {
  return new Set(
    Array.from(ids, (id) => String(id || "").trim()).filter(Boolean),
  );
}

function hasText(value: unknown): boolean {
  return String(value || "").trim().length > 0;
}

function toDateOnly(value: unknown): string {
  const parsed = parseDateOnly(value);
  return parsed ? parsed.toISOString().slice(0, 10) : "";
}

function parseDateOnly(value: unknown): Date | null {
  const date = new Date(`${String(value || "").slice(0, 10)}T00:00:00Z`);
  return Number.isNaN(date.getTime()) ? null : date;
}

function daysBetween(left: Date, right: Date): number {
  return Math.round(Math.abs(left.getTime() - right.getTime()) / 86400000);
}

function toCents(value: unknown): number | null {
  const amount = Math.abs(Number(value));
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

function centsToMoney(cents: number): number {
  return Math.round(cents) / 100;
}
