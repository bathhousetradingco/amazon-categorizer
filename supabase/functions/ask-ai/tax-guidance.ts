import type { AskAiCategory, AskAiContext } from "./prompt.ts";

export const DEDUCTION_STATUSES = [
  "Deductible",
  "Inventory / COGS Input",
  "Review Required",
  "Potentially Non-Deductible",
] as const;

export type DeductionStatus = typeof DEDUCTION_STATUSES[number];

export type TaxGuidance = {
  id: string;
  recommended_category: string;
  deduction_status: DeductionStatus;
  confidence: "High" | "Medium" | "Low";
  reasoning: string;
  tax_consideration: string;
  follow_up_question?: string;
  source_summary: string;
};

type AskAiResult = {
  category?: string;
  reasoning?: string;
  confidence?: string;
  deduction_status?: string;
  tax_consideration?: string;
  follow_up_question?: string;
};

export function lookupTaxGuidance(
  context: AskAiContext,
  categories: AskAiCategory[],
): TaxGuidance | null {
  const availableCategories = new Set(
    categories.map((category) => category.name),
  );
  const itemText = normalizeLookupText(
    [
      context.transaction?.title,
      context.transaction?.vendor,
      context.receipt_item?.product_name,
      context.receipt_item?.receipt_label,
    ].filter(Boolean).join(" "),
  );
  const useText = normalizeLookupText(context.user_input);
  const combinedText = `${itemText} ${useText}`.trim();
  const foodGuidanceEligible = isFoodOrBeverage(combinedText) &&
    !isNonFoodProductionUseCase(useText);

  if (
    /\b(personal|for home|family|owner draw|owner personal|not business|private use)\b/
      .test(useText)
  ) {
    return guidance(availableCategories, {
      id: "personal-use",
      categories: ["Needs Review"],
      deduction_status: "Potentially Non-Deductible",
      confidence: "High",
      reasoning:
        "The explanation suggests personal or owner use rather than an ordinary and necessary business expense.",
      tax_consideration:
        "Personal expenses and owner benefits should not be exported as deductible Schedule C expenses without accountant review.",
      source_summary:
        "Schedule C ordinary-and-necessary business expense standard.",
    });
  }

  if (
    /\b(penalty|penalties|fine|fines|federal income tax|estimated income tax|irs payment|1040 payment)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "tax-penalty-or-income-tax",
      categories: ["Needs Review"],
      deduction_status: "Potentially Non-Deductible",
      confidence: "High",
      reasoning:
        "Federal income tax payments, personal estimated taxes, and penalties are not routine deductible business operating expenses.",
      tax_consideration:
        "Keep out of normal expense categories until the accountant confirms treatment.",
      source_summary: "Schedule C tax and penalty limitations.",
    });
  }

  if (
    /\b(resale|resell|finished goods?|inventory for sale|sell as is|sold as is|wholesale item)\b/
      .test(useText)
  ) {
    return guidance(availableCategories, {
      id: "resale-inventory",
      categories: [
        "Inventory - Resale",
        "COGS - Resale Inventory",
        "Needs Review",
      ],
      deduction_status: "Inventory / COGS Input",
      confidence: "High",
      reasoning:
        "The item is bought for resale without becoming an operating supply.",
      tax_consideration:
        "This purchase is an inventory acquisition-cost input. It is held in inventory and recognized through the period-end COGS rollforward as the related goods are sold, not recorded as a current operating expense or as already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III lines 35-42 inventory/COGS treatment.",
    });
  }

  if (
    /\b(freight in|inbound shipping|shipping from supplier|supplier shipping|shipping for ingredients|shipping for jars|freight charge)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "freight-in",
      categories: [
        "Inventory - Freight In",
        "COGS - Shipping from Suppliers",
        "Needs Review",
      ],
      deduction_status: "Inventory / COGS Input",
      confidence: "High",
      reasoning:
        "Shipping paid to receive inventory, ingredients, or product packaging is supplier freight, not customer shipping.",
      tax_consideration:
        "This freight is an inventory acquisition-cost input. It is held with the related inventory and recognized through the period-end COGS rollforward as the related goods are sold or consumed, not recorded as a current shipping expense or as already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 inventory/freight-in treatment and IRS Pub. 551 cost-basis guidance.",
    });
  }

  if (
    isProductPackagingUseCase(combinedText, useText) &&
    !/\b(ship|shipping|mail|postage|ups|usps|fedex)\b/.test(combinedText) &&
    !isPrintingEquipmentOrConsumableUseCase(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "product-packaging",
      categories: ["Inventory - Packaging", "COGS - Packaging", "Needs Review"],
      deduction_status: "Inventory / COGS Input",
      confidence: "High",
      reasoning:
        "Packaging or labels that stay with the product at sale belong with inventory/product cost rather than office supplies.",
      tax_consideration:
        "This product packaging is an inventory/production-cost input. It is held in inventory and recognized through the period-end COGS rollforward as the related goods are sold, not recorded as a current supplies expense or as already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III inventory/COGS guidance for containers and product costs.",
    });
  }

  if (isProductionSupplyUseCase(combinedText, useText)) {
    return guidance(availableCategories, {
      id: "production-supplies",
      categories: ["Production Supplies", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The item appears to support manufacturing but does not become part of the finished product.",
      tax_consideration:
        "Manufacturing supplies and allocable production overhead may belong in inventory/COGS, while some ordinary consumables may be current expenses. The facts and the business's accounting method must be reviewed before export.",
      follow_up_question:
        "Is this consumed directly in production, and does your accounting method capitalize this type of manufacturing supply or overhead into inventory?",
      source_summary:
        "IRS Pub. 334, Pub. 583, and Schedule C inventory and accounting-method guidance.",
    });
  }

  if (isProductInputUseCase(useText)) {
    return guidance(availableCategories, {
      id: "product-input",
      categories: [
        "Inventory - Raw Materials",
        "COGS - Ingredients",
        "Needs Review",
      ],
      deduction_status: "Inventory / COGS Input",
      confidence: "Medium",
      reasoning:
        "The explanation says the item is used as a product input, so the business-use category should follow raw-material inventory rather than a general expense bucket.",
      tax_consideration:
        "Confirm the item physically becomes part of products sold. It is an inventory/production-cost input recognized through the period-end COGS rollforward as related goods are sold or consumed, not a current operating expense or already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III distinguish inventory/COGS inputs from current operating expenses.",
    });
  }

  if (
    /\b(shipping box|mailers?|bubble wrap|packing tape|tissue paper|void fill|packing paper|poly mailer|ship orders?|send orders?|customer shipment)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "shipping-supplies",
      categories: ["Shipping Supplies", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning:
        "Materials used to ship orders to customers are shipping supplies, not product packaging COGS or office supplies.",
      tax_consideration:
        "Keep outbound shipping materials separate from product packaging attached to inventory.",
      source_summary:
        "Schedule C ordinary business supplies/other expense mapping.",
    });
  }

  if (
    /\b(postage|shipping label|usps|ups|fedex|pirate ship|shipstation|shopify shipping|delivery to customer)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "shipping-to-customers",
      categories: ["Shipping to Customers", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning:
        "Postage or carrier fees to deliver customer orders are outbound shipping costs.",
      tax_consideration:
        "Do not mix outbound customer shipping with freight-in from suppliers.",
      source_summary:
        "Schedule C ordinary business delivery/postage expense mapping.",
    });
  }

  if (
    /\b(electric|electricity|water bill|gas utility|internet|wifi|phone service|utility|utilities)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "utilities",
      categories: ["Utilities", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning: "The expense appears to be a utility used in the business.",
      tax_consideration:
        "Utilities can be deductible, but mixed home/business use may require allocation.",
      source_summary:
        "Schedule C line 25 utilities; allocation required for mixed use.",
    });
  }

  if (
    foodGuidanceEligible &&
    /\b(general public|public giveaway|free samples?|sampled to customers?|customer samples?|promo|promotion|advertis|marketing|goodwill)\b/
      .test(useText)
  ) {
    return guidance(availableCategories, {
      id: "public-food-advertising",
      categories: [
        "Advertising & Marketing",
        "Meals & Refreshments",
        "Meals",
        "Needs Review",
      ],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "Food or beverages provided to the general public can be promotional rather than an employee/owner meal.",
      tax_consideration:
        "IRS meal-limit exceptions can apply to food or beverages provided to the general public as advertising, but the facts should be reviewed before export.",
      follow_up_question:
        "Was this provided broadly to the general public, or only to owners, workers, volunteers, or selected customers?",
      source_summary:
        "IRS Pub. 463 exception for meals provided to the general public as advertising.",
    });
  }

  if (foodGuidanceEligible && isWorkerRefreshmentUseCase(useText)) {
    return guidance(availableCategories, {
      id: "worker-refreshments",
      categories: ["Meals & Refreshments", "Meals", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "High",
      reasoning:
        "Food or beverages provided for people working are meal/de minimis fringe-benefit territory, not office supplies.",
      tax_consideration:
        "IRS guidance treats coffee, doughnuts, and soft drinks as de minimis meals/fringe benefits, while Schedule C meal deductions are generally reported on line 24b and are commonly limited. Because volunteers, owners, employees, and post-2025 food/beverage rules can change deductibility, keep this in Meals & Refreshments and review with the accountant.",
      follow_up_question: "",
      source_summary:
        "IRS Pub. 15-B de minimis meals; Schedule C instructions line 24b business meals.",
    });
  }

  if (
    foodGuidanceEligible &&
    /\b(office|supplies?|admin|operations?)\b/.test(useText)
  ) {
    return guidance(availableCategories, {
      id: "food-beverage-not-office-supplies",
      categories: ["Meals & Refreshments", "Meals", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The item is food or beverage, so it should not be treated as office supplies just because it supports office work.",
      tax_consideration:
        "Classify food and beverage purchases separately from office consumables; review meals/fringe-benefit limits before tax export.",
      follow_up_question:
        "Was this food or drink consumed by workers/owners, provided to customers, or used as a product ingredient?",
      source_summary: "IRS Pub. 15-B and Schedule C meal-expense guidance.",
    });
  }

  if (foodGuidanceEligible) {
    return guidance(availableCategories, {
      id: "food-beverage-general",
      categories: ["Meals & Refreshments", "Meals", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "Food and beverage purchases need meals/fringe-benefit review before tax export.",
      tax_consideration:
        "Business meal deductions are generally limited and require facts about who consumed the food, business purpose, and whether employees, owners, customers, or volunteers were involved.",
      follow_up_question:
        "Who consumed this food or drink, and was it for workers, owners, customers, travel, an event, resale, or product production?",
      source_summary: "IRS Pub. 15-B and Schedule C instructions line 24b.",
    });
  }

  if (
    /\b(facebook ads?|google ads?|meta ads?|advertis|marketing|promo|promotion|sponsorship|booth sign|banner|flyer|business cards?|canva)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "advertising",
      categories: ["Advertising & Marketing", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning: "The expense is for promotion or customer acquisition.",
      tax_consideration:
        "Advertising maps to Schedule C line 8 when ordinary and necessary for the business.",
      source_summary: "Schedule C line 8 advertising.",
    });
  }

  if (
    /\b(bank (?:service )?fee|monthly (?:account )?(?:service )?fee|wire fee|ach fee|overdraft fee|nsf fee|returned payment fee)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "bank-fees",
      categories: ["Bank Fees", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning:
        "The charge appears to be a fee from the business bank account rather than a transfer, principal payment, processor commission, or interest charge.",
      tax_consideration:
        "Business bank fees are generally listed separately with other Schedule C expenses; keep interest and merchant-processing commissions in their dedicated categories.",
      source_summary:
        "Schedule C line 27a other-expense itemization and ordinary business expense treatment.",
    });
  }

  if (
    /\b(shopify fee|square fee|stripe|paypal fee|merchant fee|processing fee|commission|faire commission|transaction fee)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "merchant-fees",
      categories: ["Commissions & Merchant Fees", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning:
        "Payment processor or marketplace fees are commissions/merchant fees.",
      tax_consideration:
        "Processor and marketplace fees map cleanly to Schedule C commissions and fees.",
      source_summary: "Schedule C line 10 commissions and fees.",
    });
  }

  if (
    /\b(patreon|paid newsletter|digital content|content subscription|recipe subscription|online course|training course|business training|digital membership|creator membership)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "business-content-subscription",
      categories: [
        "Software & Subscriptions",
        "Professional Services",
        "Needs Review",
      ],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The purchase appears to be a paid digital membership, content subscription, or training resource.",
      tax_consideration:
        "Classify business-use subscriptions separately from personal content; confirm it is ordinary and necessary for product development, operations, marketing, or training before export.",
      follow_up_question:
        "Was this subscription used directly for Bathhouse operations, product development, marketing, or training rather than personal use?",
      source_summary:
        "Schedule C ordinary-and-necessary business expense standard; other expense itemization.",
    });
  }

  if (
    /\b(subscription|software|shopify|quickbooks|supabase|plaid|domain|hosting|app|saas|google workspace|microsoft 365)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "software-subscriptions",
      categories: ["Software & Subscriptions", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning:
        "The purchase is a digital tool or subscription used to run the business.",
      tax_consideration:
        "Recurring software is usually tracked as an ordinary business expense or other expense.",
      source_summary: "Schedule C ordinary business expense mapping.",
    });
  }

  if (
    /\b(liability insurance|business insurance|product liability|insurance premium)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "insurance",
      categories: ["Insurance", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning: "The expense is business or product liability insurance.",
      tax_consideration:
        "Business insurance maps to Schedule C line 15 when not health/owner personal coverage.",
      source_summary: "Schedule C line 15 insurance.",
    });
  }

  if (
    /\b(printer paper|receipt paper|ink cartridges?|printer ink|ink refill|toner|label rolls?|label tape|thermal labels?|pens?|file folders?|desk organizers?|office|admin|storage bins?|organizer|clipboard|staples?)\b/
      .test(combinedText) &&
    !isFoodOrBeverage(combinedText) &&
    !isDurableEquipmentUseCase(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "office-supplies",
      categories: ["Office Supplies", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "Medium",
      reasoning:
        "The item is an admin/office consumable rather than inventory, shipping material, food, or equipment.",
      tax_consideration:
        "Office consumables generally map to Schedule C office expense.",
      source_summary: "Schedule C line 18 office expense.",
    });
  }

  if (
    isDurableEquipmentUseCase(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "equipment",
      categories: ["Equipment & Fixed Assets", "Equipment", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The purchase appears to be durable equipment rather than a consumable supply.",
      tax_consideration:
        "Equipment may need capitalization, depreciation, de minimis safe harbor, or Section 179 review before export.",
      source_summary: "Capitalization/depreciation review for business assets.",
    });
  }

  if (
    /\b(cpa|accountant|bookkeep|lawyer|attorney|legal|consultant|professional service|tax preparer)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "professional-services",
      categories: ["Professional Services", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning: "The expense is for outside professional support.",
      tax_consideration:
        "Professional fees generally map to Schedule C line 17 when business-related.",
      source_summary: "Schedule C line 17 legal and professional services.",
    });
  }

  if (
    /\b(gas|gasoline|fuel|diesel)\b/.test(combinedText) &&
    /\b(market|pickup|supply run|delivery|business trip|miles|vehicle|car|truck)\b/
      .test(useText)
  ) {
    return guidance(availableCategories, {
      id: "fuel",
      categories: ["Vehicle / Fuel", "Fuel", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The expense appears to be vehicle fuel for business travel or supply pickup.",
      tax_consideration:
        "Vehicle expenses need mileage/actual-expense method support and mixed-use allocation.",
      source_summary: "Schedule C vehicle expense substantiation.",
    });
  }

  if (
    /\b(business license|license fee|permit|state filing|sales tax permit|registration fee)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "taxes-licenses",
      categories: ["Taxes & Licenses", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "High",
      reasoning: "The expense is a business license, permit, or filing fee.",
      tax_consideration:
        "Business taxes and licenses map to Schedule C line 23, excluding federal income taxes and penalties.",
      source_summary: "Schedule C line 23 taxes and licenses.",
    });
  }

  if (
    /\b(interest charge|credit card interest|loan interest|business loan interest)\b/
      .test(combinedText)
  ) {
    return guidance(availableCategories, {
      id: "interest-expense",
      categories: ["Interest Expense", "Needs Review"],
      deduction_status: "Deductible",
      confidence: "Medium",
      reasoning:
        "The expense is interest on a business debt or business credit card.",
      tax_consideration:
        "Confirm the underlying debt is business-related and separate principal from interest.",
      source_summary: "Schedule C line 16b other interest.",
    });
  }

  const currentCategory = String(
    context.transaction?.current_category || "",
  ).trim();
  const currentInventoryGuidance = lookupCurrentInventoryCategoryGuidance(
    currentCategory,
    availableCategories,
  );
  if (currentInventoryGuidance) return currentInventoryGuidance;

  if (currentCategory === "Production Supplies") {
    return guidance(availableCategories, {
      id: "current-production-supplies",
      categories: ["Production Supplies", "Needs Review"],
      deduction_status: "Review Required",
      confidence: "Medium",
      reasoning:
        "The current category is Production Supplies, which needs tax-treatment review even when the operational category is correct.",
      tax_consideration:
        "Manufacturing supplies and allocable production overhead may belong in inventory/COGS, while some ordinary consumables may be current expenses. Confirm the facts and accounting method before export.",
      follow_up_question:
        "Is this consumed directly in production, and does your accounting method capitalize this type of manufacturing supply or overhead into inventory?",
      source_summary:
        "IRS Pub. 334, Pub. 583, and Schedule C inventory and accounting-method guidance.",
    });
  }

  return null;
}

function lookupCurrentInventoryCategoryGuidance(
  currentCategory: string,
  availableCategories: Set<string>,
): TaxGuidance | null {
  const rules = [
    {
      id: "current-raw-material-inventory",
      names: ["Inventory - Raw Materials", "COGS - Ingredients"],
      categories: [
        "Inventory - Raw Materials",
        "COGS - Ingredients",
        "Needs Review",
      ],
      reasoning:
        "The current category identifies this purchase as a raw-material inventory input.",
      tax_consideration:
        "Raw materials are inventory/production-cost inputs recognized through the period-end COGS rollforward as related goods are sold or consumed, not current operating expenses or already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III inventory/COGS guidance.",
    },
    {
      id: "current-product-packaging-inventory",
      names: ["Inventory - Packaging", "COGS - Packaging"],
      categories: [
        "Inventory - Packaging",
        "COGS - Packaging",
        "Needs Review",
      ],
      reasoning:
        "The current category identifies this purchase as product-packaging inventory.",
      tax_consideration:
        "Product packaging that accompanies the product is an inventory/production-cost input recognized through the period-end COGS rollforward as related goods are sold, not a current supplies expense or already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III inventory/COGS guidance for containers and product costs.",
    },
    {
      id: "current-resale-inventory",
      names: ["Inventory - Resale", "COGS - Resale Inventory"],
      categories: [
        "Inventory - Resale",
        "COGS - Resale Inventory",
        "Needs Review",
      ],
      reasoning:
        "The current category identifies this purchase as merchandise held for resale.",
      tax_consideration:
        "Resale purchases are inventory acquisition-cost inputs recognized through the period-end COGS rollforward as the goods are sold, not current operating expenses or already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 and Schedule C Part III lines 35-42 inventory/COGS treatment.",
    },
    {
      id: "current-freight-in-inventory",
      names: ["Inventory - Freight In", "COGS - Shipping from Suppliers"],
      categories: [
        "Inventory - Freight In",
        "COGS - Shipping from Suppliers",
        "Needs Review",
      ],
      reasoning:
        "The current category identifies this purchase as inbound freight that acquires inventory.",
      tax_consideration:
        "Freight-in is an inventory acquisition-cost input recognized through the period-end COGS rollforward with the related goods, not a current customer-shipping expense or already-recognized COGS.",
      source_summary:
        "IRS Pub. 334 inventory/freight-in treatment and IRS Pub. 551 cost-basis guidance.",
    },
  ];
  const rule = rules.find((entry) => entry.names.includes(currentCategory));
  if (!rule) return null;

  return guidance(availableCategories, {
    id: rule.id,
    categories: rule.categories,
    deduction_status: "Inventory / COGS Input",
    confidence: "Medium",
    reasoning: rule.reasoning,
    tax_consideration: rule.tax_consideration,
    source_summary: rule.source_summary,
  });
}

export function buildTaxGuidancePromptBlock(
  guidance: TaxGuidance | null,
): string {
  if (!guidance) return "";

  return [
    "Tax guidance lookup:",
    `- Matched rule: ${guidance.id}`,
    `- Recommended category: ${guidance.recommended_category}`,
    `- Deduction status: ${guidance.deduction_status}`,
    `- Confidence: ${guidance.confidence}`,
    `- Reasoning: ${guidance.reasoning}`,
    `- Tax consideration: ${guidance.tax_consideration}`,
    guidance.follow_up_question
      ? `- Follow-up question: ${guidance.follow_up_question}`
      : "",
    `- Source basis: ${guidance.source_summary}`,
    "Use this as advisory tax/category context only. Weigh it against the user's full explanation, transaction details, and receipt details. Do not force this category if the described business use supports a better category.",
  ].filter(Boolean).join("\n");
}

export function applyTaxGuidance(
  result: AskAiResult,
  guidance: TaxGuidance | null,
  categories: AskAiCategory[],
): AskAiResult {
  const safeResult = {
    ...result,
    deduction_status: normalizeDeductionStatus(result.deduction_status),
  };
  if (!guidance) return safeResult;

  const allowed = new Set(categories.map((category) => category.name));
  const recommendedCategory = allowed.has(guidance.recommended_category)
    ? guidance.recommended_category
    : "Needs Review";
  const modelCategory = String(safeResult.category || "").trim();
  const hasAllowedModelCategory = allowed.has(modelCategory);
  const shouldForce = shouldForceTaxSafetyOverride(guidance);
  const category = shouldForce
    ? recommendedCategory
    : hasAllowedModelCategory
    ? modelCategory
    : recommendedCategory;
  const usedGuidanceFallback = !shouldForce && !hasAllowedModelCategory;
  const shouldApplyGuidanceOverlay = shouldForce || usedGuidanceFallback ||
    modelCategory === recommendedCategory;
  const shouldApplyGuidanceStatus = shouldForce || usedGuidanceFallback ||
    (modelCategory === recommendedCategory &&
      shouldEnforceGuidanceTaxStatus(guidance));

  return {
    ...safeResult,
    category,
    confidence: shouldForce || usedGuidanceFallback
      ? guidance.confidence
      : safeResult.confidence,
    deduction_status: shouldApplyGuidanceStatus
      ? guidance.deduction_status
      : safeResult.deduction_status,
    reasoning: shouldForce || usedGuidanceFallback
      ? mergeSentences(safeResult.reasoning, guidance.reasoning)
      : safeResult.reasoning,
    tax_consideration: shouldApplyGuidanceOverlay
      ? mergeSentences(
        safeResult.tax_consideration,
        guidance.tax_consideration,
      )
      : safeResult.tax_consideration,
    follow_up_question: shouldApplyGuidanceOverlay
      ? safeResult.follow_up_question || guidance.follow_up_question || ""
      : safeResult.follow_up_question || "",
  };
}

export function normalizeDeductionStatus(value: unknown): DeductionStatus {
  const normalized = String(value || "").trim();
  return DEDUCTION_STATUSES.includes(normalized as DeductionStatus)
    ? normalized as DeductionStatus
    : "Review Required";
}

function shouldForceTaxSafetyOverride(guidance: TaxGuidance): boolean {
  return new Set([
    "personal-use",
    "tax-penalty-or-income-tax",
  ]).has(guidance.id);
}

function shouldEnforceGuidanceTaxStatus(guidance: TaxGuidance): boolean {
  return guidance.deduction_status === "Inventory / COGS Input" ||
    guidance.id === "production-supplies" ||
    guidance.id === "current-production-supplies";
}

function guidance(
  availableCategories: Set<string>,
  input: Omit<TaxGuidance, "recommended_category"> & { categories: string[] },
): TaxGuidance {
  const { categories, ...rest } = input;
  const recommendedCategory = chooseAvailableCategory(
    availableCategories,
    categories,
  );

  return {
    ...rest,
    recommended_category: recommendedCategory,
    deduction_status: recommendedCategory === "Needs Review" &&
        rest.deduction_status === "Inventory / COGS Input"
      ? "Review Required"
      : rest.deduction_status,
  };
}

function chooseAvailableCategory(
  availableCategories: Set<string>,
  candidates: string[],
): string {
  return candidates.find((category) => availableCategories.has(category)) ||
    "Needs Review";
}

function normalizeLookupText(value: unknown): string {
  return String(value || "")
    .toLowerCase()
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isFoodOrBeverage(text: string): boolean {
  if (/\b(water bill|water utility|water service)\b/.test(text)) return false;

  return /\b(coffee|espresso|folgers|starbucks|k\s*cup|kcup|tea|cocoa|bottled water|water bottles?|soda|soft drinks?|drink|drinks|beverage|beverages|doughnuts?|donuts?|snacks?|food|lunch|meal|meals|breakfast|candy|cookies?)\b/
    .test(text);
}

function isWorkerRefreshmentUseCase(text: string): boolean {
  return /\b(employee|employees|staff|team|crew|worker|workers|volunteer|volunteers|intern|interns|we|us|our)\b/
    .test(text) &&
    /\b(work|working|shift|shifts|shop|office|studio|production|market|event|drink|drinks|eat|snack|breakroom|break room)\b/
      .test(text);
}

function isNonFoodProductionUseCase(text: string): boolean {
  if (!text) return false;

  if (
    /\b(not food|not a food|not drink|not a drink|not for eating|not for drinking|not consumed)\b/
      .test(text) && isProductionTransferEquipmentUseCase(text)
  ) {
    return true;
  }

  if (
    /\b(eat|eating|ate|drink|drank|drinking|consumed|consume|meal|meals|lunch|snack|snacks|beverage|beverages|coffee|tea|soda|water bottles?)\b/
      .test(text)
  ) {
    return false;
  }

  return isProductionTransferEquipmentUseCase(text);
}

function isDurableEquipmentUseCase(text: string): boolean {
  const textWithoutLabelPrinter = text.replace(
    /\b(?:thermal\s+)?label printer\b/g,
    "",
  );
  if (
    /\b(ink cartridges?|printer ink|ink refill|toner|paper|label rolls?|label tape|thermal labels?|receipt paper|replacement parts?|refills?|consumables?)\b/
      .test(textWithoutLabelPrinter)
  ) {
    return false;
  }

  if (isProductionTransferEquipmentUseCase(text)) return true;

  return /\b(label printer|printer|shelving|rack|desk|chair|table|tool|scale|equipment|machine|washer|dryer|computer|ipad|phone|laptop)\b/
    .test(text);
}

function isProductionTransferEquipmentUseCase(text: string): boolean {
  const productTarget =
    /\b(product|products|batch|batches|soap|lotion|scrub|balm|production|vessel|vessels|container|containers)\b/
      .test(text);
  const transferAction =
    /\b(pipe|piping|transfer|transferring|dispense|dispensing|fill|filling|pour|pouring)\b/
      .test(text);
  const productionTool =
    /\b(dispenser|pump|hose|tubing|funnel|pipe|piping)\b/.test(text) &&
    /\b(production|vessel|vessels|batch|batches|mixing)\b/.test(text);

  return productTarget && (transferAction || productionTool);
}

function isPrintingEquipmentOrConsumableUseCase(text: string): boolean {
  return /\b(label printer|printer|ink cartridges?|printer ink|ink refill|toner)\b/
    .test(text);
}

function isProductInputUseCase(text: string): boolean {
  if (
    /\b(ingredient|ingredients|raw material|goes in|go into|put in|inside|used in|for making|make|making|manufacturing|producing|batch|formula|formulation)\b/
      .test(text) &&
    isKnownBathhouseProductTerm(text)
  ) {
    return true;
  }

  return /\b(ingredient|ingredients|raw material|goes in|go into|put in|inside (?:the )?product|used in (?:the )?(?:product|products|soap|scrub|batch|formula)|for (?:making|manufacturing|producing) (?:products?|soap|scrub)|soap batch|scrub batch|formula|formulation|make products?|making products?|used in products?)\b/
    .test(text);
}

function isProductionSupplyUseCase(
  combinedText: string,
  useText: string,
): boolean {
  const isProductionContext =
    /\b(production|manufactur|making|make|mixing|soap batch|product batch|studio sanitation|sanitize|sanitizing)\b/
      .test(useText);
  const isConsumableSupply =
    /\b(gloves?|mixing sticks?|stir sticks?|sanitizing alcohol|isopropyl alcohol|paper towels?|mold liners?|disposable pipettes?|disposable droppers?|shop towels?|production wipes?|small production buckets?|small production containers?)\b/
      .test(combinedText);

  return isProductionContext && isConsumableSupply;
}

function isProductPackagingUseCase(
  combinedText: string,
  useText: string,
): boolean {
  if (
    /\b(product label|ingredient label|soap box|shrink wrap|retail packaging|packaging attached|goes with product)\b/
      .test(combinedText)
  ) {
    return true;
  }

  return /\b(label|labels|packaging|package products?|product boxes?|jars?|bottles?|tubes?|containers?|wrap|shrink wrap|holds product|fill with product)\b/
    .test(useText) &&
    (/\b(product|products|soap|scrub|finished|sell|sale|customer|customers)\b/
      .test(useText) || isKnownBathhouseProductTerm(useText));
}

function isKnownBathhouseProductTerm(text: string): boolean {
  return /\b(shower steamers?|bath bombs?|bath soaks?|bath salts?|solid shampoos?|shampoo bars?|solid conditioners?|conditioner bars?|beard care|beard oil|scrubs?|sugar scrubs?|foot scrubs?|face products?|lotions?|body butter|body oils?|tallow balms?|deodorants?|lip balms?|lip care|soaps?|whipped soaps?|shave pucks?|dish soaps?|laundry products?|room sprays?|linen sprays?|dryer bags?|dryer balls?|simmer pots?|loofahs?|robes?|brushes?|soap savers?|solid fragrances?)\b/
    .test(text);
}

function mergeSentences(left: unknown, right: unknown): string {
  const values = [left, right]
    .map((value) => String(value || "").replace(/\s+/g, " ").trim())
    .filter(Boolean);

  return [...new Set(values)].join(" ");
}
