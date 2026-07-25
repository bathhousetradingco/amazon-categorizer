# Receipt Line Item Name Resolution

This app should treat receipt line-item names as a confidence-ranked pipeline, not a single search call.

## Current Resolution Order

1. `product_lookup_user_overrides` account-owned verified names
   - Highest confidence.
   - Created when a user confirms or edits a product name in the detected receipt item flow.
   - Scoped by authenticated user, merchant, and item number, with `any` as the merchant fallback.
   - Saved through `set_owned_product_lookup`, which writes the mapping and its audit row in one database transaction.
   - A correction made by one authenticated staff account is never returned while another staff account analyzes a receipt.

2. `product_lookup` canonical names
   - High-confidence mappings seeded and maintained by service-side migrations.
   - Readable to authenticated users, but browsers cannot insert, update, or delete these rows.
   - A user's owned correction takes precedence over a canonical name for that user's receipts only.

3. `product_lookup_cache`
   - Medium confidence.
   - Stores successful search/API resolutions so repeated receipt scans do not call external services again.

4. Direct Sam's Club item search page
   - For Sam's receipts, the parser strips leading zeroes from receipt item numbers and queries `https://www.samsclub.com/s/{itemNumber}`.
   - Example: receipt item `0990395985` becomes `990395985`, which can resolve to `Member's Mark Avocado Oil Glass Bottle, 34 fl. oz.` from Sam's own page data.
   - Accepted only when the page/search data contains the exact item id or the title plausibly overlaps the receipt label.
   - If the search result points to a Sam's product page, the app refines the title from the product page JSON-LD/meta title.

5. Sam's Club Advertising Catalog API
   - Used only when credentials are configured.
   - Environment variables:
     - `SAMS_ADS_ADVERTISER_ID`
     - `SAMS_ADS_ACCESS_TOKEN`
     - optional `SAMS_ADS_ITEM_SEARCH_URL`
     - optional `SAMS_ADS_CONSUMER_ID`
     - optional `SAMS_ADS_KEY_VERSION`
     - optional `SAMS_ADS_AUTH_SIGNATURE`
   - This is the most accurate non-manual path when available because it can search item ids in a Sam's catalog directly.
   - The official API is an advertising-partner API, not a public lookup endpoint. It may require signed Walmart/Sam's request headers beyond a bearer token.

6. SerpApi Google Shopping search
   - Used when `SERPAPI_KEY` or `SERPAPI_API_KEY` is configured.
   - Results are accepted only when source evidence points to Sam's Club and the product title plausibly overlaps the receipt label.

7. DuckDuckGo HTML search
   - No key required.
   - Results are accepted only from `samsclub.com` URLs.

8. Sam's Club product page refinement
   - When any accepted result has a `samsclub.com` product page URL, the function fetches that page and prefers the product name from JSON-LD, then social meta title, then the page title.
   - The refined page name still has to plausibly match the receipt label.

9. Receipt label fallback
   - Lowest confidence.
   - Kept visible so the user can manually confirm or correct it.

## Operational Notes

- The frontend still requires user confirmation before assigning categories for product names that are not from `verified_lookup`.
- For accounting/export accuracy, account-owned overrides plus service-controlled canonical mappings are the long-term verified source of truth.
- The July 25 ownership migration reconstructs each user's latest legacy mappings from their audit rows. Ambiguous shared rows without reliable ownership are preserved in a service-only quarantine rather than exposed to every user.
- Release order is deliberate: migration 008 adds the owned path while transparently routing the old browser's shared-table write shape into the caller's private override; after the replacement browser is live, migration 010 replays any transition-window audits, resets the canonical seeds, and removes legacy direct-write privileges.
- Generic labels such as numeric-only strings, `24CT`, `TAX`, and other non-distinctive receipt text should not trigger paid search calls.
- Sam's instant savings should stay attached to the parsed line item so split amounts reflect net cost.

## Better Accuracy Options

- Best no-credential path: direct Sam's item search by normalized receipt item number, then product-page title refinement.
- Best credentialed path: obtain Sam's Advertising Catalog API credentials and configure the `SAMS_ADS_*` environment variables.
- Best internal path: keep building account-owned overrides from user confirmations and seed genuinely canonical repeat purchases through reviewed migrations.
- Useful fallback: keep SerpApi enabled, but use it as a candidate finder only. Do not trust results unless the source and receipt-label overlap pass validation.
- Avoid using broad web search alone for accounting line items. It can return plausible but wrong products when receipt labels are abbreviated.

## References

- Sam's Advertising Partners Catalog Item Search: https://developer.samsclub.com/API/catalog-item-search/
- SerpApi Google Shopping Results API: https://serpapi.com/shopping-results
- Walmart Marketplace Item Search API, useful for Walmart receipts when UPC/GTIN is available: https://developer.walmart.com/us-marketplace/lang-es/docs/item-search-for-the-walmart-catalog
