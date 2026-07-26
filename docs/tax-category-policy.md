# Tax Category and Receipt Verification Policy

## Purpose

This application is an internal bookkeeping review tool. It links purchase records to supporting receipts, applies operational categories, and prepares an accountant-reviewable workbook. It does not make a final tax-filing determination.

Schedule C references are a bookkeeping crosswalk, not an assertion that Schedule C is the entity's required return. Entity tax classification and preparer instructions control the final filing form.

The app deliberately separates three concepts:

1. **Operational category** — what the business bought and how it was used.
2. **Workflow readiness** — whether the category, split, and receipt verification are complete.
3. **Tax treatment** — whether the amount is a current expense candidate, an inventory/COGS input, or a review item.

## Inventory and COGS rule

The app treats these categories as `inventory_asset_until_sold`:

| App category | Inventory cost bucket | Schedule C Part III input | App treatment |
| --- | --- | --- | --- |
| Inventory - Raw Materials | `raw_materials` | Line 36 manufacturer purchases | Inventory / COGS input |
| Inventory - Packaging | `product_packaging` | Line 39 other costs | Inventory / COGS input |
| Inventory - Resale | `resale_merchandise` | Line 36 purchases | Inventory / COGS input |
| Inventory - Freight In | `freight_in` | Line 39 other costs | Inventory / COGS input |

For a manufacturer, line 36 includes raw materials or parts bought to make finished goods. Line 38 remains available for other manufacturing materials and supplies after review; the app does not put the same raw-material purchase on both lines.

These amounts are:

- excluded from current operating-expense treatment;
- not described as already-recognized COGS;
- totaled separately in the export;
- carried into a COGS rollforward template.

The workbook calculates the Part III structure:

```text
Beginning inventory
+ Purchases
+ Cost of labor
+ Materials and supplies
+ Other allocable costs
= Cost available
- Ending inventory
= Cost of goods sold
```

The result remains marked provisional until beginning inventory, ending inventory, and any other required costs are entered and reviewed. IRS Publication 334 describes this lines 35–42 inventory/COGS rollforward and includes raw materials, work in process, finished goods, manufacturing materials and supplies, product-integral packaging, and freight-in in inventory/COGS analysis.

Small-business inventory exceptions and nonincidental-materials-and-supplies methods can change timing. The conservative app default does not replace the taxpayer's selected accounting method or the preparer's determination.

## Specific operating-expense buckets

`Bank Fees` is separate from merchant-processing commissions, interest, transfers, principal payments, and owner withdrawals. Business-account service, ACH, wire, overdraft, and returned-payment fees map to a separately listed Schedule C line 27a other-expense candidate. Plaid does not silently discard a purchase merely because its upstream category says bank fees.

## Review-only categories

The following do not receive automatic current-expense treatment:

- **Production Supplies** — manufacturing supplies or overhead can belong in COGS even if they do not physically remain in the product; review COGS vs current expense.
- **Equipment & Fixed Assets** — review capitalization, depreciation, Section 179, and any valid de minimis safe-harbor election. The $2,500 safe-harbor amount is not an automatic capitalization cutoff.
- **Meals & Refreshments** — review business purpose, substantiation, applicable percentage limits, and tax-year-specific rules.
- **Vehicle / Fuel** — review business use and mileage-versus-actual-expense method.
- **Sales Tax Paid** — normally fold into the related inventory cost, asset basis, or expense instead of retaining a standalone final category.
- **Needs Review** — temporary holding category; never export-ready.

## Receipt verification

Attaching a receipt and verifying a receipt are separate actions.

- New, replaced, inbox-matched, and manually attached receipts start as unverified.
- A database trigger clears prior verification when the stored receipt reference changes.
- An authenticated user must review the receipt against the purchase and choose **I Reviewed It — Mark Verified**.
- The database, not the browser, records the verification time and authenticated user ID for the audit trail.
- While a verification change is saving, the transaction remains outside export-ready status; the browser does not optimistically claim success.
- Verification is path-bound: the database verifies only the exact receipt reference the reviewer saw. A concurrent replacement cannot accidentally verify a newer file.
- Every receipt attach, replace, verify, repair, detach, and delete operation shares the same per-user reconciliation lock used by source sync, so receipt evidence cannot be moved by two workflows at once.
- Removing or replacing a receipt clears verification.
- A purchase is not export-ready until a receipt is attached and manually verified.
- Inbox matching updates the transaction and inbox record in one database transaction so a partial write cannot strand the evidence.
- Replacing, detaching, or deleting a transaction restores any matched inbox receipt to Pending before the transaction reference changes. Same-evidence file-format repair advances the linked inbox path atomically.
- Receipt evidence is limited to 8 MB per file. OCR accepts only the supported receipt formats and rejects PDFs over 12 detectable pages; the original attachment can remain evidence even when it is not eligible for automated analysis.

Receipt verification means a user compared the support to the purchase. It does not prove deductibility, business purpose, correct accounting method, or final tax-form placement.

## Readiness states

- `unprocessed` — no category.
- `draft_split` — split allocations are missing or do not balance to the source purchase in exact cents.
- `needs_review` — tax-review category, invalid/missing transaction date, nonpositive purchase amount, unsettled source transaction, unresolved AI/review status, missing receipt, or unverified receipt.
- `export_ready` — category or balanced split is complete, tax treatment is mapped, and the receipt is attached and verified.

The progress bar measures `export_ready`, not merely whether the category field is nonblank.
Any underallocated or overallocated split remainder stays visible in the **Needs Review** total and full-scope export so reports continue to reconcile to the source purchase.
Every split allocation must also be a positive, valid money amount. If any line is zero, negative, or invalid, the entire source purchase stays in **Needs Review**; positive and negative lines cannot cancel into a seemingly balanced, export-ready split.

## Amazon item and reconciliation rule

Amazon Business is connected to expose the individual products bought. Each
Amazon order line remains its own categorization record, and staff assigns its
category from the item and its business use. A purchase date never selects the
category; it is used only for sync range, source matching, filtering, and the
book-year suggestion described below.

When a finalized Amazon order matches an aggregate bank charge, the Amazon
lines remain visible and the Plaid charge is retained as an audit-only record,
not deleted or counted a second time. The browser exposes retained
Amazon-related Plaid history through **Amazon Bank Audit**. Because that history
can contain an older reconciliation candidate, it does not claim that every
listed bank row is the current active match. Any amount difference is
represented by a signed review row so the visible accounting amount can
reconcile without collapsing the items into one dated charge.

With Plaid connected, unmatched Amazon lines remain visible in the
`Waiting for Bank Match` queue but are accounting-excluded. Staff may
categorize them in advance, but they do not enter dashboard dollars, tax
summaries, inventory inputs, COGS calculations, or ready-only export until a
confident reconciliation activates them. Full-scope export lists them only in
`Review Items` with their accounting-excluded status.

A receipt attached directly to an audit-only bank aggregate is preserved as
unlinked source evidence and appears under **Bank receipts needing item
assignment** and in the full-scope
`Unlinked Receipts` worksheet. It does not verify any Amazon line and is not
inherited by those lines. Inbox-originated evidence is instead returned to
Pending so it can be matched to the correct item-level support.

## Book year and filing year

The app derives a **book-year suggestion** from the transaction date. It does not hardcode a tax year and does not claim that the derived year is the filing year. Accrual accounting, prepayments, inventory methods, fiscal years, capitalization, and other rules can change final timing.

Exports therefore include:

- `Book Year (from transaction date)`
- `Tax Year Override` (blank for preparer input)
- `Tax Year Status`

They also include a stable transaction ID and the private receipt storage reference so an authorized reviewer can trace a workbook row back to its source record and evidence. No short-lived signed receipt URL is treated as a permanent audit reference.
The detail export also identifies source-pending rows. Pending authorizations never qualify for ready-only export, even if a legacy row remains visible while source reconciliation is catching up.

Date-only values are parsed and written as UTC calendar dates, so a January 1 purchase remains January 1 in the workbook regardless of the browser or export machine's timezone.

The category drill-down export is deliberately labeled **Review Detail**. It includes readiness, review reasons, receipt status, and source IDs, and is not a shortcut around the ready-only tax export.

## Import safety

CSV import accepts common Date, Description or Vendor, Amount, and optional Category columns. It validates dates and positive amounts before presenting a confirmation step. Parser-error rows, split-detail export rows, and app-exported rows carrying a Transaction ID are skipped rather than being silently inserted as malformed or duplicate purchases.

## Primary references

- [IRS Publication 334, Tax Guide for Small Business](https://www.irs.gov/publications/p334)
- [Instructions for Schedule C](https://www.irs.gov/instructions/i1040sc)
- [IRS Publication 583, Starting a Business and Keeping Records](https://www.irs.gov/publications/p583)
- [IRS Publication 551, Basis of Assets](https://www.irs.gov/publications/p551)
- [IRS tangible property regulations and de minimis safe harbor](https://www.irs.gov/businesses/small-businesses-self-employed/tangible-property-final-regulations)
- [IRS Publication 946, How To Depreciate Property](https://www.irs.gov/publications/p946)
- [IRS Publication 463, Travel, Gift, and Car Expenses](https://www.irs.gov/publications/p463)
