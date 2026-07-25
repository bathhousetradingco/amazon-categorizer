import { assertEquals, assertMatch } from "jsr:@std/assert";
import { buildAskAiPrompt, normalizeCategories } from "./prompt.ts";

Deno.test("normalizeCategories accepts strings and rich category objects", () => {
  const normalized = JSON.parse(JSON.stringify(normalizeCategories([
    "Needs Review",
    {
      name: "Office Supplies",
      description: "Paper and pens",
      tax_treatment: "expense",
    },
  ])));

  assertEquals(
    normalized,
    [
      { name: "Needs Review" },
      {
        name: "Office Supplies",
        description: "Paper and pens",
        tax_treatment: "expense",
      },
    ],
  );
});

Deno.test("buildAskAiPrompt includes transaction and receipt context", () => {
  const prompt = buildAskAiPrompt(
    {
      user_input: "We used this for product labels.",
      tax_year: 2026,
      transaction: {
        title: "SAMS CLUB",
        vendor: "Sam's Club",
        amount: 22.48,
      },
      receipt_item: {
        item_number: "990008301",
        product_name: "Folgers Dark Roast Ground Coffee",
      },
    },
    [{
      name: "Inventory - Packaging",
      description: "Packaging attached to product.",
    }],
  );

  assertMatch(prompt, /Bathhouse Trading Co/);
  assertMatch(prompt, /Item number: 990008301/);
  assertMatch(prompt, /Inventory - Packaging/);
  assertMatch(prompt, /deduction_status/);
  assertMatch(prompt, /paper plates, cups, napkins/);
  assertMatch(prompt, /all available categories/);
  assertMatch(prompt, /Book-year suggestion: 2026/);
  assertMatch(prompt, /not a determination of the filing year/);
  assertMatch(prompt, /Never infer the operational category from the purchase date/);
  assertMatch(prompt, /Inventory \/ COGS Input/);
  assertMatch(prompt, /shower steamers/);
  assertMatch(prompt, /product packaging/);
  assertMatch(prompt, /IRS research context/);
  assertMatch(prompt, /Do not claim a live IRS lookup/);
});

Deno.test("buildAskAiPrompt treats a missing book year as unknown context", () => {
  const prompt = buildAskAiPrompt(
    {
      user_input: "Used in the business.",
    },
    [{ name: "Needs Review" }],
  );

  assertMatch(prompt, /Book-year suggestion: not provided/);
  assertMatch(prompt, /not a determination of the filing year/);
});

Deno.test("buildAskAiPrompt includes deterministic tax guidance block", () => {
  const prompt = buildAskAiPrompt(
    {
      user_input: "Coffee for volunteers while they work.",
    },
    [{ name: "Meals & Refreshments" }],
    "Tax guidance lookup:\n- Recommended category: Meals & Refreshments",
  );

  assertMatch(prompt, /Tax guidance lookup/);
  assertMatch(prompt, /Recommended category: Meals & Refreshments/);
});

Deno.test("buildAskAiPrompt includes optional IRS research context block", () => {
  const prompt = buildAskAiPrompt(
    {
      user_input: "Is this deductible under Schedule C?",
      tax_year: 2026,
    },
    [{ name: "Needs Review" }],
    "",
    "IRS research context:\n- Summary: Schedule C requires ordinary and necessary business use.",
  );

  assertMatch(prompt, /IRS research context/);
  assertMatch(prompt, /ordinary and necessary business use/);
});
