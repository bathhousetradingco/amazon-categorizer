export type PendingReceiptRow = {
  id: string;
  user_id?: string | null;
  receipt_url?: string | null;
  merchant_name?: string | null;
  purchase_date?: string | null;
  amount?: number | string | null;
  created_at?: string | null;
};

export type TransactionRow = {
  id: string;
  user_id?: string | null;
  receipt_url?: string | null;
  date?: string | null;
  amount?: number | string | null;
  name?: string | null;
  merchant_name?: string | null;
  superseded_at?: string | null;
};

export type PendingReceiptMatch = {
  pending_receipt_id: string;
  transaction_id: string;
  score: number;
  reasons: string[];
};

type MatchPendingReceiptsResult = {
  matched: number;
  matches: PendingReceiptMatch[];
  errors: Array<{ phase: string; message: string }>;
};

type CandidateScore = {
  score: number;
  reasons: string[];
};

const MAX_AMOUNT_DIFFERENCE_CENTS = 2;
const MAX_DATE_DISTANCE_DAYS = 4;
const MIN_AUTO_MATCH_SCORE = 80;
const MIN_AMBIGUITY_MARGIN = 10;
const DAY_MS = 24 * 60 * 60 * 1000;
const PENDING_RECEIPT_PAGE_SIZE = 100;
const MAX_PENDING_RECEIPTS_PER_RUN = 10_000;

const MERCHANT_NOISE_TOKENS = new Set([
  "ach",
  "card",
  "co",
  "company",
  "debit",
  "inc",
  "llc",
  "market",
  "marketplace",
  "mkt",
  "online",
  "pos",
  "purchase",
  "store",
  "supercenter",
  "the",
]);

export function scorePendingReceiptCandidate(
  receipt: PendingReceiptRow,
  transaction: TransactionRow,
): CandidateScore | null {
  if (!receipt?.id || !transaction?.id) return null;
  if (
    receipt.user_id && transaction.user_id &&
    receipt.user_id !== transaction.user_id
  ) {
    return null;
  }
  if (transaction.receipt_url || transaction.superseded_at) return null;

  const receiptAmountCents = toCents(receipt.amount);
  const transactionAmountCents = toCents(transaction.amount);
  const receiptDateDay = parseDateDay(receipt.purchase_date);
  const transactionDateDay = parseDateDay(transaction.date);
  const hasReceiptDate = String(receipt.purchase_date || "").trim() !== "";
  const receiptMerchant = String(receipt.merchant_name || "").trim();

  let score = 0;
  const reasons: string[] = [];

  if (hasReceiptDate && receiptDateDay === null) {
    return null;
  }
  if (receiptAmountCents === null) {
    return null;
  }
  if (transactionAmountCents === null) return null;

  const amountDifference = Math.abs(
    receiptAmountCents - transactionAmountCents,
  );
  if (amountDifference > MAX_AMOUNT_DIFFERENCE_CENTS) return null;
  score += amountDifference === 0 ? 50 : 46;
  reasons.push(amountDifference === 0 ? "amount exact" : "amount within cents");

  if (receiptDateDay !== null) {
    if (transactionDateDay === null) return null;
    const dateDistance = Math.abs(receiptDateDay - transactionDateDay);
    if (dateDistance > MAX_DATE_DISTANCE_DAYS) return null;
    const dateScore = [30, 24, 18, 12, 8][dateDistance] ?? 0;
    score += dateScore;
    reasons.push(
      dateDistance === 0 ? "date exact" : `date ${dateDistance}d apart`,
    );
  }

  if (receiptMerchant) {
    const merchant = scoreMerchant(receiptMerchant, transaction);
    if (merchant.score <= 0 && receiptDateDay === null) return null;
    score += merchant.score;
    if (merchant.reason) reasons.push(merchant.reason);
  } else if (receiptDateDay === null) {
    return null;
  }

  return { score, reasons };
}

export function findPendingReceiptMatches(
  pendingReceipts: PendingReceiptRow[],
  transactions: TransactionRow[],
): PendingReceiptMatch[] {
  const matches: PendingReceiptMatch[] = [];
  const usedTransactionIds = new Set<string>();

  for (const receipt of [...pendingReceipts].sort(comparePendingReceipts)) {
    const candidates = transactions
      .filter((transaction) => !usedTransactionIds.has(transaction.id))
      .map((transaction) => ({
        transaction,
        candidate: scorePendingReceiptCandidate(receipt, transaction),
      }))
      .filter((
        entry,
      ): entry is { transaction: TransactionRow; candidate: CandidateScore } =>
        !!entry.candidate
      )
      .sort((a, b) => b.candidate.score - a.candidate.score);

    const best = candidates[0];
    if (!best || best.candidate.score < MIN_AUTO_MATCH_SCORE) continue;

    const second = candidates[1];
    if (
      second &&
      best.candidate.score - second.candidate.score < MIN_AMBIGUITY_MARGIN
    ) {
      continue;
    }

    usedTransactionIds.add(best.transaction.id);
    matches.push({
      pending_receipt_id: receipt.id,
      transaction_id: best.transaction.id,
      score: best.candidate.score,
      reasons: best.candidate.reasons,
    });
  }

  return matches;
}

export async function matchPendingReceiptsForUser(
  supabase: any,
  userId: string,
): Promise<MatchPendingReceiptsResult> {
  const result: MatchPendingReceiptsResult = {
    matched: 0,
    matches: [],
    errors: [],
  };
  if (!userId) return result;

  const pendingReceiptResult = await loadPendingReceiptCandidates(
    supabase,
    userId,
  );
  if (pendingReceiptResult.error) {
    if (!isMissingPendingReceiptsTableError(pendingReceiptResult.error)) {
      result.errors.push({
        phase: "pending_receipts_select",
        message: pendingReceiptResult.error.message ||
          JSON.stringify(pendingReceiptResult.error),
      });
    }
    return result;
  }

  const pendingReceipts = pendingReceiptResult.rows;
  if (pendingReceiptResult.limitReached) {
    result.errors.push({
      phase: "pending_receipts_limit",
      message:
        `Pending receipt matching stopped at the explicit safety cap of ${MAX_PENDING_RECEIPTS_PER_RUN} receipts.`,
    });
  }

  if (!pendingReceipts?.length) return result;

  const { data: transactions, error: transactionError } = await supabase
    .from("transactions")
    .select(
      "id,user_id,date,amount,name,merchant_name,receipt_url,superseded_at",
    )
    .eq("user_id", userId)
    .is("receipt_url", null)
    .order("date", { ascending: false })
    .limit(1000);

  if (transactionError) {
    result.errors.push({
      phase: "transactions_select",
      message: transactionError.message || JSON.stringify(transactionError),
    });
    return result;
  }

  const matches = findPendingReceiptMatches(
    pendingReceipts as PendingReceiptRow[],
    transactions as TransactionRow[],
  );

  const pendingById = new Map(
    (pendingReceipts as PendingReceiptRow[]).map((
      receipt,
    ) => [receipt.id, receipt]),
  );

  for (const match of matches) {
    const receipt = pendingById.get(match.pending_receipt_id);
    if (!receipt?.receipt_url) continue;

    const { data: attached, error: updateTransactionError } = await supabase
      .rpc("match_pending_receipt_to_transaction", {
        p_user_id: userId,
        p_pending_receipt_id: match.pending_receipt_id,
        p_transaction_id: match.transaction_id,
        p_match_score: match.score,
        p_match_note: match.reasons.join("; "),
      });

    if (updateTransactionError) {
      result.errors.push({
        phase: "transaction_update",
        message: updateTransactionError.message ||
          JSON.stringify(updateTransactionError),
      });
      continue;
    }

    if (attached !== true) continue;

    result.matched += 1;
    result.matches.push(match);
  }

  return result;
}

async function loadPendingReceiptCandidates(
  supabase: any,
  userId: string,
): Promise<{
  rows: PendingReceiptRow[];
  error: any;
  limitReached: boolean;
}> {
  const rows: PendingReceiptRow[] = [];
  let offset = 0;

  while (rows.length <= MAX_PENDING_RECEIPTS_PER_RUN) {
    const pageEnd = Math.min(
      offset + PENDING_RECEIPT_PAGE_SIZE - 1,
      MAX_PENDING_RECEIPTS_PER_RUN,
    );
    const requestedPageSize = pageEnd - offset + 1;
    const { data, error } = await supabase
      .from("pending_receipts")
      .select(
        "id,user_id,receipt_url,merchant_name,purchase_date,amount,created_at",
      )
      .eq("user_id", userId)
      .eq("status", "pending")
      .order("created_at", { ascending: true })
      .order("id", { ascending: true })
      .range(offset, pageEnd);

    if (error) {
      return { rows: [], error, limitReached: false };
    }

    const page = Array.isArray(data) ? data as PendingReceiptRow[] : [];
    const remainingCapacity = Math.max(
      0,
      MAX_PENDING_RECEIPTS_PER_RUN - rows.length,
    );
    rows.push(...page.slice(0, remainingCapacity));

    if (page.length > remainingCapacity) {
      return { rows, error: null, limitReached: true };
    }
    if (page.length < requestedPageSize) {
      return { rows, error: null, limitReached: false };
    }

    offset += page.length;
  }

  return { rows, error: null, limitReached: true };
}

function comparePendingReceipts(
  a: PendingReceiptRow,
  b: PendingReceiptRow,
): number {
  const createdAtOrder = String(a.created_at || "").localeCompare(
    String(b.created_at || ""),
  );
  if (createdAtOrder !== 0) return createdAtOrder;
  return String(a.id || "").localeCompare(String(b.id || ""));
}

function isMissingPendingReceiptsTableError(error: any): boolean {
  const message = `${error?.code || ""} ${error?.message || ""}`.toLowerCase();
  return message.includes("42p01") ||
    message.includes("pending_receipts") && message.includes("does not exist");
}

function toCents(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  if (!Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

function parseDateDay(value: unknown): number | null {
  const match = String(value || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (
    !Number.isInteger(year) || !Number.isInteger(month) ||
    !Number.isInteger(day)
  ) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }

  return Math.floor(date.getTime() / DAY_MS);
}

function scoreMerchant(
  receiptMerchant: string,
  transaction: TransactionRow,
): { score: number; reason: string } {
  const receiptText = normalizeMerchantText(receiptMerchant);
  const transactionText = normalizeMerchantText(
    `${transaction.merchant_name || ""} ${transaction.name || ""}`,
  );
  if (!receiptText || !transactionText) return { score: 0, reason: "" };

  if (receiptText.length >= 4 && transactionText.includes(receiptText)) {
    return { score: 30, reason: "merchant contains receipt merchant" };
  }
  if (transactionText.length >= 4 && receiptText.includes(transactionText)) {
    return { score: 30, reason: "merchant contains transaction merchant" };
  }

  const receiptTokens = tokenizeMerchant(receiptText);
  const transactionTokens = new Set(tokenizeMerchant(transactionText));
  if (!receiptTokens.length || !transactionTokens.size) {
    return { score: 0, reason: "" };
  }

  const overlap = receiptTokens.filter((token) => transactionTokens.has(token));
  if (!overlap.length) return { score: 0, reason: "" };

  const overlapRatio = overlap.length / receiptTokens.length;
  const score = Math.min(30, 14 + Math.round(overlapRatio * 16));
  return { score, reason: "merchant token overlap" };
}

function normalizeMerchantText(value: unknown): string {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/\bsam['\u2019]?s\b/g, "sams")
    .replace(/\bwal-mart\b/g, "walmart")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenizeMerchant(value: string): string[] {
  return value
    .split(" ")
    .map((token) => token.trim())
    .filter((token) => token.length >= 2 && !MERCHANT_NOISE_TOKENS.has(token));
}
