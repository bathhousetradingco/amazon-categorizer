import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "https://esm.sh/@supabase/supabase-js@2";
import { enforceAiUsageLimit } from "../_shared/ai-usage.ts";
import { fetchWithTimeout } from "../_shared/fetch.ts";
import {
  corsHeaders,
  HttpError,
  jsonResponse,
  parseJsonBody,
  toHttpError,
} from "../_shared/http.ts";
import {
  dedupeItemNumbers,
  extractItemNumbersFromLineItems,
  isLikelyLineItem,
} from "./line-item-parser.ts";
import { normalizeModelReceiptItems } from "./model-line-items.ts";
import { resolveProductNames } from "./product-name-resolver.ts";
import { authorizeOwnedReceiptPath } from "./receipt-authorization.ts";
import {
  estimatePdfPageCount,
  extractFilename,
  inferReceiptMimeType,
  isPdfReceipt,
  isSupportedReceiptMimeType,
  isUnsupportedReceiptMimeType,
  MAX_RECEIPT_FILE_BYTES,
  MAX_RECEIPT_PDF_PAGES,
  sniffReceiptMimeType,
  unwrapStoredDataUrl,
} from "./receipt-file.ts";
import { parseReceiptByMerchant } from "./receipt-parser.ts";
import {
  completeReceiptTotals,
  parseReceiptInstantSavingsTotal,
  parseReceiptTotals,
} from "./receipt-totals.ts";
import { validateReceiptMathByMerchant } from "./receipt-validator.ts";

const SUPABASE_URL = Deno.env.get("SUPABASE_URL")!;
const SUPABASE_ANON_KEY = Deno.env.get("SUPABASE_ANON_KEY")!;
const SUPABASE_SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
const OPENAI_API_KEY = Deno.env.get("OPENAI_API_KEY") || "";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  try {
    const user = await requireUser(req);
    const body = await parseJsonBody(req);
    const transactionId = String(body.transaction_id || "").trim();
    const payloadReceiptUrl = String(
      body.receipt_url || body.receipt_path || "",
    ).trim();

    if (!transactionId) {
      throw new HttpError(400, "Missing transaction_id");
    }

    const serviceClient = createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY);
    const transactionContext = await getUserTransactionContext(
      serviceClient,
      transactionId,
      user.id,
    );
    const receiptPath = await authorizeOwnedReceiptPath(serviceClient, {
      storedReceiptUrl: transactionContext.receipt_url,
      suppliedReceiptUrl: payloadReceiptUrl,
      transactionId,
      userId: user.id,
    });

    await enforceAiUsageLimit(serviceClient, user.id, {
      operation: "analyze-receipt",
      burstLimit: 6,
      dailyLimit: 100,
    });

    const signedUrl = await createReceiptSignedUrl(serviceClient, receiptPath);
    const extraction = await extractReceiptData(signedUrl, receiptPath);

    const lines = String(extraction.fullText || "")
      .split("\n")
      .map((line) => line.trimEnd())
      .filter((line) => line.trim().length > 0);

    const lineItemNumbers = extractItemNumbersFromLineItems(lines);
    const modelItemNumbers = filterModelItemNumbers(
      extraction.modelItemNumbers,
      lines,
    );
    const modelParsedItems = extraction.modelParsedItems;
    const itemNumbers = dedupeItemNumbers([
      ...lineItemNumbers,
      ...modelItemNumbers,
      ...modelParsedItems.map((item) => item.product_number),
    ]);
    const parsedReceipt = parseReceiptByMerchant({
      lines,
      candidateItemNumbers: itemNumbers,
      transactionName: transactionContext.name,
      merchantName: transactionContext.merchant_name,
      modelParsedItems,
    });
    const resolvedProducts = await resolveProductNames(
      serviceClient,
      parsedReceipt.merchant,
      parsedReceipt.item_numbers,
      parsedReceipt.parsed_items,
      user.id,
    );

    const matchingLines = lines.filter((line) => isLikelyLineItem(line));
    const receiptTotals = completeReceiptTotals(
      parseReceiptTotals(extraction.fullText),
      parsedReceipt.parsed_items,
    );
    const instantSavingsTotal = parseReceiptInstantSavingsTotal(
      extraction.fullText,
    );
    const receiptMathValidation = validateReceiptMathByMerchant({
      merchant: parsedReceipt.merchant,
      parsedItems: parsedReceipt.parsed_items,
      receiptTotals,
      itemNumbers: parsedReceipt.item_numbers,
    });

    const debug = {
      merchant: parsedReceipt.merchant,
      provider: extraction.provider,
      total_lines_detected: lines.length,
      lines_matching_item_number_pattern: matchingLines,
      item_numbers_found: parsedReceipt.item_numbers,
      parsed_items: parsedReceipt.parsed_items,
      parser_debug: parsedReceipt.debug,
      resolved_products: resolvedProducts,
      model_item_numbers: extraction.modelItemNumbers,
      filtered_model_item_numbers: modelItemNumbers,
      model_parsed_item_count: modelParsedItems.length,
      receipt_math_validation: receiptMathValidation,
    };

    return jsonResponse({
      success: true,
      merchant: parsedReceipt.merchant,
      item_numbers: parsedReceipt.item_numbers,
      parsed_items: parsedReceipt.parsed_items,
      resolved_products: resolvedProducts,
      receipt_totals: receiptTotals,
      instant_savings_total: instantSavingsTotal,
      receipt_math_validation: receiptMathValidation,
      debug,
    });
  } catch (error) {
    const httpError = toHttpError(error);
    if (httpError.status >= 500) {
      console.error("analyze-receipt error", httpError);
    }

    return jsonResponse({
      success: false,
      message: httpError.message || "Unable to analyze receipt",
    }, httpError.status);
  }
});

async function requireUser(req: Request) {
  const authHeader = req.headers.get("Authorization");
  if (!authHeader) throw new HttpError(401, "Unauthorized");

  const authClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
  });
  const { data: { user }, error } = await authClient.auth.getUser();

  if (error || !user) throw new HttpError(401, "Unauthorized");
  return user;
}

async function getUserTransactionContext(
  serviceClient: any,
  transactionId: string,
  userId: string,
): Promise<
  { receipt_url: string; name?: string | null; merchant_name?: string | null }
> {
  const { data, error }: {
    data: {
      receipt_url?: string | null;
      name?: string | null;
      merchant_name?: string | null;
    } | null;
    error: any;
  } = await serviceClient
    .from("transactions")
    .select("receipt_url, name, merchant_name")
    .eq("id", transactionId)
    .eq("user_id", userId)
    .maybeSingle();

  if (error) throw new HttpError(500, "Failed to load transaction", error);
  if (!data?.receipt_url) throw new HttpError(404, "No receipt attached");

  return {
    receipt_url: data.receipt_url,
    name: data.name ?? null,
    merchant_name: data.merchant_name ?? null,
  };
}

async function createReceiptSignedUrl(
  serviceClient: any,
  receiptPath: string,
): Promise<string> {
  const { data, error } = await serviceClient.storage.from("receipts")
    .createSignedUrl(receiptPath, 180);
  if (error || !data?.signedUrl) {
    throw new HttpError(500, "Failed to load receipt image", error);
  }
  return data.signedUrl;
}

async function extractReceiptData(
  signedUrl: string,
  receiptPath: string,
): Promise<
  {
    fullText: string;
    modelItemNumbers: string[];
    modelParsedItems: ReturnType<typeof normalizeModelReceiptItems>;
    provider: string;
  }
> {
  if (!OPENAI_API_KEY) {
    throw new HttpError(500, "OPENAI_API_KEY is not configured");
  }
  const receiptInputPart = await buildReceiptInputPart(signedUrl, receiptPath);

  const prompt = [
    "You are extracting purchase receipt data from an image or PDF.",
    "Return strict JSON with keys: raw_text (string), item_numbers (array of strings), and line_items (array).",
    "Rules for item_numbers:",
    "- Include only likely product/item numbers from line items.",
    "- Include item numbers exactly as seen; normalization will happen downstream.",
    "- Exclude prices, totals, ZIP codes, dates, times, phone numbers, or transaction/reference ids.",
    "- Prefer numeric codes that are 9 to 12 digits.",
    "- If none are found, return an empty array.",
    "Rules for line_items:",
    "- Include actual purchased products/services only.",
    "- Exclude subtotal, tax, total, tender, payment, change, rewards, and loyalty rows.",
    "- For account statements or service invoices, include positive charge rows such as shipping, transaction fees, subscription fees, service fees, processing fees, and other billed services.",
    "- Each line item should include description, product_number when visible, quantity, unit_price, total_price, and raw_text.",
    "- For Sam's Club and Walmart, preserve raw_text carefully; deterministic parsers will verify risky COGS receipts.",
    "- For miscellaneous receipts, line_items will be used as fallback split candidates.",
    "- If no line items are visible, return an empty array.",
  ].join("\n");

  const response = await fetchWithTimeout(
    "https://api.openai.com/v1/responses",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${OPENAI_API_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "gpt-4.1-mini",
        input: [{
          role: "user",
          content: [
            { type: "input_text", text: prompt },
            receiptInputPart,
          ],
        }],
      }),
    },
    90000,
  );

  const json = await safeJson(response);
  if (!response.ok) {
    const openAiMessage = extractOpenAiErrorMessage(json);
    throw new HttpError(
      422,
      openAiMessage
        ? `OCR request failed: ${openAiMessage}`
        : "OCR request failed",
      {
        status: response.status,
        body: json,
      },
    );
  }

  const responseText = extractResponseText(json);
  const parsed = parseJsonPayload(responseText);
  const rawText = typeof parsed?.raw_text === "string" && parsed.raw_text.trim()
    ? parsed.raw_text
    : responseText;
  const modelItemNumbers = dedupeItemNumbers(
    Array.isArray(parsed?.item_numbers) ? parsed.item_numbers : [],
  );
  const modelParsedItems = normalizeModelReceiptItems(parsed?.line_items);

  return {
    fullText: rawText,
    modelItemNumbers,
    modelParsedItems,
    provider: "openai:gpt-4.1-mini",
  };
}

async function buildReceiptInputPart(signedUrl: string, receiptPath: string) {
  const { dataUrl, mimeType } = await fetchReceiptAsDataUrl(
    signedUrl,
    receiptPath,
  );
  if (isPdfReceipt(receiptPath, mimeType)) {
    return {
      type: "input_file",
      filename: extractFilename(receiptPath) || "receipt.pdf",
      file_data: dataUrl,
    };
  }

  return { type: "input_image", image_url: dataUrl };
}

async function fetchReceiptAsDataUrl(
  signedUrl: string,
  receiptPath: string,
): Promise<{ dataUrl: string; mimeType: string }> {
  const response = await fetchWithTimeout(signedUrl, {}, 30000);
  if (!response.ok) {
    throw new HttpError(500, "Failed to load receipt file for OCR", {
      status: response.status,
    });
  }

  const declaredLength = Number(response.headers.get("content-length"));
  if (
    Number.isFinite(declaredLength) &&
    declaredLength > MAX_RECEIPT_FILE_BYTES
  ) {
    throw receiptFileTooLargeError();
  }

  let bytes = await readResponseBytesWithLimit(
    response,
    MAX_RECEIPT_FILE_BYTES,
  );
  const storedDataUrl = unwrapStoredDataUrl(bytes);
  const contentType = storedDataUrl?.mimeType ||
    response.headers.get("content-type");
  if (storedDataUrl) {
    bytes = storedDataUrl.bytes;
    if (bytes.length > MAX_RECEIPT_FILE_BYTES) {
      throw receiptFileTooLargeError();
    }
  }

  const sniffedMimeType = sniffReceiptMimeType(bytes);
  if (isUnsupportedReceiptMimeType(sniffedMimeType)) {
    throw new HttpError(
      415,
      "Uploaded receipt image is HEIC/HEIF. Reattach the receipt after refreshing the app so it can be converted to JPEG before analysis.",
    );
  }

  const mimeType = isSupportedReceiptMimeType(sniffedMimeType)
    ? sniffedMimeType
    : inferReceiptMimeType(receiptPath, contentType);

  if (
    !isSupportedReceiptMimeType(mimeType) ||
    !isReceiptBytesCompatible(bytes, mimeType)
  ) {
    throw new HttpError(
      415,
      "Uploaded receipt file is not a valid JPEG, PNG, GIF, WebP, or PDF. Reattach it as a JPG, PNG, or PDF receipt.",
      {
        receiptPath,
        contentType,
        sniffedMimeType,
      },
    );
  }

  if (mimeType === "application/pdf") {
    const pageCount = estimatePdfPageCount(bytes);
    if (pageCount > MAX_RECEIPT_PDF_PAGES) {
      throw new HttpError(
        413,
        `Receipt PDFs are limited to ${MAX_RECEIPT_PDF_PAGES} pages. Upload only the pages needed to support this purchase.`,
        { pageCount, maxPages: MAX_RECEIPT_PDF_PAGES },
      );
    }
  }

  return {
    dataUrl: `data:${mimeType};base64,${encodeBase64(bytes)}`,
    mimeType,
  };
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.length) continue;

      totalBytes += value.length;
      if (totalBytes > maxBytes) {
        await reader.cancel("receipt file limit exceeded").catch(() => {});
        throw receiptFileTooLargeError();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
}

function receiptFileTooLargeError(): HttpError {
  return new HttpError(
    413,
    `Receipt files are limited to ${
      Math.round(MAX_RECEIPT_FILE_BYTES / (1024 * 1024))
    } MB. Resize the image or upload only the pages needed for this purchase.`,
    { maxBytes: MAX_RECEIPT_FILE_BYTES },
  );
}

function isReceiptBytesCompatible(
  bytes: Uint8Array,
  mimeType: string,
): boolean {
  const sniffedMimeType = sniffReceiptMimeType(bytes);
  return sniffedMimeType === mimeType;
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;

  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }

  return btoa(binary);
}

async function safeJson(response: Response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

function extractOpenAiErrorMessage(payload: any): string {
  const error = payload?.error;
  if (!error) return "";

  return String(error?.message || error?.code || error?.type || "").trim();
}

function extractResponseText(payload: any): string {
  if (!payload || typeof payload !== "object") return "";

  if (typeof payload.output_text === "string" && payload.output_text.trim()) {
    return payload.output_text;
  }

  const outputBlocks = Array.isArray(payload.output) ? payload.output : [];
  for (const block of outputBlocks) {
    const content = Array.isArray(block?.content) ? block.content : [];
    for (const part of content) {
      if (typeof part?.text === "string" && part.text.trim()) {
        return part.text;
      }
    }
  }

  return "";
}

function parseJsonPayload(text: string): Record<string, unknown> | null {
  const candidate = String(text || "").trim();
  if (!candidate) return null;

  const direct = tryParseJson(candidate);
  if (direct) return direct;

  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;

  return tryParseJson(candidate.slice(start, end + 1));
}

function tryParseJson(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function filterModelItemNumbers(values: string[], lines: string[]): string[] {
  const likelyItemNumbers = new Set(extractItemNumbersFromLineItems(lines));

  return dedupeItemNumbers(values).filter((value) =>
    likelyItemNumbers.has(value)
  );
}
