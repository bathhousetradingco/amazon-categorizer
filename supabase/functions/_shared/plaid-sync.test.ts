import { assert, assertEquals } from "jsr:@std/assert";
import { syncPlaidTransactionsForAccount } from "./plaid-sync.ts";

type QueryOperation = {
  kind: "query";
  table: string;
  action: "select" | "upsert" | "delete" | "update";
  payload?: unknown;
  filters: Array<{
    method: "eq" | "in" | "is";
    column: string;
    value: unknown;
  }>;
};

type RpcOperation = {
  kind: "rpc";
  name: string;
  parameters: Record<string, unknown>;
};

type SupabaseOperation = QueryOperation | RpcOperation;
type QueryResult = { data?: unknown; error?: unknown };
type OperationHandler = (
  operation: SupabaseOperation,
) => QueryResult | undefined;

class SupabaseQuery
  implements PromiseLike<{ data?: unknown; error?: unknown }> {
  private action: QueryOperation["action"] = "select";
  private payload: unknown;
  private filters: QueryOperation["filters"] = [];

  constructor(
    private readonly table: string,
    private readonly handler: (operation: SupabaseOperation) => QueryResult,
  ) {}

  select(_columns?: string): this {
    return this;
  }

  upsert(payload: unknown, _options?: unknown): this {
    this.action = "upsert";
    this.payload = payload;
    return this;
  }

  delete(): this {
    this.action = "delete";
    return this;
  }

  update(payload: unknown): this {
    this.action = "update";
    this.payload = payload;
    return this;
  }

  eq(column: string, value: unknown): this {
    this.filters.push({ method: "eq", column, value });
    return this;
  }

  in(column: string, value: unknown[]): this {
    this.filters.push({ method: "in", column, value });
    return this;
  }

  is(column: string, value: unknown): this {
    this.filters.push({ method: "is", column, value });
    return this;
  }

  order(_column: string, _options?: unknown): this {
    return this;
  }

  limit(_value: number): this {
    return this;
  }

  range(_from: number, _to: number): this {
    return this;
  }

  maybeSingle(): this {
    return this;
  }

  then<TResult1 = { data?: unknown; error?: unknown }, TResult2 = never>(
    onfulfilled?:
      | ((
        value: { data?: unknown; error?: unknown },
      ) => TResult1 | PromiseLike<TResult1>)
      | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): PromiseLike<TResult1 | TResult2> {
    return Promise.resolve(this.handler({
      kind: "query",
      table: this.table,
      action: this.action,
      payload: this.payload,
      filters: this.filters,
    })).then(onfulfilled, onrejected);
  }
}

function createSupabaseHarness(
  options: {
    persistedCursor?: string | null;
    handler?: OperationHandler;
  } = {},
) {
  const operations: SupabaseOperation[] = [];
  const persistedCursor = Object.hasOwn(options, "persistedCursor")
    ? options.persistedCursor ?? null
    : "cursor-0";

  const handle = (operation: SupabaseOperation): QueryResult => {
    operations.push(operation);
    const customResult = options.handler?.(operation);
    if (customResult !== undefined) return customResult;

    if (operation.kind === "rpc") {
      const excludedIds = Array.isArray(
          operation.parameters.p_excluded_plaid_transaction_ids,
        )
        ? operation.parameters.p_excluded_plaid_transaction_ids
        : [];
      const transactionRows = Array.isArray(
          operation.parameters.p_transaction_rows,
        )
        ? operation.parameters.p_transaction_rows
        : [];
      return {
        data: {
          superseded_count: excludedIds.length,
          transaction_row_count: transactionRows.length,
        },
        error: null,
      };
    }

    if (
      operation.table === "plaid_accounts" &&
      operation.action === "select"
    ) {
      return { data: { cursor: persistedCursor }, error: null };
    }
    if (
      operation.table === "plaid_accounts" &&
      operation.action === "update"
    ) {
      return { data: [{ id: "account-1" }], error: null };
    }
    if (
      operation.table === "amazon_business_connections" ||
      operation.table === "pending_receipts" ||
      operation.table === "transactions" &&
        operation.action === "select"
    ) {
      return { data: [], error: null };
    }
    return { data: null, error: null };
  };

  return {
    operations,
    client: {
      from(table: string) {
        return new SupabaseQuery(table, handle);
      },
      rpc(name: string, parameters: Record<string, unknown>) {
        return Promise.resolve(handle({
          kind: "rpc",
          name,
          parameters,
        }));
      },
    },
  };
}

function plaidPage(
  nextCursor: string,
  options: {
    added?: Array<Record<string, unknown>>;
    modified?: Array<Record<string, unknown>>;
    removed?: Array<{ transaction_id: string }>;
    hasMore?: boolean;
  } = {},
) {
  return new Response(
    JSON.stringify({
      added: options.added || [],
      modified: options.modified || [],
      removed: options.removed || [],
      has_more: options.hasMore || false,
      next_cursor: nextCursor,
    }),
    {
      status: 200,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function plaidMutationError() {
  return new Response(
    JSON.stringify({
      error_type: "INVALID_REQUEST",
      error_code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION",
      error_message: "Transaction history changed during pagination",
    }),
    {
      status: 400,
      headers: { "Content-Type": "application/json" },
    },
  );
}

function transaction(
  id: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    transaction_id: id,
    date: "2026-07-25",
    amount: 12.34,
    name: "Office Supply Store",
    merchant_name: "Office Supply Store",
    pending: false,
    ...overrides,
  };
}

function syncContext(
  supabase: ReturnType<typeof createSupabaseHarness>["client"],
  fetcher: (input: string | URL, init?: RequestInit) => Promise<Response>,
  cursor: string | null = "cursor-0",
) {
  return {
    plaidBase: "https://plaid.invalid",
    plaidClientId: "client",
    plaidSecret: "secret",
    supabase,
    fetcher,
    amazonBusinessSupersedePlaidMode: "matched",
    legacyBroadAmazonSupersedeEnabled: false,
    account: {
      id: "account-1",
      user_id: "user-1",
      item_id: "item-1",
      access_token: "access-token",
      cursor,
    },
  };
}

function cursorUpdates(operations: SupabaseOperation[]) {
  return operations.filter((operation): operation is QueryOperation =>
    operation.kind === "query" &&
    operation.table === "plaid_accounts" &&
    operation.action === "update"
  );
}

function visibilityCalls(operations: SupabaseOperation[]) {
  return operations.filter((operation): operation is RpcOperation =>
    operation.kind === "rpc" &&
    operation.name === "reconcile_plaid_transaction_visibility"
  );
}

Deno.test("syncPlaidTransactionsForAccount commits only the terminal cursor", async () => {
  const harness = createSupabaseHarness();
  const requestCursors: Array<string | null> = [];
  const pages = [
    plaidPage("cursor-1", {
      added: [transaction("transaction-1")],
      hasMore: true,
    }),
    plaidPage("cursor-2", {
      added: [transaction("transaction-2")],
    }),
  ];
  const fetcher = async (_input: string | URL, init?: RequestInit) => {
    requestCursors.push(JSON.parse(String(init?.body)).cursor);
    return pages.shift()!;
  };

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(requestCursors, ["cursor-0", "cursor-1"]);
  assertEquals(
    cursorUpdates(harness.operations).map((operation) => operation.payload),
    [{ cursor: "cursor-2" }],
  );
  assertEquals(result.finalCursor, "cursor-2");
  assertEquals(result.upserted, 2);
  assertEquals(result.errors, []);
});

Deno.test("syncPlaidTransactionsForAccount retains the original cursor when a later page fails", async () => {
  let reconcileAttempt = 0;
  const harness = createSupabaseHarness({
    handler(operation) {
      if (
        operation.kind === "rpc" &&
        operation.name === "reconcile_plaid_transaction_visibility"
      ) {
        reconcileAttempt += 1;
        return reconcileAttempt === 2
          ? { data: null, error: { message: "temporary write failure" } }
          : undefined;
      }
    },
  });
  const pages = [
    plaidPage("cursor-1", {
      added: [transaction("transaction-1")],
      hasMore: true,
    }),
    plaidPage("cursor-2", {
      added: [transaction("transaction-2")],
    }),
  ];
  const fetcher = async () => pages.shift()!;

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(cursorUpdates(harness.operations), []);
  assertEquals(result.finalCursor, "cursor-0");
  assertEquals(result.upserted, 1);
  assertEquals(result.errors, [{
    phase: "upsert",
    message: "temporary write failure",
    retryable: true,
  }]);
});

Deno.test("Plaid removals use the atomic visibility RPC and never direct-delete", async () => {
  const harness = createSupabaseHarness();
  const fetcher = async () =>
    plaidPage("cursor-1", {
      removed: [{ transaction_id: "removed-transaction" }],
    });

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(visibilityCalls(harness.operations)[0]?.parameters, {
    p_user_id: "user-1",
    p_item_id: "item-1",
    p_included_plaid_transaction_ids: [],
    p_excluded_plaid_transaction_ids: ["removed-transaction"],
    p_transaction_rows: [],
  });
  assertEquals(
    harness.operations.some((operation) =>
      operation.kind === "query" &&
      operation.table === "transactions" &&
      operation.action === "delete"
    ),
    false,
  );
  assertEquals(result.removed, 1);
  assertEquals(result.finalCursor, "cursor-1");
});

Deno.test("an excluded modified row supersedes a previously included purchase", async () => {
  const harness = createSupabaseHarness();
  const fetcher = async () =>
    plaidPage("cursor-1", {
      modified: [transaction("modified-transfer", {
        category: ["Transfer", "Credit Card Payment"],
      })],
    });

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(visibilityCalls(harness.operations)[0]?.parameters, {
    p_user_id: "user-1",
    p_item_id: "item-1",
    p_included_plaid_transaction_ids: [],
    p_excluded_plaid_transaction_ids: ["modified-transfer"],
    p_transaction_rows: [],
  });
  assertEquals(result.upserted, 0);
  assertEquals(result.removed, 1);
  assertEquals(result.errors, []);
});

Deno.test("bank-fee outflows remain uncategorized and reviewable", async () => {
  let upsertPayload: Array<Record<string, unknown>> = [];
  const harness = createSupabaseHarness({
    handler(operation) {
      if (
        operation.kind === "rpc" &&
        operation.name === "reconcile_plaid_transaction_visibility"
      ) {
        upsertPayload = operation.parameters
          .p_transaction_rows as Array<Record<string, unknown>>;
      }
      return undefined;
    },
  });
  const fetcher = async () =>
    plaidPage("cursor-1", {
      added: [transaction("bank-fee", {
        name: "Capital One annual fee",
        merchant_name: "Capital One",
        personal_finance_category: {
          primary: "BANK_FEES",
          detailed: "BANK_FEES_OTHER_BANK_FEES",
        },
      })],
    });

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(upsertPayload.length, 1);
  assertEquals(upsertPayload[0]?.plaid_transaction_id, "bank-fee");
  assert(!Object.hasOwn(upsertPayload[0], "category"));
  assert(!Object.hasOwn(upsertPayload[0], "deduction_status"));
  assertEquals(
    visibilityCalls(harness.operations)[0]?.parameters
      .p_included_plaid_transaction_ids,
    ["bank-fee"],
  );
  assertEquals(result.upserted, 1);
  assertEquals(result.removed, 0);
});

Deno.test("legacy all mode keeps Amazon bank charges available for exact matching", async () => {
  let upsertPayload: Array<Record<string, unknown>> = [];
  const harness = createSupabaseHarness({
    handler(operation) {
      if (
        operation.kind === "rpc" &&
        operation.name === "reconcile_plaid_transaction_visibility"
      ) {
        upsertPayload = operation.parameters
          .p_transaction_rows as Array<Record<string, unknown>>;
      }
      return undefined;
    },
  });
  const fetcher = async () =>
    plaidPage("cursor-1", {
      added: [transaction("amazon-charge", {
        name: "AMZN Mktp US",
        merchant_name: "Amazon",
      })],
    });
  const context = syncContext(harness.client, fetcher);
  context.amazonBusinessSupersedePlaidMode = "all";
  context.legacyBroadAmazonSupersedeEnabled = true;

  const result = await syncPlaidTransactionsForAccount(context);

  assertEquals(upsertPayload.length, 1);
  assertEquals(upsertPayload[0]?.plaid_transaction_id, "amazon-charge");
  assertEquals(
    visibilityCalls(harness.operations)[0]?.parameters
      .p_included_plaid_transaction_ids,
    ["amazon-charge"],
  );
  assertEquals(
    harness.operations.some((operation) =>
      operation.kind === "query" &&
      operation.table === "amazon_business_connections"
    ),
    false,
  );
  assertEquals(result.upserted, 1);
  assertEquals(result.removed, 0);
});

Deno.test("pending Plaid rows are passed to atomic source hiding", async () => {
  const harness = createSupabaseHarness();
  const fetcher = async () =>
    plaidPage("cursor-1", {
      added: [transaction("pending-authorization", {
        pending: true,
      })],
    });

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(visibilityCalls(harness.operations)[0]?.parameters, {
    p_user_id: "user-1",
    p_item_id: "item-1",
    p_included_plaid_transaction_ids: ["pending-authorization"],
    p_excluded_plaid_transaction_ids: [],
    p_transaction_rows: [{
      user_id: "user-1",
      item_id: "item-1",
      plaid_transaction_id: "pending-authorization",
      date: "2026-07-25",
      amount: 12.34,
      name: "Office Supply Store",
      merchant_name: "Office Supply Store",
      pending: true,
    }],
  });
  assertEquals(result.upserted, 1);
  assertEquals(result.removed, 0);
});

Deno.test("visibility RPC failures retain the original cursor", async () => {
  const harness = createSupabaseHarness({
    handler(operation) {
      if (
        operation.kind === "rpc" &&
        operation.name === "reconcile_plaid_transaction_visibility"
      ) {
        return {
          data: null,
          error: { message: "temporary visibility failure" },
        };
      }
    },
  });
  const fetcher = async () =>
    plaidPage("cursor-1", {
      removed: [{ transaction_id: "removed-transaction" }],
    });

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(cursorUpdates(harness.operations), []);
  assertEquals(result.finalCursor, "cursor-0");
  assertEquals(result.removed, 0);
  assertEquals(result.errors, [{
    phase: "delete",
    message: "temporary visibility failure",
    retryable: true,
  }]);
});

Deno.test("mutation-during-pagination restarts from the original cursor", async () => {
  const harness = createSupabaseHarness();
  const requestCursors: Array<string | null> = [];
  const responses = [
    plaidPage("cursor-page-2", {
      added: [transaction("transaction-1")],
      hasMore: true,
    }),
    plaidMutationError(),
    plaidPage("cursor-terminal", {
      added: [
        transaction("transaction-1"),
        transaction("transaction-2"),
      ],
    }),
  ];
  const fetcher = async (_input: string | URL, init?: RequestInit) => {
    requestCursors.push(JSON.parse(String(init?.body)).cursor);
    return responses.shift()!;
  };

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(requestCursors, [
    "cursor-0",
    "cursor-page-2",
    "cursor-0",
  ]);
  assertEquals(
    cursorUpdates(harness.operations).map((operation) => operation.payload),
    [{ cursor: "cursor-terminal" }],
  );
  assertEquals(result.finalCursor, "cursor-terminal");
  assertEquals(result.upserted, 2);
  assertEquals(result.errors, []);
});

Deno.test("terminal cursor compare-and-set refuses a concurrent cursor overwrite", async () => {
  const harness = createSupabaseHarness({
    handler(operation) {
      if (
        operation.kind === "query" &&
        operation.table === "plaid_accounts" &&
        operation.action === "update"
      ) {
        return { data: [], error: null };
      }
    },
  });
  const fetcher = async () => plaidPage("cursor-terminal");

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher),
  );

  assertEquals(result.finalCursor, "cursor-0");
  assertEquals(result.receiptsMatched, 0);
  assertEquals(result.errors, [{
    phase: "cursor_update",
    message:
      "Plaid cursor changed during sync; refusing to overwrite a concurrent sync",
    retryable: true,
  }]);
});

Deno.test("reset sync compares against the persisted cursor while requesting from null", async () => {
  const harness = createSupabaseHarness({ persistedCursor: "cursor-stored" });
  const requestCursors: Array<string | null> = [];
  const fetcher = async (_input: string | URL, init?: RequestInit) => {
    requestCursors.push(JSON.parse(String(init?.body)).cursor);
    return plaidPage("cursor-reset-terminal");
  };

  const result = await syncPlaidTransactionsForAccount(
    syncContext(harness.client, fetcher, null),
  );

  const update = cursorUpdates(harness.operations)[0];
  assertEquals(requestCursors, [null]);
  assertEquals(
    update?.filters.find((filter) => filter.column === "cursor"),
    { method: "eq", column: "cursor", value: "cursor-stored" },
  );
  assertEquals(result.finalCursor, "cursor-reset-terminal");
  assertEquals(result.errors, []);
});
