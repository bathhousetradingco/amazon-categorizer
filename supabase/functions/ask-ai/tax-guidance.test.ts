import { assertEquals, assertStringIncludes } from "jsr:@std/assert";
import {
  applyTaxGuidance,
  buildTaxGuidancePromptBlock,
  lookupTaxGuidance,
  normalizeDeductionStatus,
} from "./tax-guidance.ts";
import type { AskAiCategory } from "./prompt.ts";

const categories: AskAiCategory[] = [
  { name: "Inventory - Raw Materials" },
  { name: "Inventory - Packaging" },
  { name: "Inventory - Resale" },
  { name: "Inventory - Freight In" },
  { name: "Production Supplies" },
  { name: "Shipping Supplies" },
  { name: "Shipping to Customers" },
  { name: "Advertising & Marketing" },
  { name: "Commissions & Merchant Fees" },
  { name: "Bank Fees" },
  { name: "Software & Subscriptions" },
  { name: "Insurance" },
  { name: "Utilities" },
  { name: "Office Supplies" },
  { name: "Equipment & Fixed Assets" },
  { name: "Meals & Refreshments" },
  { name: "Professional Services" },
  { name: "Vehicle / Fuel" },
  { name: "Taxes & Licenses" },
  { name: "Interest Expense" },
  { name: "Needs Review" },
];

Deno.test("lookupTaxGuidance classifies coffee for workers as meals review", () => {
  const guidance = lookupTaxGuidance({
    user_input: "We buy coffee for us and volunteers to drink while we work.",
    receipt_item: {
      product_name: "Folgers Dark Roast Ground Coffee",
      amount: 13.98,
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Meals & Refreshments");
  assertEquals(guidance?.deduction_status, "Review Required");
  assertEquals(guidance?.id, "worker-refreshments");
});

Deno.test("applyTaxGuidance does not splice advisory food guidance into a conflicting model category", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Coffee for the team while working in the studio.",
    receipt_item: {
      product_name: "Member's Mark Coffee",
    },
  }, categories);
  const result = applyTaxGuidance(
    {
      category: "Office Supplies",
      reasoning: "Used in the office.",
      confidence: "Medium",
      deduction_status: "Deductible",
      tax_consideration: "",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Office Supplies");
  assertEquals(result.deduction_status, "Deductible");
  assertEquals(result.tax_consideration, "");
  assertEquals(result.follow_up_question, "");
});

Deno.test("applyTaxGuidance keeps deterministic follow-up when model agrees with guidance category", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Coffee from a receipt, not sure how it was used.",
    receipt_item: {
      product_name: "Member's Mark Coffee",
    },
  }, categories);
  const result = applyTaxGuidance(
    {
      category: "Meals & Refreshments",
      reasoning: "The purchase is food or drink.",
      confidence: "Medium",
      deduction_status: "Review Required",
      tax_consideration: "",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Meals & Refreshments");
  assertStringIncludes(result.follow_up_question || "", "Who consumed");
  assertStringIncludes(result.tax_consideration || "", "Business meal");
});

Deno.test("applyTaxGuidance still forces hard personal-use safety overrides", () => {
  const guidance = lookupTaxGuidance({
    user_input: "This was for home and family use, not business.",
    transaction: {
      title: "Amazon purchase",
    },
  }, categories);
  const result = applyTaxGuidance(
    {
      category: "Office Supplies",
      reasoning: "The purchase looks like supplies.",
      confidence: "Medium",
      deduction_status: "Deductible",
      tax_consideration: "",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Needs Review");
  assertEquals(result.deduction_status, "Potentially Non-Deductible");
  assertStringIncludes(result.reasoning || "", "personal or owner use");
});

Deno.test("lookupTaxGuidance routes product inputs to COGS ingredients", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Coffee grounds used as an ingredient in a soap batch.",
    receipt_item: {
      product_name: "Ground Coffee",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Raw Materials");
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
  assertStringIncludes(
    guidance?.tax_consideration || "",
    "not a current operating expense",
  );
});

Deno.test("lookupTaxGuidance routes product labels to COGS packaging", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Labels that go on finished soap products.",
    transaction: {
      title: "Product label order",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Packaging");
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
});

Deno.test("lookupTaxGuidance understands Bathhouse product packaging terms", () => {
  const guidance = lookupTaxGuidance({
    user_input: "This is packaging for our shower steamers.",
    transaction: {
      title: "Clear shrink wrap bags",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Packaging");
});

Deno.test("lookupTaxGuidance understands Bathhouse product ingredient terms", () => {
  const guidance = lookupTaxGuidance({
    user_input: "This is an ingredient that goes in our shower steamers.",
    receipt_item: {
      product_name: "Menthol crystals",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Raw Materials");
});

Deno.test("lookupTaxGuidance routes outbound postage separately from freight-in", () => {
  const guidance = lookupTaxGuidance({
    user_input: "USPS postage to ship customer orders.",
    transaction: {
      title: "USPS Click-N-Ship",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Shipping to Customers");
});

Deno.test("lookupTaxGuidance keeps bank fees distinct from transfers and processor commissions", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Monthly service fee on the business checking account.",
    transaction: {
      title: "Bank service fee",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Bank Fees");
  assertEquals(guidance?.deduction_status, "Deductible");
  assertEquals(guidance?.id, "bank-fees");
});

Deno.test("lookupTaxGuidance routes resale inventory before product ingredients", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Coffee bags bought wholesale to resell as finished goods.",
    receipt_item: {
      product_name: "Ground Coffee",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Resale");
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
});

Deno.test("lookupTaxGuidance routes supplier freight to its inventory cost bucket", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Shipping from supplier for jars used in product packaging.",
    transaction: {
      title: "Supplier freight charge",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Freight In");
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
  assertEquals(guidance?.id, "freight-in");
  assertStringIncludes(
    guidance?.tax_consideration || "",
    "not recorded as a current shipping expense",
  );
});

Deno.test("lookupTaxGuidance preserves the legacy supplier-freight alias", () => {
  const legacyCategories = categories
    .filter((category) => category.name !== "Inventory - Freight In")
    .concat({ name: "COGS - Shipping from Suppliers" });
  const guidance = lookupTaxGuidance({
    user_input: "Inbound shipping from our ingredient supplier.",
  }, legacyCategories);

  assertEquals(
    guidance?.recommended_category,
    "COGS - Shipping from Suppliers",
  );
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
});

Deno.test("lookupTaxGuidance requires review for production supplies", () => {
  const guidance = lookupTaxGuidance({
    user_input:
      "Disposable gloves used while making soap; they do not become part of the product.",
    receipt_item: {
      product_name: "Nitrile gloves",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Production Supplies");
  assertEquals(guidance?.deduction_status, "Review Required");
  assertEquals(guidance?.id, "production-supplies");
  assertStringIncludes(guidance?.tax_consideration || "", "accounting method");
});

Deno.test("applyTaxGuidance replaces a deductible model answer for an agreed inventory category", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Shea butter used as an ingredient in body butter.",
  }, categories);
  const result = applyTaxGuidance(
    {
      category: "Inventory - Raw Materials",
      reasoning: "The ingredient becomes part of the finished product.",
      confidence: "High",
      deduction_status: "Deductible",
      tax_consideration: "",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Inventory - Raw Materials");
  assertEquals(result.deduction_status, "Inventory / COGS Input");
  assertStringIncludes(
    result.tax_consideration || "",
    "period-end COGS rollforward",
  );
});

Deno.test("applyTaxGuidance enforces review status for agreed production supplies", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Paper towels consumed during soap production cleanup.",
    receipt_item: {
      product_name: "Paper towels",
    },
  }, categories);
  const result = applyTaxGuidance(
    {
      category: "Production Supplies",
      reasoning: "Used during production.",
      confidence: "Medium",
      deduction_status: "Deductible",
      tax_consideration: "",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Production Supplies");
  assertEquals(result.deduction_status, "Review Required");
});

Deno.test("normalizeDeductionStatus defaults unknown model values to review", () => {
  assertEquals(
    normalizeDeductionStatus("Immediate write-off"),
    "Review Required",
  );
  assertEquals(
    normalizeDeductionStatus("Inventory / COGS Input"),
    "Inventory / COGS Input",
  );
});

Deno.test("lookupTaxGuidance preserves inventory treatment from the current category when details are sparse", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Please explain the current treatment.",
    transaction: {
      current_category: "Inventory - Raw Materials",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Inventory - Raw Materials");
  assertEquals(guidance?.deduction_status, "Inventory / COGS Input");
  assertStringIncludes(
    guidance?.tax_consideration || "",
    "not current operating expenses",
  );
});

Deno.test("lookupTaxGuidance preserves review treatment from a current Production Supplies category", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Please explain the current treatment.",
    transaction: {
      current_category: "Production Supplies",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Production Supplies");
  assertEquals(guidance?.deduction_status, "Review Required");
  assertEquals(guidance?.id, "current-production-supplies");
});

Deno.test("lookupTaxGuidance does not treat bottled water as product packaging", () => {
  const guidance = lookupTaxGuidance({
    user_input:
      "Bottled water for volunteers to drink while working at the market.",
    receipt_item: {
      product_name: "Member's Mark Bottled Water",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Meals & Refreshments");
  assertEquals(guidance?.id, "worker-refreshments");
});

Deno.test("lookupTaxGuidance routes water bills to utilities", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Water bill for the production space.",
    transaction: {
      title: "City Water Utility",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Utilities");
});

Deno.test("lookupTaxGuidance routes public food samples to advertising review", () => {
  const guidance = lookupTaxGuidance({
    user_input:
      "Free coffee samples given to the general public as a market promotion.",
    receipt_item: {
      product_name: "Coffee",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Advertising & Marketing");
  assertEquals(guidance?.deduction_status, "Review Required");
});

Deno.test("lookupTaxGuidance does not treat production transfer tooling as food because of a drink-related item label", () => {
  const guidance = lookupTaxGuidance({
    user_input:
      "Used to pipe product into production vessels, not for drinking or consumption.",
    receipt_item: {
      product_name: "Drink dispenser pump",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Equipment & Fixed Assets");
  assertEquals(guidance?.id, "equipment");
});

Deno.test("lookupTaxGuidance routes business content subscriptions to subscription review", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Recipe subscription used for product development ideas.",
    transaction: {
      title: "PATREON",
    },
    receipt_item: {
      receipt_label: "All Recipes + One Monthly Bonus Recipe",
      amount: 7,
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Software & Subscriptions");
  assertEquals(guidance?.deduction_status, "Review Required");
});

Deno.test("lookupTaxGuidance routes printer ink to office supplies instead of equipment", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Ink cartridges for printing product labels.",
    transaction: {
      title: "Printer ink cartridge refill",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Office Supplies");
  assertEquals(guidance?.id, "office-supplies");
});

Deno.test("lookupTaxGuidance still routes a label printer to equipment review", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Label printer for printing product labels.",
    transaction: {
      title: "Thermal label printer",
    },
  }, categories);

  assertEquals(guidance?.recommended_category, "Equipment & Fixed Assets");
  assertEquals(guidance?.id, "equipment");
});

Deno.test("applyTaxGuidance does not force broad equipment guidance over OpenAI context", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Label printer for printing product labels.",
    transaction: {
      title: "Thermal label printer",
    },
  }, categories);
  assertEquals(guidance?.id, "equipment");
  const result = applyTaxGuidance(
    {
      category: "Office Supplies",
      reasoning:
        "The user's description makes this an office workflow supply, not inventory or packaging.",
      confidence: "Medium",
      deduction_status: "Deductible",
      tax_consideration: "Consumable supplies are generally expensed.",
      follow_up_question: "",
    },
    guidance,
    categories,
  );

  assertEquals(result.category, "Office Supplies");
  assertEquals(result.deduction_status, "Deductible");
  assertStringIncludes(result.reasoning || "", "office workflow supply");
});

Deno.test("buildTaxGuidancePromptBlock includes rule and source basis", () => {
  const guidance = lookupTaxGuidance({
    user_input: "Coffee for volunteers while they work.",
    receipt_item: {
      product_name: "Coffee",
    },
  }, categories);
  const block = buildTaxGuidancePromptBlock(guidance);

  assertStringIncludes(block, "Tax guidance lookup:");
  assertStringIncludes(block, "IRS Pub. 15-B");
  assertStringIncludes(block, "advisory tax/category context");
});
