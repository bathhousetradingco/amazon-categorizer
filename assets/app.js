const app = document.getElementById("app");
const modalOverlay = document.getElementById("modalOverlay");
const modalContent = document.getElementById("modalContent");
const modalTitle = document.getElementById("modalTitle");
const cardTitle = document.getElementById("cardTitle");
const cardMeta = document.getElementById("cardMeta");
const splitSummary = document.getElementById("splitSummary");
const currentCategory = document.getElementById("currentCategory");
const totals = document.getElementById("totals");
const progressBar = document.getElementById("progressBar");
const progressText = document.getElementById("progressText");
const DEBUG_RECEIPTS = false;
let currentCategoryBreakdownRows = [];
let currentCategoryBreakdownName = "";
let amazonBusinessAutoSyncInFlight = false;
let amazonBusinessSyncInFlight = false;
let plaidSyncInFlight = false;
let aiRequestSequence = 0;
let activeAiRequestId = 0;
let activeAiAbortController = null;
let modalAsyncSequence = 0;
const Domain = window.AppDomain;
const RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT = true;
const AMAZON_BUSINESS_AUTO_SYNC_INTERVAL_MS = 4 * 60 * 60 * 1000;
const MAX_INFERRED_RECEIPT_TAX_RATE = 0.25;
const MAX_RECEIPT_UPLOAD_BYTES = 8 * 1024 * 1024;
const TRANSACTION_PAGE_SIZE = 1000;
const MAX_TRANSACTION_ROWS = 50000;
let categorySaveInFlight = false;
let categorySaveTransactionId = "";
let transactionDeleteInFlight = false;
let createTransactionInFlight = false;
const receiptMutationTransactionIds = new Set();
let lastUndoAction = null;
let toastTimer = null;
let modalTriggerElement = null;

function setSourceActionBusy(selector, busy, busyText){
  document.querySelectorAll(selector).forEach((button) => {
    if(busy){
      if(!button.dataset.idleText) button.dataset.idleText = button.innerText;
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      button.innerText = busyText;
    }else{
      button.disabled = false;
      button.removeAttribute("aria-busy");
      if(button.dataset.idleText) button.innerText = button.dataset.idleText;
      delete button.dataset.idleText;
    }
  });
}

function cancelActiveAiRequest(){
  activeAiRequestId = 0;
  activeAiAbortController?.abort?.();
  activeAiAbortController = null;
}

function isCurrentAiRequest(requestId){
  return activeAiRequestId === requestId
    && modalOverlay.classList.contains("isOpen")
    && modalTitle.innerText === "AI Categorization";
}

function beginModalAsyncTask(){
  modalAsyncSequence += 1;
  return modalAsyncSequence;
}

function invalidateModalAsyncTasks(){
  modalAsyncSequence += 1;
}

function isCurrentModalAsyncTask(taskId){
  return taskId === modalAsyncSequence && modalOverlay.classList.contains("isOpen");
}

function getTransactionBookYear(item = data[currentIndex]){
  return Domain?.deriveTaxYear(item) ?? null;
}

function getTaxYearStatus(item = data[currentIndex]){
  return getTransactionBookYear(item) ? "Derived from transaction date" : "Review required";
}

function getReadinessAssessment(item){
  const itemId = String(item?.id || "").trim();
  const assessmentItem = item && (
      isReceiptMutationInFlight(item)
      || (itemId && itemId === categorySaveTransactionId)
    )
    ? {
      ...item,
      ReceiptMutationPending:
        item.ReceiptMutationPending === true || isReceiptMutationInFlight(item),
      CategorySavePending:
        item.CategorySavePending === true
        || itemId === categorySaveTransactionId,
    }
    : item;
  if(!Domain?.assessTransactionReadiness){
    return {
      state: assessmentItem?.Category ? "needs_review" : "unprocessed",
      reasons: ["Readiness rules are unavailable. Reload before exporting."],
      taxYear: getTransactionBookYear(assessmentItem),
    };
  }
  return Domain.assessTransactionReadiness(assessmentItem, {
    requireReceipt: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
    requireReceiptVerification: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
  });
}

function getReadinessLabel(state){
  return {
    unprocessed: "Uncategorized",
    draft_split: "Draft split",
    needs_review: "Needs review",
    export_ready: "Export ready",
  }[state] || "Needs review";
}

function announceStatus(message){
  const status = document.getElementById("appStatus");
  if(status) status.innerText = String(message || "");
}

function showToast(message, options = {}){
  const toast = document.getElementById("appToast");
  if(!toast) {
    announceStatus(message);
    return;
  }

  window.clearTimeout(toastTimer);
  const action = typeof options.onAction === "function" ? options.onAction : null;
  lastUndoAction = action;
  toast.innerHTML = `
    <span>${escapeHtml(message)}</span>
    ${action ? `<button type="button" class="toastAction" onclick="runToastAction()">${escapeHtml(options.actionLabel || "Undo")}</button>` : ""}
  `;
  toast.classList.add("isVisible");
  toastTimer = window.setTimeout(() => {
    toast.classList.remove("isVisible");
    lastUndoAction = null;
  }, options.duration || 7000);
}

async function runToastAction(){
  const action = lastUndoAction;
  lastUndoAction = null;
  window.clearTimeout(toastTimer);
  document.getElementById("appToast")?.classList.remove("isVisible");
  if(action) await action();
}

function debugReceipt(...args){
  if(DEBUG_RECEIPTS) console.log(...args);
}

function warnReceipt(...args){
  if(DEBUG_RECEIPTS) console.warn(...args);
}

function edgeFunctionUrl(functionName){
  return `${SUPABASE_URL}/functions/v1/${encodeURIComponent(functionName)}`;
}

function jsString(value){
  return JSON.stringify(String(value || ""));
}

function htmlJsString(value){
  return escapeHtml(jsString(value));
}

function normalizeMoney(value){
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : 0;
}

function normalizeNullableMoney(value){
  if(value === null || value === undefined || value === "") return null;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : null;
}

function getAllowedCategoryName(value, fallback = "Needs Review"){
  const requested = String(value || "").trim();
  const normalized = normalizeCategoryName(requested);
  return categories.some((category) => category.name === normalized) ? normalized : fallback;
}

const ModalRoutes = {
  split: () => openSplitModal(),
  detectedItems: () => openDetectedReceiptItemsModal(),
  pendingReceipts: () => openPendingReceiptsModal(),
};

function runModalRoute(routeName){
  const route = ModalRoutes[String(routeName || "")];
  if(!route) {
    closeModal();
    return;
  }
  closeModal();
  window.setTimeout(() => route(), 0);
}
function triggerHaptic(style = "light"){
  if(!navigator?.vibrate) return;
  const pattern = style === "success" ? [14, 18, 24] : style === "heavy" ? [24] : [10];
  navigator.vibrate(pattern);
}

function enableHaptics(){
  document.addEventListener("click", (event) => {
    const interactive = event.target.closest("button, select, input[type='date'], .category-btn, .touchButton, .modalItem, .totalRow, .receiptUploadLabel, .pendingReceiptFileLabel");
    if(!interactive || interactive.disabled) return;
    const tone = interactive.classList.contains("splitHeaderExit") || /remove|close|cancel|clear/i.test((interactive.innerText || "").trim()) ? "heavy" : "light";
    triggerHaptic(tone);
  }, { passive: true });
}
const keypadOverlay = document.getElementById("keypadOverlay");
const keypadGrid = document.getElementById("keypadGrid");
const keypadDisplay = document.getElementById("keypadDisplay");
const keypadHint = document.getElementById("keypadHint");
const keypadTitle = document.getElementById("keypadTitle");

function getFocusableElements(container){
  if(!container) return [];
  return [...container.querySelectorAll(
    "button:not([disabled]), [href], input:not([disabled]):not([type='hidden']), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex='-1'])"
  )].filter((element) =>
    !element.hidden
    && element.getAttribute("aria-hidden") !== "true"
    && element.offsetParent !== null
  );
}

function trapKeyboardFocus(event, container){
  if(event.key !== "Tab" || !container) return false;
  const focusable = getFocusableElements(container);
  if(!focusable.length){
    event.preventDefault();
    container.focus?.();
    return true;
  }
  const first = focusable[0];
  const last = focusable[focusable.length - 1];
  if(!container.contains(document.activeElement)){
    event.preventDefault();
    first.focus();
  }else if(event.shiftKey && document.activeElement === first){
    event.preventDefault();
    last.focus();
  }else if(!event.shiftKey && document.activeElement === last){
    event.preventDefault();
    first.focus();
  }
  return true;
}

function obscureDialog(dialog){
  if(!dialog) return null;
  const state = {
    dialog,
    ariaHidden: dialog.getAttribute("aria-hidden"),
    ariaModal: dialog.getAttribute("aria-modal"),
  };
  dialog.setAttribute("aria-hidden", "true");
  dialog.setAttribute("aria-modal", "false");
  return state;
}

function restoreObscuredDialog(state){
  if(!state?.dialog) return;
  if(state.ariaHidden === null) state.dialog.removeAttribute("aria-hidden");
  else state.dialog.setAttribute("aria-hidden", state.ariaHidden);
  if(state.ariaModal === null) state.dialog.removeAttribute("aria-modal");
  else state.dialog.setAttribute("aria-modal", state.ariaModal);
}

// UI COMPONENTS
const UIComponents = {
  updateHTML(el, html){ if(el) el.innerHTML = html; },
  setText(el, text){ if(el) el.innerText = text; }
};

function initTouchFeedback(){
  document.addEventListener("pointerdown", (event) => {
    const button = event.target.closest("button");
    if(!button) return;
    button.classList.add("tapPulse");
    window.setTimeout(() => button.classList.remove("tapPulse"), 140);
  });
}

initTouchFeedback();

// STATE MANAGEMENT
const AppState = {
  get currentItem(){ return data[currentIndex]; },
  get isModalOpen(){ return modalOverlay.style.display === "flex"; }
};

function initSwipeNavigation(){
  const transactionReviewPanel = document.getElementById("transactionReviewPanel");
  if(!transactionReviewPanel) return;

  const SWIPE_THRESHOLD = 100;
  const HORIZONTAL_INTENT_RATIO = 1.5;
  let touchStartX = null;
  let touchStartY = null;
  let touchCurrentX = null;
  let touchCurrentY = null;
  let swipeDirection = null;

  function shouldIgnoreSwipeStart(event){
    if(AppState.isModalOpen) return true;
    if(event.touches.length !== 1) return true;

    const target = event.target;
    const interactiveTarget = target.closest("button, input, select, textarea, summary, a, [role='button'], .lineItemCard");
    return !!interactiveTarget;
  }

  transactionReviewPanel.addEventListener("touchstart", (event) => {
    if(shouldIgnoreSwipeStart(event)){
      touchStartX = null;
      touchStartY = null;
      touchCurrentX = null;
      touchCurrentY = null;
      swipeDirection = null;
      return;
    }

    const touch = event.touches[0];
    touchStartX = touch.clientX;
    touchStartY = touch.clientY;
    touchCurrentX = touch.clientX;
    touchCurrentY = touch.clientY;
    swipeDirection = null;
  }, { passive: true });

  transactionReviewPanel.addEventListener("touchmove", (event) => {
    if(touchStartX === null || touchStartY === null) return;
    if(AppState.isModalOpen) return;

    const touch = event.touches[0];
    touchCurrentX = touch.clientX;
    touchCurrentY = touch.clientY;

    const deltaX = touchCurrentX - touchStartX;
    const deltaY = touchCurrentY - touchStartY;
    const absDeltaX = Math.abs(deltaX);
    const absDeltaY = Math.abs(deltaY);

    if(!swipeDirection){
      if(absDeltaX > absDeltaY * HORIZONTAL_INTENT_RATIO){
        swipeDirection = "horizontal";
      } else if(absDeltaY > absDeltaX){
        swipeDirection = "vertical";
      }
    }

    if(swipeDirection === "horizontal"){
      event.preventDefault();
    }
  }, { passive: false });

  transactionReviewPanel.addEventListener("touchend", (event) => {
    if(touchStartX === null || touchStartY === null) return;
    if(AppState.isModalOpen) return;

    const touch = event.changedTouches[0];
    const endX = touchCurrentX ?? touch.clientX;
    const endY = touchCurrentY ?? touch.clientY;
    const deltaX = endX - touchStartX;
    const deltaY = endY - touchStartY;
    const absDeltaX = Math.abs(deltaX);
    const absDeltaY = Math.abs(deltaY);
    const isClearlyHorizontal = absDeltaX > absDeltaY * HORIZONTAL_INTENT_RATIO;

    touchStartX = null;
    touchStartY = null;
    touchCurrentX = null;
    touchCurrentY = null;
    const completedDirection = swipeDirection;
    swipeDirection = null;

    if(completedDirection !== "horizontal" && !isClearlyHorizontal) return;
    if(absDeltaX < SWIPE_THRESHOLD) return;

    transactionReviewPanel.style.setProperty("--swipe-offset", deltaX < 0 ? "-14px" : "14px");
    transactionReviewPanel.classList.remove("swipeNavFeedback");
    void transactionReviewPanel.offsetWidth;
    transactionReviewPanel.classList.add("swipeNavFeedback");

    if(deltaX < 0){
      goNext();
      return;
    }

    goBack();
  }, { passive: true });
}

initSwipeNavigation();

let modalBackAction = null;
function setModalBackAction(action){
  modalBackAction = typeof action === "function" ? action : null;
}

function dismissModalToContext(){
  if(typeof modalBackAction === "function") {
    const action = modalBackAction;
    closeModal();
    window.setTimeout(() => action(), 0);
    return;
  }
  closeModal();
}

// API LAYER
const Api = {
  async getCurrentUserId(){
    let sessionError = null;
    let session = null;

    try {
      const accessToken = await getValidAccessToken();
      const { data: userData, error: userError } = await supabaseClient.auth.getUser(accessToken);
      const userId = userData?.user?.id || "";
      if(!userError && userId) return { userId, error: null };
      sessionError = userError;
    } catch(error) {
      sessionError = error;
    }

    const { data, error } = await supabaseClient.auth.getSession();
    session = data?.session || null;
    const userId = session?.user?.id || "";
    if(error || sessionError || !userId){
      return {
        userId: "",
        error: error || sessionError || new Error("You must be logged in before saving changes.")
      };
    }
    return { userId, error: null };
  },
  async updateTransaction(id, payload){
    if(!id) return { error: null };
    const { userId, error: userError } = await Api.getCurrentUserId();
    if(userError) return { error: userError };

    const result = await updateTransactionRow(id, userId, payload);
    if(!result.error) return result;

    if(shouldRetryTransactionUpdateWithoutReviewFields(result.error, payload)){
      console.warn("Retrying transaction save without optional review fields.", result.error);
      return await updateTransactionRow(id, userId, stripOptionalTransactionFields(payload));
    }

    return result;
  },
  async setReceiptVerification(id, expectedReceiptUrl, isVerified){
    if(!id || !String(expectedReceiptUrl || "").trim()){
      return { error: new Error("A saved transaction and the reviewed receipt are required before changing verification.") };
    }
    return runOwnedTransactionRpc(
      "set_owned_transaction_receipt_verification",
      id,
      {
        p_expected_receipt_url: expectedReceiptUrl,
        p_verified: Boolean(isVerified),
      }
    );
  },
  async setTransactionReceipt(id, receiptUrl){
    return runOwnedTransactionRpc("set_owned_transaction_receipt", id, {
      p_new_receipt_url: receiptUrl || null,
    });
  },
  async repairTransactionReceipt(id, receiptUrl){
    return runOwnedTransactionRpc("repair_owned_transaction_receipt_file", id, {
      p_new_receipt_url: receiptUrl,
    });
  },
  async deleteTransaction(id){
    return runOwnedTransactionRpc("delete_owned_transaction", id);
  }
};

const OPTIONAL_TRANSACTION_REVIEW_FIELDS = ["review_status", "deduction_status", "review_note"];

async function runOwnedTransactionRpc(functionName, id, extraPayload = {}){
  if(!id) return { error: new Error("A saved transaction is required.") };
  const { error: userError } = await Api.getCurrentUserId();
  if(userError) return { error: userError };

  const { data: result, error } = await supabaseClient.rpc(functionName, {
    p_transaction_id: id,
    ...extraPayload,
  });
  if(error) return { error };
  if(!result || String(result.transaction_id || "") !== String(id)){
    return {
      error: new Error("The receipt operation returned an invalid database response. Refresh before making another change.")
    };
  }
  return { data: result, error: null };
}

async function removeReceiptStoragePath(path, context){
  const cleanupPath = String(path || "").trim();
  if(!cleanupPath) return null;
  const { error } = await supabaseClient.storage.from("receipts").remove([cleanupPath]);
  if(error) console.warn(`${context || "Receipt"} storage cleanup failed`, error);
  return error || null;
}

function receiptMutationKey(itemOrId){
  const id = itemOrId && typeof itemOrId === "object" ? itemOrId.id : itemOrId;
  return String(id || "").trim();
}

function isReceiptMutationInFlight(itemOrId){
  const key = receiptMutationKey(itemOrId);
  return Boolean(key && receiptMutationTransactionIds.has(key));
}

function beginReceiptMutation(item, busyMessage = "Wait for the current receipt change to finish."){
  const key = receiptMutationKey(item);
  if(!key) return "";
  if(receiptMutationTransactionIds.has(key)){
    showToast(busyMessage);
    return "";
  }

  receiptMutationTransactionIds.add(key);
  if(item) item.ReceiptMutationPending = true;
  if(data[currentIndex] === item) showCard();
  updateProgress();
  return key;
}

function finishReceiptMutation(item, key){
  const mutationKey = key || receiptMutationKey(item);
  if(mutationKey) receiptMutationTransactionIds.delete(mutationKey);
  if(item) item.ReceiptMutationPending = false;

  const currentRow = data.find((row) =>
    receiptMutationKey(row) === mutationKey
  );
  if(currentRow) currentRow.ReceiptMutationPending = false;
  if(data[currentIndex] === item || data[currentIndex] === currentRow) showCard();
  updateProgress();
}

function applyAuthoritativeReceiptState(item, receiptState){
  if(!item || !receiptState) return;
  item.receipt_url = receiptState.receipt_url || null;
  item.receipt_verified = receiptState.receipt_verified === true;
  item.receipt_verified_at = receiptState.receipt_verified_at || "";
  item.receipt_verified_by = receiptState.receipt_verified_by || "";
  item.ReceiptVerified = receiptState.receipt_verified === true;
}

async function updateTransactionRow(id, userId, payload){
  const { data: updatedRows, error } = await supabaseClient
      .from("transactions")
      .update(payload)
      .eq("id", id)
      .eq("user_id", userId)
      .select("id");

  if(error) return { error };
  if(!Array.isArray(updatedRows) || updatedRows.length !== 1){
    return {
      error: new Error("Transaction save did not update a database row. Refresh the app and confirm you are signed in.")
    };
  }
  return { data: updatedRows[0], error: null };
}

function stripOptionalTransactionFields(payload){
  const stripped = { ...(payload || {}) };
  OPTIONAL_TRANSACTION_REVIEW_FIELDS.forEach((field) => delete stripped[field]);
  return stripped;
}

function shouldRetryTransactionUpdateWithoutReviewFields(error, payload){
  if(!error || !payload) return false;
  if(!OPTIONAL_TRANSACTION_REVIEW_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(payload, field))){
    return false;
  }

  const message = `${error.code || ""} ${error.message || ""} ${error.details || ""}`.toLowerCase();
  return message.includes("pgrst204")
    || message.includes("schema cache")
    || OPTIONAL_TRANSACTION_REVIEW_FIELDS.some((field) => message.includes(field));
}

function getSaveErrorMessage(error){
  const message = String(error?.message || "").trim();
  if(message) return message;
  return "refresh the app and confirm you are signed in.";
}

// UTILITIES
const Utils = {
  cents(value){ return Math.round(parseFloat(value || 0) * 100); },
  money(value){ return `$${parseFloat(value || 0).toFixed(2)}`; }
};

function toggleQuickActionsMenu() {
  const menu = document.getElementById("quickActionsMenu");
  const isOpen = menu.classList.toggle("open");
  document.getElementById("quickActionsToggleBtn")?.setAttribute("aria-expanded", String(isOpen));
}

function showAppView(viewName){
  const requested = String(viewName || "review");
  const views = {
    review: { panel: "reviewView", tab: "reviewTab" },
    receipts: { panel: "receiptsView", tab: "receiptsTab" },
    reports: { panel: "reportsView", tab: "reportsTab" },
    sources: { panel: "sourcesView", tab: "sourcesTab" },
  };
  const active = views[requested] || views.review;

  Object.values(views).forEach(({ panel, tab }) => {
    const panelElement = document.getElementById(panel);
    const tabElement = document.getElementById(tab);
    const selected = panel === active.panel;
    if(panelElement) panelElement.hidden = !selected;
    if(tabElement){
      tabElement.classList.toggle("isActive", selected);
      tabElement.setAttribute("aria-selected", String(selected));
      tabElement.tabIndex = selected ? 0 : -1;
    }
  });

  if(requested === "reports") updateTotals();
  if(requested === "receipts"){
    const dateInput = document.getElementById("pendingReceiptDate");
    if(dateInput && !dateInput.value) dateInput.value = getTodayInputDate();
    renderUnlinkedSourceReceiptEvidence();
    renderPendingReceiptList();
  }
  if(requested === "review") updateReviewDashboard();
  updateScopeSummaries();
  const viewLabel = {
    review: "Categorize",
    receipts: "Receipts",
    reports: "Reports",
    sources: "More",
  }[requested] || "Categorize";
  announceStatus(`${viewLabel} view opened.`);
}

function renderUnlinkedSourceReceiptEvidence(){
  const panel = document.getElementById("unlinkedSourceReceiptPanel");
  if(!panel) return;

  if(!unlinkedSourceReceiptEvidence.length){
    panel.hidden = true;
    panel.innerHTML = "";
    return;
  }

  panel.hidden = false;
  panel.innerHTML = `
    <details class="namedDisclosure unlinkedSourceReceiptDisclosure">
      <summary>
        <span>Bank receipts needing item assignment</span>
        <span class="disclosureMeta">${unlinkedSourceReceiptEvidence.length} to review</span>
      </summary>
      <div class="disclosureBody">
        <p class="small">These receipts remain attached to Amazon-related bank audit records. They do not verify an individual Amazon item until you attach the correct receipt to that item.</p>
        <div class="unlinkedSourceReceiptList">
          ${unlinkedSourceReceiptEvidence.map((row, index) => `
            <button type="button" class="modalItem" onclick="viewUnlinkedSourceReceipt(${index})">
              <strong>${escapeHtml(row.orderId ? `Amazon order ${row.orderId}` : row.merchant)}</strong><br>
              <span class="small">${escapeHtml(String(row.date || "").slice(0, 10))} • ${Utils.money(row.amount)} • ${row.receipt_verified ? "verified on bank audit record only" : "unverified bank receipt"}</span>
            </button>
          `).join("")}
        </div>
      </div>
    </details>
  `;
}

async function viewUnlinkedSourceReceipt(index){
  const evidence = unlinkedSourceReceiptEvidence[Number(index)];
  if(!evidence?.receipt_url){
    showToast("That bank receipt is no longer available. Sync and reload before trying again.");
    return;
  }
  await openReceiptViewerModal(
    evidence,
    "",
    evidence.orderId
      ? `Bank Receipt - Amazon Order ${evidence.orderId}`
      : "Bank Receipt",
  );
}

function getAmazonBankAuditRowsInPeriod(){
  return amazonBankAuditRows
    .filter((row) => isTransactionInActivePeriod(row))
    .sort((left, right) =>
      String(right.Date || "").localeCompare(String(left.Date || ""))
      || String(right.matchedAt || "").localeCompare(String(left.matchedAt || ""))
    );
}

function updateAmazonBankAuditButton(){
  const button = document.getElementById("amazonBankAuditBtn");
  if(!button) return;
  const count = getAmazonBankAuditRowsInPeriod().length;
  button.innerText = count
    ? `🧾 Amazon Bank Audit (${count})`
    : "🧾 Amazon Bank Audit";
  button.setAttribute(
    "aria-label",
    count
      ? `Amazon bank audit, ${count} bank payment record${count === 1 ? "" : "s"} in this period`
      : "Amazon bank audit, no Amazon bank payment records in this period",
  );
}

function openAmazonBankAuditModal(){
  const rows = getAmazonBankAuditRowsInPeriod();
  modalTitle.innerText = "Amazon Bank Audit";
  modalContent.innerHTML = `
    <div class="amazonAuditIntro">
      <strong>Amazon-related bank payments are saved, not deleted.</strong>
      <p>This is retained bank audit history, which can include an older reconciliation candidate. Amazon items remain the accounting records you categorize, and nothing listed here is counted separately. The selected book period is applied to the bank-payment date, which may differ from the Amazon item date.</p>
    </div>
    ${rows.length ? `
      <div class="amazonAuditList">
        ${rows.map((row) => `
          <div class="amazonAuditRow">
            <div>
              <strong>${escapeHtml(row.merchant)}</strong>
              <div class="small">${escapeHtml(String(row.Date || "").slice(0, 10))} • ${Utils.money(row.amount)}${row.orderId ? ` • Amazon order ${escapeHtml(row.orderId)}` : ""}</div>
              <div class="amazonAuditState ${row.hasOrderReference ? "retained" : "legacy"}">${row.hasOrderReference ? "Retained after Amazon reconciliation • audit only" : "Legacy audit record • not counted"}</div>
            </div>
            ${row.receipt_url ? `
              <button type="button" class="compactActionBtn primary" onclick="viewAmazonBankAuditReceipt(${htmlJsString(row.id)})">View receipt</button>
            ` : ""}
          </div>
        `).join("")}
      </div>
    ` : `
      <div class="emptyState">No Amazon bank audit records are in ${escapeHtml(getPeriodScopeLabel().toLowerCase())}.</div>
    `}
  `;
  openModal();
}

async function viewAmazonBankAuditReceipt(transactionId){
  const row = amazonBankAuditRows.find(
    (candidate) => String(candidate.id) === String(transactionId),
  );
  if(!row?.receipt_url){
    showToast("No receipt is attached to that bank audit record.");
    return;
  }
  const auditScrollTop = modalContent.scrollTop;
  await openReceiptViewerModal(
    row,
    () => {
      openAmazonBankAuditModal();
      requestAnimationFrame(() => {
        modalContent.scrollTop = auditScrollTop;
      });
    },
    row.orderId
      ? `Bank Receipt - Amazon Order ${row.orderId}`
      : "Amazon Bank Receipt",
  );
}

function initAppTabKeyboardNavigation(){
  const tabs = [...document.querySelectorAll(".appTab")];
  tabs.forEach((tab, index) => {
    tab.addEventListener("keydown", (event) => {
      if(!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      let nextIndex = index;
      if(event.key === "ArrowRight") nextIndex = (index + 1) % tabs.length;
      if(event.key === "ArrowLeft") nextIndex = (index - 1 + tabs.length) % tabs.length;
      if(event.key === "Home") nextIndex = 0;
      if(event.key === "End") nextIndex = tabs.length - 1;
      tabs[nextIndex]?.focus();
      tabs[nextIndex]?.click();
    });
  });
}

/* ALL YOUR ORIGINAL JS REMAINS UNCHANGED BELOW */

let rawRows=[];
let headers=[];
let data=[];
let unlinkedSourceReceiptEvidence=[];
let amazonBankAuditRows=[];
let pendingCsvImportRows=[];
let currentIndex=0;
let showOnlyUncategorized=false;
let activeYearFilter = getCurrentYearFilter();
let activeStartDateFilter = null;
let activeEndDateFilter = null;
let activeTransactionTypeFilter = "all";
let aiContext = null;
let aiSuggestionResult = null;
let aiLastUserInput = "";
let aiLastContextKey = "";
// null = normal transaction
// { type: "receipt", index: X } = receipt item mode
/* ================= LOAD FROM SUPABASE ================= */

async function fetchCompleteTransactionHistory(attempt = 0){
  const rows = [];
  let expectedCount = null;

  for(let from = 0; from < MAX_TRANSACTION_ROWS; from += TRANSACTION_PAGE_SIZE){
    const { data: pageRows, error, count } = await supabaseClient
      .from("transactions")
      .select("*", from === 0 ? { count: "exact" } : {})
      .order("date", { ascending: true })
      .order("id", { ascending: true })
      .range(from, from + TRANSACTION_PAGE_SIZE - 1);

    if(error) return { rows: [], error };
    if(from === 0 && Number.isInteger(count)){
      expectedCount = count;
      if(expectedCount > MAX_TRANSACTION_ROWS){
        return {
          rows: [],
          error: new Error(`Transaction history has ${expectedCount} rows, above the ${MAX_TRANSACTION_ROWS}-row safety limit.`)
        };
      }
    }

    const safePageRows = Array.isArray(pageRows) ? pageRows : [];
    rows.push(...safePageRows);
    if(safePageRows.length < TRANSACTION_PAGE_SIZE) break;
  }

  if(expectedCount !== null && rows.length !== expectedCount){
    if(attempt < 1) return fetchCompleteTransactionHistory(attempt + 1);
    return {
      rows: [],
      error: new Error(`Transaction history changed during loading (${rows.length} of ${expectedCount} rows received). Please retry.`)
    };
  }
  if(rows.length >= MAX_TRANSACTION_ROWS && expectedCount === null){
    return {
      rows: [],
      error: new Error(`Transaction history reached the ${MAX_TRANSACTION_ROWS}-row safety limit before completeness could be confirmed.`)
    };
  }

  return { rows, error: null };
}

function getCurrentYearFilter(){
  return String(new Date().getFullYear());
}

async function loadTransactions(options = {}) {
  const { rows, error } = await fetchCompleteTransactionHistory();

  if (error) {
    console.error("Load error:", error);
    showToast(`Transactions could not be loaded: ${error.message || "unknown error"}`);
    announceStatus("Transaction load failed.");
    return false;
  }

  debugReceipt("Rows from Supabase:", rows);

unlinkedSourceReceiptEvidence = rows
  .filter((row) => {
    const hiddenReason = String(row.superseded_by_source || "");
    return Boolean(
      row.superseded_at
      && row.plaid_transaction_id
      && row.receipt_url
      && (
        hiddenReason === "amazon_business_receipt_evidence"
        || hiddenReason.startsWith("amazon_business_receipt_evidence:")
      )
    );
  })
  .map((row) => ({
    id: row.id,
    orderId: String(row.superseded_by_source || "").split(":").slice(1).join(":"),
    date: row.date || "",
    amount: normalizeMoney(row.amount),
    merchant: row.merchant_name || row.name || "Amazon bank charge",
    receipt_url: row.receipt_url,
    receipt_verified: row.receipt_verified === true,
    receipt_verified_at: row.receipt_verified_at || "",
  }));

amazonBankAuditRows = rows
  .filter((row) => {
    const auditReason = String(row.superseded_by_source || "");
    const isAmazonBankAuditRecord = auditReason === "amazon_business"
      || auditReason.startsWith("amazon_business:")
      || auditReason === "amazon_business_receipt_evidence"
      || auditReason.startsWith("amazon_business_receipt_evidence:");
    return Boolean(
      row.superseded_at
      && row.plaid_transaction_id
      && isAmazonBankAuditRecord
    );
  })
  .map((row) => {
    const auditReason = String(row.superseded_by_source || "");
    const hasOrderReference = /^amazon_business:[^:]+/.test(auditReason)
      || /^amazon_business_receipt_evidence:[^:]+/.test(auditReason);
    const orderId = auditReason
      .replace(/^amazon_business_receipt_evidence:?/, "")
      .replace(/^amazon_business:?/, "");
    return {
      id: row.id,
      orderId,
      Date: row.date || "",
      amount: normalizeMoney(row.amount),
      merchant: row.merchant_name || row.name || "Amazon bank payment",
      matchedAt: row.superseded_at || "",
      hasOrderReference,
      receipt_url: row.receipt_url || "",
      receipt_verified: row.receipt_verified === true,
      receipt_verified_at: row.receipt_verified_at || "",
    };
  });

data = rows
.filter((r) => (
  !r.superseded_at
  || (
    r.source === "amazon_business"
    && r.superseded_by_source === "amazon_business_sync_staging"
  )
))
.map(r => ({
  id: r.id,

  // 🔥 FIXED MAPPING
  Title: r.name || r.merchant_name || r.title || "",
  Vendor: r.merchant_name || r.vendor || r.name || "",

  Date: r.date,
  Amount: normalizeMoney(r.amount),

  Category: r.category || "",
  Splits: r.splits || [],
  ReviewStatus: r.review_status || "",
  DeductionStatus: r.deduction_status || "",
  ReviewNote: r.review_note || "",
  Source: r.source || (r.plaid_transaction_id ? "plaid" : "manual"),
  Pending: r.pending === true,
  SourcePayload: r.source_payload || {},
  PlaidTransactionId: r.plaid_transaction_id || "",
  AccountId: r.account_id || "",
  ItemId: r.item_id || "",
  AmazonBusinessOrderId: r.amazon_business_order_id || "",
  AmazonBusinessLineItemKey: r.amazon_business_line_item_key || "",
  AmazonBusinessReconciliationKey: r.amazon_business_reconciliation_key || "",
  SupersededAt: r.superseded_at || "",
  SupersededBySource: r.superseded_by_source || "",
  AccountingExcluded:
    r.source === "amazon_business"
    && r.superseded_by_source === "amazon_business_sync_staging",

  receipt_url: r.receipt_url,
  receipt_verified: r.receipt_verified === true,
  receipt_verified_at: r.receipt_verified_at || "",
  receipt_verified_by: r.receipt_verified_by || "",
  ReceiptVerified: r.receipt_verified === true,

  Institution: r.institution_name || r.institution || ""
}));

  app.style.display = "block";

  renderCategories();
  populateYearFilter();
  updateTotals();
  updateProgress();
  showCard();
  updateDateFilterSummary();
  updateAuthenticatedUser();
  renderUnlinkedSourceReceiptEvidence();
  updateAmazonBankAuditButton();

  if(!options.skipAmazonAutoSync){
    maybeAutoSyncAmazonBusiness();
  }
  return true;
}

/* ================= SUPABASE ================= */

/* ================= SUPABASE ================= */

const SUPABASE_URL = "https://xbayklklcdohewvnbglq.supabase.co";

const SUPABASE_ANON_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InhiYXlrbGtsY2RvaGV3dm5iZ2xxIiwicm9sZSI6ImFub24iLCJpYXQiOjE3NzE1MjQ0ODYsImV4cCI6MjA4NzEwMDQ4Nn0.ZPfwZfGGfziSw5CzehkW1S3m40Gf1FOPXeG7Je3Cp7Q";

const supabaseClient = window.supabase.createClient(
  SUPABASE_URL,
  SUPABASE_ANON_KEY
);

/* 🔐 ADD THIS RIGHT HERE */
async function getValidAccessToken() {
  let { data: { session } } = await supabaseClient.auth.getSession();

  if (!session?.access_token) {
    const { data: refreshed, error: refreshError } = await supabaseClient.auth.refreshSession();
    if (refreshError || !refreshed?.session?.access_token) {
      alert("You must be logged in.");
      throw new Error("No valid session");
    }
    session = refreshed.session;
  }

  const { error: userError } = await supabaseClient.auth.getUser(session.access_token);
  if (userError) {
    const { data: refreshed, error: refreshError } = await supabaseClient.auth.refreshSession();
    if (refreshError || !refreshed?.session?.access_token) {
      alert("Your session expired. Please log in again.");
      throw new Error("Session expired");
    }
    session = refreshed.session;
  }

  return session.access_token;
}

async function getAuthHeaders() {
  const token = await getValidAccessToken();
  return {
    "Content-Type": "application/json",
    "Authorization": `Bearer ${token}`,
    "apikey": SUPABASE_ANON_KEY
  };
}

async function invokeEdgeFunction(functionName, payload) {
  const headers = await getAuthHeaders();

  let response;

  try {
    response = await fetch(`${SUPABASE_URL}/functions/v1/${functionName}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload)
    });
  } catch (error) {
    console.warn(`Edge function ${functionName} network/CORS failure`, error);
    return {
      response: { ok: false, status: 0 },
      result: {
        error: {
          code: "EDGE_FUNCTION_FETCH_FAILED",
          message: "Unable to reach Supabase edge function (likely CORS, network, or undeployed function)."
        }
      }
    };
  }

  if (response.status === 401) {
    const { data: refreshed, error: refreshError } = await supabaseClient.auth.refreshSession();

    if (!refreshError && refreshed?.session?.access_token) {
      try {
        response = await fetch(`${SUPABASE_URL}/functions/v1/${functionName}`, {
          method: "POST",
          headers: {
            ...headers,
            Authorization: `Bearer ${refreshed.session.access_token}`
          },
          body: JSON.stringify(payload)
        });
      } catch (error) {
        console.warn(`Edge function ${functionName} retry network/CORS failure`, error);
        return {
          response: { ok: false, status: 0 },
          result: {
            error: {
              code: "EDGE_FUNCTION_FETCH_FAILED",
              message: "Unable to reach Supabase edge function after token refresh."
            }
          }
        };
      }
    }
  }

  const text = await response.text();
  let result;
  try {
    result = text ? JSON.parse(text) : {};
  } catch {
    result = { error: text || `Edge function ${functionName} failed.` };
  }

  return { response, result };
}
async function login(event) {
  event?.preventDefault?.();

  const email = document.getElementById("loginEmail").value;
  const password = document.getElementById("loginPassword").value;
  const loginButton = document.getElementById("loginButton");
  if(loginButton){
    loginButton.disabled = true;
    loginButton.innerText = "Signing in…";
  }

  const { data, error } = await supabaseClient.auth.signInWithPassword({
    email,
    password
  });

  if (error) {
    announceStatus(`Login failed: ${error.message}`);
    showToast(`Login failed: ${error.message}`);
    if(loginButton){
      loginButton.disabled = false;
      loginButton.innerText = "Login";
    }
    return;
  }

  document.getElementById("authPanel").style.display = "none";
  app.style.display = "block";

  await loadTransactions();
  if(loginButton){
    loginButton.disabled = false;
    loginButton.innerText = "Login";
  }
}

async function updateAuthenticatedUser(){
  const { data: { session } } = await supabaseClient.auth.getSession();
  const userLabel = document.getElementById("authenticatedUser");
  if(userLabel) userLabel.innerText = session?.user?.email || "Signed in";
}

async function logout(){
  closeModal();
  const { error } = await supabaseClient.auth.signOut();
  if(error){
    showToast(`Could not log out: ${error.message}`);
    return;
  }
  data = [];
  app.style.display = "none";
  document.getElementById("authPanel").style.display = "block";
  announceStatus("Logged out.");
}

async function checkSession() {

  const { data: { session } } = await supabaseClient.auth.getSession();

  if (session) {
    document.getElementById("authPanel").style.display = "none";
    app.style.display = "block";
    await updateAuthenticatedUser();
    await loadTransactions();
  } else {
    document.getElementById("authPanel").style.display = "block";
    app.style.display = "none";
  }
}

window.addEventListener("DOMContentLoaded", () => {
  enableHaptics();
  initAppTabKeyboardNavigation();
  showAppView("review");
  checkSession();
});

const categories=[
{
name:"Inventory - Raw Materials",
class:"inventory",
description:`
<strong>Definition:</strong><br>
Raw materials purchased for inventory that physically become part of a finished Bathhouse product.<br><br>

<strong>Examples:</strong><br>
• Olive oil, coconut oil, shea butter<br>
• Grass-fed tallow<br>
• Essential oils & phthalate-free fragrance oils<br>
• Lye<br>
• Mica, titanium dioxide (in product)<br>
• Goat milk<br>
• Aloe juice (in soap/lotion)<br><br>

<strong>Does NOT Include:</strong><br>
• Cleaning chemicals<br>
• Soap nuts for cleaning<br>
• Store hand soap<br><br>

Ask yourself: Does this physically go inside the product being sold?<br><br>

Tax timing: This is an inventory/COGS input, not an immediate current expense and not already-recognized COGS. It is recognized through the period-end inventory and COGS rollforward when sold or consumed.
`
},
{
name:"Inventory - Packaging",
class:"inventory",
description:`
<strong>Definition:</strong><br>
Packaging purchased for inventory that becomes part of the product at time of sale.<br><br>

<strong>Examples:</strong><br>
• Soap boxes<br>
• Shrink wrap<br>
• Product labels<br>
• Ingredient labels<br>
• Jars & pump tops<br>
• Lip balm tubes<br>
• Deodorant tubes<br>
• Inserts inside retail packaging<br><br>

<strong>Does NOT Include:</strong><br>
• Shipping boxes<br>
• Tissue paper in shipments<br>
• Packing tape<br>
• Shipping labels<br><br>

Rule: If it stays attached to the product itself → Packaging.<br><br>

Tax timing: This is an inventory/COGS input, not an immediate current expense and not already-recognized COGS. It is recognized through the period-end inventory and COGS rollforward when sold or consumed.
`
},
{
name:"Inventory - Resale",
class:"inventory",
description:`
Finished items purchased into inventory and resold without modification.<br><br>

Examples:<br>
• Pumice stones sold as-is<br>
• Sleep masks<br>
• Wholesale accessories<br><br>

Tax timing: This is an inventory/COGS input, not an immediate current expense and not already-recognized COGS. It is recognized through the period-end inventory and COGS rollforward when sold.
`
},
{
name:"Inventory - Freight In",
class:"inventory",
description:`
Inbound freight and delivery costs paid to acquire inventory.<br><br>

Examples:<br>
• Freight on oils, lye, fragrance, or other raw materials<br>
• Freight on product packaging<br>
• Freight on finished merchandise purchased for resale<br><br>

Does NOT include:<br>
• Postage or delivery to customers<br>
• General travel or local errands<br><br>

Tax timing: This is an inventory/COGS input allocated to the related inventory, not an immediate shipping expense. It is recognized through the inventory and COGS rollforward.
`
},
{
name:"Production Supplies",
class:"special",
description:`
Supplies or overhead used during production that require COGS-vs-expense review.<br><br>

Examples:<br>
• Gloves<br>
• Mixing sticks<br>
• Alcohol for sanitizing<br>
• Paper towels used in production<br>
• Mold liners<br>
• Small production buckets or containers used as supplies<br><br>

Does NOT include:<br>
• Raw materials that go into products<br>
• Product packaging that stays with products<br>
• Durable equipment or fixed assets<br><br>

Tax timing: Do not assume this is a current expense merely because it does not remain in the finished product. Manufacturing supplies and allocable overhead may belong in COGS depending on the facts and accounting method.
`
},
{
name:"Shipping Supplies",
class:"expense",
description:`
Materials used to ship orders to customers.<br><br>

Examples:<br>
• Shipping boxes<br>
• Tissue paper in shipping box<br>
• Bubble wrap<br>
• Packing tape<br>
• Order stickers<br>
• Shipping label paper<br><br>

These are customer-shipping or selling supplies, not inbound inventory acquisition costs.
`
},
{
name:"Shipping to Customers",
class:"expense",
description:`
Postage or shipping labels purchased to send orders.<br><br>

Examples:<br>
• USPS postage<br>
• UPS postage<br>
• Shopify shipping labels<br>
`
},
{
name:"Advertising & Marketing",
class:"expense",
description:`
Promotional spending to generate sales.<br><br>

Examples:<br>
• Facebook ads<br>
• Google Ads<br>
• Newspaper ads<br>
• Loofah Fest signage<br>
• Canva Pro (if marketing related)<br>
`
},
{
name:"Commissions & Merchant Fees",
class:"expense",
description:`
Transaction fees charged by payment processors.<br><br>

Examples:<br>
• Shopify processing fees<br>
• Square fees<br>
• Faire commission fees<br>
`
},
{
name:"Bank Fees",
class:"expense",
description:`
Fees charged by a business bank account.<br><br>

Examples:<br>
• Monthly account service fees<br>
• Business wire or ACH fees<br>
• Overdraft or returned-payment fees tied to the business account<br><br>

Does NOT include:<br>
• Shopify, Square, marketplace, or card-processing fees<br>
• Credit-card or business-loan interest<br>
• Transfers, principal payments, or owner withdrawals
`
},
{
name:"Software & Subscriptions",
class:"expense",
description:`
Recurring digital tools used to run Bathhouse.<br><br>

Examples:<br>
• Shopify subscription<br>
• QuickBooks<br>
• Supabase<br>
• Plaid<br>
• Paid digital memberships or content subscriptions used directly for business<br>
`
},
{
name:"Insurance",
class:"expense",
description:`Business or product liability insurance.`
},
{
name:"Utilities",
class:"expense",
description:`Electric, water, internet used for business.`
},
  {
  name:"Office Supplies",
  class:"expense",
  description:`
Office consumables used to operate Bathhouse Trading Company.

Examples:
• Printer paper
• Receipt paper
• Pens
• File folders
• Storage bins
• Desk organizers

Does NOT include:
• Product packaging
• Shipping supplies
• Durable equipment that needs capitalization, depreciation, safe-harbor, or Section 179 review
`
},
  {
name:"Equipment & Fixed Assets",
class:"special",
description:`
Durable business equipment and fixed assets that may need expense/depreciation review.

Examples:
• Label printer
• Small shelving
• Storage racks
• Small tools
• Washer/dryer (if expensed, not depreciated)

Note: The $2,500 de minimis safe harbor is an election with requirements, not an automatic capitalization cutoff. Review durable assets for capitalization, depreciation, a valid safe-harbor election, or Section 179.
`
},
  {
name:"Meals & Refreshments",
class:"special",
description:`
Food, drinks, and refreshments tied to business operations.

Examples:
• Vendor meetings
• Market event meals
• Business planning lunches
• Coffee, drinks, or simple refreshments for people working, when accountant-reviewed

Note: Food and beverages often need substantiation and may be limited, partly deductible, or non-deductible depending on facts and tax year.
`
},
{
name:"Professional Services",
class:"expense",
description:`CPA, legal fees, consulting services.`
},
{
name:"Vehicle / Fuel",
class:"special",
description:`Gas, parking, tolls, and vehicle costs used for markets, supply pickups, deliveries, or business travel.`
},
{
name:"Taxes & Licenses",
class:"expense",
description:`Business license fees and state filings (not income tax).`
},
{
  name:"Sales Tax Paid",
  class:"special",
  description:`
Sales tax paid on business purchases.

Examples:
• Sales tax on ingredient purchases
• Sales tax on packaging
• Sales tax on equipment

This is NOT income tax. Sales tax generally follows the underlying inventory, asset, or expense rather than remaining a final standalone category.
`
},
{
name:"Interest Expense",
class:"expense",
description:`Credit card or business loan interest.`
},

{
name:"Needs Review",
class:"special",
description:`If unsure, temporarily park the transaction here.`
}
];
const categoryAliases = {

  // Inventory rename
  "COGS - Ingredients": "Inventory - Raw Materials",
  "COGS - Packaging": "Inventory - Packaging",
  "COGS - Resale Inventory": "Inventory - Resale",
  "COGS - Resell Inventory": "Inventory - Resale",
  "COGS - Shipping from Suppliers": "Inventory - Freight In",
  "COGS - Production Supplies": "Production Supplies",

  // Software rename
  "Software": "Software & Subscriptions",

  // Advertising rename
  "Advertising": "Advertising & Marketing",

  // Gas rename
  "Gas": "Vehicle / Fuel",
  "Fuel": "Vehicle / Fuel",

  // Equipment rename
  "Equipment": "Equipment & Fixed Assets",

  // Meals rename
  "Meals": "Meals & Refreshments",
  "Meal": "Meals & Refreshments",

  // Interest rename
  "Other Interest": "Interest Expense",

  // Office rename (choose correct destination)
  "Office / Admin": "Office Supplies",

  // Explicit no category
  "NO CATEGORY": "Needs Review",

  // Merchant rename
  "Merchant Processing Fees": "Commissions & Merchant Fees",
  "Bank Service Fees": "Bank Fees",

  // Legacy auto-tax split bucket
  "Line Items": "Sales Tax Paid"

};

const deprecatedCategoryNames = new Set();

function isDeprecatedCategoryName(name){
  return deprecatedCategoryNames.has(String(name || "").trim());
}

function getReportCategoryName(value){
  const normalized = normalizeCategoryName(String(value || "").trim());
  if(
    !normalized
    || normalized === "SPLIT"
    || isDeprecatedCategoryName(normalized)
    || !categories.some((category) => category.name === normalized)
  ){
    return "Needs Review";
  }
  return normalized;
}

const categoryTaxMetadata = {
  "Inventory - Raw Materials": {
    tax_treatment: "inventory",
    tax_group: "inventory_cogs_input",
    deduction_treatment: "inventory_asset_until_sold",
    inventory_cost_bucket: "raw_materials",
    cogs_rollforward_line: "Schedule C Part III, line 36",
    schedule_c_reference: "Schedule C Part III, lines 35-42 COGS rollforward",
    tax_note: "Manufacturer raw-material purchases feed Schedule C Part III line 36 and the inventory/COGS rollforward; they are not current expenses or already-recognized COGS.",
  },
  "Inventory - Packaging": {
    tax_treatment: "inventory",
    tax_group: "inventory_cogs_input",
    deduction_treatment: "inventory_asset_until_sold",
    inventory_cost_bucket: "product_packaging",
    cogs_rollforward_line: "Schedule C Part III, line 39",
    schedule_c_reference: "Schedule C Part III, lines 35-42 COGS rollforward",
    tax_note: "Integral product packaging is an inventory/COGS input held until the related product is sold or consumed.",
  },
  "Inventory - Resale": {
    tax_treatment: "inventory",
    tax_group: "inventory_cogs_input",
    deduction_treatment: "inventory_asset_until_sold",
    inventory_cost_bucket: "resale_merchandise",
    cogs_rollforward_line: "Schedule C Part III, line 36",
    schedule_c_reference: "Schedule C Part III, lines 35-42 COGS rollforward",
    tax_note: "Finished merchandise is an inventory/COGS input, not a current expense. It is recognized through COGS when sold.",
  },
  "Inventory - Freight In": {
    tax_treatment: "inventory",
    tax_group: "inventory_cogs_input",
    deduction_treatment: "inventory_asset_until_sold",
    inventory_cost_bucket: "freight_in",
    cogs_rollforward_line: "Schedule C Part III, line 39",
    schedule_c_reference: "Schedule C Part III, lines 35-42 COGS rollforward",
    tax_note: "Inbound freight is allocated to the related inventory cost and recognized through the inventory/COGS rollforward, not as customer shipping expense.",
  },
  "Production Supplies": {
    tax_treatment: "review",
    tax_group: "production_cost_review",
    deduction_treatment: "cogs_vs_expense_review",
    schedule_c_reference: "Review - Schedule C Part III COGS vs line 22 supplies",
    tax_note: "Manufacturing supplies and allocable overhead may belong in COGS even when they do not remain in the finished product. Review facts and accounting method.",
  },
  "Shipping Supplies": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 22 or Line 27a review",
    tax_note: "Customer-order shipping materials may be treated as supplies or other expense.",
  },
  "Shipping to Customers": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 27a Other Expenses",
    tax_note: "Postage and delivery expense typically exported as other expense.",
  },
  "Advertising & Marketing": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 8 - Advertising",
    tax_note: "Maps cleanly to advertising expense.",
  },
  "Commissions & Merchant Fees": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 10 - Commissions and fees",
    tax_note: "Processor and marketplace fees.",
  },
  "Bank Fees": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 27a - Other expenses (list separately)",
    tax_note: "Business-account service, wire, ACH, overdraft, and returned-payment fees; keep processor commissions and interest in their own categories.",
  },
  "Software & Subscriptions": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 27a - Other Expenses",
    tax_note: "Software and business-use digital subscriptions should usually remain itemized as other expenses.",
  },
  "Insurance": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 15 - Insurance",
    tax_note: "Business and product liability coverage.",
  },
  "Utilities": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 25 - Utilities",
    tax_note: "Utilities used in the business.",
  },
  "Office Supplies": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 18 - Office expense",
    tax_note: "Office consumables and admin supplies.",
  },
  "Equipment & Fixed Assets": {
    tax_treatment: "review",
    tax_group: "asset_or_expense_review",
    deduction_treatment: "review",
    schedule_c_reference: "Review - current expense vs depreciation",
    tax_note: "Assets may require capitalization, depreciation, a valid de minimis safe-harbor election, or Section 179. $2,500 is not an automatic cutoff.",
  },
  "Meals & Refreshments": {
    tax_treatment: "review",
    tax_group: "operating_expense",
    deduction_treatment: "limited_or_review",
    schedule_c_reference: "Schedule C Line 24b - Meals",
    tax_note: "Food/beverage, de minimis meal, and worker refreshment rules are sensitive; deductibility may be limited or require accountant review.",
  },
  "Professional Services": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 17 - Legal and professional services",
    tax_note: "CPA, legal, and outside professional support.",
  },
  "Vehicle / Fuel": {
    tax_treatment: "review",
    tax_group: "operating_expense",
    deduction_treatment: "review",
    schedule_c_reference: "Review - vehicle expense support required",
    tax_note: "Fuel often needs mileage/method support before it belongs on Schedule C line 9.",
  },
  "Taxes & Licenses": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 23 - Taxes and licenses",
    tax_note: "Business taxes, filing fees, and licenses other than federal income tax.",
  },
  "Sales Tax Paid": {
    tax_treatment: "review",
    schedule_c_reference: "Review - usually fold into underlying expense or inventory cost",
    tax_note: "Sales tax generally follows the underlying inventory, asset basis, or expense; this standalone bucket needs consolidation before filing.",
  },
  "Interest Expense": {
    tax_treatment: "expense",
    schedule_c_reference: "Schedule C Line 16b - Other interest",
    tax_note: "Business credit card or loan interest, if properly separated from principal.",
  },
  "Needs Review": {
    tax_treatment: "review",
    schedule_c_reference: "Review required before export",
    tax_note: "Not ready for tax filing.",
  },
};

function normalizeCategoryName(name){
  const normalized = String(name || "").trim();
  return categoryAliases[normalized] || normalized || "Needs Review";
}

function getCategoryTaxMetadata(name, item = data[currentIndex]){
  const normalized = normalizeCategoryName(name);
  const meta = categoryTaxMetadata[normalized] || {
    tax_treatment: "review",
    schedule_c_reference: "Review required before export",
    tax_note: "No tax mapping has been assigned yet.",
  };

  return {
    tax_year: getTransactionBookYear(item),
    tax_year_status: getTaxYearStatus(item),
    tax_group: inferTaxGroup(meta.tax_treatment),
    deduction_treatment: inferDeductionTreatment(meta.tax_treatment),
    ...meta,
  };
}

function inferTaxGroup(taxTreatment){
  if(taxTreatment === "inventory") return "inventory";
  if(taxTreatment === "cogs") return "cogs";
  if(taxTreatment === "expense") return "operating_expense";
  return "review";
}

function inferDeductionTreatment(taxTreatment){
  if(taxTreatment === "inventory") return "inventory_asset_until_sold";
  if(taxTreatment === "cogs") return "inventory_or_cogs";
  if(taxTreatment === "expense") return "generally_deductible";
  return "review";
}

const taxCrosswalkReviewReasons = {
  "Production Supplies": "Manufacturing supplies and overhead can belong in COGS even when they do not physically remain in the finished product; confirm the facts and accounting method.",
  "Shipping Supplies": "Customer-order shipping materials may be reported as supplies or as another operating expense.",
  "Equipment & Fixed Assets": "Durable assets may need current expense, de minimis safe harbor, Section 179, or depreciation treatment.",
  "Meals & Refreshments": "Food and beverage deductions can be limited or nondeductible and need business purpose support.",
  "Vehicle / Fuel": "Vehicle costs need business-use support and a method choice, such as mileage vs actual expenses.",
  "Sales Tax Paid": "Sales tax usually follows the underlying purchase instead of standing as its own final category.",
  "Needs Review": "Temporary holding bucket; final category and Schedule C treatment have not been determined.",
};

function openTaxCrosswalkModal(){
  modalTitle.innerText = "Tax Crosswalk";

  const rows = categories.map((category) => {
    const taxMeta = getCategoryTaxMetadata(category.name);
    const status = getTaxCrosswalkStatus(category.name, taxMeta);
    const reviewReason = getTaxCrosswalkReviewReason(category.name, taxMeta, status);
    return `
      <div class="taxCrosswalkRow">
        <div class="taxCrosswalkCategory">
          <strong>${escapeHtml(category.name)}</strong>
          <span class="taxCrosswalkTreatment ${escapeHtml(status.className)}">${escapeHtml(status.label)}</span>
        </div>
        <div class="taxCrosswalkMapping">${escapeHtml(taxMeta.schedule_c_reference)}</div>
        <div class="taxCrosswalkNote">
          <div>${escapeHtml(taxMeta.tax_note)}</div>
          ${reviewReason ? `<div class="taxCrosswalkReviewReason"><strong>Review reason:</strong> ${escapeHtml(reviewReason)}</div>` : ""}
        </div>
      </div>
    `;
  }).join("");

  modalContent.innerHTML = `
    <div class="taxCrosswalkPanel">
      <div class="taxCrosswalkIntro">
        <p><strong>Operational categories are bookkeeping suggestions, not filing determinations.</strong> Deduction timing and tax-form placement depend on the tax year, accounting method, inventory method, elections, business use, and supporting records.</p>
        <p>Categories marked <strong>Inventory / COGS Input</strong> track acquisition or production costs that feed the period-end COGS rollforward. They are not current expenses and are not already-recognized units-sold COGS.</p>
        <p>Categories marked <strong>Expense</strong> usually have a clear Schedule C destination. Categories marked <strong>Review</strong> mean the money is accounted for, but the accountant should confirm final treatment before filing.</p>
        <p>Review items may need special handling, such as production cost vs current expense, expense vs depreciation, partial deductibility, vehicle or mileage support, meals documentation, sales tax treatment, or items temporarily parked in Needs Review.</p>
        <p>For the accountant: please confirm whether these category mappings are appropriate, identify categories that should be split or renamed, and tell us what documentation is needed for review items.</p>
        <p><strong>Primary guidance:</strong> <a href="https://www.irs.gov/publications/p334" target="_blank" rel="noopener noreferrer">IRS Publication 334</a> and <a href="https://www.irs.gov/instructions/i1040sc" target="_blank" rel="noopener noreferrer">Schedule C instructions</a>.</p>
      </div>

      <div class="taxCrosswalkHeader">
        <span>App Category</span>
        <span>Schedule C Mapping</span>
        <span>Notes</span>
      </div>
      ${rows}
    </div>
  `;

  openModal();
}

function getTaxCrosswalkStatus(categoryName, taxMeta){
  const treatment = String(taxMeta?.tax_treatment || "review").toLowerCase();
  const reviewText = `${categoryName || ""} ${taxMeta?.schedule_c_reference || ""} ${taxMeta?.tax_note || ""}`.toLowerCase();

  if(treatment === "inventory") return { label: "Inventory / COGS Input", className: "inventory" };
  if(treatment === "cogs") return { label: "COGS", className: "cogs" };
  if(treatment === "review" || reviewText.includes("review")) return { label: "Review", className: "review" };
  return { label: "Expense", className: "expense" };
}

function getTaxCrosswalkReviewReason(categoryName, taxMeta, status){
  const normalized = normalizeCategoryName(categoryName);
  if(taxCrosswalkReviewReasons[normalized]) return taxCrosswalkReviewReasons[normalized];
  if(status?.label !== "Review") return "";

  const scheduleRef = String(taxMeta?.schedule_c_reference || "").toLowerCase();
  if(scheduleRef.includes("cogs")) return "Accountant should confirm whether this belongs in inventory/COGS or a current expense line.";
  if(scheduleRef.includes("depreciation")) return "Accountant should confirm whether this is currently deductible or should be capitalized/depreciated.";
  return "Accountant should confirm the final Schedule C line and documentation needed before filing.";
}
/* ================= SEARCH ================= */

function openSearchModal(){
modalTitle.innerText="Search Transactions";
modalContent.innerHTML=`
<input type="search" id="searchInput" placeholder="Find item, vendor, date, order, category, or amount" style="margin-bottom:10px;">
<div class="small" style="margin-bottom:8px;">Search finds a purchase in ${escapeHtml(getPeriodScopeLabel().toLowerCase())}. It does not change totals, reports, or exports.</div>
<div id="searchResults"></div>
`;
document.getElementById("searchInput").addEventListener("input",updateSearchResults);
openModal();
setTimeout(() => {
document.getElementById("searchInput").focus();
}, 50);
}

function populateYearFilter(){
  const years = new Set();

  data.forEach(d=>{
    if(!d.Date) return;
    const year = d.Date ? d.Date.toString().slice(0,4) : null;
    if(!isNaN(year)) years.add(year.toString());
  });

  const sortedYears = Array.from(years).sort((a,b)=>b-a);

  if (sortedYears.length === 0) {
    activeYearFilter = null;
    updateDateFilterSummary();
    return;
  }

  if (activeYearFilter && !sortedYears.includes(activeYearFilter)) {
    activeYearFilter = null;
  }
  updateDateFilterSummary();
}
async function forcePlaidSync(){
  if(plaidSyncInFlight){
    showToast("Bank sync is already running.");
    return;
  }
  plaidSyncInFlight = true;
  setSourceActionBusy(".syncBtn", true, "Syncing Bank…");
  announceStatus("Bank transaction sync started.");

  try {

    const { data: { session } } = await supabaseClient.auth.getSession();

    if(!session){
      alert("Not logged in");
      return;
    }

    const res = await fetch(
      edgeFunctionUrl("sync-plaid-transactions"),
      {
        method: "POST",
        headers: await getAuthHeaders(),
        body: JSON.stringify({
          user_id: session.user.id,
          reset_cursor: false
        })
      }
    );

    const result = await res.json();

    if(!res.ok && res.status !== 207){
      console.error(result);
      alert("Transaction sync failed");
      return;
    }

    if (result.webhook_repair_errors?.length) {
      console.error("Plaid webhook repair errors:", result.webhook_repair_errors);
    }

    await loadTransactions();

    const resetLabel = result.reset_cursor ? " Full resync completed." : "";
    const repairedLabel = typeof result.webhook_repairs === "number"
      ? ` Webhooks repaired: ${result.webhook_repairs}.`
      : "";
    const receiptsMatchedLabel = typeof result.receipts_matched === "number"
      ? ` Receipts matched: ${result.receipts_matched}.`
      : "";
    const inactiveLabel = typeof result.removed === "number" && result.removed > 0
      ? ` Plaid marked inactive: ${result.removed} (saved in source history; not deleted).`
      : "";
    const repairErrorLabel = result.webhook_repair_errors?.length
      ? ` Webhook repair errors: ${result.webhook_repair_errors.length}.`
      : "";
    const syncErrors = Array.isArray(result.sync_errors) ? result.sync_errors : [];
    const accountErrorLabel = syncErrors.length
      ? ` Accounts needing retry: ${syncErrors.length}.`
      : "";

    if(result.success === false || result.partial_failure || syncErrors.length){
      console.error("Plaid sync completed with retryable account errors:", syncErrors);
      showToast(`Sync incomplete.${resetLabel}${repairedLabel}${receiptsMatchedLabel}${inactiveLabel}${repairErrorLabel}${accountErrorLabel} Run sync again to retry.`);
      announceStatus(`Transaction sync incomplete. ${syncErrors.length} account${syncErrors.length === 1 ? "" : "s"} need retry.`);
      return;
    }

    showToast(`Transactions synced.${resetLabel}${repairedLabel}${receiptsMatchedLabel}${inactiveLabel}${repairErrorLabel}`);

  } catch(err){
    console.error(err);
    alert("Sync error");
  } finally {
    plaidSyncInFlight = false;
    setSourceActionBusy(".syncBtn", false, "");
  }

}

async function getAmazonBusinessStatus(){
  try {
    const { response, result } = await invokeEdgeFunction("amazon-business-status", {});
    if(!response?.ok || !result?.success) return null;
    return result;
  } catch(error){
    console.warn("Amazon Business status check failed", error);
    return null;
  }
}

async function startAmazonBusinessAuthorization(options = {}){
  const { response, result } = await invokeEdgeFunction("amazon-business-auth-start", {
    region: "NA",
    marketplace_region: "US"
  });

  if(!response?.ok || !result?.success || !result?.authorization_url){
    throw new Error(result?.message || result?.error?.message || "Amazon Business authorization is not configured.");
  }

  if(typeof options.isCurrent === "function" && !options.isCurrent()) return false;
  window.location.href = result.authorization_url;
  return true;
}

async function connectAmazonBusiness(){
  let modalTaskId = 0;
  try {
    modalTitle.innerText = "Amazon Business";
    modalContent.innerHTML = `<div class="small" style="padding:10px;">Checking Amazon Business connection...</div>`;
    openModal();
    modalTaskId = beginModalAsyncTask();

    const status = await getAmazonBusinessStatus();
    if(!isCurrentModalAsyncTask(modalTaskId)) return;
    if(status?.connected){
      modalContent.innerHTML = `
        <div style="padding:10px;display:grid;gap:10px;">
          <div><strong>Amazon Business is connected</strong></div>
          <div class="small">Region: ${escapeHtml(status.region || "NA")} / ${escapeHtml(status.marketplace_region || "US")}</div>
          <div class="small">Connected: ${escapeHtml(status.connected_at || "Available")}</div>
          <div class="small">Last sync: ${escapeHtml(status.last_sync_at || "Not synced yet")}</div>
          ${status.last_error ? `<div class="small" style="color:#b91c1c;">Last error: ${escapeHtml(status.last_error)}</div>` : ""}
          <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
            <button class="touchButton" style="background:#92400e;color:#fff;" onclick="syncAmazonBusiness()">Sync Now</button>
            <button class="touchButton" style="background:#6b7280;color:#fff;" onclick="reconnectAmazonBusiness()">Reconnect</button>
          </div>
          <div class="small">Reconnect opens Amazon authorization management and is only needed if sync fails or you intentionally remove/regrant access.</div>
        </div>
      `;
      return;
    }

    modalContent.innerHTML = `<div class="small" style="padding:10px;">Starting Amazon Business authorization...</div>`;
    await startAmazonBusinessAuthorization({
      isCurrent: () => isCurrentModalAsyncTask(modalTaskId)
    });
  } catch(error){
    if(!isCurrentModalAsyncTask(modalTaskId)) return;
    console.error("Amazon Business connect failed", error);
    modalContent.innerHTML = `
      <div style="padding:10px;display:grid;gap:10px;">
        <div class="small">Amazon Business is not ready to connect yet.</div>
        <div class="small">${escapeHtml(error?.message || "Authorization failed.")}</div>
        <div class="small">Register the app in Amazon Solution Provider Portal, enable Amazon Business Reporting API access, then set the Supabase secrets for the Amazon Business client.</div>
      </div>
    `;
  }
}

async function reconnectAmazonBusiness(){
  let modalTaskId = 0;
  try {
    modalTitle.innerText = "Amazon Business";
    modalContent.innerHTML = `<div class="small" style="padding:10px;">Starting Amazon Business reauthorization...</div>`;
    openModal();
    modalTaskId = beginModalAsyncTask();
    await startAmazonBusinessAuthorization({
      isCurrent: () => isCurrentModalAsyncTask(modalTaskId)
    });
  } catch(error){
    if(!isCurrentModalAsyncTask(modalTaskId)) return;
    console.error("Amazon Business reconnect failed", error);
    modalContent.innerHTML = `
      <div style="padding:10px;display:grid;gap:10px;">
        <div class="small">Unable to start Amazon Business reauthorization.</div>
        <div class="small">${escapeHtml(error?.message || "Authorization failed.")}</div>
      </div>
    `;
  }
}

async function maybeAutoSyncAmazonBusiness(){
  if(amazonBusinessAutoSyncInFlight || amazonBusinessSyncInFlight) return;
  amazonBusinessAutoSyncInFlight = true;

  try {
    const status = await getAmazonBusinessStatus();
    if(!status?.connected) return;

    const lastSyncAt = Date.parse(status.last_sync_at || "");
    if(Number.isFinite(lastSyncAt) && Date.now() - lastSyncAt < AMAZON_BUSINESS_AUTO_SYNC_INTERVAL_MS) return;

    await syncAmazonBusiness({ silent: true });
  } catch(error){
    console.warn("Amazon Business automatic sync skipped", error);
  } finally {
    amazonBusinessAutoSyncInFlight = false;
  }
}

async function syncAmazonBusiness(options = {}){
  const silent = !!options.silent;
  let modalTaskId = 0;
  if(amazonBusinessSyncInFlight){
    if(!silent) showToast("Amazon Business sync is already running.");
    return null;
  }
  amazonBusinessSyncInFlight = true;
  setSourceActionBusy(".amazonSyncBtn", true, "Syncing Amazon…");
  announceStatus("Amazon Business sync started.");
  try {
    if(!silent){
      modalTitle.innerText = "Amazon Business";
      modalContent.innerHTML = `<div class="small" style="padding:10px;">Syncing Amazon Business order lines...</div>`;
      openModal();
      modalTaskId = beginModalAsyncTask();
    }

    const requestedStartDate = silent
      ? ""
      : String(options.startDate ?? document.getElementById("amazonSyncStartDate")?.value ?? "").trim();
    const requestedEndDate = silent
      ? ""
      : String(options.endDate ?? document.getElementById("amazonSyncEndDate")?.value ?? "").trim();
    if(requestedStartDate && requestedEndDate && requestedStartDate > requestedEndDate){
      throw new Error("Amazon Business start date must be on or before the end date.");
    }
    const syncRange = {};
    if(requestedStartDate) syncRange.start_date = requestedStartDate;
    if(requestedEndDate) syncRange.end_date = requestedEndDate;

    const { response, result } = await invokeEdgeFunction("amazon-business-sync", syncRange);

    if(!response?.ok || !result?.success){
      const detailText = formatAmazonBusinessErrorDetails(result?.details);
      const message = result?.message || result?.error?.message || "Amazon Business sync failed.";
      throw new Error(detailText ? `${message} ${detailText}` : message);
    }

    const preview = Array.isArray(result.preview) && result.preview.length
      ? `
        <div style="display:grid;gap:6px;">
          ${result.preview.map((row) => `
            <div class="small" style="display:grid;grid-template-columns:1fr auto;gap:8px;border-top:1px solid #e5e7eb;padding-top:6px;">
              <span>${escapeHtml(row.title || "Amazon Business line item")}<br><span style="color:#6b7280;">${escapeHtml(row.date || "")} ${escapeHtml(row.order_id || "")}</span></span>
              <strong>$${normalizeMoney(row.amount).toFixed(2)}</strong>
            </div>
          `).join("")}
        </div>
      `
      : `<div class="small">No line-item preview returned.</div>`;
    const audit = result.audit && typeof result.audit === "object" ? result.audit : {};
    const auditWarnings = Array.isArray(audit.warnings) ? audit.warnings : [];
    const unreconciledAmazonOrders = Number(result.unreconciled_amazon_order_count || 0);
    const reconciliationDifferenceRows = Number(result.amazon_reconciliation_difference_rows || 0);
    const unknownStatusAmazonLines = Number(result.unknown_status_amazon_line_items || 0);
    const nonfinalStatusAmazonLines = Number(result.nonfinal_status_amazon_line_items || 0);
    const missingDateAmazonLines = Number(result.missing_date_amazon_line_items || 0);
    const importedLineItems = Number(result.line_items ?? result.upserted ?? 0);
    const matchedBankPayments = Number(result.superseded_plaid_rows || 0);
    const sourceFactReviewRows = Number(result.superseded_amazon_line_item_rows || 0);
    const historyIncomplete = result.history_incomplete === true || result.history_capped === true;
    const auditHtml = result.audit
      ? `
        <div class="small" style="border-top:1px solid #e5e7eb;padding-top:8px;">
          Capture audit: ${escapeHtml(audit.raw_line_items ?? 0)} raw line items across ${escapeHtml(audit.page_count ?? 0)} Amazon page(s);
          ${escapeHtml(audit.unique_line_items ?? 0)} unique line keys;
          ${escapeHtml(audit.stored_order_line_rows ?? 0)} stored rows;
          ${escapeHtml(audit.transaction_rows ?? 0)} transaction source rows.
        </div>
        ${auditWarnings.length ? `<div class="small" style="color:#92400e;">Audit warnings: ${escapeHtml(auditWarnings.join(" "))}</div>` : `<div class="small" style="color:#0f766e;">Capture audit passed.</div>`}
      `
      : "";

    if(!silent && isCurrentModalAsyncTask(modalTaskId)){
      modalContent.innerHTML = `
        <div class="amazonSyncResult">
          <div><strong>Amazon Business sync complete</strong></div>
          <div class="amazonSyncOutcomeGrid">
            <div><strong>${escapeHtml(importedLineItems)}</strong><span>Amazon items synced</span></div>
            <div><strong>${escapeHtml(matchedBankPayments)}</strong><span>bank payments retained</span></div>
            <div><strong>${escapeHtml(unreconciledAmazonOrders)}</strong><span>waiting for bank match</span></div>
          </div>
          <div class="amazonAuditIntro compact">
            <strong>No transaction was deleted.</strong>
            <p>Eligible Amazon items remain the records you categorize. Reconciled Plaid payments remain in Amazon Bank Audit history and are not counted a second time.</p>
          </div>
          ${unreconciledAmazonOrders ? `
            <div class="sourceAccountingHoldCallout">
              <strong>${escapeHtml(unreconciledAmazonOrders)} Amazon order${unreconciledAmazonOrders === 1 ? "" : "s"} waiting for a bank match</strong>
              <span>The items remain visible for categorization but stay out of totals until the matching payment is confirmed.</span>
            </div>
          ` : ""}
          ${reconciliationDifferenceRows ? `
            <div class="sourceAccountingHoldCallout">
              <strong>${escapeHtml(reconciliationDifferenceRows)} Amazon order difference${reconciliationDifferenceRows === 1 ? "" : "s"} need review</strong>
              <span>Review the difference between the bank payment and Amazon item total; it remains in Needs tax review.</span>
            </div>
          ` : ""}
          <details class="namedDisclosure amazonSyncTechnicalDetails">
            <summary>Sync details</summary>
            <div class="disclosureBody">
              <div class="small">Transaction records created or updated: ${escapeHtml(result.transaction_rows ?? 0)}</div>
              <div class="small">Source rows awaiting final or usable Amazon facts: ${escapeHtml(sourceFactReviewRows)}</div>
              ${unknownStatusAmazonLines ? `<div class="small" style="color:#92400e;">Order status unavailable: ${escapeHtml(unknownStatusAmazonLines)}</div>` : ""}
              ${nonfinalStatusAmazonLines ? `<div class="small" style="color:#92400e;">Orders not yet CLOSED: ${escapeHtml(nonfinalStatusAmazonLines)}</div>` : ""}
              ${missingDateAmazonLines ? `<div class="small" style="color:#92400e;">Authoritative order date missing: ${escapeHtml(missingDateAmazonLines)}. No date or book year was invented.</div>` : ""}
              ${Number(result.restored_amazon_line_item_rows || 0) ? `<div class="small">Amazon source rows returned to active review: ${escapeHtml(result.restored_amazon_line_item_rows)}</div>` : ""}
              <div class="small">Matched Plaid payments retained as audit-only: ${escapeHtml(matchedBankPayments)}</div>
              ${result.supersede_warning ? `<div class="small" style="color:#92400e;">Bank matching note: ${escapeHtml(result.supersede_warning)}</div>` : ""}
              <div class="small">Date range: ${escapeHtml(result.start_date || "")} to ${escapeHtml(result.end_date || "")}</div>
              ${result.defaulted_to_book_year ? `<div class="small">History scope: current UTC book year through today.</div>` : ""}
              ${historyIncomplete ? `<div class="small" style="color:#92400e;">History warning: Amazon limited this request to ${escapeHtml(result.max_history_days || 366)} days. Earlier purchases are not included in this run; sync another bounded date range before treating history as complete.</div>` : ""}
              <div class="small">Dates select import history and book year only; each purchased item is categorized by what it is. With Plaid connected, a matching Amazon order enters totals once at item level. Amazon-only orders can enter directly when no competing bank payment exists.</div>
              ${auditHtml}
            </div>
          </details>
          <details class="namedDisclosure amazonSyncTechnicalDetails">
            <summary>Imported item preview</summary>
            <div class="disclosureBody">${preview}</div>
          </details>
        </div>
      `;
    }
    if(silent && (result.supersede_warning || historyIncomplete || unknownStatusAmazonLines || nonfinalStatusAmazonLines || missingDateAmazonLines)){
      const unresolvedSourceCount = unknownStatusAmazonLines + nonfinalStatusAmazonLines + missingDateAmazonLines;
      if(result.supersede_warning) console.warn("Amazon bank matching note:", result.supersede_warning);
      const warning = historyIncomplete
        ? "Amazon history was limited; import another date range before treating it as complete."
        : unresolvedSourceCount
          ? `${unresolvedSourceCount} Amazon item${unresolvedSourceCount === 1 ? "" : "s"} need final source details.`
          : "Some bank payments could not be safely matched; affected items remain out of totals.";
      showToast(`Amazon sync finished. ${warning}`);
      announceStatus("Amazon Business sync completed with source details needing review.");
    }
    await loadTransactions({ skipAmazonAutoSync: true });
    return result;
  } catch(error){
    console.error("Amazon Business sync failed", error);
    const message = error?.message || "Sync failed.";
    const needsConnection = /not connected/i.test(message);
    if(!silent && isCurrentModalAsyncTask(modalTaskId)){
      modalContent.innerHTML = `
        <div style="padding:10px;display:grid;gap:10px;">
          <div class="small">Unable to sync Amazon Business.</div>
          <div class="small">${escapeHtml(message)}</div>
          ${needsConnection ? `<button class="touchButton" style="background:#374151;color:#fff;" onclick="connectAmazonBusiness()">Connect Amazon Business</button>` : ""}
        </div>
      `;
    }
    return null;
  } finally {
    amazonBusinessSyncInFlight = false;
    setSourceActionBusy(".amazonSyncBtn", false, "");
  }
}

function formatAmazonBusinessErrorDetails(details){
  if(!details || typeof details !== "object") return "";
  const parts = [];
  if(details.status) parts.push(`Amazon status ${details.status}`);
  if(details.request_id) parts.push(`request ${details.request_id}`);
  const body = details.body && typeof details.body === "object" ? details.body : null;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  const firstError = errors.find((error) => error && typeof error === "object");
  const amazonMessage = body?.message || body?.error_description || body?.error || firstError?.message || firstError?.detail || firstError?.code;
  if(amazonMessage) parts.push(String(amazonMessage));
  return parts.length ? `(${parts.join(" - ")})` : "";
}

function applyYearFilter(yearValue){
  activeYearFilter = yearValue || null;
  currentIndex = 0;
  const hasYearFilter = !!activeYearFilter;
  const hasDateRange = !!(activeStartDateFilter || activeEndDateFilter);
  const hasTypeFilter = (activeTransactionTypeFilter || "all") !== "all";
  document.getElementById("clearDateBtn").style.display = (hasYearFilter || hasDateRange || hasTypeFilter) ? "block" : "none";
  updateTotals();
  updateProgress();
  showCard();
  updateDateFilterSummary();
}

function applyDateFilter(startVal = "", endVal = ""){
  activeStartDateFilter = startVal || null;
  activeEndDateFilter = endVal || null;
  currentIndex = 0;
  const hasYearFilter = !!activeYearFilter;
  const hasDateRange = !!(activeStartDateFilter || activeEndDateFilter);
  const hasTypeFilter = (activeTransactionTypeFilter || "all") !== "all";
  document.getElementById("clearDateBtn").style.display = (hasYearFilter || hasDateRange || hasTypeFilter) ? "block" : "none";
  updateTotals();
  updateProgress();
  showCard();
  updateDateFilterSummary();
}

function applyTransactionTypeFilter(){
  const val = document.getElementById("transactionFilter")?.value || "all";
  activeTransactionTypeFilter = val;
  currentIndex = 0;
  const hasYearFilter = !!activeYearFilter;
  const hasDateRange = !!(activeStartDateFilter || activeEndDateFilter);
  const hasTypeFilter = val !== "all";
  document.getElementById("clearDateBtn").style.display = (hasYearFilter || hasDateRange || hasTypeFilter) ? "block" : "none";
  updateProgress();
  showCard();
  updateDateFilterSummary();
}

function clearDateFilter(){
  activeYearFilter = null;
  activeStartDateFilter = null;
  activeEndDateFilter = null;
  activeTransactionTypeFilter = "all";
  const transactionTypeInput = document.getElementById("transactionFilter");
  if(transactionTypeInput) transactionTypeInput.value = "all";
  document.getElementById("clearDateBtn").style.display = "none";
  currentIndex = 0;
  updateTotals();
  updateProgress();
  showCard();
  updateDateFilterSummary();
}

function openDateFilterModal(){
  const years = new Set();
  data.forEach(d=>{
    if(!d.Date) return;
    const year = d.Date.toString().slice(0,4);
    if(!isNaN(year)) years.add(year.toString());
  });
  const sortedYears = Array.from(years).sort((a,b)=>b-a);

  modalTitle.innerText = "Book Period";
  modalContent.innerHTML = `
    <div style="display:grid;gap:10px;padding:8px 0;">
      <label>Year
        <select id="modalYearFilter">
          <option value="">All Years</option>
          ${sortedYears.map(y=>`<option value="${y}" ${activeYearFilter===y ? "selected" : ""}>${y}</option>`).join("")}
        </select>
      </label>
      <label>Start Date
        <input type="date" id="modalStartDateFilter" value="${activeStartDateFilter || ""}">
      </label>
      <label>End Date
        <input type="date" id="modalEndDateFilter" value="${activeEndDateFilter || ""}">
      </label>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px;">
        <button class="touchButton" style="background:#0f766e;color:#fff;" onclick="applyDateFilterFromModal()">Apply Period</button>
        <button class="touchButton" style="background:#6b7280;color:#fff;" onclick="closeModal()">Cancel</button>
      </div>
    </div>
  `;
  openModal();
}

function openReviewFiltersModal(){
  const years = new Set();
  data.forEach((item) => {
    if(!item.Date) return;
    const year = String(item.Date).slice(0, 4);
    if(!isNaN(year)) years.add(year);
  });
  const sortedYears = Array.from(years).sort((left, right) => right - left);
  const reviewStatuses = [
    ["all", "All review statuses"],
    ["uncategorized", "Uncategorized"],
    ["categorized", "Categorized"],
    ["draft_split", "Draft splits"],
    ["needs_review", "Needs review"],
    ["unreconciled_source", "Amazon items waiting for bank match"],
    ["export_ready", "Export ready"],
    ["with_receipt", "With receipt"],
    ["without_receipt", "Without receipt"],
    ["receipt_unverified", "Attached but unverified"],
  ];

  modalTitle.innerText = "Review Filters";
  modalContent.innerHTML = `
    <div class="reviewFiltersForm" style="display:grid;gap:10px;padding:8px 0;">
      <p class="small reviewFiltersIntro">These filters change Categorize. Reports use the selected period only.</p>
      <label>Book year
        <select id="modalReviewYearFilter">
          <option value="">All years</option>
          ${sortedYears.map((year) => `<option value="${year}" ${activeYearFilter === year ? "selected" : ""}>${year}</option>`).join("")}
        </select>
      </label>
      <label>Start date
        <input type="date" id="modalReviewStartDateFilter" value="${activeStartDateFilter || ""}">
      </label>
      <label>End date
        <input type="date" id="modalReviewEndDateFilter" value="${activeEndDateFilter || ""}">
      </label>
      <label>Review status
        <select id="modalReviewTransactionFilter">
          ${reviewStatuses.map(([value, label]) => `
            <option value="${value}" ${activeTransactionTypeFilter === value ? "selected" : ""}>${label}</option>
          `).join("")}
        </select>
      </label>
      <div class="reviewFilterActions">
        <button class="touchButton applyReviewFiltersButton" onclick="applyReviewFiltersFromModal()">Apply filters</button>
        <button class="touchButton resetReviewFiltersButton" onclick="clearReviewFiltersFromModal()">Reset filters</button>
      </div>
    </div>
  `;
  openModal();
}

function clearReviewFiltersFromModal(){
  clearDateFilter();
  closeModal();
}

function applyReviewFiltersFromModal(){
  const yearValue = document.getElementById("modalReviewYearFilter")?.value || "";
  const startValue = document.getElementById("modalReviewStartDateFilter")?.value || "";
  const endValue = document.getElementById("modalReviewEndDateFilter")?.value || "";
  const statusValue = document.getElementById("modalReviewTransactionFilter")?.value || "all";

  if(startValue && endValue && startValue > endValue){
    showToast("Start date must be on or before end date.");
    return;
  }

  activeYearFilter = yearValue || null;
  activeStartDateFilter = startValue || null;
  activeEndDateFilter = endValue || null;
  activeTransactionTypeFilter = statusValue;

  const transactionTypeInput = document.getElementById("transactionFilter");
  if(transactionTypeInput) transactionTypeInput.value = activeTransactionTypeFilter;
  const clearButton = document.getElementById("clearDateBtn");
  if(clearButton){
    clearButton.style.display = (
      activeYearFilter
      || activeStartDateFilter
      || activeEndDateFilter
      || activeTransactionTypeFilter !== "all"
    ) ? "block" : "none";
  }

  currentIndex = getVisibleIndexes()[0] ?? 0;
  updateTotals();
  updateProgress();
  showCard();
  updateDateFilterSummary();
  closeModal();
}

function applyDateFilterFromModal(){
  const yearVal = document.getElementById("modalYearFilter")?.value || "";
  const startVal = document.getElementById("modalStartDateFilter")?.value || "";
  const endVal = document.getElementById("modalEndDateFilter")?.value || "";
  if(startVal && endVal && startVal > endVal){
    showToast("Start date must be on or before end date.");
    return;
  }
  applyYearFilter(yearVal);
  applyDateFilter(startVal, endVal);
  closeModal();
}

function getTransactionTypeFilterLabel(value = activeTransactionTypeFilter){
  return {
    uncategorized: "Uncategorized",
    categorized: "Categorized",
    draft_split: "Draft splits",
    needs_review: "Needs review",
    export_ready: "Export ready",
    unreconciled_source: "Amazon items waiting for bank match",
    with_receipt: "With receipt",
    without_receipt: "Without receipt",
    receipt_unverified: "Attached but unverified",
  }[value] || "";
}

function getPeriodScopeLabel(){
  const parts = [];
  if(activeYearFilter) parts.push(`Year ${activeYearFilter}`);
  if(activeStartDateFilter) parts.push(`From ${activeStartDateFilter}`);
  if(activeEndDateFilter) parts.push(`Through ${activeEndDateFilter}`);
  return parts.length ? parts.join(" • ") : "All dates";
}

function getReviewScopeLabel(){
  const queueLabel = getTransactionTypeFilterLabel();
  return queueLabel || "All statuses";
}

function setScopeSummaryText(container, text){
  if(!container) return;
  const existingTextTarget = container.querySelector("[data-scope-summary-text]");
  if(existingTextTarget){
    existingTextTarget.textContent = text;
    return;
  }
  if(!container.children.length){
    container.textContent = text;
    return;
  }

  const textTarget = document.createElement("span");
  textTarget.className = "scopeSummaryText";
  textTarget.dataset.scopeSummaryText = "true";
  textTarget.textContent = text;
  container.prepend(textTarget);
}

function updateScopeSummaries(){
  const reviewSummary = document.getElementById("reviewScopeSummary");
  const reportSummary = document.getElementById("reportScopeSummary");
  if(reviewSummary){
    const reviewCount = getVisibleIndexes().length;
    setScopeSummaryText(
      reviewSummary,
      `${getPeriodScopeLabel()} • ${getReviewScopeLabel()} • ${reviewCount} shown`,
    );
    const filterButton = document.getElementById("reviewFiltersBtn");
    const periodIsFiltered = Boolean(activeYearFilter || activeStartDateFilter || activeEndDateFilter);
    const statusIsFiltered = activeTransactionTypeFilter !== "all";
    const activeFilterCount = Number(periodIsFiltered) + Number(statusIsFiltered);
    if(filterButton){
      filterButton.innerText = activeFilterCount ? `Filters (${activeFilterCount})` : "Filters";
      filterButton.setAttribute(
        "aria-label",
        activeFilterCount ? `Filters, ${activeFilterCount} active` : "Filters",
      );
    }
  }
  if(reportSummary){
    const reportIndexes = getReportIndexes();
    const accountingCount = reportIndexes.filter(
      (index) => data[index]?.AccountingExcluded !== true,
    ).length;
    const reconciliationHoldCount = reportIndexes.length - accountingCount;
    const holdSummary = reconciliationHoldCount
      ? ` • ${reconciliationHoldCount} waiting for bank match (not in totals)`
      : "";
    setScopeSummaryText(
      reportSummary,
      `${getPeriodScopeLabel()} • ${accountingCount} purchase${accountingCount === 1 ? "" : "s"}${holdSummary}`,
    );
  }
  updateAmazonBankAuditButton();
}

function updateDateFilterSummary(){
  const summaryEl = document.getElementById("dateFilterSummary");
  if(summaryEl) summaryEl.innerText = `Book period: ${getPeriodScopeLabel()}`;
  updateScopeSummaries();
}

function updateSearchResults(){
  const query = document.getElementById("searchInput")?.value.trim().toLowerCase() || "";
  const resultsDiv = document.getElementById("searchResults");
  if(!resultsDiv) return;
  resultsDiv.innerHTML = "";
  if(!query) return;

  const numeric = Number(query);
  const exactAmount = Number.isFinite(numeric) ? numeric : null;
  const matches = getReportIndexes().filter((index) => {
    const item = data[index] || {};
    const searchableText = [
      item.Title,
      item.Vendor,
      item.Date,
      item.AmazonBusinessOrderId,
      item.Category,
    ].filter(Boolean).join(" ").toLowerCase();
    return searchableText.includes(query)
      || (exactAmount !== null && normalizeMoney(item.Amount) === exactAmount);
  });

  if(!matches.length){
    resultsDiv.innerHTML = `<div class="emptyState">No purchases match within ${escapeHtml(getPeriodScopeLabel().toLowerCase())}.</div>`;
    return;
  }

  resultsDiv.innerHTML = matches.map((index) => {
    const item = data[index] || {};
    const date = item.Date ? ` • ${escapeHtml(String(item.Date).slice(0, 10))}` : "";
    return `
      <button type="button" class="modalItem" onclick="applySearchFilter(${htmlJsString(item.id)})">
        ${escapeHtml(item.Title || item.Vendor || "Untitled Transaction")} — ${Utils.money(item.Amount)}${date}
      </button>
    `;
  }).join("");
}

function applySearchFilter(transactionId){
  jumpToTransactionById(transactionId);
}

function clearSearchFilter(){
  const clearButton = document.getElementById("clearSearchBtn");
  if(clearButton) clearButton.style.display = "none";
  showToast("Search now jumps to a purchase and no longer changes your scope.");
}

/* ================= CREATE TRANSACTION ================= */

function openCreateTransactionModal(){

modalTitle.innerText = "Create Transaction";

modalContent.innerHTML = `
<div style="display:flex; flex-direction:column; gap:12px;">

<label for="newVendor">Vendor</label>
<input type="text" id="newVendor">

<label for="newDate">Date</label>
<input type="date" id="newDate">

<label for="newAmount">Amount</label>
<input type="number" step="0.01" id="newAmount">

<button id="saveNewTransactionBtn" class="category-btn expense" onclick="saveNewTransaction()" ${createTransactionInFlight ? "disabled aria-busy=\"true\"" : ""}>
${createTransactionInFlight ? "Saving Transaction…" : "Save Transaction"}
</button>

</div>
`;

openModal();
}

async function saveNewTransaction(){
if(createTransactionInFlight) return;

const vendor = document.getElementById("newVendor").value.trim();
const rawDate = document.getElementById("newDate").value;

let formattedDate = "";
if(rawDate){
formattedDate = rawDate; // store as YYYY-MM-DD
}
const amount = parseFloat(document.getElementById("newAmount").value);

if(!vendor || !formattedDate || !Number.isFinite(amount) || amount <= 0){
  alert("Enter a vendor, date, and purchase amount greater than $0.00.");
return;
}

createTransactionInFlight = true;
const saveButton = document.getElementById("saveNewTransactionBtn");
if(saveButton){
  saveButton.disabled = true;
  saveButton.setAttribute("aria-busy", "true");
  saveButton.innerText = "Saving Transaction…";
}

try {
  const { data: { session } } = await supabaseClient.auth.getSession();
  if (!session) {
    alert("You must be logged in.");
    return;
  }

  const { data: insertedRow, error } = await supabaseClient
    .from("transactions")
    .insert({
      user_id: session.user.id,
      date: formattedDate,
      name: vendor,
      merchant_name: vendor,
      amount,
      category: "",
      splits: [],
      review_status: "",
      deduction_status: "",
      review_note: ""
    })
    .select("id")
    .single();

  if (error || !insertedRow?.id) {
    console.error("Create transaction error:", error);
    alert("Error saving transaction");
    return;
  }

  const loaded = await loadTransactions({ skipAmazonAutoSync: true });
  closeModal();
  if(!loaded){
    showToast("Transaction saved, but the list could not refresh. Reload before creating another.");
    return;
  }

  activeYearFilter = null;
  activeStartDateFilter = null;
  activeEndDateFilter = null;
  activeTransactionTypeFilter = "all";
  showOnlyUncategorized = false;

  const newIndex = data.findIndex((row) => String(row?.id || "") === String(insertedRow.id));
  if(newIndex < 0){
    updateTotals();
    updateProgress();
    showCard();
    showToast("Transaction saved, but it was not present in the refreshed list.");
    return;
  }

  currentIndex = newIndex;
  const clearDateBtn = document.getElementById("clearDateBtn");
  if(clearDateBtn) clearDateBtn.style.display = "none";
  const transactionTypeInput = document.getElementById("transactionFilter");
  if(transactionTypeInput) transactionTypeInput.value = "all";
  const toggleBtn = document.getElementById("filterToggle");
  if(toggleBtn) toggleBtn.innerText = "Show Only Uncategorized";

  updateDateFilterSummary();
  updateTotals();
  updateProgress();
  showCard();
  showAppView("review");
  scrollTransactionCardIntoView();
  showToast("Transaction saved. It is ready for categorization and receipt attachment.");
} finally {
  createTransactionInFlight = false;
  const currentSaveButton = document.getElementById("saveNewTransactionBtn");
  if(currentSaveButton){
    currentSaveButton.disabled = false;
    currentSaveButton.removeAttribute("aria-busy");
    currentSaveButton.innerText = "Save Transaction";
  }
}
}

/* ================= PENDING RECEIPTS ================= */

function createClientId(){
  if(window.crypto?.randomUUID) return window.crypto.randomUUID();
  const bytes = new Uint8Array(16);
  if(window.crypto?.getRandomValues){
    window.crypto.getRandomValues(bytes);
  }else{
    for(let index = 0; index < bytes.length; index += 1){
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = [...bytes].map((value) => value.toString(16).padStart(2, "0"));
  return `${hex.slice(0, 4).join("")}-${hex.slice(4, 6).join("")}-${hex.slice(6, 8).join("")}-${hex.slice(8, 10).join("")}-${hex.slice(10).join("")}`;
}

function getTodayInputDate(){
  const now = new Date();
  const local = new Date(now.getTime() - now.getTimezoneOffset() * 60000);
  return local.toISOString().slice(0, 10);
}

function parsePendingReceiptAmount(value){
  const trimmed = String(value || "").trim();
  if(!trimmed) return null;
  const amount = Number(trimmed);
  return Number.isFinite(amount) && amount > 0 ? amount : NaN;
}

function pendingReceiptElementId(value){
  return String(value || "").replace(/[^a-zA-Z0-9_-]/g, "_");
}

function hasPendingReceiptAmount(value){
  if(value === null || value === undefined) return false;
  if(String(value).trim() === "") return false;
  return Number.isFinite(Number(value));
}

function formatPendingReceiptAmountInput(value){
  if(!hasPendingReceiptAmount(value)) return "";
  const amount = Number(value);
  return amount.toFixed(2);
}

function openPendingReceiptsModal(options = {}){
  const statusMessage = String(options.statusMessage || "").trim();
  showAppView("receipts");
  const inlineContent = document.getElementById("pendingReceiptInlineContent");
  if(!inlineContent){
    showToast("Receipt capture is not available. Reload the app and try again.");
    return;
  }

  const dateInput = document.getElementById("pendingReceiptDate");
  if(dateInput && !dateInput.value) dateInput.value = getTodayInputDate();
  setPendingReceiptSaving(false, statusMessage);
  if(statusMessage) showToast(statusMessage);
  window.requestAnimationFrame(() => {
    inlineContent.scrollIntoView({ behavior: "smooth", block: "start" });
  });
}

function resetPendingReceiptCaptureForm(){
  const fileInput = document.getElementById("pendingReceiptFile");
  const amountInput = document.getElementById("pendingReceiptAmount");
  const merchantInput = document.getElementById("pendingReceiptMerchant");
  const dateInput = document.getElementById("pendingReceiptDate");
  if(fileInput) fileInput.value = "";
  if(amountInput) amountInput.value = "";
  if(merchantInput) merchantInput.value = "";
  if(dateInput) dateInput.value = getTodayInputDate();
  updatePendingReceiptFileStatus();
}

function updatePendingReceiptFileStatus(){
  const file = document.getElementById("pendingReceiptFile")?.files?.[0];
  const status = document.getElementById("pendingReceiptFileStatus");
  const capturePanel = document.getElementById("pendingReceiptCapturePanel");
  if(capturePanel) capturePanel.hidden = !file;
  if(!status) return;
  if(!file){
    status.innerText = "No file selected.";
    return;
  }
  const size = Number.isFinite(file.size) ? ` (${Math.max(1, Math.round(file.size / 1024))} KB)` : "";
  status.innerText = `${file.name || "Receipt file"}${size}`;
}

function setPendingReceiptSaving(isSaving, message = ""){
  const saveBtn = document.getElementById("pendingReceiptSaveBtn");
  const status = document.getElementById("pendingReceiptSaveStatus");
  if(saveBtn){
    saveBtn.disabled = isSaving;
    saveBtn.innerText = isSaving ? "Saving receipt…" : "Save receipt";
  }
  if(status) status.innerText = message;
}

async function savePendingReceipt(){
  const fileInput = document.getElementById("pendingReceiptFile");
  const file = fileInput?.files?.[0];
  if(!file){
    alert("Choose a receipt photo or file.");
    return;
  }

  const amount = parsePendingReceiptAmount(document.getElementById("pendingReceiptAmount")?.value);
  if(Number.isNaN(amount)){
    alert("Enter a valid receipt amount or leave it blank.");
    return;
  }

  const { data: { session } } = await supabaseClient.auth.getSession();
  if(!session){
    alert("You must be logged in.");
    return;
  }

  let preparedReceipt;
  try{
    setPendingReceiptSaving(true, "Preparing receipt file...");
    preparedReceipt = await prepareReceiptUploadFile(file);
  }catch(error){
    console.error("Pending receipt preparation failed", error);
    alert(error?.message || "Unsupported receipt image. Please upload a JPG, PNG, HEIC, or PDF receipt.");
    fileInput.value = "";
    updatePendingReceiptFileStatus();
    setPendingReceiptSaving(false);
    return;
  }

  const pendingReceiptId = createClientId();
  const safeExt = preparedReceipt.safeExt || sanitizeReceiptFileExt(preparedReceipt.file);
  const filePath = `receipts/pending/${session.user.id}/${pendingReceiptId}.${safeExt}`;
  const merchantName = String(document.getElementById("pendingReceiptMerchant")?.value || "").trim() || null;
  const purchaseDate = String(document.getElementById("pendingReceiptDate")?.value || "").trim() || null;

  setPendingReceiptSaving(true, "Uploading receipt...");
  const { error: uploadError } = await supabaseClient
    .storage
    .from("receipts")
    .upload(filePath, preparedReceipt.file, {
      upsert: true,
      contentType: preparedReceipt.contentType || preparedReceipt.file.type || undefined
    });

  if(uploadError){
    console.error("Pending receipt upload error:", uploadError);
    alert("Error uploading receipt.");
    fileInput.value = "";
    updatePendingReceiptFileStatus();
    setPendingReceiptSaving(false);
    return;
  }

  setPendingReceiptSaving(true, "Saving receipt details...");
  const { error: insertError } = await supabaseClient
    .from("pending_receipts")
    .insert({
      id: pendingReceiptId,
      user_id: session.user.id,
      receipt_url: filePath,
      receipt_file_name: preparedReceipt.file.name || file.name || "receipt",
      merchant_name: merchantName,
      purchase_date: purchaseDate,
      amount
    });

  if(insertError){
    console.error("Pending receipt insert error:", insertError);
    await supabaseClient.storage.from("receipts").remove([filePath]);
    alert("Error saving receipt to the inbox.");
    fileInput.value = "";
    updatePendingReceiptFileStatus();
    setPendingReceiptSaving(false);
    return;
  }

  setPendingReceiptSaving(true, "Checking for a matching transaction...");
  const matchResult = await matchPendingReceiptsNow({ silent: true });
  if(matchResult.matched > 0){
    await loadTransactions({ skipAmazonAutoSync: true });
  }
  resetPendingReceiptCaptureForm();
  openPendingReceiptsModal({
    statusMessage: matchResult.errors.length
      ? `Receipt saved. ${matchResult.matched} receipt${matchResult.matched === 1 ? "" : "s"} matched, but automatic matching needs another try.`
      : matchResult.matched > 0
      ? "Receipt saved and matched to a transaction."
      : "Receipt saved to the inbox."
  });
}

async function matchPendingReceiptsNow(options = {}){
  try{
    const { response, result } = await invokeEdgeFunction("match-pending-receipts", {});
    const errors = Array.isArray(result?.errors) ? result.errors : [];
    const matched = Number(result?.matched || 0);

    if(!response?.ok){
      if(!options.silent) alert("Receipt matching failed.");
      console.warn("Receipt matching failed", result);
      return {
        matched,
        errors: errors.length ? errors : [{ phase: "server", message: result?.error?.message || result?.error || "Receipt matching failed" }]
      };
    }

    if(result?.success === false || result?.partial_failure || errors.length){
      console.warn("Receipt matching completed with retryable errors", result);
      if(!options.silent){
        showToast(`${matched} receipt${matched === 1 ? "" : "s"} matched; automatic matching needs another try.`);
      }
    }

    return { matched, errors };
  }catch(error){
    console.warn("Receipt matching error", error);
    if(!options.silent) alert("Receipt matching failed.");
    return { matched: 0, errors: [{ phase: "client", message: error?.message || "Receipt matching failed" }] };
  }
}

function getPendingReceiptAttachTargetLabel(item){
  if(!item?.id) return "";
  const name = String(item.Title || item.Vendor || "Untitled purchase").trim();
  const date = item.Date ? String(item.Date).slice(0, 10) : "date unavailable";
  return `${name} · ${date} · ${Utils.money(item.Amount)}`;
}

async function renderPendingReceiptList(){
  const list = document.getElementById("pendingReceiptList");
  if(!list) return;
  const heading = document.getElementById("pendingReceiptInboxHeading");

  const { data: rows, error } = await supabaseClient
    .from("pending_receipts")
    .select("id,receipt_url,merchant_name,purchase_date,amount,created_at")
    .eq("status", "pending")
    .order("purchase_date", { ascending: false, nullsFirst: false })
    .order("created_at", { ascending: false });

  if(error){
    console.error("Pending receipts load error", error);
    if(heading) heading.innerText = "Unmatched receipts";
    list.innerHTML = `<div class="small">Receipt inbox is not available yet.</div>`;
    return;
  }

  if(!rows?.length){
    if(heading) heading.innerText = "Unmatched receipts";
    list.innerHTML = `<div class="small">No pending receipts.</div>`;
    return;
  }
  if(heading) heading.innerText = `Unmatched receipts (${rows.length})`;

  const currentItem = data[currentIndex] || {};
  const canAttachToCurrent = (
    !!currentItem.id
    && !currentItem.receipt_url
    && currentItem.AccountingExcluded !== true
  );
  const attachTargetLabel = getPendingReceiptAttachTargetLabel(currentItem);
  const reconciliationHoldNotice = currentItem.AccountingExcluded === true
    ? `
      <div class="sourceAccountingHoldCallout">
        <strong>This Amazon item is waiting for its bank match</strong>
        <span>You can categorize it now. Attach and verify its receipt after the matching payment is confirmed so the evidence lands on the final item-level accounting record.</span>
      </div>
    `
    : "";

  list.innerHTML = reconciliationHoldNotice + rows.map((row) => {
    const merchant = escapeHtml(row.merchant_name || "Unknown merchant");
    const merchantValue = escapeHtml(row.merchant_name || "");
    const date = escapeHtml(row.purchase_date || "No date");
    const dateValue = escapeHtml(row.purchase_date || "");
    const amount = hasPendingReceiptAmount(row.amount) ? Utils.money(row.amount) : "No amount";
    const amountValue = escapeHtml(formatPendingReceiptAmountInput(row.amount));
    const created = row.created_at ? new Date(row.created_at).toLocaleString() : "";
    const rowDomId = pendingReceiptElementId(row.id);
    const attachButton = canAttachToCurrent
      ? `<button class="touchButton" style="background:#1565c0;color:white;" onclick="attachPendingReceiptToCurrentTransaction(${htmlJsString(row.id)}, ${htmlJsString(currentItem.id)})">Attach to ${escapeHtml(attachTargetLabel)}</button>`
      : "";
    return `
      <details
        class="pendingReceiptItem namedDisclosure receiptRowDisclosure"
        id="pendingReceiptItem-${rowDomId}"
        data-original-merchant="${merchantValue}"
        data-original-date="${dateValue}"
        data-original-amount="${amountValue}"
      >
        <summary>
          <span class="pendingReceiptMeta">
            <strong>${merchant}</strong>
            <span>${date} • ${escapeHtml(amount)}</span>
          </span>
          <span class="disclosureMeta">Actions</span>
        </summary>
        <div class="pendingReceiptDisplay">
          ${created ? `<div class="small pendingReceiptCreated">Added ${escapeHtml(created)}</div>` : ""}
          <div class="pendingReceiptActions">
            <button class="touchButton" style="background:#111827;color:white;" onclick="openPendingReceiptPreview(${htmlJsString(row.receipt_url)})">View</button>
            <button class="touchButton" style="background:#4b5563;color:white;" onclick="openPendingReceiptEdit(${htmlJsString(row.id)})">Edit</button>
            ${attachButton}
            <button class="touchButton" style="background:#b91c1c;color:white;" onclick="deletePendingReceipt(${htmlJsString(row.id)})">Delete</button>
          </div>
        </div>
        <form class="pendingReceiptEditForm" onsubmit="savePendingReceiptEdits(event, ${htmlJsString(row.id)})">
          <label>
            Name
            <input id="pendingReceiptEditMerchant-${rowDomId}" type="text" autocomplete="organization" value="${merchantValue}">
          </label>
          <div class="pendingReceiptGrid">
            <label>
              Date
              <input id="pendingReceiptEditDate-${rowDomId}" type="date" value="${dateValue}">
            </label>
            <label>
              Amount
              <input id="pendingReceiptEditAmount-${rowDomId}" type="number" step="0.01" inputmode="decimal" placeholder="0.00" value="${amountValue}">
            </label>
          </div>
          <div class="pendingReceiptEditActions">
            <button id="pendingReceiptEditSave-${rowDomId}" class="touchButton" type="submit" style="background:#0f766e;color:white;">Save</button>
            <button class="touchButton" type="button" style="background:#6b7280;color:white;" onclick="cancelPendingReceiptEdit(${htmlJsString(row.id)})">Cancel</button>
          </div>
          <div id="pendingReceiptEditStatus-${rowDomId}" class="small pendingReceiptStatus"></div>
        </form>
      </details>
    `;
  }).join("");
}

function openPendingReceiptEdit(pendingReceiptId){
  const rowDomId = pendingReceiptElementId(pendingReceiptId);
  const item = document.getElementById(`pendingReceiptItem-${rowDomId}`);
  if(!item) return;
  item.open = true;
  item.classList.add("isEditing");
  const input = document.getElementById(`pendingReceiptEditMerchant-${rowDomId}`);
  if(input) input.focus();
}

function cancelPendingReceiptEdit(pendingReceiptId){
  const rowDomId = pendingReceiptElementId(pendingReceiptId);
  const item = document.getElementById(`pendingReceiptItem-${rowDomId}`);
  if(!item) return;
  const merchantInput = document.getElementById(`pendingReceiptEditMerchant-${rowDomId}`);
  const dateInput = document.getElementById(`pendingReceiptEditDate-${rowDomId}`);
  const amountInput = document.getElementById(`pendingReceiptEditAmount-${rowDomId}`);
  const status = document.getElementById(`pendingReceiptEditStatus-${rowDomId}`);
  if(merchantInput) merchantInput.value = item.dataset.originalMerchant || "";
  if(dateInput) dateInput.value = item.dataset.originalDate || "";
  if(amountInput) amountInput.value = item.dataset.originalAmount || "";
  if(status) status.innerText = "";
  item.classList.remove("isEditing");
}

function setPendingReceiptEditSaving(pendingReceiptId, isSaving, message = ""){
  const rowDomId = pendingReceiptElementId(pendingReceiptId);
  const saveBtn = document.getElementById(`pendingReceiptEditSave-${rowDomId}`);
  const status = document.getElementById(`pendingReceiptEditStatus-${rowDomId}`);
  if(saveBtn){
    saveBtn.disabled = isSaving;
    saveBtn.innerText = isSaving ? "Saving..." : "Save";
  }
  if(status) status.innerText = message;
}

async function savePendingReceiptEdits(event, pendingReceiptId){
  event?.preventDefault?.();
  const rowDomId = pendingReceiptElementId(pendingReceiptId);
  const merchantName = String(document.getElementById(`pendingReceiptEditMerchant-${rowDomId}`)?.value || "").trim() || null;
  const purchaseDate = String(document.getElementById(`pendingReceiptEditDate-${rowDomId}`)?.value || "").trim() || null;
  const amount = parsePendingReceiptAmount(document.getElementById(`pendingReceiptEditAmount-${rowDomId}`)?.value);

  if(Number.isNaN(amount)){
    alert("Enter a valid receipt amount or leave it blank.");
    return;
  }

  setPendingReceiptEditSaving(pendingReceiptId, true, "Saving receipt details...");

  const { data: updatedRows, error } = await supabaseClient
    .from("pending_receipts")
    .update({
      merchant_name: merchantName,
      purchase_date: purchaseDate,
      amount
    })
    .eq("id", pendingReceiptId)
    .eq("status", "pending")
    .select("id");

  if(error || !Array.isArray(updatedRows) || updatedRows.length !== 1){
    console.error("Pending receipt update failed", error);
    alert("Unable to update that pending receipt.");
    setPendingReceiptEditSaving(pendingReceiptId, false);
    return;
  }

  setPendingReceiptEditSaving(pendingReceiptId, true, "Checking for a matching transaction...");
  const matchResult = await matchPendingReceiptsNow({ silent: true });
  if(matchResult.matched > 0){
    await loadTransactions({ skipAmazonAutoSync: true });
  }

  openPendingReceiptsModal({
    statusMessage: matchResult.errors.length
      ? `Receipt details saved. ${matchResult.matched} receipt${matchResult.matched === 1 ? "" : "s"} matched, but automatic matching needs another try.`
      : matchResult.matched > 0
      ? "Receipt updated and matched to a transaction."
      : "Receipt details updated."
  });
}

async function openPendingReceiptPreview(receiptUrl){
  modalTitle.innerText = "Pending Receipt";
  modalContent.innerHTML = `<div class="small" style="padding:14px;">Loading receipt preview...</div>`;
  await openReceiptViewerModal({ receipt_url: receiptUrl }, "pendingReceipts", "Pending Receipt");
}

async function attachPendingReceiptToCurrentTransaction(pendingReceiptId, targetTransactionId = ""){
  const targetIndex = targetTransactionId
    ? data.findIndex((row) => String(row?.id || "") === String(targetTransactionId))
    : currentIndex;
  const item = data[targetIndex];
  if(!item?.id){
    alert("The selected target purchase is no longer available.");
    return;
  }
  if(item.receipt_url){
    alert("The current transaction already has a receipt.");
    return;
  }

  const receiptMutationId = beginReceiptMutation(item);
  if(!receiptMutationId) return;

  try{
  const { data: pendingReceipt, error: pendingError } = await supabaseClient
    .from("pending_receipts")
    .select("id,receipt_url")
    .eq("id", pendingReceiptId)
    .eq("status", "pending")
    .maybeSingle();

  if(pendingError || !pendingReceipt?.receipt_url){
    console.error("Pending receipt lookup failed", pendingError);
    alert("Unable to load that receipt.");
    return;
  }

  const { data: attached, error: attachError } = await supabaseClient
    .rpc("attach_pending_receipt_to_transaction", {
      p_pending_receipt_id: pendingReceiptId,
      p_transaction_id: item.id
    });

  if(attachError || attached !== true){
    console.error("Manual pending receipt attach failed", attachError);
    alert("Error attaching receipt to the current transaction.");
    return;
  }

  item.receipt_url = pendingReceipt.receipt_url;
  item.receipt_verified = false;
  item.receipt_verified_at = "";
  item.receipt_verified_by = "";
  item.ReceiptVerified = false;
  clearReceiptAnalysisCacheForTransaction(item.id);
  if(targetIndex === currentIndex) showCard();
  await renderPendingReceiptList();
  showToast(`Receipt attached to ${getPendingReceiptAttachTargetLabel(item)}. Review it, then mark it verified.`);
  } finally {
    finishReceiptMutation(item, receiptMutationId);
  }
}

async function deletePendingReceipt(pendingReceiptId){
  if(!confirm("Delete this pending receipt?")) return;

  const { data: deletedRows, error } = await supabaseClient
    .from("pending_receipts")
    .delete()
    .eq("id", pendingReceiptId)
    .eq("status", "pending")
    .select("id,receipt_url");

  if(error || !Array.isArray(deletedRows) || deletedRows.length !== 1){
    console.error("Pending receipt delete failed", error);
    alert("Unable to delete pending receipt.");
    return;
  }

  const receiptUrl = deletedRows[0]?.receipt_url;
  if(receiptUrl){
    const { error: storageError } = await supabaseClient.storage.from("receipts").remove([receiptUrl]);
    if(storageError) console.warn("Unable to remove deleted pending receipt file", storageError);
  }

  await renderPendingReceiptList();
}

async function deleteTransaction(){

const item = data[currentIndex];
if(!item || transactionDeleteInFlight) return;
if(!isManuallyDeletableTransaction(item)){
  showToast("This purchase is managed by a connected source and cannot be deleted individually.");
  return;
}
if(isReceiptMutationInFlight(item)){
  showToast("Wait for the current receipt change to finish before deleting this transaction.");
  return;
}
if(!confirm("Are you sure you want to delete this transaction?")) return;

const id = item?.id;
if(!id) return;
const receiptMutationId = beginReceiptMutation(item);
if(!receiptMutationId) return;

transactionDeleteInFlight = true;
showCard();
announceStatus("Deleting transaction…");

try{
  const { data: deletionResult, error } = await Api.deleteTransaction(id);
  if(error){
    console.error("Delete transaction error:", error);
    alert("Error deleting transaction.");
    return;
  }

  const storageError = await removeReceiptStoragePath(
    deletionResult.storage_cleanup_path,
    "Deleted transaction receipt"
  );
  const selectedId = data[currentIndex]?.id;
  const deletedIndex = data.findIndex((row) => String(row?.id || "") === String(id));
  if(deletedIndex !== -1) data.splice(deletedIndex, 1);

  if(selectedId && String(selectedId) !== String(id)){
    const selectedIndex = data.findIndex((row) => String(row?.id || "") === String(selectedId));
    currentIndex = selectedIndex >= 0 ? selectedIndex : Math.min(Math.max(deletedIndex, 0), data.length - 1);
  }else{
    currentIndex = Math.min(Math.max(deletedIndex, 0), data.length - 1);
  }

  updateTotals();
  updateProgress();
  showCard();
  showToast(
    deletionResult.receipt_restored_to_inbox
      ? "Transaction deleted. Its inbox receipt was preserved and returned to Pending."
      : storageError
        ? "Transaction deleted, but stored-file cleanup needs attention."
        : "Transaction deleted."
  );
} finally {
  transactionDeleteInFlight = false;
  finishReceiptMutation(item, receiptMutationId);
}
}

function isManuallyDeletableTransaction(item){
  if(!item) return false;
  const source = String(item.Source || "manual").trim().toLowerCase();
  return (source === "" || source === "manual")
    && !String(item.PlaidTransactionId || "").trim()
    && !String(item.AccountId || "").trim()
    && !String(item.ItemId || "").trim()
    && !String(item.AmazonBusinessOrderId || "").trim()
    && !String(item.AmazonBusinessLineItemKey || "").trim()
    && !String(item.AmazonBusinessReconciliationKey || "").trim()
    && !String(item.SupersededAt || "").trim();
}


/* CSV */

function normalizeCsvHeader(value){
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "");
}

function getCsvCell(row, aliases){
  const normalized = new Map(
    Object.entries(row || {}).map(([key, value]) => [normalizeCsvHeader(key), value])
  );
  for(const alias of aliases){
    const value = normalized.get(normalizeCsvHeader(alias));
    if(value !== undefined && value !== null && String(value).trim() !== "") return value;
  }
  return "";
}

function normalizeCsvImportDate(value){
  const source = String(value || "").trim();
  let parts = source.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T ].*)?$/);
  if(!parts) parts = source.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})(?:\s.*)?$/);
  if(!parts) return "";

  let year;
  let month;
  let day;
  if(/^\d{4}-/.test(source)){
    year = Number(parts[1]);
    month = Number(parts[2]);
    day = Number(parts[3]);
  }else{
    month = Number(parts[1]);
    day = Number(parts[2]);
    year = Number(parts[3]);
    if(year < 100) year += year >= 70 ? 1900 : 2000;
  }

  const parsed = new Date(Date.UTC(year, month - 1, day));
  if(
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) return "";

  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeCsvImportAmount(value){
  let source = String(value ?? "").trim();
  if(!source) return NaN;
  const negative = /^\(.*\)$/.test(source);
  if(negative) source = source.slice(1, -1);
  source = source.replace(/[$,\s]/g, "");
  const amount = Number(source) * (negative ? -1 : 1);
  return Number.isFinite(amount) ? Number(amount.toFixed(2)) : NaN;
}

function mapCsvImportRow(row, index){
  const date = normalizeCsvImportDate(getCsvCell(row, ["Date", "Transaction Date", "Purchase Date"]));
  const vendor = String(getCsvCell(row, [
    "Vendor",
    "Merchant",
    "Merchant Name",
    "Vendor / Description",
  ]) || "").trim();
  const name = String(getCsvCell(row, [
    "Description",
    "Title",
    "Name",
    "Line Item Title",
    "Vendor / Description",
  ]) || vendor).trim();
  const amount = normalizeCsvImportAmount(getCsvCell(row, ["Amount", "Transaction Amount"]));
  const rawCategory = String(getCsvCell(row, ["Category"]) || "").trim();
  const splitExportValue = String(getCsvCell(row, ["Split Transaction"]) || "").trim().toLowerCase();
  const exportedTransactionId = String(getCsvCell(row, ["Transaction ID"]) || "").trim();
  const errors = [];

  if(!date) errors.push("missing or invalid date");
  if(!name && !vendor) errors.push("missing description or vendor");
  if(!Number.isFinite(amount) || amount <= 0) errors.push("amount must be greater than zero");
  if(splitExportValue && splitExportValue !== "no"){
    errors.push("split-detail export rows cannot be safely re-imported as whole transactions");
  }
  if(exportedTransactionId){
    errors.push("app-exported rows with a Transaction ID cannot be safely re-imported as new purchases");
  }

  if(errors.length){
    return { rowNumber: index + 2, errors };
  }

  return {
    rowNumber: index + 2,
    transaction: {
      date,
      name: name || vendor,
      merchant_name: vendor || name,
      amount,
      category: rawCategory ? getAllowedCategoryName(rawCategory) : "",
      splits: [],
      review_status: String(getCsvCell(row, ["Review Status"]) || "").trim(),
      deduction_status: String(getCsvCell(row, ["Deduction Status"]) || "").trim(),
      review_note: String(getCsvCell(row, ["Review Note", "Notes"]) || "").trim(),
    }
  };
}

function clearCsvImportPreview(){
  pendingCsvImportRows = [];
  const panel = document.getElementById("mappingPanel");
  const input = document.getElementById("csvFile");
  if(panel){
    panel.style.display = "none";
    panel.innerHTML = "";
  }
  if(input) input.value = "";
}

async function commitCsvImport(){
  if(!pendingCsvImportRows.length) return;
  const button = document.getElementById("commitCsvImportBtn");
  if(button){
    button.disabled = true;
    button.innerText = "Importing…";
  }

  const { data: { session } } = await supabaseClient.auth.getSession();
  if(!session){
    showToast("You must be logged in before importing.");
    if(button){
      button.disabled = false;
      button.innerText = "Import valid rows";
    }
    return;
  }

  const rowsToInsert = pendingCsvImportRows.map((row) => ({
    ...row,
    user_id: session.user.id,
  }));
  const { error } = await supabaseClient.from("transactions").insert(rowsToInsert);

  if(error){
    console.error("CSV import failed", error);
    showToast(`CSV import failed: ${error.message || "unknown database error"}`);
    if(button){
      button.disabled = false;
      button.innerText = "Import valid rows";
    }
    return;
  }

  const importedCount = rowsToInsert.length;
  clearCsvImportPreview();
  app.style.display = "block";
  await loadTransactions();
  showToast(`Imported ${importedCount} transaction${importedCount === 1 ? "" : "s"}.`);
}

document.getElementById("csvFile").addEventListener("change", (event) => {
  const file = event.target.files[0];
  if(!file) return;

  Papa.parse(file, {
    header: true,
    skipEmptyLines: true,
    complete: (result) => {
      const parserErrors = Array.isArray(result.errors) ? result.errors : [];
      const parserErrorIndexes = new Set(
        parserErrors
          .map((error) => Number(error.row))
          .filter((row) => Number.isInteger(row) && row >= 0)
      );
      const hasGlobalParserError = parserErrors.some((error) =>
        !Number.isInteger(Number(error.row)) || Number(error.row) < 0
      );
      const mapped = (result.data || []).map(mapCsvImportRow);
      const validRows = mapped.filter((entry) =>
        entry.transaction
        && !hasGlobalParserError
        && !parserErrorIndexes.has(entry.rowNumber - 2)
      );
      const rejectedRows = mapped.filter((entry) =>
        !entry.transaction
        || hasGlobalParserError
        || parserErrorIndexes.has(entry.rowNumber - 2)
      );
      pendingCsvImportRows = validRows.map((entry) => entry.transaction);

      const panel = document.getElementById("mappingPanel");
      if(!panel) return;
      const errorMessages = [
        ...rejectedRows
          .filter((entry) => entry.errors?.length)
          .map((entry) => `Row ${entry.rowNumber}: ${entry.errors.join(", ")}`),
        ...parserErrors.map((error) => `CSV row ${Number(error.row || 0) + 2}: ${error.message || "parse error"}`),
      ];
      panel.style.display = "block";
      panel.innerHTML = `
        <div class="csvImportSummary" role="status">
          <strong>${validRows.length} valid row${validRows.length === 1 ? "" : "s"} ready</strong>
          <span>${rejectedRows.length} row${rejectedRows.length === 1 ? "" : "s"} will be skipped.</span>
        </div>
        ${errorMessages.length ? `
          <details class="csvImportErrors">
            <summary>Review skipped rows</summary>
            <ul>${errorMessages.slice(0, 20).map((message) => `<li>${escapeHtml(message)}</li>`).join("")}</ul>
            ${errorMessages.length > 20 ? `<p class="small">${errorMessages.length - 20} more skipped row(s).</p>` : ""}
          </details>
        ` : ""}
        <div class="csvImportActions">
          <button id="commitCsvImportBtn" type="button" class="sourceActionBtn bankConnectBtn" onclick="commitCsvImport()" ${validRows.length ? "" : "disabled"}>Import valid rows</button>
          <button type="button" class="sourceActionBtn aiMutedBtn" onclick="clearCsvImportPreview()">Cancel</button>
        </div>
      `;
    },
    error: (error) => {
      pendingCsvImportRows = [];
      const panel = document.getElementById("mappingPanel");
      if(panel){
        panel.style.display = "block";
        panel.innerHTML = `<div class="preflightWarning">Unable to read this CSV: ${escapeHtml(error?.message || "unknown parsing error")}</div>`;
      }
    }
  });
});

/* Receipt */

function inferReceiptFileKind(pathOrName = "", mimeType = ""){
  const normalizedPath = String(pathOrName || "").toLowerCase().split("?")[0].split("#")[0];
  const normalizedMime = String(mimeType || "").toLowerCase();
  const ext = (normalizedPath.split(".").pop() || "").trim();

  if(ext === "pdf" || normalizedMime === "application/pdf") return "pdf";
  if(["jpg", "jpeg", "png", "gif", "webp", "bmp", "heic", "heif"].includes(ext)) return "image";
  if(normalizedMime.startsWith("image/")) return "image";
  return "unknown";
}

function triggerReceiptFileInput(inputId){
  document.getElementById(String(inputId || ""))?.click?.();
}

function sanitizeReceiptFileExt(file){
  const mimeExt = receiptFileExtForMimeType(file?.type);
  if(mimeExt) return mimeExt;

  const inferredExt = String(file?.name || "").split(".").pop()?.toLowerCase()?.replace(/[^a-z0-9]/g, "");
  if(inferredExt) return inferredExt;
  if(file?.type === "application/pdf") return "pdf";
  if(String(file?.type || "").startsWith("image/")) return "jpg";
  return "bin";
}

function normalizeReceiptMimeType(value = ""){
  return String(value || "").split(";")[0].trim().toLowerCase();
}

function receiptFileExtForMimeType(mimeType = ""){
  switch(normalizeReceiptMimeType(mimeType)){
    case "application/pdf":
      return "pdf";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/png":
      return "png";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    default:
      return "";
  }
}

function isSupportedReceiptImageMimeType(mimeType = ""){
  return ["image/jpeg", "image/jpg", "image/png", "image/gif", "image/webp"].includes(normalizeReceiptMimeType(mimeType));
}

function isBrowserConvertibleReceiptMimeType(mimeType = ""){
  const normalized = normalizeReceiptMimeType(mimeType);
  return normalized.startsWith("image/") && !isSupportedReceiptImageMimeType(normalized);
}

function receiptAsciiFromBytes(bytes){
  return Array.from(bytes || []).map((byte) => String.fromCharCode(byte)).join("");
}

function receiptBytesStartWith(bytes, text){
  if(!bytes || bytes.length < text.length) return false;
  for(let i = 0; i < text.length; i += 1){
    if(bytes[i] !== text.charCodeAt(i)) return false;
  }
  return true;
}

function sniffReceiptFileMimeType(bytes){
  if(!bytes || !bytes.length) return "";

  if(bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if(bytes.length >= 8
    && bytes[0] === 0x89
    && bytes[1] === 0x50
    && bytes[2] === 0x4e
    && bytes[3] === 0x47
    && bytes[4] === 0x0d
    && bytes[5] === 0x0a
    && bytes[6] === 0x1a
    && bytes[7] === 0x0a) return "image/png";
  if(receiptBytesStartWith(bytes, "GIF87a") || receiptBytesStartWith(bytes, "GIF89a")) return "image/gif";
  if(bytes.length >= 12 && receiptBytesStartWith(bytes.slice(0, 4), "RIFF") && receiptBytesStartWith(bytes.slice(8, 12), "WEBP")) return "image/webp";
  if(receiptBytesStartWith(bytes, "%PDF-")) return "application/pdf";

  if(bytes.length >= 12 && receiptBytesStartWith(bytes.slice(4, 8), "ftyp")){
    const brandHeader = receiptAsciiFromBytes(bytes.slice(8, Math.min(bytes.length, 64))).toLowerCase();
    if(["heic", "heix", "hevc", "hevx", "heif", "heis", "mif1", "msf1"].some((brand) => brandHeader.includes(brand))){
      return "image/heic";
    }
  }

  return "";
}

async function readReceiptFileHeader(file){
  const header = await file.slice(0, 64).arrayBuffer();
  return new Uint8Array(header);
}

async function prepareReceiptUploadFile(file){
  if(Number(file?.size || 0) > MAX_RECEIPT_UPLOAD_BYTES){
    throw new Error("Receipt files are limited to 8 MB. Resize the image or upload only the pages needed for this purchase.");
  }
  const headerMimeType = sniffReceiptFileMimeType(await readReceiptFileHeader(file));
  const declaredMimeType = normalizeReceiptMimeType(file.type);
  const fileKind = inferReceiptFileKind(file.name, file.type);

  if(headerMimeType === "application/pdf" || declaredMimeType === "application/pdf"){
    return {
      file,
      contentType: "application/pdf",
      safeExt: "pdf",
      wasConverted: false
    };
  }

  if(isSupportedReceiptImageMimeType(headerMimeType)){
    const contentType = headerMimeType === "image/jpg" ? "image/jpeg" : headerMimeType;
    return {
      file,
      contentType,
      safeExt: receiptFileExtForMimeType(contentType),
      wasConverted: false
    };
  }

  if(headerMimeType === "image/heic" || headerMimeType === "image/heif" || isBrowserConvertibleReceiptMimeType(declaredMimeType)){
    return convertReceiptImageToJpeg(file);
  }

  if(fileKind === "image" && !headerMimeType){
    return convertReceiptImageToJpeg(file);
  }

  if(isSupportedReceiptImageMimeType(declaredMimeType)){
    return {
      file,
      contentType: declaredMimeType === "image/jpg" ? "image/jpeg" : declaredMimeType,
      safeExt: receiptFileExtForMimeType(declaredMimeType),
      wasConverted: false
    };
  }

  throw new Error("Unsupported receipt file. Upload a JPG, PNG, HEIC, or PDF receipt.");
}

async function convertReceiptImageToJpeg(file){
  const objectUrl = URL.createObjectURL(file);
  try{
    const image = new Image();
    image.decoding = "async";
    const loaded = new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = () => reject(new Error("This browser could not decode the receipt image."));
    });
    image.src = objectUrl;
    await loaded;

    if(!image.naturalWidth || !image.naturalHeight){
      throw new Error("The receipt image did not contain valid dimensions.");
    }

    const maxLongSide = 3200;
    const scale = Math.min(1, maxLongSide / Math.max(image.naturalWidth, image.naturalHeight));
    const width = Math.max(1, Math.round(image.naturalWidth * scale));
    const height = Math.max(1, Math.round(image.naturalHeight * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { alpha: false });
    if(!context) throw new Error("Unable to prepare the receipt image.");

    context.fillStyle = "#fff";
    context.fillRect(0, 0, width, height);
    context.drawImage(image, 0, 0, width, height);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
    if(!blob) throw new Error("Unable to convert the receipt image to JPEG.");
    if(blob.size > MAX_RECEIPT_UPLOAD_BYTES){
      throw new Error("The prepared receipt is larger than 8 MB. Resize the image before uploading.");
    }

    const baseName = String(file.name || "receipt").replace(/\.[^.]+$/, "").trim() || "receipt";
    return {
      file: new File([blob], `${baseName}.jpg`, { type: "image/jpeg" }),
      contentType: "image/jpeg",
      safeExt: "jpg",
      wasConverted: true
    };
  }finally{
    URL.revokeObjectURL(objectUrl);
  }
}

function receiptPathBaseName(path){
  return String(path || "receipt").split("/").pop()?.replace(/\.[^.]+$/, "").trim() || "receipt";
}

async function createReceiptSignedUrl(path, expiresIn = 60){
  const { data: signedData, error } = await supabaseClient
    .storage
    .from("receipts")
    .createSignedUrl(path, expiresIn);

  if(error || !signedData?.signedUrl){
    throw new Error("Unable to load attached receipt.");
  }

  return signedData.signedUrl;
}

async function fetchAttachedReceiptBlob(path){
  const signedUrl = await createReceiptSignedUrl(path, 60);
  const response = await fetch(signedUrl);
  if(!response.ok){
    throw new Error("Unable to read attached receipt.");
  }
  return response.blob();
}

async function repairAttachedReceiptForAnalysis(item){
  if(!item?.id || !item?.receipt_url) return false;
  if(inferReceiptFileKind(item.receipt_url) === "pdf") return false;

  let blob;
  try{
    blob = await fetchAttachedReceiptBlob(item.receipt_url);
  }catch(error){
    console.warn("Unable to inspect attached receipt before analysis", error);
    return false;
  }

  const headerBytes = new Uint8Array(await blob.slice(0, 64).arrayBuffer());
  const headerMimeType = sniffReceiptFileMimeType(headerBytes);
  if(headerMimeType === "application/pdf" || isSupportedReceiptImageMimeType(headerMimeType)){
    return false;
  }

  const shouldTryConversion = headerMimeType === "image/heic"
    || headerMimeType === "image/heif"
    || isBrowserConvertibleReceiptMimeType(blob.type)
    || inferReceiptFileKind(item.receipt_url, blob.type) === "image";
  if(!shouldTryConversion) return false;

  const previousReceiptUrl = item.receipt_url;
  const sourceFile = new File(
    [blob],
    `${receiptPathBaseName(previousReceiptUrl)}.${receiptFileExtForMimeType(blob.type) || "heic"}`,
    { type: blob.type || headerMimeType || "image/heic" }
  );

  let preparedReceipt;
  try{
    preparedReceipt = await convertReceiptImageToJpeg(sourceFile);
  }catch(error){
    console.error("Attached receipt conversion failed", error);
    throw new Error("The attached receipt is HEIC/HEIF even though its name may end in .jpeg. Export it from Preview as JPEG or PNG, then attach that exported file.");
  }

  const filePath = `receipts/${item.id}-${createClientId()}.jpg`;
  const { error: uploadError } = await supabaseClient
    .storage
    .from("receipts")
    .upload(filePath, preparedReceipt.file, {
      upsert: false,
      contentType: "image/jpeg"
    });

  if(uploadError){
    console.error("Receipt repair upload failed", uploadError);
    throw new Error("Unable to replace the attached HEIC receipt with a JPEG copy.");
  }

  const { data: receiptChange, error: updateError } = await Api.repairTransactionReceipt(
    item.id,
    filePath
  );

  if(updateError){
    console.error("Receipt repair DB update failed", updateError);
    await supabaseClient.storage.from("receipts").remove([filePath]);
    throw new Error("Unable to update the transaction to use the converted JPEG receipt.");
  }

  await removeReceiptStoragePath(
    receiptChange.storage_cleanup_path,
    "Repaired receipt"
  );
  item.receipt_url = receiptChange.receipt_url || filePath;
  item.receipt_verified = false;
  item.receipt_verified_at = "";
  item.receipt_verified_by = "";
  item.ReceiptVerified = false;
  clearReceiptAnalysisCacheForTransaction(item.id);

  return true;
}

async function attachReceipt(e){

const file = e.target.files[0];
if(!file) return;

const fileKind = inferReceiptFileKind(file.name, file.type);
if(fileKind === "unknown"){
  console.error("Unsupported receipt file selected", { fileName: file.name, fileType: file.type });
  alert("Unsupported file type. Please upload JPG, PNG, HEIC, or PDF receipts.");
  e.target.value = "";
  return;
}

const item = data[currentIndex];
if(!item.id){
  alert("Transaction must be saved before attaching receipt.");
  e.target.value = "";
  return;
}

const receiptMutationId = beginReceiptMutation(item);
if(!receiptMutationId){
  e.target.value = "";
  return;
}

try{
let preparedReceipt;
try{
  preparedReceipt = await prepareReceiptUploadFile(file);
}catch(error){
  console.error("Receipt preparation failed", error);
  alert(error?.message || "Unsupported receipt image. Please upload a JPG, PNG, HEIC, or PDF receipt.");
  e.target.value = "";
  return;
}

const safeExt = preparedReceipt.safeExt || sanitizeReceiptFileExt(preparedReceipt.file);
const filePath = `receipts/${item.id}-${createClientId()}.${safeExt}`;

const { error: uploadError } = await supabaseClient
  .storage
  .from("receipts")
  .upload(filePath, preparedReceipt.file, {
    upsert: false,
    contentType: preparedReceipt.contentType || preparedReceipt.file.type || undefined
  });

if(uploadError){
  console.error("Upload error:", uploadError);
  alert("Error uploading receipt.");
  e.target.value = "";
  return;
}

const { data: receiptChange, error: updateError } = await Api.setTransactionReceipt(
  item.id,
  filePath
);

if(updateError){
  console.error("DB update error:", updateError);
  await supabaseClient.storage.from("receipts").remove([filePath]);
  alert("Error saving receipt reference.");
  e.target.value = "";
  return;
}

item.receipt_url = receiptChange.receipt_url || filePath;
item.receipt_verified = false;
item.receipt_verified_at = "";
item.receipt_verified_by = "";
item.ReceiptVerified = false;
const cleanupError = await removeReceiptStoragePath(
  receiptChange.storage_cleanup_path,
  "Replaced receipt"
);
clearReceiptAnalysisCacheForTransaction(item.id);

showCard();
updateProgress();
showToast(
  receiptChange.receipt_restored_to_inbox
    ? "New receipt attached. The previous inbox receipt was safely returned to Pending."
    : cleanupError
      ? "Receipt attached, but previous-file cleanup needs attention."
      : "Receipt attached. Review it, then mark it verified."
);
announceStatus("Receipt attached; verification pending.");
e.target.value = "";
} finally {
  finishReceiptMutation(item, receiptMutationId);
  e.target.value = "";
}
}

async function setReceiptVerification(
  isVerified,
  transactionId = "",
  expectedReceiptPath = "",
){
  const requestedTransactionId = String(transactionId || "").trim();
  const item = requestedTransactionId
    ? data.find((row) => String(row?.id || "") === requestedTransactionId)
    : data[currentIndex];
  if(!item?.id || !item.receipt_url){
    showToast("That receipt is no longer available. Reload and review it again.");
    return;
  }
  if(
    expectedReceiptPath
    && String(item.receipt_url) !== String(expectedReceiptPath)
  ){
    showToast("The receipt changed while the preview was open. Review the current receipt before verifying it.");
    return;
  }

  const expectedReceiptUrl = String(item.receipt_url);
  const receiptMutationId = beginReceiptMutation(
    item,
    "Wait for the current receipt change to finish before changing verification."
  );
  if(!receiptMutationId) return;

  item.ReceiptVerificationPending = true;
  showCard();
  updateProgress();

  try {
    const { data: savedVerification, error } = await Api.setReceiptVerification(
      item.id,
      expectedReceiptUrl,
      isVerified
    );

    if(error){
      console.error("Receipt verification save failed:", error);
      showToast("Receipt verification was not saved.");
      return;
    }

    applyAuthoritativeReceiptState(item, savedVerification);
    if(savedVerification.matched_expected_receipt !== true){
      clearReceiptAnalysisCacheForTransaction(item.id);
      showToast("The attached receipt changed before verification finished. Review the current receipt and try again.");
      announceStatus("Receipt changed; verification was not applied.");
      return;
    }

    const isNowVerified = savedVerification.receipt_verified === true;
    showToast(isNowVerified ? "Receipt marked verified." : "Receipt verification removed.");
    announceStatus(isNowVerified ? "Receipt verified." : "Receipt verification removed.");
  } catch (error) {
    console.error("Receipt verification request failed:", error);
    showToast("Receipt verification was not saved.");
  } finally {
    item.ReceiptVerificationPending = false;
    finishReceiptMutation(item, receiptMutationId);
  }
}

function buildReceiptFallbackMarkup(message, url = ""){
  const safeMessage = escapeHtml(message || "Receipt preview is unavailable.");
  const openLink = url
    ? `<div style="margin-top:10px;"><a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">Open receipt in a new tab</a></div>`
    : "";
  return `<div class="receiptFallback">${safeMessage}${openLink}</div>`;
}

function attachReceiptPreviewHandlers(container, { url, fileKind }){
  if(!container) return;

  const showFallback = (message) => {
    console.error("Receipt preview rendering failed", { url, fileKind, message });
    container.innerHTML = buildReceiptFallbackMarkup(message, url);
  };

  if(fileKind === "pdf"){
    const frame = container.querySelector("iframe");
    if(!frame){
      showFallback("Unable to render PDF preview.");
      return;
    }

    let loaded = false;
    const timeoutId = setTimeout(() => {
      if(!loaded) showFallback("PDF preview timed out. Your browser may not support inline PDF for this file.");
    }, 5000);

    frame.addEventListener("load", () => {
      loaded = true;
      clearTimeout(timeoutId);
    }, { once: true });

    frame.addEventListener("error", () => {
      clearTimeout(timeoutId);
      showFallback("Failed to load PDF preview.");
    }, { once: true });

    return;
  }

  const img = container.querySelector("img");
  if(!img){
    showFallback("Unable to render image preview.");
    return;
  }

  img.addEventListener("load", () => {
    if(!img.naturalWidth || !img.naturalHeight){
      showFallback("Image loaded but dimensions are invalid.");
      return;
    }

    const viewportWidth = container.clientWidth;
    const renderedWidth = img.clientWidth;
    if(viewportWidth > 0 && renderedWidth === 0){
      showFallback("Image loaded but did not render. Try opening the receipt in a new tab.");
    }
  }, { once: true });

  img.addEventListener("error", () => {
    showFallback("Failed to load image preview. The file may be unsupported by this browser (HEIC on some devices).");
  }, { once: true });
}

async function openReceiptViewerModal(item, backAction = "", title = "Receipt Preview", allowVerification = false){

const backRoute = typeof backAction === "string" ? backAction : "";
setModalBackAction(backRoute ? ModalRoutes[backRoute] : (typeof backAction === "function" ? backAction : null));

	if(!item) return;

if(!item.receipt_url){
  alert("No receipt attached.");
  return;
}

const receiptPath = item.receipt_url;
modalTitle.innerText = title;
modalContent.innerHTML = `<div class="small" style="padding:14px;">Loading receipt preview…</div>`;
openModal();
const modalTaskId = beginModalAsyncTask();

let url;
try{
  url = await createReceiptSignedUrl(receiptPath, 60);
}catch(error){
  if(!isCurrentModalAsyncTask(modalTaskId)) return;
  console.error(error);
  modalContent.innerHTML = `<div class="receiptFallback">Unable to load this receipt. Close the preview and try again.</div>`;
  return;
}

if(!isCurrentModalAsyncTask(modalTaskId)) return;
const { data: { session } } = await supabaseClient.auth.getSession();
if(!isCurrentModalAsyncTask(modalTaskId) || !session) return;

const fileKind = inferReceiptFileKind(receiptPath);
const renderAsPdf = fileKind === "pdf";
const verificationContext = allowVerification
  ? `
    <div class="receiptVerificationContext">
      <strong>${escapeHtml(item.Title || item.Vendor || "Purchase receipt")}</strong>
      <span>${item.Date ? `${escapeHtml(String(item.Date).slice(0, 10))} • ` : ""}${Utils.money(item.Amount)}</span>
    </div>
  `
  : "";
const footerButtons = [
  `<button class="touchButton" style="background:#111827;color:white;" onclick="openReceiptFullscreen(${htmlJsString(url)}, ${htmlJsString(fileKind)})">Expand Fullscreen</button>`
];

if(allowVerification && !item.receipt_verified){
  footerButtons.push(
    `<button class="touchButton" style="background:#0f766e;color:#fff;" onclick="closeModal();setReceiptVerification(true, ${htmlJsString(item.id)}, ${htmlJsString(receiptPath)})">Mark verified</button>`
  );
}

if(backAction){
  if(backRoute){
    footerButtons.unshift(`<button class="touchButton" style="background:#1565c0;color:#fff;" onclick="runModalRoute(${htmlJsString(backRoute)})">Back</button>`);
  }else{
    footerButtons.unshift(`<button class="touchButton" style="background:#1565c0;color:#fff;" onclick="dismissModalToContext()">Back</button>`);
  }
}

modalContent.innerHTML = `
  <div style="height:100%;display:grid;grid-template-rows:${allowVerification ? "auto minmax(0,1fr) auto" : "minmax(0,1fr) auto"};gap:10px;">
    ${verificationContext}
    <div class="receiptViewport" id="receiptPreviewViewport" style="max-height:100%;">
      ${renderAsPdf ? `<iframe src="${escapeHtml(url)}" title="Receipt PDF" loading="lazy"></iframe>` : `<img src="${escapeHtml(url)}" alt="Receipt image" loading="lazy" decoding="async">`}
    </div>
    <div style="display:grid;grid-template-columns:repeat(${footerButtons.length},minmax(0,1fr));gap:8px;">
      ${footerButtons.join("")}
    </div>
  </div>
`;

const previewViewport = document.getElementById("receiptPreviewViewport");
attachReceiptPreviewHandlers(previewViewport, { url, fileKind: renderAsPdf ? "pdf" : "image" });
}

async function viewReceipt(){
  const item = data[currentIndex];
  await openReceiptViewerModal(item);
}

async function reviewReceiptForVerification(){
  const item = data[currentIndex];
  await openReceiptViewerModal(item, "", "Review Receipt", true);
}

async function removeReceipt(){

const item = data[currentIndex];
if(!item.id || !item.receipt_url) return;
const receiptMutationId = beginReceiptMutation(item);
if(!receiptMutationId) return;

try{
const { data: receiptChange, error: dbError } = await Api.setTransactionReceipt(item.id, null);

if(dbError){
  console.error("DB update error:", dbError);
  alert("Error clearing receipt reference.");
  return;
}

item.receipt_url = null;
item.receipt_verified = false;
item.receipt_verified_at = "";
item.receipt_verified_by = "";
item.ReceiptVerified = false;
clearReceiptAnalysisCacheForTransaction(item.id);

const storageError = await removeReceiptStoragePath(
  receiptChange.storage_cleanup_path,
  "Detached receipt"
);

if(storageError){
  showCard();
  updateProgress();
  showToast("Receipt detached, but stored-file cleanup failed.");
  return;
}

showCard();
updateProgress();
showToast(
  receiptChange.receipt_restored_to_inbox
    ? "Receipt returned to the Pending inbox."
    : "Receipt removed."
);
} finally {
  finishReceiptMutation(item, receiptMutationId);
}
}

/* Filter */

function toggleFilter(){
  showOnlyUncategorized = !showOnlyUncategorized;

  const btn = document.getElementById("filterToggle");
  if(btn){
    btn.innerText = showOnlyUncategorized
      ? "Show All Transactions"
      : "Show Only Uncategorized";
  }

  updateProgress();
  showCard();
}

function isTransactionInActivePeriod(item){
  if(!item) return false;
  const sourceDate = item.Date ?? item.date;
  const normalizedDate = sourceDate ? String(sourceDate).slice(0, 10) : "";

  if(activeYearFilter){
    if(!normalizedDate || normalizedDate.slice(0, 4) !== activeYearFilter) return false;
  }
  if(activeStartDateFilter && (!normalizedDate || normalizedDate < activeStartDateFilter)) return false;
  if(activeEndDateFilter && (!normalizedDate || normalizedDate > activeEndDateFilter)) return false;
  return true;
}

function getReportIndexes(){
  return data
    .map((_, index) => index)
    .filter((index) => isTransactionInActivePeriod(data[index]));
}

function getVisibleIndexes(options = {}){
  let filtered = getReportIndexes();

  if(showOnlyUncategorized){
    filtered = filtered.filter((index) => !data[index]?.Category);
  }

  if(!options.ignoreTransactionType && activeTransactionTypeFilter && activeTransactionTypeFilter !== "all"){
    filtered = filtered.filter(i=>{
      const d = data[i];
      const hasCategory = !!(d.Category && String(d.Category).trim());
      const hasReceipt = !!d.receipt_url;
      const readiness = getReadinessAssessment(d).state;

      if(activeTransactionTypeFilter === "uncategorized") return !hasCategory;
      if(activeTransactionTypeFilter === "categorized") return hasCategory;
      if(activeTransactionTypeFilter === "with_receipt") return !d.AccountingExcluded && hasReceipt;
      if(activeTransactionTypeFilter === "without_receipt") return !d.AccountingExcluded && !hasReceipt;
      if(activeTransactionTypeFilter === "receipt_unverified") return !d.AccountingExcluded && hasReceipt && !d.receipt_verified;
      if(activeTransactionTypeFilter === "unreconciled_source") return d.AccountingExcluded === true;
      if(["unprocessed", "draft_split", "needs_review", "export_ready"].includes(activeTransactionTypeFilter)){
        return readiness === activeTransactionTypeFilter;
      }
      return true;
    });
  }

  return filtered;
}

/* Navigation */

function goNext(){
  const visible = getVisibleIndexes();

  let pos = visible.indexOf(currentIndex);

  // 🔥 FIX: if index not found, don't reset to 0
  if(pos === -1){
    // try to move forward based on raw index instead
    const next = visible.find(i => i > currentIndex);

    if(next !== undefined){
      currentIndex = next;
    }
    showCard();
    return;
  }

  if(pos < visible.length - 1){
    currentIndex = visible[pos + 1];
  }
  showCard();
}

function goBack(){
  const visible = getVisibleIndexes();

  let pos = visible.indexOf(currentIndex);

  if(pos === -1){
    const prev = [...visible].reverse().find(i => i < currentIndex);

    if(prev !== undefined){
      currentIndex = prev;
    }
    showCard();
    return;
  }

  if(pos > 0){
    currentIndex = visible[pos - 1];
  }
  showCard();
}

/* Category Buttons */

function getPrimaryReviewTask(item, readiness, receiptBusy){
  const visibleIndexes = getVisibleIndexes();
  const visiblePosition = visibleIndexes.indexOf(currentIndex);
  const hasNext = visiblePosition >= 0 && visiblePosition < visibleIndexes.length - 1;
  const nextButton = (label = "Next purchase") => `
    <button type="button" class="category-btn primaryTaskButton" onclick="goNext()" ${hasNext ? "" : "disabled"}>
      ${hasNext ? escapeHtml(label) : "Queue item complete"}
    </button>
  `;

  if(readiness.state === "draft_split"){
    return {
      title: "Finish the split",
      detail: "Balance every line and give each line its final category.",
      action: `<button type="button" class="category-btn primaryTaskButton" onclick="openSplitModal()">Finish split</button>`,
    };
  }

  if(!isTransactionFullyCategorized(item)){
    return {
      title: "Choose what this purchase is",
      detail: "Select the category that matches the item, not the purchase date.",
      action: `<button type="button" class="category-btn primaryTaskButton" onclick="openCategoryModal()">Choose category</button>`,
    };
  }

  if(item.CategorySavePending === true || String(item.id || "") === categorySaveTransactionId){
    return {
      title: "Saving category…",
      detail: "The next task will appear when this change finishes.",
      action: `<button type="button" class="category-btn primaryTaskButton" disabled aria-busy="true">Saving…</button>`,
    };
  }

  if(item.AccountingExcluded !== true && receiptBusy){
    return {
      title: "Receipt update in progress…",
      detail: "The next receipt task will appear when this change finishes.",
      action: `<button type="button" class="category-btn primaryTaskButton" disabled aria-busy="true">Updating receipt…</button>`,
    };
  }

  if(item.AccountingExcluded !== true && !item.receipt_url){
    return {
      title: "Add the receipt",
      detail: "Attach the purchase evidence before this item can be export ready.",
      action: `<button type="button" class="category-btn primaryTaskButton" onclick="triggerReceiptFileInput('receiptUploadInput')">Add receipt</button>`,
    };
  }

  if(item.AccountingExcluded !== true && !item.receipt_verified){
    return {
      title: "Review and verify the receipt",
      detail: "Confirm the receipt belongs to this purchase, then mark it verified.",
      action: `<button type="button" class="category-btn primaryTaskButton" onclick="reviewReceiptForVerification()">Review receipt</button>`,
    };
  }

  if(readiness.state === "export_ready"){
    return {
      title: "Ready to export",
      detail: "Category and verified receipt checks are complete.",
      action: nextButton(),
    };
  }

  if(item.AccountingExcluded === true){
    return {
      title: "Categorized — waiting for bank match",
      detail: "This Amazon item stays itemized and will enter totals once its matching bank payment is confirmed.",
      action: nextButton(),
    };
  }

  return {
    title: "Resolve the remaining review item",
    detail: "Open the explanation and supporting actions for this purchase.",
    action: `<button type="button" class="category-btn primaryTaskButton" onclick="openCurrentReviewDetails()">Review issue</button>`,
  };
}

function openCurrentReviewDetails(){
  const readinessDetails = document.getElementById("currentReadinessDetails");
  const actionDetails = document.getElementById("transactionActionDetails");
  if(readinessDetails) readinessDetails.open = true;
  if(actionDetails) actionDetails.open = true;
  readinessDetails?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
}

function renderCategories(item = data[currentIndex] || {}, readiness = getReadinessAssessment(item)){
  const div = document.getElementById("categoryButtons");
  if(!div) return;

  const receiptVerificationPending = item.ReceiptVerificationPending === true;
  const receiptMutationPending = item.ReceiptMutationPending === true
    || isReceiptMutationInFlight(item);
  const receiptBusy = receiptVerificationPending || receiptMutationPending;
  const categorySavePending = item.CategorySavePending === true
    || String(item.id || "") === categorySaveTransactionId;
  const manuallyDeletable = isManuallyDeletableTransaction(item);
  const primaryTask = getPrimaryReviewTask(item, readiness, receiptBusy);
  const visibleIndexes = getVisibleIndexes();
  const visiblePosition = visibleIndexes.indexOf(currentIndex);
  const itemKey = String(item.id || currentIndex);
  const receiptUploadInput = item.AccountingExcluded === true ? "" : `
    <input id="receiptUploadInput" class="receiptUploadInput" type="file" accept="image/*,.pdf,.heic,.heif,image/heic,image/heif" onchange="attachReceipt(event)">
  `;

  const receiptActions = item.AccountingExcluded === true ? `
    <section class="uiSection compactActionSection">
      <div class="sectionLabel">Receipt Actions</div>
      <div class="receiptVerificationStatus pending">
        Receipt linking will open after this Amazon item matches its bank payment.
      </div>
      <div class="small">Categorize the individual item now. It is waiting, not deleted, and is not in totals yet.</div>
    </section>
  ` : `
    <section class="uiSection compactActionSection">
      <div class="sectionLabel">Receipt Actions</div>
      <div class="receiptVerificationStatus ${receiptBusy ? "pending" : item.receipt_verified ? "verified" : item.receipt_url ? "pending" : "missing"}">
        ${receiptVerificationPending ? "Saving receipt verification…" : receiptMutationPending ? "Updating receipt…" : item.receipt_verified ? "✓ Receipt verified" : item.receipt_url ? "Receipt attached — verification pending" : "Receipt missing"}
      </div>
      <div class="pillRow">
        ${item.receipt_url ? `<button type="button" class="compactActionBtn primary touchButton" onclick="viewReceipt()">View receipt</button>` : ""}
        ${item.receipt_url ? `<button type="button" class="compactActionBtn analyze touchButton" onclick="analyzeSplitReceipt()" ${receiptBusy ? "disabled" : ""}>Analyze &amp; split</button>` : ""}
        ${item.receipt_url ? `<button type="button" class="compactActionBtn ${item.receipt_verified ? "verified" : "verify"} touchButton" onclick="setReceiptVerification(${item.receipt_verified ? "false" : "true"})" ${receiptBusy ? "disabled aria-busy=\"true\"" : ""}>${receiptVerificationPending ? "Saving verification…" : receiptMutationPending ? "Receipt busy…" : item.receipt_verified ? "Undo verification" : "Mark verified"}</button>` : ""}
        <button type="button" class="compactActionBtn upload touchButton" onclick="triggerReceiptFileInput('receiptUploadInput')" ${receiptBusy ? "disabled" : ""}>Add or replace receipt</button>
        ${item.receipt_url ? `<button type="button" class="compactActionBtn danger touchButton" onclick="removeReceipt()" ${receiptBusy ? "disabled" : ""}>Remove receipt</button>` : ""}
      </div>
    </section>
  `;

  div.innerHTML = `
    <div class="workflowSection legacyReviewWorkflow">
      <section class="uiSection">
        <div class="sectionLabel">Navigation</div>
        <div class="navActionRow compactReviewNav" aria-label="Purchase navigation">
          <button type="button" class="navBtn" onclick="goBack()" ${visiblePosition > 0 ? "" : "disabled"}>⬅ Back</button>
          <button type="button" class="navBtn" onclick="goNext()" ${visiblePosition >= 0 && visiblePosition < visibleIndexes.length - 1 ? "" : "disabled"}>Next ➡</button>
        </div>
      </section>

      <section class="uiSection compactActionSection">
        <div class="sectionLabel">Categorization Actions</div>
        <div class="middleActions categoryPickerActions">
          <button type="button" class="category-btn legacyChooseCategoryButton" onclick="openCategoryModal()" ${categorySavePending ? "disabled aria-busy=\"true\"" : ""}>${categorySavePending ? "Saving Category…" : "Choose Category"}</button>
          <button type="button" class="category-btn legacySplitButton" onclick="openSplitModal()" ${categorySavePending ? "disabled" : ""}>Split Transaction</button>
        </div>
      </section>

      <section class="uiSection compactActionSection">
        <div class="sectionLabel">Tools</div>
        <button type="button" class="secondaryActionBtn toolsBtn touchButton" onclick="askAI()">Ask AI</button>
      </section>

      ${receiptActions}

      ${manuallyDeletable ? `
        <section class="uiSection dangerZone compactActionSection">
          <div class="sectionLabel">Danger Zone</div>
          <button id="deleteTransactionBtn" class="deletePillBtn touchButton" style="width:100%;" onclick="deleteTransaction()" ${transactionDeleteInFlight || receiptBusy ? "disabled aria-busy=\"true\"" : ""}>${transactionDeleteInFlight ? "Deleting Transaction…" : receiptMutationPending ? "Receipt Busy…" : "Delete Manual Transaction"}</button>
        </section>
      ` : `
        <section class="uiSection sourceManagedNotice compactActionSection" aria-label="Source-managed transaction">
          <div class="sectionLabel">Source Managed</div>
          <p>This purchase is maintained by ${escapeHtml(item.Source || "its connected source")}. Correct it at the source, then sync again.</p>
        </section>
      `}

      <div id="transactionActionDetails" class="visuallyHidden" data-transaction-id="${escapeHtml(itemKey)}" aria-hidden="true" inert>
        <strong>${escapeHtml(primaryTask.title)}</strong>
        <span>${escapeHtml(primaryTask.detail)}</span>
        ${primaryTask.action}
      </div>
      ${receiptUploadInput}
    </div>
  `;
}


function generateCategoryButtons(){
  return generateCategoryButtonsForAction("selectCategory");
}

function escapeForSingleQuote(value){
  return String(value || "").replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function getRecentCategories(){
  try {
    const parsed = JSON.parse(localStorage.getItem("bathhouse_recent_categories") || "[]");
    return Array.isArray(parsed) ? parsed.filter((name) => categories.some((category) => category.name === name)).slice(0, 5) : [];
  } catch(_error) {
    return [];
  }
}

function rememberRecentCategory(name){
  const categoryName = getAllowedCategoryName(name);
  const recent = [categoryName, ...getRecentCategories().filter((entry) => entry !== categoryName)].slice(0, 5);
  try {
    localStorage.setItem("bathhouse_recent_categories", JSON.stringify(recent));
  } catch(_error) {
    // Recent choices are a convenience; categorization still works without storage.
  }
}

function getCategoryPickerGroup(category){
  const taxMeta = getCategoryTaxMetadata(category.name);
  if(taxMeta.tax_treatment === "inventory") return "Inventory / COGS Inputs";
  if(taxMeta.tax_treatment === "review") return "Tax Review Required";
  return "Operating Expenses";
}

function filterCategoryPicker(value){
  const query = String(value || "").trim().toLowerCase();
  document.querySelectorAll("#categoryPickerList .categoryPickerRow").forEach((row) => {
    row.hidden = Boolean(query) && !String(row.dataset.category || "").includes(query);
  });
  document.querySelectorAll("#categoryPickerList .categoryPickerGroup").forEach((group) => {
    const hasVisibleRows = [...group.querySelectorAll(".categoryPickerRow")].some((row) => !row.hidden);
    group.hidden = !hasVisibleRows;
  });
  const empty = document.getElementById("categoryPickerEmpty");
  if(empty){
    empty.hidden = [...document.querySelectorAll("#categoryPickerList .categoryPickerRow")].some((row) => !row.hidden);
  }
}

function generateCategoryButtonsForAction(actionName, actionArgs = []){
  const serializedArgs = actionArgs.map((arg) => `'${escapeForSingleQuote(arg)}'`).join(", ");
  const recent = getRecentCategories();
  const orderedCategories = [...categories].sort((left, right) => {
    const leftRecent = recent.indexOf(left.name);
    const rightRecent = recent.indexOf(right.name);
    if(leftRecent >= 0 || rightRecent >= 0){
      if(leftRecent < 0) return 1;
      if(rightRecent < 0) return -1;
      return leftRecent - rightRecent;
    }
    return left.name.localeCompare(right.name);
  });
  const grouped = orderedCategories.reduce((groups, category) => {
    const group = getCategoryPickerGroup(category);
    if(!groups[group]) groups[group] = [];
    groups[group].push(category);
    return groups;
  }, {});

  const groupOrder = ["Inventory / COGS Inputs", "Operating Expenses", "Tax Review Required"];
  return `
    <div class="categoryPickerCompact" style="padding:10px;">
      <button class="touchButton" type="button" onclick="dismissModalToContext()" style="background:#6b7280;color:#fff;">← Back</button>
      <label class="categorySearchLabel">
        Search categories
        <input type="search" id="categorySearchInput" placeholder="Try raw materials, freight, software…" oninput="filterCategoryPicker(this.value)">
      </label>
      <div id="categoryPickerList">
        ${groupOrder.map((groupName) => `
          <section class="categoryPickerGroup">
            <h4>${escapeHtml(groupName)}</h4>
            ${(grouped[groupName] || []).map(c => `
              <div class="categoryPickerRow" data-category="${escapeHtml(`${c.name} ${stripHtml(c.description || "")}`.toLowerCase())}">
                <button class="category-btn ${c.class}"
                  style="width:100%; text-align:left; padding:12px; border-radius:12px;"
                  onclick="${actionName}(${serializedArgs}${serializedArgs ? ", " : ""}'${escapeForSingleQuote(c.name)}')">
                  ${escapeHtml(c.name)}
                  ${recent.includes(c.name) ? `<span class="recentCategoryLabel">Recent</span>` : ""}
                </button>
                <button type="button" class="touchButton categoryInfoInline" aria-label="About ${escapeHtml(c.name)}" onclick="showCategoryInfo('${escapeForSingleQuote(c.name)}')">i</button>
              </div>
            `).join("")}
          </section>
        `).join("")}
        <div id="categoryPickerEmpty" class="emptyState" hidden>No categories match that search.</div>
      </div>
    </div>
  `;
}

function openCategoryModal(){
  setModalBackAction(null);
  aiContext = null;
  modalTitle.innerText = "Choose Category";
  modalContent.innerHTML = generateCategoryButtonsForAction("selectCategory");
  openModal(100000);
  window.setTimeout(() => document.getElementById("categorySearchInput")?.focus(), 50);
}

function showCategoryInfo(name){

  const category = categories.find(c => c.name === name);
  if(!category) return;
  const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const taxMeta = getCategoryTaxMetadata(category.name);
  const taxStatus = getTaxCrosswalkStatus(category.name, taxMeta);
  const reviewReason = getTaxCrosswalkReviewReason(category.name, taxMeta, taxStatus);

  const modal = document.createElement("div");
  const obscuredDialog = obscureDialog(trigger?.closest?.("[role='dialog']"));
  modal.className = "categoryInfoOverlay";

  modal.style.position = "fixed";
  modal.style.top = "0";
  modal.style.left = "0";
  modal.style.width = "100%";
  modal.style.height = "100%";
  modal.style.background = "rgba(0,0,0,0.5)";
  modal.style.display = "flex";
  modal.style.alignItems = "center";
  modal.style.justifyContent = "center";
  modal.style.zIndex = "500000";

  modal.innerHTML = `
    <div role="dialog" aria-modal="true" aria-labelledby="categoryInfoTitle" tabindex="-1" style="
      background:white;
      width:90%;
      max-width:500px;
      max-height:80vh;
      border-radius:16px;
      padding:16px;
      overflow:auto;
      box-sizing:border-box;
    ">

      <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
        <h3 id="categoryInfoTitle" style="margin:0;">${escapeHtml(category.name)}</h3>
        <button aria-label="Close category information" onclick="closeCategoryInfo()" style="
          background:#c62828;
          color:white;
          border:none;
          padding:6px 10px;
          border-radius:8px;
        ">✕</button>
      </div>

      <div style="font-size:14px; line-height:1.5;">
        ${category.description || "No description available."}
      </div>

      <div class="categoryTaxInfo">
        <div><strong>Schedule C mapping:</strong> ${escapeHtml(taxMeta.schedule_c_reference)}</div>
        <div><strong>Treatment:</strong> ${escapeHtml(taxStatus.label)}</div>
        ${taxMeta.inventory_cost_bucket ? `<div><strong>Inventory cost bucket:</strong> ${escapeHtml(taxMeta.inventory_cost_bucket)}</div>` : ""}
        ${taxMeta.cogs_rollforward_line ? `<div><strong>COGS rollforward input:</strong> ${escapeHtml(taxMeta.cogs_rollforward_line)}</div>` : ""}
        <div><strong>Tax note:</strong> ${escapeHtml(taxMeta.tax_note)}</div>
        ${reviewReason ? `<div><strong>Review reason:</strong> ${escapeHtml(reviewReason)}</div>` : ""}
      </div>

    </div>
  `;

  document.body.appendChild(modal);

  window.closeCategoryInfo = () => {
    if(modal.isConnected) document.body.removeChild(modal);
    restoreObscuredDialog(obscuredDialog);
    trigger?.focus?.();
  };
  modal.addEventListener("click", (event) => {
    if(event.target === modal) window.closeCategoryInfo();
  });
  modal.addEventListener("keydown", (event) => {
    if(event.key === "Escape"){
      event.preventDefault();
      event.stopPropagation();
      window.closeCategoryInfo();
      return;
    }
    trapKeyboardFocus(event, modal);
  });
  modal.querySelector("button")?.focus();

}

async function categorize(name){

  const item = data[currentIndex];
  if(!item) return false;
  if(categorySaveInFlight){
    showToast("Wait for the current category change to finish saving.");
    return false;
  }
  const categoryName = getAllowedCategoryName(name);
  const previousCategory = item.Category;
  const previousSplits = Array.isArray(item.Splits) ? clonePlainValue(item.Splits) : [];
  const previousReviewStatus = item.ReviewStatus;
  const previousDeductionStatus = item.DeductionStatus;
  const previousReviewNote = item.ReviewNote;
  const savedIndex = currentIndex;

  item.Category = categoryName;
  item.Splits = [];
  item.ReviewStatus = "";
  item.DeductionStatus = "";
  item.ReviewNote = "";
  const categoryMutationId = String(item.id || "");
  categorySaveInFlight = true;
  categorySaveTransactionId = categoryMutationId;
  item.CategorySavePending = true;
  announceStatus(`Saving ${categoryName}…`);

  updateTotals();
  updateProgress();

  try {
    if(item.id){
      const { error } = await Api.updateTransaction(item.id, {
        category: categoryName,
        splits: [],
        review_status: "",
        deduction_status: "",
        review_note: "",
      });

      if(error){
        item.Category = previousCategory;
        item.Splits = previousSplits;
        item.ReviewStatus = previousReviewStatus;
        item.DeductionStatus = previousDeductionStatus;
        item.ReviewNote = previousReviewNote;
        updateTotals();
        updateProgress();
        console.error("Category save error:", error);
        showToast("Category was not saved. Please try again.");
        announceStatus("Category save failed.");
        return false;
      }
    }

    rememberRecentCategory(categoryName);
    goNext();
    showToast(`Saved ${categoryName}.`, {
      actionLabel: "Undo",
      onAction: async () => {
        const newCategory = item.Category;
        const newSplits = clonePlainValue(item.Splits || []);
        const newReviewStatus = item.ReviewStatus;
        const newDeductionStatus = item.DeductionStatus;
        const newReviewNote = item.ReviewNote;
        item.Category = previousCategory;
        item.Splits = clonePlainValue(previousSplits);
        item.ReviewStatus = previousReviewStatus;
        item.DeductionStatus = previousDeductionStatus;
        item.ReviewNote = previousReviewNote;
        updateTotals();
        updateProgress();

        if(item.id){
          const { error } = await Api.updateTransaction(item.id, {
            category: previousCategory || "",
            splits: previousSplits,
            review_status: previousReviewStatus || "",
            deduction_status: previousDeductionStatus || "",
            review_note: previousReviewNote || "",
          });
          if(error){
            item.Category = newCategory;
            item.Splits = newSplits;
            item.ReviewStatus = newReviewStatus;
            item.DeductionStatus = newDeductionStatus;
            item.ReviewNote = newReviewNote;
            updateTotals();
            updateProgress();
            showToast("Undo could not be saved.");
            return;
          }
        }

        currentIndex = savedIndex;
        showCard();
        showToast("Category change undone.");
        announceStatus("Category change undone.");
      },
    });
    announceStatus(`${categoryName} saved.`);
    return true;
  } finally {
    categorySaveInFlight = false;
    if(categorySaveTransactionId === categoryMutationId) categorySaveTransactionId = "";
    item.CategorySavePending = false;
    updateProgress();
    if(data[currentIndex] === item) showCard();
  }
}

const SplitState = {
  manualAmount: 0,
  manualCategory: null,
  highlightedIndex: null,
  receiptAnalysisCache: {},
  detectedMerchant: "misc",
  detectedItemNumbers: [],
  detectedParsedItems: [],
  detectedResolvedProducts: {},
  detectedLineItemPrices: {},
  detectedReceiptTax: null,
  detectedReceiptSubtotal: null,
  detectedReceiptTotal: null,
  detectedUnassignedDiscount: 0,
  detectedTransactionId: null,
  receiptMathValidation: null,
  receiptItemDrafts: {},
  receiptItemEditorOpen: {},
  receiptNameDrafts: {},
  selectedDetectedItem: null,
  receiptExpanded: false,
  splitSaveInFlight: false,
  keypad: {
    value: "",
    max: Infinity,
    onChange: null,
    onConfirm: null,
    onCancel: null,
    triggerElement: null,
    obscuredDialog: null
  }
};

function clonePlainValue(value){
  if(value == null) return value;
  try{
    return JSON.parse(JSON.stringify(value));
  }catch{
    return value;
  }
}

function getReceiptAnalysisCacheKey(item){
  if(!item?.id || !item?.receipt_url) return "";
  return `${String(item.id)}::${String(item.receipt_url)}`;
}

function buildReceiptAnalysisSnapshot(item){
  const key = getReceiptAnalysisCacheKey(item);
  if(!key) return null;

  return {
    key,
    transactionId: String(item.id),
    receiptUrl: String(item.receipt_url),
    detectedMerchant: SplitState.detectedMerchant || "misc",
    detectedItemNumbers: clonePlainValue(SplitState.detectedItemNumbers || []),
    detectedParsedItems: clonePlainValue(SplitState.detectedParsedItems || []),
    detectedResolvedProducts: clonePlainValue(SplitState.detectedResolvedProducts || {}),
    detectedLineItemPrices: clonePlainValue(SplitState.detectedLineItemPrices || {}),
    detectedReceiptTax: SplitState.detectedReceiptTax,
    detectedReceiptSubtotal: SplitState.detectedReceiptSubtotal,
    detectedReceiptTotal: SplitState.detectedReceiptTotal,
    detectedUnassignedDiscount: SplitState.detectedUnassignedDiscount || 0,
    receiptMathValidation: clonePlainValue(SplitState.receiptMathValidation || null),
    receiptNameDrafts: clonePlainValue(SplitState.receiptNameDrafts || {}),
    cachedAt: Date.now()
  };
}

function storeReceiptAnalysisCache(item = data[currentIndex]){
  const snapshot = buildReceiptAnalysisSnapshot(item);
  if(!snapshot) return;
  SplitState.receiptAnalysisCache[snapshot.key] = snapshot;
}

function getReceiptAnalysisCache(item){
  const key = getReceiptAnalysisCacheKey(item);
  if(!key) return null;

  const snapshot = SplitState.receiptAnalysisCache[key];
  if(!snapshot) return null;
  if(String(snapshot.transactionId || "") !== String(item.id || "")) return null;
  if(String(snapshot.receiptUrl || "") !== String(item.receipt_url || "")) return null;

  return snapshot;
}

function hasReceiptAnalysisCache(item){
  return Boolean(getReceiptAnalysisCache(item));
}

function clearReceiptAnalysisCacheForTransaction(transactionId){
  const prefix = `${String(transactionId || "")}::`;
  if(!prefix.trim()) return;

  Object.keys(SplitState.receiptAnalysisCache || {}).forEach((key) => {
    if(key.startsWith(prefix)){
      delete SplitState.receiptAnalysisCache[key];
    }
  });
}

function restoreReceiptAnalysisSnapshot(snapshot){
  if(!snapshot) return false;

  SplitState.detectedMerchant = snapshot.detectedMerchant || "misc";
  SplitState.detectedItemNumbers = clonePlainValue(snapshot.detectedItemNumbers || []);
  SplitState.detectedParsedItems = clonePlainValue(snapshot.detectedParsedItems || []);
  SplitState.detectedResolvedProducts = clonePlainValue(snapshot.detectedResolvedProducts || {});
  SplitState.detectedLineItemPrices = clonePlainValue(snapshot.detectedLineItemPrices || {});
  SplitState.detectedReceiptTax = normalizeNullableMoney(snapshot.detectedReceiptTax);
  SplitState.detectedReceiptSubtotal = normalizeNullableMoney(snapshot.detectedReceiptSubtotal);
  SplitState.detectedReceiptTotal = normalizeNullableMoney(snapshot.detectedReceiptTotal);
  SplitState.detectedUnassignedDiscount = Number.isFinite(Number(snapshot.detectedUnassignedDiscount))
    ? Number(snapshot.detectedUnassignedDiscount)
    : 0;
  SplitState.detectedTransactionId = snapshot.transactionId || null;
  SplitState.receiptMathValidation = clonePlainValue(snapshot.receiptMathValidation || null);
  SplitState.receiptNameDrafts = clonePlainValue(snapshot.receiptNameDrafts || {});
  const completedTotals = completeReceiptTotals({
    tax: SplitState.detectedReceiptTax,
    subtotal: SplitState.detectedReceiptSubtotal,
    receiptTotal: SplitState.detectedReceiptTotal
  }, SplitState.detectedParsedItems);
  SplitState.detectedReceiptTax = completedTotals.tax;
  SplitState.detectedReceiptSubtotal = completedTotals.subtotal;
  SplitState.detectedReceiptTotal = completedTotals.receiptTotal;

  return true;
}

function openCachedReceiptAnalysis(item){
  const snapshot = getReceiptAnalysisCache(item);
  if(!restoreReceiptAnalysisSnapshot(snapshot)) return false;

  openDetectedReceiptItemsModal();
  return true;
}

function parseLineItemPrice(line){
  const text = String(line || "").trim();
  if(!text) return null;

  const matches = text.match(/\d+\.\d{2}/g);
  if(!matches || !matches.length) return null;

  const parsed = Number(matches[matches.length - 1]);
  return Number.isFinite(parsed) ? parsed : null;
}

function toCents(value){
  const amount = Number(value);
  if(!Number.isFinite(amount)) return null;
  return Math.round(amount * 100);
}

function centsToAmount(cents){
  return Number.isFinite(cents) ? cents / 100 : null;
}

function parseTrailingCurrencyToCents(line){
  const amounts = parseCurrencyAmountsToCents(line);
  return amounts.length ? amounts[amounts.length - 1] : null;
}

function parseCurrencyAmountsToCents(line){
  return [...String(line || "").trim().matchAll(/(?:USD\s*)?\$\s*(\d[\d,]*(?:\.\d{1,2})?)(?:\s*USD)?|USD\s+(\d[\d,]*(?:\.\d{1,2})?)|(?:^|[^\w.])(\d[\d,]*\.\d{1,2})(?![\w.])/gi)]
    .map((match) => Number(String(match[1] || match[2] || match[3] || "").replace(/,/g, "")))
    .filter((amount) => Number.isFinite(amount))
    .map((amount) => Math.round(amount * 100));
}

function parseTotalsTableRow(line, nextLine){
  if(!/\bSUB\s*TOTAL\b/i.test(line) || !/\bTAX\b/i.test(line) || !/\bTOTAL\b/i.test(line)){
    return null;
  }

  const lineAmounts = parseCurrencyAmountsToCents(line);
  const amounts = lineAmounts.length >= 3 ? lineAmounts : parseCurrencyAmountsToCents(nextLine || "");
  if(amounts.length < 3) return null;

  return {
    subtotalCents: amounts[amounts.length - 3],
    taxCents: amounts[amounts.length - 2],
    totalCents: amounts[amounts.length - 1]
  };
}

function isSubtotalLine(line){
  return /^\s*sub\s*total\b/i.test(line);
}

function isTaxLine(line){
  return /^\s*(?:sales\s+tax|tax(?:\s+\d+)?|tax\s+total|total\s+tax)\b/i.test(line);
}

function isReceiptTotalLine(line){
  if(/^\s*(?:sub\s*total|tax\s+total|total\s+tax|sales\s+tax|tax(?:\s+\d+)?)\b/i.test(line)) return false;
  return /^\s*(?:grand\s+total|order\s+total|total)\b/i.test(line);
}

function parseReceiptTotals(rawReceiptText){
  const totals = { tax: null, subtotal: null, receiptTotal: null };
  const lines = String(rawReceiptText || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  let taxSumCents = 0;
  let foundTax = false;

  for(let index = 0; index < lines.length; index += 1){
    const line = lines[index];
    const trailingAmountCents = parseTrailingCurrencyToCents(line);
    const tableTotals = parseTotalsTableRow(line, lines[index + 1]);

    if(tableTotals){
      totals.subtotal = centsToAmount(tableTotals.subtotalCents);
      taxSumCents += tableTotals.taxCents;
      foundTax = true;
      totals.receiptTotal = centsToAmount(tableTotals.totalCents);
      if(!parseCurrencyAmountsToCents(line).length) index += 1;
      continue;
    }

    if(isSubtotalLine(line) && Number.isFinite(trailingAmountCents)){
      totals.subtotal = centsToAmount(trailingAmountCents);
      continue;
    }

    if(isTaxLine(line) && Number.isFinite(trailingAmountCents)){
      taxSumCents += trailingAmountCents;
      foundTax = true;
      continue;
    }

    if(isReceiptTotalLine(line) && Number.isFinite(trailingAmountCents)){
      totals.receiptTotal = centsToAmount(trailingAmountCents);
    }
  }

  totals.tax = foundTax ? centsToAmount(taxSumCents) : null;
  return totals;
}

function completeReceiptTotals(receiptTotals, parsedItems = []){
  const safeTotals = {
    tax: normalizeNullableMoney(receiptTotals?.tax),
    subtotal: normalizeNullableMoney(receiptTotals?.subtotal),
    receiptTotal: normalizeNullableMoney(receiptTotals?.receiptTotal)
  };
  const parsedSubtotal = sumParsedReceiptItems(parsedItems);
  const inferredTax = inferMissingReceiptTax(safeTotals);
  const tax = safeTotals.tax ?? inferredTax ?? 0;
  const subtotalFromTotal = Number.isFinite(safeTotals.receiptTotal)
    ? normalizeMoney(safeTotals.receiptTotal - tax)
    : null;
  const subtotalMissingOrClearlyWrong = safeTotals.subtotal === null
    || (safeTotals.subtotal === 0 && (
      (Number.isFinite(parsedSubtotal) && parsedSubtotal > 0)
      || (Number.isFinite(subtotalFromTotal) && subtotalFromTotal > 0)
    ));

  if(!subtotalMissingOrClearlyWrong) {
    return {
      ...safeTotals,
      tax: safeTotals.tax ?? inferredTax
    };
  }

  return {
    ...safeTotals,
    tax: safeTotals.tax ?? inferredTax,
    subtotal: Number.isFinite(parsedSubtotal)
      ? parsedSubtotal
      : (Number.isFinite(subtotalFromTotal) ? subtotalFromTotal : safeTotals.subtotal)
  };
}

function inferMissingReceiptTax(receiptTotals){
  if(Number.isFinite(receiptTotals?.tax)) return null;

  const receiptTotalCents = toCents(receiptTotals?.receiptTotal);
  if(!Number.isFinite(receiptTotalCents)) return null;

  const subtotalBasisCents = toCents(receiptTotals?.subtotal);
  if(!Number.isFinite(subtotalBasisCents) || subtotalBasisCents <= 0) return null;

  const inferredTaxCents = receiptTotalCents - subtotalBasisCents;
  if(inferredTaxCents <= 0) return null;
  if(inferredTaxCents > Math.round(subtotalBasisCents * MAX_INFERRED_RECEIPT_TAX_RATE)) return null;

  return centsToAmount(inferredTaxCents);
}

function sumParsedReceiptItems(parsedItems = []){
  let total = 0;
  let hasItem = false;

  (parsedItems || []).forEach((entry) => {
    const totalPrice = normalizeNullableMoney(entry?.total_price);
    if(!Number.isFinite(totalPrice)) return;

    const discount = normalizeNullableMoney(entry?.instant_savings_discount) || 0;
    total += totalPrice - discount;
    hasItem = true;
  });

  return hasItem ? normalizeMoney(total) : null;
}

function parseReceiptInstantSavingsTotal(rawReceiptText){
  const lines = String(rawReceiptText || "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  return lines.reduce((sum, line) => {
    if(!/^INST\s+SV\b/i.test(line)) return sum;
    const match = line.match(/(\d+\.\d{2})-\s*[A-Z.]*\s*$/i);
    if(!match) return sum;
    const amount = Number(match[1]);
    return Number.isFinite(amount) ? sum + amount : sum;
  }, 0);
}

function getAssignedReceiptDiscount(parsedItems = SplitState.detectedParsedItems){
  return (parsedItems || []).reduce((sum, parsed) => {
    const discount = Number(parsed?.instant_savings_discount);
    return Number.isFinite(discount) ? sum + discount : sum;
  }, 0);
}

function getEffectiveReceiptDiscount(item){
  const currentItem = data[currentIndex];
  if(!item || !currentItem || item !== currentItem) return 0;
  if(String(SplitState.detectedTransactionId || "") !== String(currentItem.id || "")) return 0;
  const discount = Number(SplitState.detectedUnassignedDiscount || 0);
  return Number.isFinite(discount) && discount > 0 ? parseFloat(discount.toFixed(2)) : 0;
}

function validateReceiptMath(parsedItems, receiptTotals, options = {}){
  const merchant = String(options.merchant || "misc");
  const itemNumbers = Array.isArray(options.itemNumbers) ? options.itemNumbers : [];
  const lineItemPrices = options.lineItemPrices && typeof options.lineItemPrices === "object"
    ? options.lineItemPrices
    : {};
  const parsedItemsByProduct = new Map(
    (parsedItems || []).map((entry) => [String(entry?.product_number || "").trim(), entry])
  );
  const effectiveParsedItems = [
    ...(parsedItems || []).filter((entry) => String(entry?.product_number || "").trim())
  ];

  if(merchant === "walmart"){
    effectiveParsedItems.forEach((entry) => {
      if(!Number(entry?.quantity)) entry.quantity = 1;
      if(!Number(entry?.unit_price) && Number(entry?.total_price)) entry.unit_price = Number(entry.total_price);
    });
  }

  itemNumbers.forEach((num) => {
    const normalized = String(num || "").trim();
    if(!normalized || parsedItemsByProduct.has(normalized)) return;

    const fallbackPrice = Number(lineItemPrices[normalized]);
    if(!Number.isFinite(fallbackPrice)) return;

    effectiveParsedItems.push({
      product_number: normalized,
      quantity: 1,
      unit_price: fallbackPrice,
      total_price: fallbackPrice,
      inferred_from_line_item_price: true
    });
  });

  const lineItemDiagnostics = [];
  let computedSubtotalCents = 0;

  effectiveParsedItems.forEach((entry, index) => {
    const quantity = Number(entry?.quantity || 0);
    const unitPriceCents = toCents(entry?.unit_price);
    const parsedLineTotalCents = toCents(entry?.total_price);

    if(!Number.isFinite(quantity) || !Number.isFinite(unitPriceCents) || !Number.isFinite(parsedLineTotalCents)){
      lineItemDiagnostics.push({
        index,
        product_number: entry?.product_number || "unknown",
        status: "invalid",
        reason: "non-finite value",
        quantity,
        unit_price: entry?.unit_price,
        line_total: entry?.total_price
      });
      return;
    }

    const expectedLineTotalCents = Math.round(quantity * unitPriceCents);
    const differenceCents = parsedLineTotalCents - expectedLineTotalCents;

    lineItemDiagnostics.push({
      index,
      product_number: entry?.product_number || "unknown",
      status: differenceCents === 0 ? "ok" : "mismatch",
      quantity,
      unit_price: centsToAmount(unitPriceCents),
      detected_line_total: centsToAmount(parsedLineTotalCents),
      expected_line_total: centsToAmount(expectedLineTotalCents),
      difference: centsToAmount(differenceCents),
      instant_savings_discount: Number.isFinite(Number(entry?.instant_savings_discount))
        ? Number(entry.instant_savings_discount)
        : 0,
      inferred_from_line_item_price: Boolean(entry?.inferred_from_line_item_price)
    });

    const discountCents = toCents(entry?.instant_savings_discount) || 0;
    computedSubtotalCents += parsedLineTotalCents - discountCents;
  });

  const parsedSubtotalCents = toCents(receiptTotals?.subtotal);
  const parsedTaxCents = toCents(receiptTotals?.tax);
  const parsedReceiptTotalCents = toCents(receiptTotals?.receiptTotal);
  const expectedTotalCents = Number.isFinite(parsedTaxCents)
    ? computedSubtotalCents + parsedTaxCents
    : null;

  const summary = {
    computedSubtotalCents,
    parsedSubtotalCents,
    parsedTaxCents,
    expectedTotalCents,
    parsedReceiptTotalCents,
    subtotalDifferenceCents: Number.isFinite(parsedSubtotalCents)
      ? computedSubtotalCents - parsedSubtotalCents
      : null,
    totalDifferenceCents: Number.isFinite(expectedTotalCents) && Number.isFinite(parsedReceiptTotalCents)
      ? parsedReceiptTotalCents - expectedTotalCents
      : null
  };

  return {
    effectiveParsedItems,
    lineItemDiagnostics,
    summary,
    hasDiscrepancy: lineItemDiagnostics.some((entry) => entry.status === "mismatch" || entry.status === "invalid")
      || (Number.isFinite(summary.subtotalDifferenceCents) && summary.subtotalDifferenceCents !== 0)
      || (Number.isFinite(summary.totalDifferenceCents) && summary.totalDifferenceCents !== 0)
  };
}

function calculateSplitStats(item){
  const totalAmount = normalizeMoney(item?.Amount);
  const allocated = (item.Splits || []).reduce((sum, s) => sum + Math.round(normalizeMoney(s.Amount) * 100), 0) / 100;
  const remaining = parseFloat((totalAmount - allocated).toFixed(2));
  return { allocated, remaining, totalAmount };
}

function findAutoTaxSplitIndex(item){
  if(!item?.Splits?.length) return -1;
  return item.Splits.findIndex((split) => split?.AutoDetectedTax === true);
}

function syncDetectedTaxSplit(item, taxAmount){
  if(!item) return false;
  if(!item.Splits) item.Splits = [];

  const taxCents = toCents(taxAmount);
  const index = findAutoTaxSplitIndex(item);

  if(!Number.isFinite(taxCents) || taxCents <= 0){
    if(index >= 0){
      item.Splits.splice(index, 1);
      if(!item.Splits.length) item.Category = "";
      return true;
    }
    return false;
  }

  const normalizedTaxAmount = centsToAmount(taxCents);

  if(index >= 0){
    const currentCents = Math.round(parseFloat(item.Splits[index].Amount || 0) * 100);
    if(currentCents === taxCents) return false;
    item.Splits[index].Amount = normalizedTaxAmount;
    return true;
  }

  item.Splits.push({
    Category: "Sales Tax Paid",
    Amount: normalizedTaxAmount,
    AutoDetectedTax: true
  });
  item.Category = "SPLIT";
  return true;
}

function renderSplitTotals(item){
  const { allocated, remaining, totalAmount } = calculateSplitStats(item);
  const receiptDiscount = getEffectiveReceiptDiscount(item);
  const remainingClass = Math.abs(remaining) < 0.01 ? "done zeroFlash" : remaining <= totalAmount * 0.2 ? "nearDone" : "";
  return `
    <div id="remainingBar" class="splitTotalsCard">
      <div class="splitMetric">Total<strong>$${totalAmount.toFixed(2)}</strong></div>
      ${receiptDiscount > 0 ? `<div class="splitMetric">Receipt discounts<strong>${Utils.money(receiptDiscount)} allocated in item costs</strong></div>` : ""}
      <div class="splitMetric">Allocated<strong>$${allocated.toFixed(2)}</strong></div>
      <div class="splitMetric remaining ${remainingClass}">Remaining<strong>$${remaining.toFixed(2)}</strong></div>
    </div>
  `;
}

function renderSplitItems(item){
  if(!(item.Splits || []).length){
    return `<div class="small">No line items assigned yet. Add your first split below.</div>`;
  }

  return item.Splits.map((s, i) => {
    const canEdit = !item.receipt_url;
    return `
      <div class="splitItemRow ${SplitState.highlightedIndex === i ? "justAdded" : ""}">
        <div class="splitItemMeta">
          <strong>${escapeHtml(s.Category || "Uncategorized")}</strong>
          <div class="small">$${parseFloat(s.Amount || 0).toFixed(2)}</div>
        </div>
        <div class="splitItemActions">
          ${canEdit ? `<button class="touchButton" style="background:#1e3a8a;color:#fff;" onclick="editSplitAmount(${i})">Edit Amount</button>` : ""}
          <button class="touchButton" style="background:#c62828;color:#fff;" onclick="removeSplitAtIndex(${i})">Remove</button>
        </div>
      </div>
    `;
  }).join("");
}

async function openSplitModal(){
  setModalBackAction(null);
  SplitState.receiptExpanded = false;
  const item = data[currentIndex];
  if(!item) return;
  const hasCachedAnalysis = hasReceiptAnalysisCache(item);

  modalTitle.innerText = "Split Transaction";

  modalContent.innerHTML = `
    <div id="splitModalSheet" class="splitModalLayout">
      <div class="splitHeaderRow">
        <h3 class="splitHeaderTitle">Split Transaction</h3>
        <button class="splitHeaderExit" onclick="closeModal()" aria-label="Close split transaction">✕</button>
      </div>
      <div class="splitBody">
        <div class="receiptCard">
          <div class="receiptControls">
            <button class="touchButton" onclick="openManualSplitModal()" style="background:#1e3a8a;color:#fff;flex:1;">Add Split</button>
            ${item.receipt_url ? `<button class="touchButton" onclick="analyzeSplitReceipt()" style="background:#6a1b9a;color:#fff;flex:1;">${hasCachedAnalysis ? "Review Detected Items" : "Analyze Receipt"}</button>` : ""}
            ${item.receipt_url ? `<button class="touchButton" onclick="openSplitReceiptViewer()" style="background:#1565c0;color:#fff;flex:1;">View Receipt</button>` : ""}
          </div>
          ${item.receipt_url ? `` : `<div class="small" style="margin-bottom:8px;">No receipt attached. Use keypad-first split entry for fast mobile input.</div>`}
          <div class="small" style="padding:12px;border:1px solid var(--border);border-radius:10px;background:var(--panel-alt);">Receipt hidden by default. Tap <strong>View Receipt</strong> to open it.</div>
        </div>
        <div id="splitItemsScroller" class="lineItemsScroller">${renderSplitItems(item)}</div>
      </div>
      <div id="splitFooterSticky" class="splitFooterSticky">
        <div id="splitCompletionText" class="small">Assign all line items to complete this transaction.</div>
        <button id="splitDoneBtn" class="touchButton" style="background:#2e7d32;color:#fff;" onclick="completeSplitWorkflow()">Done</button>
      </div>
      ${renderSplitTotals(item)}
    </div>
  `;

  updateSplitProgressState();
  openModal();
}

async function analyzeSplitReceipt(){
  const item = data[currentIndex];
  if(!item?.id || !item?.receipt_url){
    alert("No receipt attached.");
    return;
  }

  if(openCachedReceiptAnalysis(item)){
    return;
  }

  const receiptMutationId = beginReceiptMutation(
    item,
    "Wait for the current receipt change to finish before analyzing it."
  );
  if(!receiptMutationId) return;

  const analysisTransactionId = String(item.id);
  let modalTaskId = 0;
  const isCurrentAnalysis = () => (
    modalTaskId !== 0
    && isCurrentModalAsyncTask(modalTaskId)
    && data[currentIndex] === item
    && String(data[currentIndex]?.id || "") === analysisTransactionId
  );

  try {
    modalTitle.innerText = "Analyzing Receipt";
    modalContent.innerHTML = `<div class="small" style="padding:14px;">Preparing receipt image…</div>`;
    setModalBackAction(() => openSplitModal());
    openModal();
    modalTaskId = beginModalAsyncTask();

    const repairedReceipt = await repairAttachedReceiptForAnalysis(item);
    if(!isCurrentAnalysis()) return;
    modalContent.innerHTML = `<div class="small" style="padding:14px;">${repairedReceipt ? "Converted receipt to JPEG. Extracting receipt line items…" : "Extracting receipt line items…"}</div>`;

    const payload = {
      transaction_id: item.id,
      receipt_url: item.receipt_url
    };
    debugReceipt("analyze-receipt payload:", payload);

    const { response, result } = await invokeEdgeFunction("analyze-receipt", payload);
    if(!isCurrentAnalysis()) return;

    const rawReceiptText = String(result?.debug?.raw_receipt_text || "");
    const detectedMerchant = String(result?.merchant || result?.debug?.merchant || "misc").trim() || "misc";
    const totalLinesDetected = Number(result?.debug?.total_lines_detected || 0);
    const matchingLines = Array.isArray(result?.debug?.lines_matching_item_number_pattern)
      ? result.debug.lines_matching_item_number_pattern
      : [];
    const itemNumbers = Array.isArray(result?.item_numbers)
      ? result.item_numbers.map((value) => String(value).trim()).filter(Boolean)
      : [];
    const resolvedProducts = result?.resolved_products && typeof result.resolved_products === "object"
      ? result.resolved_products
      : {};
    const parsedItems = Array.isArray(result?.parsed_items)
      ? result.parsed_items
        .map((entry) => ({
          product_number: String(entry?.product_number || "").trim(),
          receipt_label: String(entry?.receipt_label || "").trim(),
          identifier_type: String(entry?.identifier_type || "unknown").trim() || "unknown",
          quantity: Number(entry?.quantity || 0),
          unit_price: Number(entry?.unit_price || 0),
          total_price: Number(entry?.total_price || 0),
          instant_savings_discount: Number.isFinite(Number(entry?.instant_savings_discount))
            ? Number(entry.instant_savings_discount)
            : undefined
        }))
        .filter((entry) => entry.product_number)
      : [];
    const parsedLineItemPrices = matchingLines.reduce((acc, line) => {
      const rawNumber = String(line || "").match(/(?:^|\D)(\d{9,12})(?=\D|$)/)?.[1] || "";
      const normalizedNumber = rawNumber.replace(/\D/g, "").replace(/^0+/, "");
      const price = parseLineItemPrice(line);
      if(normalizedNumber && Number.isFinite(price) && !Object.prototype.hasOwnProperty.call(acc, normalizedNumber)){
        acc[normalizedNumber] = price;
      }
      return acc;
    }, {});
    const serverReceiptTotals = result?.receipt_totals && typeof result.receipt_totals === "object"
      ? {
        tax: normalizeNullableMoney(result.receipt_totals.tax),
        subtotal: normalizeNullableMoney(result.receipt_totals.subtotal),
        receiptTotal: normalizeNullableMoney(result.receipt_totals.receiptTotal)
      }
      : null;
    const receiptTotals = completeReceiptTotals(serverReceiptTotals || parseReceiptTotals(rawReceiptText), parsedItems);
    const serverInstantSavingsTotal = normalizeNullableMoney(result?.instant_savings_total);
    const detectedInstantSavingsTotal = Number.isFinite(serverInstantSavingsTotal)
      ? serverInstantSavingsTotal
      : parseReceiptInstantSavingsTotal(rawReceiptText);
    const assignedInstantSavingsTotal = getAssignedReceiptDiscount(parsedItems);
    const unassignedReceiptDiscount = Math.max(0, parseFloat((detectedInstantSavingsTotal - assignedInstantSavingsTotal).toFixed(2)));
    const receiptMathValidation = validateReceiptMath(parsedItems, receiptTotals, {
      merchant: detectedMerchant,
      itemNumbers,
      lineItemPrices: parsedLineItemPrices
    });

    if(DEBUG_RECEIPTS){
      if(rawReceiptText){
        console.group("RAW RECEIPT TEXT");
        console.log(rawReceiptText);
        console.groupEnd();
      }

      console.log("TOTAL LINES DETECTED:", totalLinesDetected);
      console.log("RECEIPT MERCHANT:", detectedMerchant);
      console.log("LINES MATCHING ITEM NUMBER PATTERN:", matchingLines);
      console.log("DETECTED RECEIPT LINE IDS:", itemNumbers);
      console.log("PARSED PURCHASE LINES:", parsedItems);

      console.group("RECEIPT MATH DIAGNOSTICS");
      console.log("Parsed Line Totals:", (parsedItems || []).map((entry) => ({
        product_number: entry.product_number,
        quantity: entry.quantity,
        unit_price: entry.unit_price,
        line_total: entry.total_price,
        instant_savings_discount: entry.instant_savings_discount || 0
      })));
      console.log("Computed Subtotal:", centsToAmount(receiptMathValidation.summary.computedSubtotalCents)?.toFixed(2));
      console.log("Parsed Subtotal:", Number.isFinite(receiptMathValidation.summary.parsedSubtotalCents)
        ? centsToAmount(receiptMathValidation.summary.parsedSubtotalCents)?.toFixed(2)
        : "N/A");
      console.log("Parsed Tax:", Number.isFinite(receiptMathValidation.summary.parsedTaxCents)
        ? centsToAmount(receiptMathValidation.summary.parsedTaxCents)?.toFixed(2)
        : "N/A");
      console.log("Expected Total:", Number.isFinite(receiptMathValidation.summary.expectedTotalCents)
        ? centsToAmount(receiptMathValidation.summary.expectedTotalCents)?.toFixed(2)
        : "N/A");
      console.log("Receipt Total:", Number.isFinite(receiptMathValidation.summary.parsedReceiptTotalCents)
        ? centsToAmount(receiptMathValidation.summary.parsedReceiptTotalCents)?.toFixed(2)
        : "N/A");
      console.log("Difference:", Number.isFinite(receiptMathValidation.summary.totalDifferenceCents)
        ? centsToAmount(receiptMathValidation.summary.totalDifferenceCents)?.toFixed(2)
        : "N/A");

      receiptMathValidation.lineItemDiagnostics
        .filter((entry) => entry.status !== "ok")
        .forEach((entry) => warnReceipt("Line item math mismatch detected", entry));

      if(Number.isFinite(receiptMathValidation.summary.subtotalDifferenceCents)
        && receiptMathValidation.summary.subtotalDifferenceCents !== 0){
        warnReceipt("Subtotal mismatch detected", {
          computed_subtotal: centsToAmount(receiptMathValidation.summary.computedSubtotalCents),
          parsed_subtotal: centsToAmount(receiptMathValidation.summary.parsedSubtotalCents),
          difference: centsToAmount(receiptMathValidation.summary.subtotalDifferenceCents)
        });
      }

      if(Number.isFinite(receiptMathValidation.summary.totalDifferenceCents)
        && receiptMathValidation.summary.totalDifferenceCents !== 0){
        warnReceipt("Grand total mismatch detected", {
          expected_total: centsToAmount(receiptMathValidation.summary.expectedTotalCents),
          parsed_total: centsToAmount(receiptMathValidation.summary.parsedReceiptTotalCents),
          difference: centsToAmount(receiptMathValidation.summary.totalDifferenceCents)
        });
      }
      console.groupEnd();
    }

    if(!response?.ok || !result?.success){
      console.warn("analyze-receipt failed", { status: response?.status, result });
      alert(result?.message || result?.error?.message || "Unable to analyze receipt.");
      openSplitModal();
      return;
    }

    const taxSplitChanged = syncDetectedTaxSplit(item, receiptTotals.tax);
    if(taxSplitChanged){
      const saved = await persistSplitItem(item);
      if(!isCurrentAnalysis()) return;
      if(!saved){
        openSplitModal();
        return;
      }
    }

    SplitState.detectedItemNumbers = itemNumbers;
    SplitState.detectedMerchant = detectedMerchant;
    SplitState.detectedParsedItems = parsedItems;
    SplitState.detectedResolvedProducts = resolvedProducts;
    SplitState.detectedLineItemPrices = parsedLineItemPrices;
    SplitState.detectedReceiptTax = receiptTotals.tax;
    SplitState.detectedReceiptSubtotal = receiptTotals.subtotal;
    SplitState.detectedReceiptTotal = receiptTotals.receiptTotal;
    SplitState.detectedUnassignedDiscount = unassignedReceiptDiscount;
    SplitState.detectedTransactionId = item.id || null;
    SplitState.receiptMathValidation = receiptMathValidation;
    SplitState.receiptNameDrafts = {};

    storeReceiptAnalysisCache(item);
    openDetectedReceiptItemsModal();
  } catch (error) {
    if(!isCurrentAnalysis()) return;
    console.error("Receipt analysis error:", error);
    alert("Unable to analyze receipt.");
    openSplitModal();
  } finally {
    finishReceiptMutation(item, receiptMutationId);
  }
}

function isDetectedReceiptContextCurrent(){
  const item = data[currentIndex];
  return Boolean(
    item?.id
    && SplitState.detectedTransactionId
    && String(item.id) === String(SplitState.detectedTransactionId)
  );
}

function openDetectedReceiptItemsModal(){
  setModalBackAction(() => openSplitModal());
  const item = data[currentIndex];
  if(!item) return;
  if(!isDetectedReceiptContextCurrent()){
    showToast("That receipt analysis no longer matches the selected transaction.");
    openSplitModal();
    return;
  }

  const itemNumbers = SplitState.detectedItemNumbers || [];
  const parsedItemsByProduct = new Map(
    (SplitState.detectedParsedItems || []).map((entry) => [entry.product_number, entry])
  );
  const resolvedProducts = SplitState.detectedResolvedProducts || {};
  const lineItemPrices = SplitState.detectedLineItemPrices || {};
  const subtotal = SplitState.detectedReceiptSubtotal;
  const tax = SplitState.detectedReceiptTax;
  const receiptTotal = SplitState.detectedReceiptTotal;
  const receiptDiscount = getEffectiveReceiptDiscount(item);
  const merchant = String(SplitState.detectedMerchant || "misc").replace(/_/g, " ");

  const getNetDetectedItemAmount = (parsed, fallback) => {
    if(parsed && Number.isFinite(parsed.total_price) && parsed.total_price > 0){
      const discount = Number.isFinite(parsed.instant_savings_discount) ? parsed.instant_savings_discount : 0;
      const net = parsed.total_price - discount;
      return net > 0 ? parseFloat(net.toFixed(2)) : 0;
    }
    return Number.isFinite(fallback) && fallback > 0
      ? parseFloat(fallback.toFixed(2))
      : null;
  };

  const detectedBaseAmounts = new Map(itemNumbers.map((itemNumber) => {
    const parsed = parsedItemsByProduct.get(itemNumber);
    return [itemNumber, getNetDetectedItemAmount(parsed, lineItemPrices[itemNumber])];
  }));
  const detectedBaseCents = itemNumbers.map((itemNumber) =>
    Math.max(0, Domain.moneyToCents(detectedBaseAmounts.get(itemNumber)))
  );
  const detectedBaseTotalCents = detectedBaseCents.reduce((sum, cents) => sum + cents, 0);
  const unassignedDiscountCents = Math.min(
    Math.max(0, Domain.moneyToCents(receiptDiscount)),
    detectedBaseTotalCents
  );
  const detectedDiscountShares = unassignedDiscountCents > 0 && detectedBaseTotalCents > 0
    ? Domain.allocateCents(unassignedDiscountCents, detectedBaseCents)
    : detectedBaseCents.map(() => 0);

  const getDetectedItemAmount = (itemNumber) => {
    const index = itemNumbers.indexOf(itemNumber);
    const baseCents = detectedBaseCents[index];
    if(!Number.isFinite(baseCents) || baseCents <= 0) return null;
    return Domain.centsToAmount(Math.max(0, baseCents - (detectedDiscountShares[index] || 0)));
  };

  const getAssignedForItem = (itemNumber) => {
    if(!item.Splits?.length) return 0;
    return item.Splits.reduce((sum, split) => {
      if(String(split?.SourceProductNumber || "") !== String(itemNumber)) return sum;
      return sum + parseFloat(split?.Amount || 0);
    }, 0);
  };

  const listHtml = itemNumbers.length
    ? `<div style="display:grid;gap:8px;">${itemNumbers.map((num, detectedIndex) => {
      const parsed = parsedItemsByProduct.get(num) || (Number.isFinite(lineItemPrices[num])
        ? { quantity: 1, unit_price: lineItemPrices[num], total_price: lineItemPrices[num] }
        : null);
      const resolved = resolvedProducts?.[num] || null;
      const amount = getDetectedItemAmount(num);
      const assigned = getAssignedForItem(num);
      const assignedCategories = (item.Splits || []).filter((split) => String(split?.SourceProductNumber || "") === String(num)).map((split) => split?.Category).filter(Boolean);
      const displayCategory = assignedCategories.length ? assignedCategories[assignedCategories.length - 1] : "Uncategorized";
      const allocatedReceiptDiscount = Domain.centsToAmount(detectedDiscountShares[detectedIndex] || 0);
      const purchaseLine = parsed
        ? `${parsed.quantity} @ ${Utils.money(parsed.unit_price)} = ${Utils.money(parsed.total_price)}${Number.isFinite(parsed.instant_savings_discount) ? ` less ${Utils.money(parsed.instant_savings_discount)} item discount` : ""}${allocatedReceiptDiscount > 0 ? ` less ${Utils.money(allocatedReceiptDiscount)} allocated receipt discount` : ""}`
        : null;
      const displayName = resolved?.product_name || parsed?.receipt_label || "Name unavailable";
      const nameMeta = resolved?.source
        ? `${String(resolved.source).replace(/_/g, " ")}${resolved?.confidence ? ` • ${resolved.confidence}` : ""}`
        : (parsed?.receipt_label ? "receipt label" : "");
      const canConfirmResolvedName = Boolean(displayName && displayName !== "Name unavailable");
      const nameVerified = !needsDetectedItemNameConfirmation(num, resolved);
      const nameStatusBadge = nameVerified
        ? `<span class="nameStatusBadge verified">Name verified</span>`
        : `<span class="nameStatusBadge needsReview">Confirm name first</span>`;
      const nameActionButton = nameVerified
        ? `<button class="touchButton nameVerifiedBtn" disabled>Name Verified</button>`
        : canConfirmResolvedName
          ? `<button class="touchButton" style="background:#0f766e;color:#fff;" onclick="confirmDetectedItemName('${escapeForSingleQuote(num)}')">Confirm Name</button>`
          : `<button class="touchButton" style="background:#7c3aed;color:#fff;" onclick="openDetectedItemNameModal('${escapeForSingleQuote(num)}')">Edit Name</button>`;
      return `
        <div class="splitItemRow">
          <div><span class="currentCategoryBadge" style="margin-top:0;">${escapeHtml(displayCategory)}</span></div>
          <div class="splitItemMeta">
            <strong>${escapeHtml(displayName)}</strong>
            ${nameStatusBadge}
            <div class="small"><code>${escapeHtml(num)}</code></div>
            <div class="small">${amount ? Utils.money(amount) : "No total price detected"}</div>
          </div>
          <div class="small">${purchaseLine ? escapeHtml(purchaseLine) : "Quantity/price details unavailable"}${nameMeta ? `<br>${escapeHtml(nameMeta)}` : ""}</div>
          <div class="splitItemActions">
            <button class="touchButton" style="background:#1e3a8a;color:#fff;" onclick="openDetectedItemCategoryModal('${escapeForSingleQuote(num)}')" ${amount ? "" : "disabled"}>Choose Category</button>
            <button class="touchButton" style="background:#000;color:#fff;" onclick="askAIForDetectedItem('${escapeForSingleQuote(num)}')">Ask AI</button>
            ${nameActionButton}
            <button class="touchButton" style="background:#7c3aed;color:#fff;" onclick="openDetectedItemNameModal('${escapeForSingleQuote(num)}')">Edit Name</button>
            ${assigned > 0 ? `<button class="touchButton" style="background:#0f766e;color:#fff;" disabled>Assigned ${Utils.money(assigned)}</button>` : ""}
          </div>
        </div>
      `;
    }).join("")}</div>`
    : `<div class="small">No receipt line items detected. For miscellaneous receipts, try a clearer receipt image/PDF or add the split manually.</div>`;
  const totalsHtml = Number.isFinite(subtotal) || Number.isFinite(tax) || Number.isFinite(receiptTotal)
    ? `<div class="small" style="display:grid;gap:4px;padding-top:4px;">
        ${Number.isFinite(subtotal) ? `<div><strong>Subtotal =</strong> ${subtotal.toFixed(2)}</div>` : ""}
        ${Number.isFinite(tax) ? `<div><strong>Tax =</strong> ${tax.toFixed(2)}</div>` : ""}
        ${receiptDiscount > 0 ? `<div><strong>Discounts =</strong> -${receiptDiscount.toFixed(2)}</div>` : ""}
        ${Number.isFinite(receiptTotal) ? `<div><strong>Total Receipt =</strong> ${receiptTotal.toFixed(2)}</div>` : ""}
      </div>`
    : "";

  modalTitle.innerText = "Detected Items";
  modalContent.innerHTML = `
    <div class="splitModalLayout" style="padding:8px;">
      <div class="lineItemsScroller" style="display:grid;gap:10px;">
        <h3 style="margin:0;">Detected Items:</h3>
        <div class="small">Merchant parser: <strong>${escapeHtml(merchant)}</strong></div>
        ${listHtml}
        ${totalsHtml}
      </div>
      <div class="splitFooterSticky" style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
        <button class="touchButton" onclick="openSplitModal()" style="background:#6b7280;color:#fff;">Back</button>
        <button class="touchButton" onclick="openReceiptViewerModal(data[currentIndex], 'detectedItems', 'Receipt Preview')" style="background:#1565c0;color:#fff;">Show Receipt</button>
      </div>
    </div>
  `;

  openModal();
}

function openDetectedItemCategoryModal(itemNumber){
  setModalBackAction(() => openDetectedReceiptItemsModal());
  SplitState.selectedDetectedItem = itemNumber;
  const normalized = String(itemNumber || "").trim();
  const resolved = SplitState.detectedResolvedProducts?.[normalized] || null;
  if(needsDetectedItemNameConfirmation(normalized, resolved)){
    alert("Confirm or edit the product name before choosing a category for this line item.");
    openDetectedItemNameModal(normalized);
    return;
  }
  modalTitle.innerText = `Choose Category • ${itemNumber}`;
  modalContent.innerHTML = generateCategoryButtonsForAction("applyDetectedItemCategory", [itemNumber]);
  openModal();
}

function needsDetectedItemNameConfirmation(itemNumber, resolved){
  const normalized = String(itemNumber || "").trim();
  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
  const source = String(resolved?.source || "").trim();
  const productName = String(resolved?.product_name || parsed?.receipt_label || "").trim();

  if(!productName || productName === "Name unavailable") return true;
  return source !== "verified_lookup";
}

function isSyntheticReceiptItemId(itemNumber){
  const normalized = String(itemNumber || "").trim();
  return normalized === "misc-receipt-total" || /^model-line-\d+$/i.test(normalized);
}

function openDetectedItemNameModal(itemNumber){
  setModalBackAction(() => openDetectedReceiptItemsModal());
  const normalized = String(itemNumber || "").trim();
  if(!normalized) return;

  const resolved = SplitState.detectedResolvedProducts?.[normalized] || null;
  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
  const suggestedName = SplitState.receiptNameDrafts?.[normalized]
    || resolved?.product_name
    || parsed?.receipt_label
    || "";
  const nameHelpText = isSyntheticReceiptItemId(normalized)
    ? "Use this when the detected receipt line name is wrong or too vague. Saving verifies this receipt line for the current transaction."
    : "Use this when the detected name is wrong or too vague. Saving creates a private verified mapping for your future receipts.";

  modalTitle.innerText = `Edit Product Name • ${normalized}`;
  modalContent.innerHTML = `
    <div style="padding:10px;display:grid;gap:10px;">
      <div class="small">${escapeHtml(nameHelpText)}</div>
      <div class="small"><strong>Current name:</strong> ${escapeHtml(resolved?.product_name || parsed?.receipt_label || "Unknown")}</div>
      <label class="small" for="detectedItemNameInput">Verified product name</label>
      <input id="detectedItemNameInput" type="text" value="${escapeHtml(suggestedName)}" placeholder="Enter the correct product name">
      <label class="small" for="detectedItemReasonInput">Reason (optional)</label>
      <input id="detectedItemReasonInput" type="text" placeholder="Example: receipt label was abbreviated">
      <div style="display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px;">
        <button class="touchButton" onclick="openDetectedReceiptItemsModal()" style="background:#6b7280;color:#fff;">Cancel</button>
        <button class="touchButton" onclick="saveDetectedItemName('${escapeForSingleQuote(normalized)}')" style="background:#0f766e;color:#fff;">Save Name</button>
      </div>
    </div>
  `;

  openModal();
}

async function confirmDetectedItemName(itemNumber){
  const normalized = String(itemNumber || "").trim();
  const resolved = SplitState.detectedResolvedProducts?.[normalized] || null;
  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
  const productName = String(resolved?.product_name || parsed?.receipt_label || "").trim();

  if(!normalized || !productName){
    alert("No product name available to confirm.");
    return;
  }

  if(isSyntheticReceiptItemId(normalized)){
    markSyntheticReceiptItemNameVerified(normalized, productName);
    return;
  }

  await saveVerifiedProductName({
    merchant: SplitState.detectedMerchant || "any",
    itemNumber: normalized,
    newProductName: productName,
    reason: "Confirmed from receipt analysis",
  });
}

async function saveDetectedItemName(itemNumber){
  const normalized = String(itemNumber || "").trim();
  const nameInput = document.getElementById("detectedItemNameInput");
  const reasonInput = document.getElementById("detectedItemReasonInput");
  const newProductName = String(nameInput?.value || "").trim();
  const reason = String(reasonInput?.value || "").trim();

  if(!normalized || !newProductName){
    alert("Enter a product name before saving.");
    return;
  }

  if(isSyntheticReceiptItemId(normalized)){
    SplitState.receiptNameDrafts[normalized] = newProductName;
    markSyntheticReceiptItemNameVerified(normalized, newProductName);
    return;
  }

  SplitState.receiptNameDrafts[normalized] = newProductName;
  await saveVerifiedProductName({
    merchant: SplitState.detectedMerchant || "any",
    itemNumber: normalized,
    newProductName,
    reason,
  });
}

async function saveVerifiedProductName({ merchant, itemNumber, newProductName, reason }){
  const normalizedMerchant = String(merchant || "any").trim() || "any";
  const normalized = String(itemNumber || "").trim();
  const cleanName = String(newProductName || "").replace(/\s+/g, " ").trim();
  const cleanReason = String(reason || "").replace(/\s+/g, " ").trim();

  if(!normalized || !cleanName){
    alert("Missing product lookup values.");
    return false;
  }

  try {
    const { data: savedRows, error: lookupError } = await supabaseClient
      .rpc("set_owned_product_lookup", {
        p_merchant: normalizedMerchant,
        p_item_number: normalized,
        p_product_name: cleanName,
        p_reason: cleanReason || null
      });

    if(lookupError) throw lookupError;
    const savedLookup = Array.isArray(savedRows) ? savedRows[0] : savedRows;
    const savedProductName = String(savedLookup?.product_name || "").trim();
    if(!savedProductName){
      throw new Error("The product-name save returned no authoritative row.");
    }

    const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
    SplitState.detectedResolvedProducts = {
      ...(SplitState.detectedResolvedProducts || {}),
      [normalized]: {
        product_name: savedProductName,
        source: "verified_lookup",
        confidence: "high",
        ...(parsed?.receipt_label ? { receipt_label: parsed.receipt_label } : {})
      }
    };
    storeReceiptAnalysisCache(data[currentIndex]);

    alert("Verified product name saved privately for your account.");
    openDetectedReceiptItemsModal();
    return true;
  } catch(error){
    console.error("Failed to save verified product name", error);
    alert("Unable to save verified product name.");
    return false;
  }
}

function markSyntheticReceiptItemNameVerified(itemNumber, productName){
  const normalized = String(itemNumber || "").trim();
  const cleanName = String(productName || "").replace(/\s+/g, " ").trim();
  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);

  if(!normalized || !cleanName){
    alert("Missing receipt line name.");
    return false;
  }

  SplitState.detectedResolvedProducts = {
    ...(SplitState.detectedResolvedProducts || {}),
    [normalized]: {
      product_name: cleanName,
      source: "verified_lookup",
      confidence: "high",
      ...(parsed?.receipt_label ? { receipt_label: parsed.receipt_label } : {})
    }
  };
  storeReceiptAnalysisCache(data[currentIndex]);

  alert("Receipt line name verified.");
  openDetectedReceiptItemsModal();
  return true;
}

async function applyDetectedItemCategory(itemNumber, category){
  const item = data[currentIndex];
  if(!item || !isDetectedReceiptContextCurrent()){
    showToast("That receipt analysis no longer matches the selected transaction.");
    return;
  }

  const normalized = String(itemNumber || "").trim();
  if(!normalized){
    alert("Missing detected item number.");
    return;
  }

  const resolved = SplitState.detectedResolvedProducts?.[normalized] || null;
  if(needsDetectedItemNameConfirmation(normalized, resolved)){
    alert("Confirm or edit the product name before assigning a category.");
    openDetectedItemNameModal(normalized);
    return;
  }

  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
  const fallback = SplitState.detectedLineItemPrices?.[normalized];
  const amount = Number.isFinite(parsed?.total_price)
    ? parseFloat((parsed.total_price - (Number.isFinite(parsed?.instant_savings_discount) ? parsed.instant_savings_discount : 0)).toFixed(2))
    : (Number.isFinite(fallback) ? fallback : null);

  if(!Number.isFinite(amount) || amount <= 0){
    alert("No valid item total found for this line.");
    openDetectedReceiptItemsModal();
    return;
  }

  const success = await applySplit(category, parseFloat(amount.toFixed(2)), {
    sourceProductNumber: normalized,
    sourceMerchant: SplitState.detectedMerchant || "misc",
    sourceIdentifierType: parsed?.identifier_type || "unknown"
  });
  if(data[currentIndex] !== item || !isDetectedReceiptContextCurrent()) return;
  if(success){
    storeReceiptAnalysisCache(item);
    openDetectedReceiptItemsModal();
  }
}

function askAIForDetectedItem(itemNumber){
  const normalized = String(itemNumber || "").trim();
  const resolved = SplitState.detectedResolvedProducts?.[normalized] || null;
  if(needsDetectedItemNameConfirmation(normalized, resolved)){
    alert("Confirm or edit the product name before asking AI to categorize this item.");
    openDetectedItemNameModal(normalized);
    return;
  }
  const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === normalized);
  const fallback = SplitState.detectedLineItemPrices?.[normalized];
  const amount = Number.isFinite(parsed?.total_price)
    ? parseFloat((parsed.total_price - (Number.isFinite(parsed?.instant_savings_discount) ? parsed.instant_savings_discount : 0)).toFixed(2))
    : (Number.isFinite(fallback) ? fallback : null);

  aiContext = {
    type: "detected-receipt-item",
    itemNumber: normalized,
    amount: Number.isFinite(amount) ? parseFloat(amount.toFixed(2)) : null
  };

  askAI();
}

function openManualSplitModal(){
  setModalBackAction(() => openSplitModal());
  SplitState.manualAmount = 0;
  SplitState.manualCategory = null;
  const item = data[currentIndex];
  if(!item) return;

  modalTitle.innerText = "Manual Split";
  modalContent.innerHTML = `
    <div class="splitModalLayout" style="padding:6px;">
      <div class="splitHeaderRow">
        <h3 class="splitHeaderTitle">Manual Split</h3>
        <button class="splitHeaderExit" onclick="openSplitModal()" aria-label="Back to split">←</button>
      </div>
      <div class="lineItemsScroller" style="display:grid;gap:10px;">
        <label class="small" for="manualSplitAmount">Split Amount</label>
        <input id="manualSplitAmount" type="text" inputmode="decimal" readonly placeholder="0.00" onclick="openManualAmountKeypad()">
        <button class="touchButton" onclick="openManualAmountKeypad()" style="background:#1565c0;color:white;">Enter Amount</button>
        <button class="touchButton" onclick="openManualSplitCategorySelector()" style="background:#1e3a8a;color:white;">Choose Category</button>
        <div id="manualSplitCategory" class="small">No category selected.</div>
      </div>
      <div class="splitFooterSticky">
        <button class="touchButton" onclick="openSplitModal()" style="background:#6b7280;color:#fff;">← Back</button>
        <button class="touchButton" onclick="submitManualSplit()" style="background:#2e7d32;color:#fff;">Add Split</button>
      </div>
      ${renderSplitTotals(item)}
    </div>
  `;
}

function openManualAmountKeypad(){
  const item = data[currentIndex];
  if(!item) return;
  const { remaining } = calculateSplitStats(item);
  openNumericKeypad({
    title: "Enter split amount",
    initial: SplitState.manualAmount,
    max: Math.max(remaining, 0),
    onChange: (value) => {
      SplitState.manualAmount = value;
      const field = document.getElementById("manualSplitAmount");
      if(field) field.value = value ? value.toFixed(2) : "";
    },
    onConfirm: (value) => {
      SplitState.manualAmount = value;
      const field = document.getElementById("manualSplitAmount");
      if(field) field.value = value.toFixed(2);
    }
  });
}

function captureManualAmount(){
  SplitState.manualAmount = parseFloat(document.getElementById("manualSplitAmount")?.value || 0);
}

function openManualSplitCategorySelector(){
  captureManualAmount();
  if(!SplitState.manualAmount || SplitState.manualAmount <= 0){
    alert("Enter a valid split amount first.");
    return;
  }

  pickCategory(SplitState.manualAmount).then(category => {
    if(!category) return;
    SplitState.manualCategory = category;
    const label = document.getElementById("manualSplitCategory");
    if(label) label.innerText = `Selected: ${category}`;
  });
}

async function submitManualSplit(){
  captureManualAmount();

  if(!SplitState.manualCategory){
    alert("Please choose a category.");
    return;
  }

  if(!SplitState.manualAmount || SplitState.manualAmount <= 0){
    alert("Enter a valid split amount.");
    return;
  }

  const success = await applySplit(SplitState.manualCategory, SplitState.manualAmount);
  if(success){
    openSplitModal();
    showCard();
  }
}

async function removeSplitAtIndex(index){
  const item = data[currentIndex];
  if(!item || !item.Splits || !item.Splits[index]) return;
  const previousSplits = clonePlainValue(item.Splits);
  const previousCategory = item.Category;
  const previousReviewStatus = item.ReviewStatus;
  const previousDeductionStatus = item.DeductionStatus;
  const previousReviewNote = item.ReviewNote;
  item.Splits.splice(index, 1);
  if(!item.Splits.length){
    item.Category = "";
    item.ReviewStatus = "";
    item.DeductionStatus = "";
    item.ReviewNote = "";
  }
  const persisted = await persistSplitItem(item);
  if(!persisted){
    item.Splits = previousSplits;
    item.Category = previousCategory;
    item.ReviewStatus = previousReviewStatus;
    item.DeductionStatus = previousDeductionStatus;
    item.ReviewNote = previousReviewNote;
    refreshSplitWorkflowUI(item);
  }
}

function editSplitAmount(index){
  const item = data[currentIndex];
  if(!item?.Splits?.[index]) return;
  const original = parseFloat(item.Splits[index].Amount || 0);
  const { remaining } = calculateSplitStats(item);
  const editableMax = Math.max(original + remaining, 0);

  openNumericKeypad({
    title: `Edit ${item.Splits[index].Category || "line item"}`,
    initial: original,
    max: editableMax,
    onChange: (value) => {
      item.Splits[index].Amount = parseFloat((value || 0).toFixed(2));
      updateRemainingUI();
    },
    onCancel: () => {
      item.Splits[index].Amount = original;
      updateRemainingUI();
    },
    onConfirm: async () => {
      const persisted = await persistSplitItem(item);
      if(!persisted){
        item.Splits[index].Amount = original;
        refreshSplitWorkflowUI(item);
      }
    }
  });
}

function openReceiptFullscreen(url, fileKind = "image") {
  modalTitle.innerText = "Receipt Viewer";
  const renderAsPdf = fileKind === "pdf";
  modalContent.innerHTML = `<div class="receiptViewport" id="receiptFullscreenViewport" style="max-height:100%;height:100%;">${renderAsPdf ? `<iframe src="${escapeHtml(url)}" title="Receipt PDF fullscreen"></iframe>` : `<img src="${escapeHtml(url)}" alt="Receipt expanded" loading="lazy" decoding="async">`}</div>`;
  const fullscreenViewport = document.getElementById("receiptFullscreenViewport");
  attachReceiptPreviewHandlers(fullscreenViewport, { url, fileKind: renderAsPdf ? "pdf" : "image" });
  openModal();
}

function updateSplitProgressState(){
  const item = data[currentIndex];
  if(!item) return;
  const { remaining } = calculateSplitStats(item);
  const done = Math.abs(remaining) < 0.01;
  const txt = document.getElementById("splitCompletionText");
  const btn = document.getElementById("splitDoneBtn");
  const remainingNode = document.querySelector(".splitMetric.remaining");
  const footer = document.getElementById("splitFooterSticky");

  if(txt) txt.innerText = done ? "✅ Split complete — ready to finish." : `Remaining to assign: $${remaining.toFixed(2)}`;
  if(btn) {
    btn.disabled = !done;
    btn.style.opacity = done ? "1" : ".65";
  }
  if(footer) footer.style.borderColor = done ? "#2e7d32" : "var(--border)";
  if(remainingNode){
    remainingNode.classList.toggle("done", done);
    remainingNode.classList.toggle("nearDone", !done && remaining <= normalizeMoney(item.Amount) * 0.2);
    remainingNode.classList.toggle("zeroFlash", done);
  }
}

function completeSplitWorkflow(){
  const item = data[currentIndex];
  if(!item) return;
  const { remaining } = calculateSplitStats(item);
  if(Math.abs(remaining) >= 0.01){
    alert("Allocate remaining balance before finishing.");
    return;
  }
  const footer = document.querySelector(".splitFooterSticky");
  if(footer) footer.style.animation = "splitPulse .45s ease";
  setTimeout(() => {
    triggerHaptic("success");
    closeModal();
    showCard();
  }, 220);
}

async function resetSplits(){

  if(!confirm("Reset all splits?")) return;

  const item = data[currentIndex];
  const previousSplits = Array.isArray(item.Splits) ? clonePlainValue(item.Splits) : [];
  const previousCategory = item.Category;
  const previousReviewStatus = item.ReviewStatus;
  const previousDeductionStatus = item.DeductionStatus;
  const previousReviewNote = item.ReviewNote;

  item.Splits = [];
  item.Category = "";
  item.ReviewStatus = "";
  item.DeductionStatus = "";
  item.ReviewNote = "";

  updateRemainingUI();

// Force UI refresh if modal is open
setTimeout(() => {
  updateRemainingUI();
}, 50);
  updateTotals();
  updateProgress();
showCard();
  // Save to Supabase
  if(item.id){
    const { error } = await Api.updateTransaction(item.id, {
      category: "",
      splits: [],
      review_status: "",
      deduction_status: "",
      review_note: "",
    });

    if(error){
      item.Splits = previousSplits;
      item.Category = previousCategory;
      item.ReviewStatus = previousReviewStatus;
      item.DeductionStatus = previousDeductionStatus;
      item.ReviewNote = previousReviewNote;
      updateRemainingUI();
      updateTotals();
      updateProgress();
      showCard();
      console.error("Reset error:", error);
      alert("Error resetting splits.");
      return;
    }
  }

  // Reset remaining bar UI
  const el = document.getElementById("remainingBar");
  if(el){
    el.innerText = "Remaining: $" + normalizeMoney(item.Amount).toFixed(2);
    el.style.color = "orange";
  }
}

function initKeypad(){
  if(!keypadGrid || keypadGrid.dataset.ready) return;
  keypadGrid.dataset.ready = "true";
  const keys = ["1","2","3","4","5","6","7","8","9",".","0","⌫"];
  keypadGrid.innerHTML = `${keys.map((k) => `<button class="keypadKey" type="button" onclick="pressKeypadKey('${k}')">${k}</button>`).join("")}
    <button class="keypadKey warn" type="button" onclick="cancelNumericKeypad()">Cancel</button>
    <button class="keypadKey" type="button" onclick="clearNumericKeypad()">Clear</button>
    <button class="keypadKey action" type="button" onclick="confirmNumericKeypad()">Done</button>`;
}

function openNumericKeypad({ title = "Enter amount", initial = 0, max = Infinity, onChange, onConfirm, onCancel } = {}){
  initKeypad();
  SplitState.keypad.triggerElement = document.activeElement instanceof HTMLElement
    ? document.activeElement
    : null;
  SplitState.keypad.obscuredDialog = obscureDialog(
    SplitState.keypad.triggerElement?.closest?.("[role='dialog']")
  );
  SplitState.keypad.value = initial > 0 ? Number(initial).toFixed(2) : "";
  SplitState.keypad.max = max;
  SplitState.keypad.onChange = onChange || null;
  SplitState.keypad.onConfirm = onConfirm || null;
  SplitState.keypad.onCancel = onCancel || null;
  if(keypadTitle) keypadTitle.innerText = title;
  if(keypadOverlay){
    keypadOverlay.classList.add("open");
    keypadOverlay.setAttribute("aria-hidden", "false");
  }
  updateKeypadDisplay();
  window.setTimeout(() => getFocusableElements(keypadOverlay)[0]?.focus?.(), 0);
}

function closeNumericKeypad(silent = false, restoreFocus = true){
  if(!silent && typeof SplitState.keypad.onCancel === "function") SplitState.keypad.onCancel();
  if(keypadOverlay){
    keypadOverlay.classList.remove("open");
    keypadOverlay.setAttribute("aria-hidden", "true");
  }
  const trigger = SplitState.keypad.triggerElement;
  const obscuredDialog = SplitState.keypad.obscuredDialog;
  restoreObscuredDialog(obscuredDialog);
  SplitState.keypad.onChange = null;
  SplitState.keypad.onConfirm = null;
  SplitState.keypad.onCancel = null;
  SplitState.keypad.triggerElement = null;
  SplitState.keypad.obscuredDialog = null;
  if(keypadHint) keypadHint.innerText = "";
  if(restoreFocus){
    if(trigger?.isConnected) trigger.focus?.();
    else getFocusableElements(obscuredDialog?.dialog)[0]?.focus?.();
  }
}

function handleKeypadBackdrop(event){
  if(event.target === keypadOverlay) cancelNumericKeypad();
}

function pressKeypadKey(key){
  let val = SplitState.keypad.value || "";
  if(key === "⌫"){
    val = val.slice(0, -1);
  } else if(key === "."){
    if(!val.includes(".")) val = val ? `${val}.` : "0.";
  } else {
    val = `${val}${key}`;
  }
  SplitState.keypad.value = val;
  updateKeypadDisplay();
}

function clearNumericKeypad(){
  SplitState.keypad.value = "";
  updateKeypadDisplay();
}

function keypadNumericValue(){
  const raw = (SplitState.keypad.value || "").trim();
  if(!raw) return 0;
  let normalized;
  if(raw.includes(".")){
    normalized = Number.parseFloat(raw);
  } else {
    normalized = Number.parseInt(raw, 10) / 100;
  }
  return Number.isFinite(normalized) ? parseFloat(normalized.toFixed(2)) : 0;
}

function updateKeypadDisplay(){
  const value = keypadNumericValue();
  if(keypadDisplay) keypadDisplay.innerText = `$${value.toFixed(2)}`;
  const over = value > SplitState.keypad.max + 0.009;
  if(keypadHint) keypadHint.innerText = over ? `Amount exceeds remaining ($${SplitState.keypad.max.toFixed(2)} max).` : "";
  if(typeof SplitState.keypad.onChange === "function"){
    SplitState.keypad.onChange(Math.min(value, SplitState.keypad.max));
  }
}

function confirmNumericKeypad(){
  const value = keypadNumericValue();
  if(value <= 0){
    if(keypadHint) keypadHint.innerText = "Enter an amount greater than $0.00.";
    return;
  }
  if(value > SplitState.keypad.max + 0.009){
    if(keypadHint) keypadHint.innerText = `Amount exceeds remaining ($${SplitState.keypad.max.toFixed(2)} max).`;
    return;
  }
  if(typeof SplitState.keypad.onConfirm === "function") SplitState.keypad.onConfirm(value);
  closeNumericKeypad(true);
}

function cancelNumericKeypad(){
  closeNumericKeypad(false);
}

function openSplitReceiptViewer(){
  const item = data[currentIndex];
  openReceiptViewerModal(item, "split", "Split Receipt");
}

function updateRemainingUI(){

  const item = data[currentIndex];
  if(!item) return;

  requestAnimationFrame(() => {
    const el = document.getElementById("remainingBar");
    if(!el) return;
    el.outerHTML = renderSplitTotals(item);
    updateSplitProgressState();
  });
}

function buildSplitSummaryHTML(item){

  if(!item.Splits || !item.Splits.length){
    return `<div class="small">No split line items yet.</div>`;
  }

  const bucketTotals = {};

  item.Splits.forEach(s => {
    const category = normalizeCategoryName(s.Category || "Uncategorized");
    const cents = Math.round(parseFloat(s.Amount || 0) * 100);
    bucketTotals[category] = (bucketTotals[category] || 0) + cents;
  });

  let html = ``;

  Object.keys(bucketTotals).forEach(category => {
    html += `
      <div class="totalRow" style="cursor:default; border-bottom:1px solid var(--border);">
        <div>${escapeHtml(category)}</div>
        <div>$${(bucketTotals[category] / 100).toFixed(2)}</div>
      </div>
    `;
  });

  return html;
}

function updateSplitSummaryUI(){

  const item = data[currentIndex];
  const el = document.getElementById("splitSummary");

  if(!el || !item) return;

  el.innerHTML = buildSplitSummaryHTML(item);
}

function refreshSplitWorkflowUI(item){
  updateRemainingUI();
  updateSplitSummaryUI();
  updateTotals();
  updateProgress();

  if(document.getElementById("splitItemsScroller")){
    document.getElementById("splitItemsScroller").innerHTML = renderSplitItems(item);
  }
  if(document.getElementById("remainingBar")){
    document.getElementById("remainingBar").outerHTML = renderSplitTotals(item);
  }
  updateSplitProgressState();
}

async function persistSplitItem(item){
  refreshSplitWorkflowUI(item);

  if(item.id){
    return await persistReceiptInteractions(item);
  }
  return true;
}

async function persistReceiptInteractions(item){
  if(!item?.id) return true;
  const category = item.Splits?.length ? "SPLIT" : "";
  item.Category = category;

  const { error } = await Api.updateTransaction(item.id, {
    category,
    splits: item.Splits || [],
    review_status: item.ReviewStatus || "",
    deduction_status: item.DeductionStatus || "",
    review_note: item.ReviewNote || ""
  });

  if(error){
    console.error("Receipt interaction save error:", error);
    alert(`Error saving receipt updates: ${getSaveErrorMessage(error)}`);
    return false;
  }

  return true;
}

async function applySplit(category, amount, options = {}){
  const item = data[currentIndex];
  if(!item) return false;
  if(SplitState.splitSaveInFlight){
    alert("A split save is already in progress. Wait for it to finish before assigning another line item.");
    return false;
  }

  const categoryName = getAllowedCategoryName(category);
  if (!item.Splits) item.Splits = [];
  const previousSplits = Array.isArray(item.Splits) ? clonePlainValue(item.Splits) : [];
  const previousCategory = item.Category;
  const previousReviewStatus = item.ReviewStatus;
  const previousDeductionStatus = item.DeductionStatus;
  const previousReviewNote = item.ReviewNote;
  const sourceProductNumber = String(options.sourceProductNumber || "").trim();
  if(sourceProductNumber){
    item.Splits = item.Splits.filter((split) => String(split?.SourceProductNumber || "") !== sourceProductNumber);
  }

  let total = item.Splits.reduce((sum, s) => sum + Math.round(normalizeMoney(s.Amount) * 100), 0) / 100;
  const remaining = parseFloat((normalizeMoney(item.Amount) - total).toFixed(2));

  if(amount > remaining + 0.01){
    item.Splits = previousSplits;
    item.Category = previousCategory;
    alert("Amount exceeds remaining balance.");
    return false;
  }

  if(Math.abs(amount - remaining) < 0.01) amount = remaining;
  if(amount <= 0){
    item.Splits = previousSplits;
    item.Category = previousCategory;
    alert("Enter a valid amount.");
    return false;
  }

  SplitState.splitSaveInFlight = true;
  try {
    item.ReviewStatus = "";
    item.DeductionStatus = "";
    item.ReviewNote = "";
    item.Splits.push({
      Category: categoryName,
      Amount: parseFloat(amount.toFixed(2)),
      ...(sourceProductNumber ? { SourceProductNumber: sourceProductNumber } : {}),
      ...(options.sourceMerchant ? { SourceMerchant: options.sourceMerchant } : {}),
      ...(options.sourceIdentifierType ? { SourceIdentifierType: options.sourceIdentifierType } : {}),
      ...(options.reviewStatus ? { ReviewStatus: options.reviewStatus } : {}),
      ...(options.deductionStatus ? { DeductionStatus: options.deductionStatus } : {}),
      ...(options.reviewNote ? { ReviewNote: options.reviewNote } : {})
    });
    item.Category = "SPLIT";
    SplitState.highlightedIndex = item.Splits.length - 1;

    const persisted = await persistSplitItem(item);
    if(!persisted){
      item.Splits = previousSplits;
      item.Category = previousCategory;
      item.ReviewStatus = previousReviewStatus;
      item.DeductionStatus = previousDeductionStatus;
      item.ReviewNote = previousReviewNote;
      refreshSplitWorkflowUI(item);
      return false;
    }

    setTimeout(() => { SplitState.highlightedIndex = null; }, 420);
    rememberRecentCategory(categoryName);
    return true;
  } finally {
    SplitState.splitSaveInFlight = false;
  }
}

function pickCategory(amount){
  return new Promise((resolve) => {
    const trigger = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const obscuredDialog = obscureDialog(trigger?.closest?.("[role='dialog']"));
    const overlay = document.createElement("div");
    overlay.className = "splitCategoryPickerOverlay";
    overlay.innerHTML = `
      <div class="splitCategoryPickerSheet" role="dialog" aria-modal="true" aria-labelledby="splitCategoryPickerTitle">
        <div class="splitCategoryPickerHeader">
          <div>
            <h3 id="splitCategoryPickerTitle">Select Category</h3>
            <div class="small">Split amount: ${Utils.money(amount)}</div>
          </div>
          <button type="button" class="splitCategoryPickerClose" aria-label="Close category picker">← Back</button>
        </div>
        <label class="categorySearchLabel">
          Search categories
          <input type="search" class="splitCategorySearch" placeholder="Try raw materials, freight, software…">
        </label>
        <div class="splitCategoryPickerList">
          ${categories.map((category) => `
            <div class="categoryPickerRow" data-category-row="${escapeHtml(`${category.name} ${stripHtml(category.description || "")}`.toLowerCase())}">
              <button type="button" class="category-btn ${category.class}" data-pick-category="${escapeHtml(category.name)}" style="text-align:left;">
                ${escapeHtml(category.name)}
              </button>
              <button type="button" class="touchButton categoryInfoInline" data-category-info="${escapeHtml(category.name)}" aria-label="About ${escapeHtml(category.name)}">i</button>
            </div>
          `).join("")}
          <div class="emptyState splitCategoryEmpty" hidden>No categories match that search.</div>
        </div>
      </div>
    `;

    const finish = (value) => {
      if(overlay.isConnected) overlay.remove();
      restoreObscuredDialog(obscuredDialog);
      trigger?.focus?.();
      resolve(value);
    };

    overlay.querySelector(".splitCategoryPickerClose")?.addEventListener("click", () => finish(null));
    overlay.addEventListener("click", (event) => {
      if(event.target === overlay) finish(null);
      const categoryButton = event.target.closest("[data-pick-category]");
      if(categoryButton) finish(categoryButton.dataset.pickCategory || null);
      const infoButton = event.target.closest("[data-category-info]");
      if(infoButton) showCategoryInfo(infoButton.dataset.categoryInfo);
    });
    overlay.addEventListener("keydown", (event) => {
      if(event.key === "Escape"){
        event.preventDefault();
        event.stopPropagation();
        finish(null);
        return;
      }
      trapKeyboardFocus(event, overlay);
    });
    overlay.querySelector(".splitCategorySearch")?.addEventListener("input", (event) => {
      const query = String(event.target.value || "").trim().toLowerCase();
      const rows = [...overlay.querySelectorAll("[data-category-row]")];
      rows.forEach((row) => {
        row.hidden = Boolean(query) && !String(row.dataset.categoryRow || "").includes(query);
      });
      const empty = overlay.querySelector(".splitCategoryEmpty");
      if(empty) empty.hidden = rows.some((row) => !row.hidden);
    });

    document.body.appendChild(overlay);
    overlay.querySelector(".splitCategorySearch")?.focus();
  });
}

/* Category Breakdown Modal */

function showCategoryBreakdown(categoryName){

  currentCategoryBreakdownRows = [];
  currentCategoryBreakdownName = categoryName;
  let html = "";

  const visible = getReportIndexes();

  visible.forEach(i => {
    const d = data[i];
    const matchingRows = buildExportRows([i]).filter((row) =>
      row.Category === categoryName
    );
    matchingRows.forEach((row) => {
      currentCategoryBreakdownRows.push({ index: i, ...row });
      const splitKind = String(row["Split Transaction"] || "No");
      const splitLabel = splitKind === "No"
        ? ""
        : splitKind === "Yes"
        ? " (Split)"
        : ` (${splitKind})`;
      const readinessLabel = row["Workflow Readiness"] === "export_ready"
        ? "Ready"
        : "Review";
      html += `
        <button type="button" class="modalItem" onclick="jumpToTransactionById(${htmlJsString(d.id)})">
          ${escapeHtml(d.Title || d.Vendor || "Untitled Transaction")}${escapeHtml(splitLabel)} — ${Utils.money(row.Amount)}
          <span class="small">${escapeHtml(readinessLabel)}</span>
        </button>
      `;
    });
  });

  const exportDisabled = currentCategoryBreakdownRows.length === 0 ? "disabled" : "";
  const notReadyCount = currentCategoryBreakdownRows.filter((row) =>
    row["Workflow Readiness"] !== "export_ready"
  ).length;
  modalTitle.innerHTML = `
    <div class="breakdownTitleRow">
      <span>${escapeHtml(categoryName)} Transactions</span>
      <button class="breakdownExportBtn" onclick="exportCurrentCategoryBreakdown()" ${exportDisabled}>Export Review Detail</button>
    </div>
  `;

  if(!html) html = "No transactions in this category.";

  modalContent.innerHTML = `
    <div class="preflightWarning">
      This is a review-detail view, not a ready-only tax export. It preserves transaction IDs, receipt proof, readiness, and review issues.
      ${notReadyCount ? `${notReadyCount} row${notReadyCount === 1 ? "" : "s"} still require review.` : "All rows in this category are currently export-ready."}
    </div>
    ${html}
  `;
  openModal();
}

function toExcelDateValue(value){
  if(!value) return "";
  const source = String(value).trim();
  const dateOnly = Domain?.parseDateOnlyAsUtc?.(source);
  if(dateOnly) return dateOnly;
  if(/^\d{4}-\d{2}-\d{2}$/.test(source)) return value;
  const parsed = new Date(value);
  if(Number.isNaN(parsed.getTime())) return value;
  return parsed;
}

function toExportFileSlug(categoryName){
  return String(categoryName || "category")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "category";
}

function buildExportRows(indexes = getReportIndexes()){
  const rows = [];

  indexes.forEach((index) => {
    const item = data[index];
    if(!item || item.AccountingExcluded === true) return;
    const readiness = getReadinessAssessment(item);
    const bookYear = getTransactionBookYear(item);

    const base = {
      "Transaction ID": item.id || "",
      Date: toExcelDateValue(item.Date),
      Vendor: item.Vendor || "",
      Description: item.Title || "",
      Institution: item.Institution || "",
      "Receipt Attached": !!item.receipt_url ? "Yes" : "No",
      "Receipt File Reference": item.receipt_url || "",
      "Receipt Verified": item.receipt_verified ? "Yes" : "No",
      "Receipt Verified At": item.receipt_verified_at ? toExcelDateValue(item.receipt_verified_at) : "",
      "Receipt Verified By": item.receipt_verified_by || "",
      Notes: item.Notes || item.notes || "",
      "Transaction Amount": normalizeMoney(item.Amount),
      "Book Year (from transaction date)": bookYear || "",
      "Tax Year Override": "",
      "Tax Year Status": bookYear ? "Derived - tax treatment may assign a different year" : "Review required",
      "Workflow Readiness": readiness.state,
      "Readiness Issues": (readiness.reasons || []).join(" | "),
      "Review Status": item.ReviewStatus || "",
      "Deduction Status": item.DeductionStatus || "",
      "Review Note": item.ReviewNote || "",
      Source: item.Source || "",
      "Source Pending": item.Pending ? "Yes" : "No",
      "Amazon Business Order ID": item.AmazonBusinessOrderId || "",
      "Amazon Business Line Item Key": item.AmazonBusinessLineItemKey || "",
    };

    if(Array.isArray(item.Splits) && item.Splits.length){
      const invalidSplitAllocations = item.Splits.filter((split) =>
        !Domain?.isValidSplitAllocation?.(split)
      );
      if(invalidSplitAllocations.length){
        const categoryName = "Needs Review";
        const taxMeta = getCategoryTaxMetadata(categoryName, item);
        rows.push({
          ...base,
          Category: categoryName,
          "Original Category": [...new Set(item.Splits.map((split) =>
            String(split?.Category || "").trim()
          ).filter(Boolean))].join(" | "),
          "Category Status": "Invalid split allocations - review required",
          Amount: normalizeMoney(item.Amount),
          "Split Transaction": "Invalid allocations",
          "Source Product Number": "",
          "Source Merchant": "",
          "Source Identifier Type": "",
          "Review Status": "Needs Review",
          "Deduction Status": "",
          "Review Note": "One or more split amounts is missing, invalid, zero, or negative. The full source purchase is held in Needs Review so tax buckets remain reconciled.",
          "Tax Treatment": taxMeta.tax_treatment,
          "Tax Group": taxMeta.tax_group,
          "Deduction Treatment": taxMeta.deduction_treatment,
          "Inventory Cost Bucket": "",
          "COGS Rollforward Input": "",
          "Schedule C Reference": taxMeta.schedule_c_reference,
          "Tax Note": taxMeta.tax_note,
        });
        return;
      }

      item.Splits.forEach((split) => {
        const rawCategoryName = String(split.Category || "Needs Review").trim() || "Needs Review";
        const categoryName = normalizeCategoryName(rawCategoryName);
        const taxMeta = getCategoryTaxMetadata(categoryName, item);
        rows.push({
          ...base,
          Category: categoryName,
          "Original Category": rawCategoryName === categoryName ? "" : rawCategoryName,
          "Category Status": isDeprecatedCategoryName(rawCategoryName) ? "Deprecated - review required" : "Active",
          Amount: normalizeMoney(split.Amount),
          "Split Transaction": "Yes",
          "Source Product Number": split.SourceProductNumber || "",
          "Source Merchant": split.SourceMerchant || "",
          "Source Identifier Type": split.SourceIdentifierType || "",
          "Review Status": split.ReviewStatus || item.ReviewStatus || "",
          "Deduction Status": split.DeductionStatus || item.DeductionStatus || "",
          "Review Note": split.ReviewNote || item.ReviewNote || "",
          "Tax Treatment": taxMeta.tax_treatment,
          "Tax Group": taxMeta.tax_group,
          "Deduction Treatment": taxMeta.deduction_treatment,
          "Inventory Cost Bucket": taxMeta.inventory_cost_bucket || "",
          "COGS Rollforward Input": taxMeta.cogs_rollforward_line || "",
          "Schedule C Reference": taxMeta.schedule_c_reference,
          "Tax Note": taxMeta.tax_note,
        });
      });

      const splitBalance = Domain?.calculateSplitBalance
        ? Domain.calculateSplitBalance(item.Amount, item.Splits)
        : null;
      if(splitBalance?.balanceCents){
        const categoryName = "Needs Review";
        const taxMeta = getCategoryTaxMetadata(categoryName, item);
        rows.push({
          ...base,
          Category: categoryName,
          "Original Category": "",
          "Category Status": "Incomplete split allocation",
          Amount: Domain.centsToAmount(splitBalance.balanceCents),
          "Split Transaction": "Remainder",
          "Source Product Number": "",
          "Source Merchant": "",
          "Source Identifier Type": "",
          "Review Status": "Needs Review",
          "Deduction Status": "",
          "Review Note": `Split allocations are out of balance by ${splitBalance.balanceCents} cents.`,
          "Tax Treatment": taxMeta.tax_treatment,
          "Tax Group": taxMeta.tax_group,
          "Deduction Treatment": taxMeta.deduction_treatment,
          "Inventory Cost Bucket": "",
          "COGS Rollforward Input": "",
          "Schedule C Reference": taxMeta.schedule_c_reference,
          "Tax Note": taxMeta.tax_note,
        });
      }
      return;
    }

    const rawCategoryName = String(item.Category || "Needs Review").trim() || "Needs Review";
    const categoryName = normalizeCategoryName(rawCategoryName);
    const taxMeta = getCategoryTaxMetadata(categoryName, item);
    rows.push({
      ...base,
      Category: categoryName,
      "Original Category": rawCategoryName === categoryName ? "" : rawCategoryName,
      "Category Status": isDeprecatedCategoryName(rawCategoryName) ? "Deprecated - review required" : "Active",
      Amount: normalizeMoney(item.Amount),
      "Split Transaction": "No",
      "Source Product Number": "",
      "Source Merchant": "",
      "Source Identifier Type": "",
      "Review Status": item.ReviewStatus || "",
      "Deduction Status": item.DeductionStatus || "",
      "Review Note": item.ReviewNote || "",
      "Tax Treatment": taxMeta.tax_treatment,
      "Tax Group": taxMeta.tax_group,
      "Deduction Treatment": taxMeta.deduction_treatment,
      "Inventory Cost Bucket": taxMeta.inventory_cost_bucket || "",
      "COGS Rollforward Input": taxMeta.cogs_rollforward_line || "",
      "Schedule C Reference": taxMeta.schedule_c_reference,
      "Tax Note": taxMeta.tax_note,
    });
  });

  return rows;
}

function buildSummaryRows(rows, key){
  const totalsByKey = {};

  rows.forEach((row) => {
    const bucket = String(row[key] || "Unassigned");
    totalsByKey[bucket] = (totalsByKey[bucket] || 0) + (Number(row.Amount) || 0);
  });

  return Object.keys(totalsByKey)
    .sort((left, right) => left.localeCompare(right))
    .map((bucket) => ({
      [key]: bucket,
      Amount: Number(totalsByKey[bucket].toFixed(2)),
    }));
}

function buildCategorySummaryRows(rows){
  const grouped = new Map();
  rows.forEach((row) => {
    const category = String(row.Category || "Unassigned");
    const taxTreatment = String(row["Tax Treatment"] || "review");
    const key = `${taxTreatment}::${category}`;
    const current = grouped.get(key) || {
      Category: category,
      "Tax Treatment": taxTreatment,
      "Operating Expense Treatment": taxTreatment === "expense"
        ? "Current-expense candidate"
        : taxTreatment === "inventory"
          ? "No — inventory / COGS input"
          : "Undetermined",
      Recognition: taxTreatment === "inventory"
        ? "Inventory / COGS input; final recognition determined in completed rollforward"
        : taxTreatment === "expense"
          ? "Candidate only; readiness and final treatment still require review"
          : "Resolve before tax treatment",
      Amount: 0,
    };
    current.Amount += Number(row.Amount) || 0;
    grouped.set(key, current);
  });

  const treatmentOrder = { expense: 0, inventory: 1, review: 2 };
  return [...grouped.values()]
    .map((row) => ({ ...row, Amount: Number(row.Amount.toFixed(2)) }))
    .sort((left, right) =>
      (treatmentOrder[left["Tax Treatment"]] ?? 99) - (treatmentOrder[right["Tax Treatment"]] ?? 99)
      || left.Category.localeCompare(right.Category)
    );
}

function buildReviewRows(rows){
  return rows
    .filter((row) => {
      const category = String(row.Category || "");
      const taxTreatment = String(row["Tax Treatment"] || "");
      const scheduleRef = String(row["Schedule C Reference"] || "");
      return category === "Needs Review"
        || taxTreatment === "review"
        || /review/i.test(scheduleRef)
        || String(row["Workflow Readiness"] || "") !== "export_ready";
    })
    .map((row) => ({
      "Transaction ID": row["Transaction ID"],
      Date: row.Date,
      Vendor: row.Vendor,
      Description: row.Description,
      Category: row.Category,
      "Original Category": row["Original Category"],
      "Category Status": row["Category Status"],
      Amount: row.Amount,
      "Transaction Amount": row["Transaction Amount"],
      "Split Transaction": row["Split Transaction"],
      "Receipt Attached": row["Receipt Attached"],
      "Receipt File Reference": row["Receipt File Reference"],
      "Receipt Verified": row["Receipt Verified"],
      "Receipt Verified At": row["Receipt Verified At"],
      "Receipt Verified By": row["Receipt Verified By"],
      "Workflow Readiness": row["Workflow Readiness"],
      "Readiness Issues": row["Readiness Issues"],
      "Review Status": row["Review Status"],
      "Deduction Status": row["Deduction Status"],
      "Review Note": row["Review Note"],
      "Schedule C Reference": row["Schedule C Reference"],
      "Tax Treatment": row["Tax Treatment"],
      "Tax Note": row["Tax Note"],
      "Source Merchant": row["Source Merchant"],
      "Source Product Number": row["Source Product Number"],
    }));
}

function buildAccountingExcludedReviewRows(indexes){
  return (indexes || [])
    .map((index) => data[index])
    .filter((item) => item?.AccountingExcluded === true)
    .map((item) => ({
      "Transaction ID": item.id || "",
      Date: toExcelDateValue(item.Date),
      Vendor: item.Vendor || "",
      Description: item.Title || "",
      Category: normalizeCategoryName(item.Category || "Uncategorized"),
      "Original Category": "",
      "Category Status": "Waiting for bank match; not in accounting totals",
      Amount: normalizeMoney(item.Amount),
      "Transaction Amount": normalizeMoney(item.Amount),
      "Split Transaction": Array.isArray(item.Splits) && item.Splits.length ? "Yes" : "No",
      "Receipt Attached": item.receipt_url ? "Yes" : "No",
      "Receipt File Reference": item.receipt_url || "",
      "Receipt Verified": item.receipt_verified ? "Yes" : "No",
      "Receipt Verified At": item.receipt_verified_at ? toExcelDateValue(item.receipt_verified_at) : "",
      "Receipt Verified By": item.receipt_verified_by || "",
      "Workflow Readiness": "needs_review",
      "Readiness Issues": "Amazon item is waiting for its matching bank payment and is not yet included in accounting totals.",
      "Review Status": item.ReviewStatus || "",
      "Deduction Status": item.DeductionStatus || "",
      "Review Note": item.ReviewNote || "",
      "Schedule C Reference": "Waiting for bank match",
      "Tax Treatment": "review",
      "Tax Note": "Not included in Detail, category totals, tax buckets, inventory inputs, or COGS until the bank match is confirmed.",
      "Source Merchant": "Amazon Business",
      "Source Product Number": item.AmazonBusinessLineItemKey || "",
    }));
}

function buildUnlinkedSourceReceiptRows(){
  return unlinkedSourceReceiptEvidence
    .filter((row) => isTransactionInActivePeriod(row))
    .map((row) => ({
    "Source Transaction ID": row.id || "",
    "Amazon Business Order ID": row.orderId || "",
    Date: toExcelDateValue(row.date),
    Merchant: row.merchant || "",
    Amount: normalizeMoney(row.amount),
    "Receipt File Reference": row.receipt_url || "",
    "Verified On Bank Record": row.receipt_verified ? "Yes" : "No",
    "Verified At": row.receipt_verified_at ? toExcelDateValue(row.receipt_verified_at) : "",
    Status: "Saved on bank audit record; not linked to or inherited by Amazon item records.",
    }));
}

function formatWorksheetNumbers(ws, amountColumnIndexes = []){
  const range = XLSX.utils.decode_range(ws["!ref"] || "A1:A1");
  const dateColumnIndexes = getWorksheetColumnIndexes(ws, ["Date", "Receipt Verified At"]);

  for(let r = 1; r <= range.e.r; r++){
    dateColumnIndexes.forEach((columnIndex) => {
      const dateCellAddress = XLSX.utils.encode_cell({ r, c: columnIndex });
      const dateCell = ws[dateCellAddress];
      if(dateCell && dateCell.t === "d"){
        const headerAddress = XLSX.utils.encode_cell({ r: 0, c: columnIndex });
        dateCell.z = String(ws[headerAddress]?.v || "") === "Date"
          ? "yyyy-mm-dd"
          : "yyyy-mm-dd hh:mm";
      }
    });

    amountColumnIndexes.forEach((columnIndex) => {
      const amountCellAddress = XLSX.utils.encode_cell({ r, c: columnIndex });
      const amountCell = ws[amountCellAddress];
      if(amountCell){
        amountCell.t = "n";
        amountCell.z = "0.00";
      }
    });
  }
}

function getWorksheetColumnIndexes(ws, headers){
  const wanted = new Set((headers || []).map((header) => String(header || "")));
  const range = XLSX.utils.decode_range(ws["!ref"] || "A1:A1");
  const indexes = [];

  for(let c = range.s.c; c <= range.e.c; c++){
    const address = XLSX.utils.encode_cell({ r: range.s.r, c });
    const cell = ws[address];
    if(cell && wanted.has(String(cell.v || ""))){
      indexes.push(c);
    }
  }

  return indexes;
}

function exportCurrentCategoryBreakdown(){
  if(!currentCategoryBreakdownRows.length) return;

  const rows = currentCategoryBreakdownRows.map(({ index: _index, ...row }) => row);

  const ws = XLSX.utils.json_to_sheet(rows, { UTC: true });
  const range = XLSX.utils.decode_range(ws["!ref"] || "A1:A1");
  const dateColumnIndexes = getWorksheetColumnIndexes(ws, ["Date", "Receipt Verified At"]);

  for(let r = 1; r <= range.e.r; r++){
    dateColumnIndexes.forEach((columnIndex) => {
      const dateCellAddress = XLSX.utils.encode_cell({ r, c: columnIndex });
      const dateCell = ws[dateCellAddress];
      if(dateCell && dateCell.t === "d"){
        const headerAddress = XLSX.utils.encode_cell({ r: 0, c: columnIndex });
        dateCell.z = String(ws[headerAddress]?.v || "") === "Date"
          ? "yyyy-mm-dd"
          : "yyyy-mm-dd hh:mm";
      }
    });
  }
  formatWorksheetNumbers(
    ws,
    getWorksheetColumnIndexes(ws, ["Transaction Amount", "Amount"])
  );

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Review Detail");
  const today = new Date().toISOString().slice(0, 10);
  const filename = `${toExportFileSlug(currentCategoryBreakdownName)}-review-detail-${today}.xlsx`;
  XLSX.writeFile(wb, filename, { cellDates: true });
}

function scrollTransactionCardIntoView(){
  window.requestAnimationFrame(() => {
    document.getElementById("transactionReviewPanel")?.scrollIntoView({
      behavior: "smooth",
      block: "start",
    });
  });
}

function getTransactionIndexById(transactionId){
  const normalizedId = String(transactionId || "");
  if(!normalizedId) return -1;
  return data.findIndex((item) => String(item?.id || "") === normalizedId);
}

function jumpToTransactionById(transactionId){
  const targetIndex = getTransactionIndexById(transactionId);
  if(targetIndex < 0){
    showToast("That purchase changed while this list was open. Refresh and try again.");
    return;
  }
  if(!getReportIndexes().includes(targetIndex)){
    showToast("That purchase is outside the current book period.");
    return;
  }
  jumpToItem(targetIndex);
}

function jumpToItem(index){
  const targetIndex = Number(index);
  if(!Number.isInteger(targetIndex) || !data[targetIndex]){
    showToast("That purchase is no longer available. Refresh and try again.");
    return;
  }

  showOnlyUncategorized = false;
  activeTransactionTypeFilter = "all";
  const transactionTypeInput = document.getElementById("transactionFilter");
  if(transactionTypeInput) transactionTypeInput.value = "all";
  const toggleBtn = document.getElementById("filterToggle");
  if(toggleBtn) toggleBtn.innerText = "Show Only Uncategorized";
  const clearSearchButton = document.getElementById("clearSearchBtn");
  if(clearSearchButton) clearSearchButton.style.display = "none";

  currentIndex = targetIndex;
  if(AppState.isModalOpen) closeModal();
  showAppView("review");
  updateProgress();
  showCard();
  updateDateFilterSummary();
  scrollTransactionCardIntoView();
}

/* Modal Controls */

const modalSwipeState = {
  startY: 0,
  startX: 0,
  startTime: 0,
  lastY: 0,
  lastTime: 0,
  dragY: 0,
  tracking: false,
  lockedToScroll: false,
  activeScroller: null,
  startedInHeader: false
};

const MODAL_SWIPE_DISTANCE_PX = 140;
const MODAL_SWIPE_VELOCITY_PX_PER_MS = 0.9;
const MODAL_SWIPE_MIN_DRAG_PX = 18;
const MODAL_SWIPE_RESISTANCE = 0.42;

function getScrollableParent(target, limitEl){
  let node = target;
  while(node && node !== limitEl){
    if(node.scrollHeight > node.clientHeight){
      const style = window.getComputedStyle(node);
      if(style.overflowY === 'auto' || style.overflowY === 'scroll') return node;
    }
    node = node.parentElement;
  }
  return modalContent;
}

function resetModalSheetStyles(sheet){
  sheet.style.transition = '';
  sheet.style.transform = '';
  sheet.style.opacity = '';
}

function animateModalSnapBack(sheet){
  sheet.style.transition = 'transform 280ms cubic-bezier(.22,.61,.36,1), opacity 220ms ease';
  sheet.style.transform = 'translateY(0) scale(1)';
  sheet.style.opacity = '1';
  window.setTimeout(() => {
    if(modalOverlay.classList.contains('isOpen')) resetModalSheetStyles(sheet);
  }, 300);
}

function animateModalCloseFromSwipe(sheet){
  const fromY = Math.max(modalSwipeState.dragY, 0);
  const endY = Math.max(window.innerHeight, sheet.getBoundingClientRect().height + 120);
  sheet.style.transition = 'transform 220ms cubic-bezier(.2,.8,.2,1), opacity 200ms ease';
  sheet.style.transform = `translateY(${fromY}px) scale(1)`;
  sheet.style.opacity = String(Math.max(0.55, 1 - (fromY / 500)));
  requestAnimationFrame(() => {
    sheet.style.transform = `translateY(${endY}px) scale(1)`;
    sheet.style.opacity = '0';
  });
  window.setTimeout(() => {
    resetModalSheetStyles(sheet);
    dismissModalToContext();
  }, 220);
}

function openModal(zIndex = 9999){
  invalidateModalAsyncTasks();
  if(modalTitle.innerText !== "AI Categorization") cancelActiveAiRequest();
  modalTriggerElement = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  modalOverlay.style.display = "flex";
  modalOverlay.style.zIndex = zIndex;
  modalOverlay.classList.add("isOpen");
  modalOverlay.setAttribute("aria-hidden", "false");
  document.body.style.overflow = "hidden";
  initModalSwipeClose();
  window.setTimeout(() => {
    const focusTarget = getFocusableElements(modalContent)[0]
      || document.querySelector(".modalBox");
    focusTarget?.focus?.();
  }, 0);
}

function closeModal(){
  invalidateModalAsyncTasks();
  cancelActiveAiRequest();
  modalOverlay.classList.remove("isOpen");
  modalOverlay.style.display = "none";
  modalOverlay.setAttribute("aria-hidden", "true");
  modalOverlay.style.zIndex = 9999; // reset to default
  modalContent.innerHTML = "";
  document.body.style.overflow = "";
  closeNumericKeypad(true, false);
  modalBackAction = null;
  const sheet = document.querySelector('.modalBox');
  if(sheet) resetModalSheetStyles(sheet);
  const focusTarget = modalTriggerElement;
  modalTriggerElement = null;
  focusTarget?.focus?.();
}

function initModalSwipeClose(){
  const sheet = document.querySelector('.modalBox');
  if(!sheet || sheet.dataset.swipeBound) return;
  sheet.dataset.swipeBound = 'true';

  sheet.addEventListener('touchstart', (e) => {
    if(e.touches.length !== 1) return;
    const t = e.touches[0];
    modalSwipeState.startY = t.clientY;
    modalSwipeState.startX = t.clientX;
    modalSwipeState.startTime = performance.now();
    modalSwipeState.lastY = t.clientY;
    modalSwipeState.lastTime = modalSwipeState.startTime;
    modalSwipeState.dragY = 0;
    modalSwipeState.tracking = true;
    const sheetRect = sheet.getBoundingClientRect();
    modalSwipeState.startedInHeader = !!e.target.closest(".modalDragHandle") || (t.clientY - sheetRect.top) <= 110;
    modalSwipeState.activeScroller = getScrollableParent(e.target, sheet);
    modalSwipeState.lockedToScroll = (modalSwipeState.activeScroller?.scrollTop || 0) > 0 || !modalSwipeState.startedInHeader;
  }, { passive: true });

  sheet.addEventListener('touchmove', (e) => {
    if(!modalSwipeState.tracking || e.touches.length !== 1) return;

    const t = e.touches[0];
    const dy = t.clientY - modalSwipeState.startY;
    const dx = Math.abs(t.clientX - modalSwipeState.startX);

    modalSwipeState.lastY = t.clientY;
    modalSwipeState.lastTime = performance.now();

    if(dx > Math.abs(dy)) return;
    if(dy <= 0) return;

    if(!modalSwipeState.startedInHeader) return;
    const scrollerTop = (modalSwipeState.activeScroller?.scrollTop || 0) <= 0;
    if(modalSwipeState.lockedToScroll || !scrollerTop) return;

    if(dy < MODAL_SWIPE_MIN_DRAG_PX) return;

    e.preventDefault();
    modalSwipeState.dragY = dy * MODAL_SWIPE_RESISTANCE;
    sheet.style.transition = 'none';
    sheet.style.transform = `translateY(${modalSwipeState.dragY}px) scale(1)`;
    sheet.style.opacity = String(Math.max(0.78, 1 - (modalSwipeState.dragY / 700)));
  }, { passive: false });

  sheet.addEventListener('touchend', () => {
    if(!modalSwipeState.tracking) return;

    const totalDy = modalSwipeState.lastY - modalSwipeState.startY;
    const totalDt = Math.max(modalSwipeState.lastTime - modalSwipeState.startTime, 1);
    const velocityY = totalDy / totalDt;

    const shouldClose =
      modalSwipeState.dragY >= MODAL_SWIPE_DISTANCE_PX ||
      (totalDy >= MODAL_SWIPE_MIN_DRAG_PX && velocityY >= MODAL_SWIPE_VELOCITY_PX_PER_MS);

    if(shouldClose){
      animateModalCloseFromSwipe(sheet);
    } else if(modalSwipeState.dragY > 0){
      animateModalSnapBack(sheet);
    }

    modalSwipeState.tracking = false;
    modalSwipeState.lockedToScroll = false;
    modalSwipeState.activeScroller = null;
    modalSwipeState.startedInHeader = false;
    modalSwipeState.dragY = 0;
  }, { passive: true });

  sheet.addEventListener('touchcancel', () => {
    if(modalSwipeState.dragY > 0) animateModalSnapBack(sheet);
    modalSwipeState.tracking = false;
    modalSwipeState.lockedToScroll = false;
    modalSwipeState.activeScroller = null;
    modalSwipeState.startedInHeader = false;
    modalSwipeState.dragY = 0;
  }, { passive: true });
}

modalOverlay.addEventListener("click",function(e){
if(e.target===modalOverlay) dismissModalToContext();
});

document.addEventListener("keydown",function(e){
  const categoryInfoOverlay = [...document.querySelectorAll(".categoryInfoOverlay")].at(-1);
  if(categoryInfoOverlay){
    if(e.key === "Escape"){
      e.preventDefault();
      e.stopPropagation();
      window.closeCategoryInfo?.();
      return;
    }
    trapKeyboardFocus(e, categoryInfoOverlay);
    return;
  }

  const splitPickerOverlay = [...document.querySelectorAll(".splitCategoryPickerOverlay")].at(-1);
  if(splitPickerOverlay){
    if(e.key === "Escape"){
      e.preventDefault();
      e.stopPropagation();
      splitPickerOverlay.querySelector(".splitCategoryPickerClose")?.click?.();
      return;
    }
    trapKeyboardFocus(e, splitPickerOverlay);
    return;
  }

  if(keypadOverlay?.classList.contains("open")){
    if(e.key === "Escape"){
      e.preventDefault();
      e.stopPropagation();
      cancelNumericKeypad();
      return;
    }
    trapKeyboardFocus(e, keypadOverlay);
    return;
  }

  if(e.key === "Escape" && modalOverlay.classList.contains("isOpen")){
    e.preventDefault();
    dismissModalToContext();
    return;
  }
  if(!modalOverlay.classList.contains("isOpen")) return;
  trapKeyboardFocus(e, modalOverlay);
});

/* Show Card */

function showCard(){
  const lineItemsSection = document.getElementById("lineItemsSection");

  if(!data.length){
    cardTitle.innerText = "No Transactions";
    cardMeta.innerHTML = `<div class="emptyState">Connect a data source or create a transaction to begin.</div>`;
    splitSummary.innerHTML = "";
    if(lineItemsSection) lineItemsSection.hidden = true;
    currentCategory.innerText = "";
    document.getElementById("categoryButtons").innerHTML = "";
    const resetButton = document.getElementById("resetSplitsBtn");
    if(resetButton) resetButton.style.display = "none";
    const positionIndicator = document.getElementById("positionIndicator");
    positionIndicator.innerText = "";
    positionIndicator.removeAttribute("aria-label");
    updateReviewDashboard();
    return;
  }

  const visible = getVisibleIndexes();

  if(visible.length === 0){
    cardTitle.innerText = "No Transactions Found";
    cardMeta.innerHTML = `<div class="emptyState">Nothing matches the current filters. Clear or change a filter to continue.</div>`;
    splitSummary.innerHTML = "";
    if(lineItemsSection) lineItemsSection.hidden = true;
    currentCategory.innerText = "";
    document.getElementById("categoryButtons").innerHTML = "";
    const resetButton = document.getElementById("resetSplitsBtn");
    if(resetButton) resetButton.style.display = "none";
    const positionIndicator = document.getElementById("positionIndicator");
    positionIndicator.innerText = "";
    positionIndicator.removeAttribute("aria-label");
    updateReviewDashboard();
    return;
  }

  if(!visible.includes(currentIndex)){
    currentIndex = visible[0];
  }

  const position = visible.indexOf(currentIndex) + 1;

  const positionIndicator = document.getElementById("positionIndicator");
  positionIndicator.innerText = `${position} / ${visible.length}`;
  positionIndicator.setAttribute(
    "aria-label",
    `Purchase ${position} of ${visible.length}`,
  );

  const item = data[currentIndex];
  const readiness = getReadinessAssessment(item);
  const taxYear = getTransactionBookYear(item);

  // Clean title
  cardTitle.innerText = item.Title || item.Vendor || "Untitled Transaction";

  const sourceLine = item.Source === "amazon_business"
    ? `<br>Source: Amazon Business${item.AmazonBusinessOrderId ? ` - ${escapeHtml(item.AmazonBusinessOrderId)}` : ""}`
    : item.Source
    ? `<br>Source: ${escapeHtml(item.Source)}`
    : "";
  const sourceStatusLine = item.Pending
    ? `<br><strong class="pendingSourceStatus">Source status: Pending settlement</strong>`
    : "";
  const accountingStatusLine = item.AccountingExcluded
    ? `<div class="sourceAccountingHoldCallout"><strong>Waiting for bank match</strong><span>Categorize this Amazon item now. It is not in totals yet and will enter accounting only after the matching payment is confirmed.</span></div>`
    : "";
  const bookYearWarning = taxYear
    ? ""
    : `<div class="bookYearWarning">Purchase date or book year needs review before export.</div>`;
  const readinessReasons = Array.isArray(readiness.reasons)
    ? readiness.reasons.filter(Boolean)
    : [];
  cardMeta.innerHTML =
  `<div class="transactionMeta">
    <div class="transactionStatusRow">
      <span class="readinessBadge ${escapeHtml(readiness.state)}">${escapeHtml(getReadinessLabel(readiness.state))}</span>
    </div>
    ${item.Date ? `Date: ${escapeHtml(item.Date)}<br>` : ""}Amount: $${normalizeMoney(item.Amount).toFixed(2)}${sourceLine}${sourceStatusLine}
    ${bookYearWarning}
    ${accountingStatusLine}
    ${readinessReasons.length ? `
      <details id="currentReadinessDetails" class="readinessDetails">
        <summary>Why this needs attention</summary>
        <div class="readinessReasons">${readinessReasons.map(escapeHtml).join(" • ")}</div>
      </details>
    ` : ""}
  </div>`;

  const hasSplitLines = Array.isArray(item.Splits) && item.Splits.length > 0;
  splitSummary.innerHTML = hasSplitLines ? buildSplitSummaryHTML(item) : "";
  if(lineItemsSection) lineItemsSection.hidden = !hasSplitLines;

  const categoryLabel = hasSplitLines
    ? "Split transaction"
    : normalizeCategoryName(item.Category || "Uncategorized");
  const hasInvalidSplitAllocation = item.Splits?.length
    && item.Splits.some((split) => !Domain?.isValidSplitAllocation?.(split));
  const itemTreatments = hasInvalidSplitAllocation
    ? ["review"]
    : item.Splits?.length
    ? [...new Set(item.Splits.map((split) => getCategoryTaxMetadata(split.Category, item).tax_treatment))]
    : [getCategoryTaxMetadata(item.Category || "Needs Review", item).tax_treatment];
  const treatmentSummary = itemTreatments.length > 1
    ? "Mixed treatment"
    : itemTreatments[0] === "inventory"
      ? "Inventory / later COGS — not current expense"
      : itemTreatments[0] === "expense"
        ? "Current expense"
        : "Needs tax review";
  const treatmentClass = itemTreatments.length > 1 ? "review" : (itemTreatments[0] || "review");

  currentCategory.innerHTML = `
    <div class="currentCategoryRow">
      <span class="currentCategoryBadge">Category: ${escapeHtml(categoryLabel)}</span>
      <span class="currentTaxTreatmentBadge ${escapeHtml(treatmentClass)}">${escapeHtml(treatmentSummary)}</span>
    </div>
  `;
  const resetButton = document.getElementById("resetSplitsBtn");
  if(resetButton) resetButton.style.display = hasSplitLines ? "block" : "none";
  renderCategories(item, readiness);
  updateReviewDashboard();
}

/* Totals */

function updateTotals(){

  let totalsObj = {};

  // Build totals object dynamically from categories (stored in cents)
  categories.forEach(c => totalsObj[c.name] = 0);

  const visible = getReportIndexes();

  visible.forEach(i => {

    const d = data[i];
    if(d.AccountingExcluded === true) return;

    const addAmount = (cat, amount) => {
      cat = getReportCategoryName(cat);

      const cents = Math.round(normalizeMoney(amount) * 100);

      if(totalsObj[cat] != null){
        totalsObj[cat] += cents;
      }
    };

    // Handle splits
    if(d.Splits && d.Splits.length){

      const invalidSplitAllocation = d.Splits.some((split) =>
        !Domain?.isValidSplitAllocation?.(split)
      );
      if(invalidSplitAllocation){
        addAmount("Needs Review", d.Amount);
      }else{
        d.Splits.forEach(s => {
          addAmount(s.Category, s.Amount);
        });

        const splitBalance = Domain?.calculateSplitBalance
          ? Domain.calculateSplitBalance(d.Amount, d.Splits)
          : null;
        if(splitBalance?.balanceCents){
          addAmount("Needs Review", Domain.centsToAmount(splitBalance.balanceCents));
        }
      }

    } else {

      addAmount(d.Category, d.Amount);

    }

  });

  // Render totals UI
  totals.innerHTML = "";

  const nonZeroCategories = Object.keys(totalsObj).filter((category) => totalsObj[category] !== 0);
  if(!nonZeroCategories.length){
    totals.innerHTML = `<div class="emptyState">No transaction amounts in the current report period.</div>`;
    return;
  }

  const categoryRows = nonZeroCategories.map((category) => {
    const metadata = getCategoryTaxMetadata(category);
    return {
      category,
      metadata,
      treatment: ["expense", "inventory"].includes(metadata.tax_treatment)
        ? metadata.tax_treatment
        : "review",
      totalCents: totalsObj[category],
    };
  });
  const groupDefinitions = [
    {
      treatment: "expense",
      title: "Operating expenses",
      description: "Current-expense categories",
    },
    {
      treatment: "inventory",
      title: "Inventory / COGS inputs",
      description: "Not operating expenses — inputs to the final COGS calculation",
    },
    {
      treatment: "review",
      title: "Needs tax review",
      description: "Not included in the operating-expense total until resolved",
    },
  ];

  totals.innerHTML = groupDefinitions.map((group) => {
    const rows = categoryRows.filter((row) => row.treatment === group.treatment);
    if(!rows.length) return "";
    const groupTotalCents = rows.reduce((sum, row) => sum + row.totalCents, 0);
    return `
      <section class="totalsGroup ${escapeHtml(group.treatment)}" aria-label="${escapeHtml(group.title)}">
        <div class="totalsGroupHeader">
          <span>
            <strong>${escapeHtml(group.title)}</strong>
            <small>${escapeHtml(group.description)}</small>
          </span>
          <strong>$${(groupTotalCents / 100).toFixed(2)}</strong>
        </div>
        <div class="totalsGroupRows">
          ${rows.map((row) => `
            <button type="button" class="totalRow" onclick="showCategoryBreakdown(${htmlJsString(row.category)})">
              <span>
                ${escapeHtml(row.category)}
                <span class="totalsTreatmentLabel ${escapeHtml(row.treatment)}">${escapeHtml(getTaxCrosswalkStatus(row.category, row.metadata).label)}</span>
              </span>
              <span>$${(row.totalCents / 100).toFixed(2)}</span>
            </button>
          `).join("")}
        </div>
      </section>
    `;
  }).join("");

}

/* Progress */

function isTransactionFullyCategorized(item){
  if(!item) return false;
  if(Array.isArray(item.Splits) && item.Splits.length){
    return item.Splits.every((split) => {
      const category = normalizeCategoryName(split?.Category || "Needs Review");
      return Boolean(String(split?.Category || "").trim()) && category !== "Needs Review";
    });
  }
  const category = normalizeCategoryName(item.Category || "Needs Review");
  return Boolean(String(item.Category || "").trim()) && category !== "Needs Review";
}

function updateProgress(){
  const visible = getVisibleIndexes();
  const rows = visible.map((index) => data[index]);
  const summary = Domain?.summarizeQueue
    ? Domain.summarizeQueue(rows, {
        requireReceipt: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
        requireReceiptVerification: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
      })
    : null;
  const total = rows.length;
  const ready = summary?.counts?.export_ready || 0;
  const attention = Math.max(0, total - ready);
  const percent = total ? Math.round((ready / total) * 100) : 0;
  progressBar.style.width = `${percent}%`;
  progressBar.setAttribute("aria-valuenow", String(percent));
  progressText.innerText = `${ready} ready to export • ${attention} need attention`;
  updateReviewDashboard();
}

function updateReviewDashboard(){
  const container = document.getElementById("reviewQueueSummary");
  if(!container || !Domain?.summarizeQueue) return;
  const disclosure = document.getElementById("reviewQueueDisclosure");
  const disclosureWasOpen = disclosure?.open === true;

  const indexes = getReportIndexes();
  const rows = indexes.map((index) => data[index]);
  const summary = Domain.summarizeQueue(rows, {
    requireReceipt: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
    requireReceiptVerification: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
  });
  const unverifiedReceipts = rows.filter((item) =>
    !item.AccountingExcluded && item.receipt_url && !item.receipt_verified
  ).length;
  const ready = summary.counts.export_ready || 0;
  const attention = Math.max(0, summary.totalCount - ready);
  const compactSummary = document.getElementById("reviewQueueSummaryCompact");
  if(compactSummary){
    compactSummary.textContent = `${ready} ready • ${attention} need attention`;
  }
  const primaryButtons = [
    ["needs_review", "Needs review", summary.counts.needs_review],
    ["without_receipt", "Missing receipts", summary.receiptMissingCount],
    ["export_ready", "Export ready", summary.counts.export_ready],
  ];
  const secondaryButtons = [
    ["uncategorized", "Uncategorized", summary.counts.unprocessed],
    ["draft_split", "Draft splits", summary.counts.draft_split],
    ["unreconciled_source", "Amazon bank-match queue", summary.accountingExcludedCount],
    ["receipt_unverified", "Unverified receipts", unverifiedReceipts],
  ];
  const renderQueueButton = ([filter, label, count]) => `
    <button type="button" class="queueSummaryButton ${activeTransactionTypeFilter === filter ? "active" : ""}" aria-pressed="${activeTransactionTypeFilter === filter}" onclick="setReviewQueueFilter('${filter}')">
      <strong>${count}</strong><span>${escapeHtml(label)}</span>
    </button>
  `;
  const secondaryFilterIsActive = secondaryButtons.some(
    ([filter]) => activeTransactionTypeFilter === filter,
  );

  container.innerHTML = `
    <div class="queueSummaryHeader">
      <div>
        <span class="sectionLabel">Current review period</span>
        <strong>${summary.totalCount} purchases</strong>
      </div>
      ${activeTransactionTypeFilter !== "all" ? `<button type="button" class="clearQueueFilter" onclick="setReviewQueueFilter('all')">Clear queue filter</button>` : ""}
    </div>
    <div class="queueSummaryGrid">
      ${primaryButtons.map(renderQueueButton).join("")}
    </div>
    <details class="queueStatusDetails"${secondaryFilterIsActive ? " open" : ""}>
      <summary class="queueStatusSummary">More queue statuses</summary>
      <div class="queueSummaryGrid secondaryQueueSummaryGrid">
        ${secondaryButtons.map(renderQueueButton).join("")}
      </div>
    </details>
  `;

  if(disclosure){
    disclosure.open = disclosureWasOpen || activeTransactionTypeFilter !== "all";
  }
}

function setReviewQueueFilter(filter){
  activeTransactionTypeFilter = filter || "all";
  const select = document.getElementById("transactionFilter");
  if(select && [...select.options].some((option) => option.value === activeTransactionTypeFilter)){
    select.value = activeTransactionTypeFilter;
  } else if(select) {
    select.value = "all";
  }
  currentIndex = getVisibleIndexes()[0] ?? 0;
  updateProgress();
  showCard();
  updateDateFilterSummary();
}

/* Export */

function buildInventoryInputRows(rows){
  const grouped = new Map();
  rows
    .filter((row) => row["Tax Treatment"] === "inventory")
    .forEach((row) => {
      const year = row["Book Year (from transaction date)"] || "Review year";
      const bucket = row["Inventory Cost Bucket"] || "unassigned_inventory_cost";
      const key = `${year}::${bucket}::${row.Category}`;
      if(!grouped.has(key)){
        grouped.set(key, {
          "Book Year (from transaction date)": year,
          "Inventory Cost Bucket": bucket,
          Category: row.Category,
          "COGS Rollforward Input": row["COGS Rollforward Input"],
          Amount: 0,
          "Current Expense": "No",
          Status: "Inventory / COGS input — final COGS not yet calculated",
        });
      }
      grouped.get(key).Amount += normalizeMoney(row.Amount);
    });

  return [...grouped.values()]
    .map((row) => ({ ...row, Amount: Number(row.Amount.toFixed(2)) }))
    .sort((left, right) =>
      String(left["Book Year (from transaction date)"]).localeCompare(String(right["Book Year (from transaction date)"]))
      || String(left["Inventory Cost Bucket"]).localeCompare(String(right["Inventory Cost Bucket"]))
    );
}

function buildCogsRollforwardWorksheet(rows){
  const inventoryRows = rows.filter((row) => row["Tax Treatment"] === "inventory");
  const years = [...new Set(inventoryRows.map((row) => row["Book Year (from transaction date)"] || "Review year"))]
    .sort((left, right) => String(left).localeCompare(String(right)));
  const aoa = [
    ["COGS ROLLFORWARD TEMPLATE — not filing-ready until required entries are completed"],
    ["App-categorized inventory purchases are inputs only. Confirm accounting method, beginning inventory, ending inventory, labor, other allocable costs, and tax-year treatment with the tax preparer."],
    [],
    ["Book Year", "Schedule C Part III", "Description", "Amount", "Status"],
  ];
  const formulaRows = [];

  if(!years.length){
    aoa.push(["", "", "No inventory / COGS inputs in this export scope.", "", ""]);
  }

  years.forEach((year) => {
    const yearRows = inventoryRows.filter((row) => (row["Book Year (from transaction date)"] || "Review year") === year);
    const totalForBucket = (bucket) => yearRows
      .filter((row) => row["Inventory Cost Bucket"] === bucket)
      .reduce((sum, row) => sum + normalizeMoney(row.Amount), 0);
    const resale = totalForBucket("resale_merchandise");
    const rawMaterials = totalForBucket("raw_materials");
    const otherInventoryCosts = totalForBucket("product_packaging") + totalForBucket("freight_in");
    const appPurchases = resale + rawMaterials;

    aoa.push([]);
    const line35Row = aoa.length + 1;
    aoa.push([year, "Line 35", "Beginning inventory", "", "Required user entry"]);
    aoa.push([year, "Line 36", "Purchases less personal-use withdrawals — app raw-material and resale inputs", Number(appPurchases.toFixed(2)), "App input; confirm completeness and personal-use withdrawals"]);
    aoa.push([year, "Line 37", "Cost of labor", "", "Enter if applicable"]);
    aoa.push([year, "Line 38", "Other manufacturing materials and supplies", "", "Enter reviewed production supplies if applicable; app raw-material purchases are on line 36"]);
    const line39Row = aoa.length + 1;
    aoa.push([year, "Line 39", "Other costs — app product-packaging and freight-in inputs", Number(otherInventoryCosts.toFixed(2)), "App input; add any other allocable costs"]);
    const line40Row = aoa.length + 1;
    aoa.push([year, "Line 40", "Add lines 35 through 39", "", "Calculated after beginning inventory is entered"]);
    const line41Row = aoa.length + 1;
    aoa.push([year, "Line 41", "Ending inventory", "", "Required user entry"]);
    const line42Row = aoa.length + 1;
    aoa.push([year, "Line 42", "Cost of goods sold", "", "Calculated only after beginning and ending inventory are entered"]);
    formulaRows.push({ line35Row, line39Row, line40Row, line41Row, line42Row });
  });

  const ws = XLSX.utils.aoa_to_sheet(aoa);
  formulaRows.forEach(({ line35Row, line39Row, line40Row, line41Row, line42Row }) => {
    ws[`D${line40Row}`] = { t: "n", f: `IF(D${line35Row}="","",SUM(D${line35Row}:D${line39Row}))`, z: "0.00" };
    ws[`D${line42Row}`] = { t: "n", f: `IF(OR(D${line40Row}="",D${line41Row}=""),"",D${line40Row}-D${line41Row})`, z: "0.00" };
  });
  ws["!cols"] = [{ wch: 13 }, { wch: 22 }, { wch: 64 }, { wch: 16 }, { wch: 42 }];
  return ws;
}

function exportExcel(){
  if(!Domain?.summarizeQueue){
    showToast("Readiness rules are unavailable. Reload before exporting.");
    return;
  }
  const indexes = getReportIndexes();
  if(!indexes.length){
    showToast("There are no transactions in the current report period.");
    return;
  }

  const rows = indexes.map((index) => data[index]);
  const summary = Domain.summarizeQueue(rows, {
    requireReceipt: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
    requireReceiptVerification: RECEIPT_VERIFICATION_REQUIRED_FOR_EXPORT,
  });
  const ready = summary.counts.export_ready || 0;
  const notReady = summary.totalCount - ready;
  const inventoryAmount = Domain.centsToAmount(summary.treatmentTotalsCents.inventory_asset_until_sold || 0);

  modalTitle.innerText = "Export Preflight";
  modalContent.innerHTML = `
    <div class="exportPreflight">
      <p><strong>${summary.totalCount}</strong> purchases are in the current report period.</p>
      <div class="exportPreflightGrid">
        <div><strong>${ready}</strong><span>Export ready</span></div>
        <div><strong>${notReady}</strong><span>Still needs work</span></div>
        <div><strong>${Utils.money(inventoryAmount)}</strong><span>Inventory / COGS inputs</span></div>
      </div>
      <div class="inventoryCogsCallout">
        <strong>Inventory is not a current expense.</strong>
        <span>It is listed separately; provisional COGS still requires confirmed beginning inventory, ending inventory, and other applicable costs.</span>
      </div>
      ${summary.accountingExcludedCount ? `
        <div class="sourceAccountingHoldCallout">
          <strong>${summary.accountingExcludedCount} Amazon item${summary.accountingExcludedCount === 1 ? "" : "s"} in the bank-match queue</strong>
          <span>They stay visible on Review Items but do not enter accounting sheets until matched, preventing the bank payment and item from both being counted.</span>
        </div>
      ` : ""}
      ${notReady ? `<p class="preflightWarning">The full-scope workbook will include unresolved purchases on the Review Items sheet. Use “ready only” if you want a clean operational handoff.</p>` : ""}
      <div class="exportPreflightActions">
        <button type="button" class="aiPrimaryBtn touchButton" onclick="confirmExportExcel('ready')" ${ready ? "" : "disabled"}>Export ${ready} ready purchase${ready === 1 ? "" : "s"}</button>
        <button type="button" class="aiSecondaryBtn touchButton" onclick="confirmExportExcel('scope')">Export full scope with review items</button>
        <button type="button" class="aiMutedBtn touchButton" onclick="closeModal()">Cancel</button>
      </div>
    </div>
  `;
  openModal();
}

function confirmExportExcel(mode = "scope"){
  const indexes = getReportIndexes().filter((index) =>
    mode !== "ready" || getReadinessAssessment(data[index]).state === "export_ready"
  );
  const accountingIndexes = indexes.filter((index) => data[index]?.AccountingExcluded !== true);
  const accountingExcludedReviewRows = mode === "scope"
    ? buildAccountingExcludedReviewRows(indexes)
    : [];
  const exportRows = buildExportRows(accountingIndexes);
  if(!exportRows.length && !accountingExcludedReviewRows.length){
    showToast(mode === "ready"
      ? "No export-ready purchases are in this scope."
      : "No accounting or review rows are in this scope.");
    return;
  }
const detailWs = XLSX.utils.json_to_sheet(exportRows.length
  ? exportRows
  : [{ Note: "No accounting-included purchases in this scope." }], { UTC: true });
formatWorksheetNumbers(detailWs, getWorksheetColumnIndexes(detailWs, ["Transaction Amount", "Amount"]));

const categorySummaryRows = buildCategorySummaryRows(exportRows);
const summaryByCategoryWs = XLSX.utils.json_to_sheet(categorySummaryRows.length
  ? categorySummaryRows
  : [{ Note: "No accounting-included category totals in this scope." }], { UTC: true });
formatWorksheetNumbers(summaryByCategoryWs, getWorksheetColumnIndexes(summaryByCategoryWs, ["Amount"]));

const taxSummaryRows = buildSummaryRows(exportRows, "Schedule C Reference");
const summaryByTaxWs = XLSX.utils.json_to_sheet(taxSummaryRows.length
  ? taxSummaryRows
  : [{ Note: "No accounting-included tax totals in this scope." }], { UTC: true });
formatWorksheetNumbers(summaryByTaxWs, getWorksheetColumnIndexes(summaryByTaxWs, ["Amount"]));

const reviewRows = [
  ...buildReviewRows(exportRows),
  ...accountingExcludedReviewRows,
];
const reviewWs = XLSX.utils.json_to_sheet(reviewRows.length ? reviewRows : [{ Note: "No review items." }], { UTC: true });
if(reviewRows.length) formatWorksheetNumbers(reviewWs, getWorksheetColumnIndexes(reviewWs, ["Amount", "Transaction Amount"]));

const inventoryInputRows = buildInventoryInputRows(exportRows);
const inventoryInputsWs = XLSX.utils.json_to_sheet(inventoryInputRows.length
  ? inventoryInputRows
  : [{ Note: "No inventory / COGS inputs in this export scope." }], { UTC: true });
if(inventoryInputRows.length) formatWorksheetNumbers(inventoryInputsWs, getWorksheetColumnIndexes(inventoryInputsWs, ["Amount"]));

const cogsRollforwardWs = buildCogsRollforwardWorksheet(exportRows);
const unlinkedReceiptRows = mode === "scope"
  ? buildUnlinkedSourceReceiptRows()
  : [];
const unlinkedReceiptsWs = unlinkedReceiptRows.length
  ? XLSX.utils.json_to_sheet(unlinkedReceiptRows, { UTC: true })
  : null;
if(unlinkedReceiptsWs){
  formatWorksheetNumbers(
    unlinkedReceiptsWs,
    getWorksheetColumnIndexes(unlinkedReceiptsWs, ["Amount"]),
  );
}

const wb = XLSX.utils.book_new();
wb.Workbook = {
  ...(wb.Workbook || {}),
  CalcPr: { fullCalcOnLoad: true, forceFullCalc: true },
};
XLSX.utils.book_append_sheet(wb, detailWs, "Detail");
XLSX.utils.book_append_sheet(wb, summaryByCategoryWs, "By Category");
XLSX.utils.book_append_sheet(wb, summaryByTaxWs, "By Tax Bucket");
XLSX.utils.book_append_sheet(wb, inventoryInputsWs, "Inventory Inputs");
XLSX.utils.book_append_sheet(wb, cogsRollforwardWs, "COGS Rollforward");
XLSX.utils.book_append_sheet(wb, reviewWs, "Review Items");
if(unlinkedReceiptsWs){
  XLSX.utils.book_append_sheet(wb, unlinkedReceiptsWs, "Unlinked Receipts");
}
closeModal();
XLSX.writeFile(wb, `tax-categorizer-${mode}-${new Date().toISOString().slice(0, 10)}.xlsx`, { cellDates: true });
announceStatus(`Exported ${accountingIndexes.length} accounting purchase${accountingIndexes.length === 1 ? "" : "s"}${accountingExcludedReviewRows.length ? ` plus ${accountingExcludedReviewRows.length} accounting-excluded review item${accountingExcludedReviewRows.length === 1 ? "" : "s"}` : ""}.`);
}

function buildQaReviewRows(){
  const rows = [];

  getReportIndexes().forEach((index) => {
    const item = data[index];
    const assessment = getReadinessAssessment(item);
    const issues = [...(assessment.reasons || [])];

    if(assessment.state === "draft_split" && assessment.balance && !assessment.balance.isBalanced){
      issues.push(`Draft split balance: ${Utils.money(Domain.centsToAmount(assessment.balance.balanceCents))}`);
    }

    const uniqueIssues = [...new Set(issues)];
    if(!uniqueIssues.length) return;

    rows.push({
      index,
      transactionId: item.id,
      issue: uniqueIssues.join(" • "),
      issueCount: uniqueIssues.length,
      vendor: item.Vendor || item.Title || "",
      amount: normalizeMoney(item.Amount),
      date: item.Date || "",
    });
  });

  rows.sort((left, right) => {
    if(right.issueCount !== left.issueCount) return right.issueCount - left.issueCount;
    return String(left.date || "").localeCompare(String(right.date || ""));
  });

  return rows;
}

function openQaReviewModal(){
  const rows = buildQaReviewRows();
  modalTitle.innerText = "Review Issues";

  if(!rows.length){
    modalContent.innerHTML = `<div style="padding:10px;" class="small">No current QA review items.</div>`;
    openModal();
    return;
  }

  modalContent.innerHTML = `
    <div style="padding:10px;" class="small">
      Reviewing <strong>${rows.length}</strong> transaction${rows.length === 1 ? "" : "s"} within the current report period.
    </div>
    ${rows.map((row) => `
    <button type="button" class="modalItem" onclick="jumpToTransactionById(${htmlJsString(row.transactionId)})">
      <strong>${escapeHtml(row.issue)}</strong><br>
      ${row.date ? `<span class="small">${escapeHtml(row.date)}</span><br>` : ""}
      ${escapeHtml(row.vendor)}<br>
      <span class="small">${Utils.money(row.amount)}</span>
    </button>
  `).join("")}
  `;
  openModal();
}

async function connectBank() {

  const res = await fetch(
    edgeFunctionUrl("create-link-token"),
    {
      method: "POST",
      headers: await getAuthHeaders()
    }
  );

  const linkData = await res.json();

  if (!linkData.link_token) {
    alert("Failed to create link token");
    console.error(linkData);
    return;
  }

  const handler = Plaid.create({
    token: linkData.link_token,

    onSuccess: async (public_token) => {

      // Exchange token
      const exchangeRes = await fetch(
        edgeFunctionUrl("exchange-token"),
        {
          method: "POST",
          headers: await getAuthHeaders(),
          body: JSON.stringify({ public_token })
        }
      );

      const exchangeData = await exchangeRes.json();

      if (!exchangeRes.ok) {
        console.error(exchangeData);
        alert("Token exchange failed");
        return;
      }

      await loadTransactions();

      const importLabel = typeof exchangeData.imported === "number"
        ? ` Imported: ${exchangeData.imported}.`
        : "";
      const removedLabel = typeof exchangeData.removed === "number" && exchangeData.removed > 0
        ? ` Plaid marked inactive: ${exchangeData.removed} (saved in source history; not deleted).`
        : "";
      const repairedLabel = exchangeData.webhook_updated === true
        ? " Webhook repaired."
        : "";
      const repairErrorLabel = exchangeData.webhook_error
        ? ` Webhook repair error: ${exchangeData.webhook_error}.`
        : "";
      const syncErrors = Array.isArray(exchangeData.sync_errors)
        ? exchangeData.sync_errors
        : [];
      const initialSyncIncomplete = exchangeData.success === false
        || exchangeData.partial_failure === true
        || exchangeData.complete === false
        || syncErrors.length > 0;

      if(initialSyncIncomplete){
        console.error("Bank connected with an incomplete initial sync:", syncErrors);
        alert(`Bank connected, but the initial transaction sync is incomplete.${importLabel}${removedLabel}${repairedLabel}${repairErrorLabel} Use Sync Plaid to retry before exporting.`);
        showToast("Bank connected; initial sync needs another attempt before export.");
        announceStatus(`Bank connected. Initial transaction sync incomplete${syncErrors.length ? ` for ${syncErrors.length} account${syncErrors.length === 1 ? "" : "s"}` : ""}.`);
        return;
      }

      alert(`Bank connected and transactions synced.${importLabel}${removedLabel}${repairedLabel}${repairErrorLabel}`);
    },

    onExit: function(err) {
      if (err) console.log("Plaid exit error:", err);
    }
  });

  handler.open();
}

function getAIContextMemoryKey(item = data[currentIndex]){
  const transactionKey = item?.id
    || [item?.Date, item?.Title, item?.Vendor, item?.Amount, currentIndex].map(value => String(value || "")).join("|");

  if(aiContext?.type === "detected-receipt-item"){
    return `${transactionKey}:receipt-item:${aiContext.itemNumber || ""}`;
  }

  return `${transactionKey}:transaction`;
}

async function askAI(){
  cancelActiveAiRequest();
  const item = data[currentIndex];
  if(!item){
    showToast("Select or create a transaction before asking AI.");
    return;
  }
  const bookYear = getTransactionBookYear(item);
  const contextKey = getAIContextMemoryKey(item);
  const resolvedProduct = aiContext?.type === "detected-receipt-item"
    ? (SplitState.detectedResolvedProducts?.[aiContext.itemNumber] || null)
    : null;
  const rememberedInput = aiLastContextKey === contextKey
    && aiLastUserInput
    && !/Follow-up question:/i.test(aiLastUserInput)
    ? aiLastUserInput
    : "";
  const contextPrompt = aiContext?.type === "detected-receipt-item"
    ? `<div class="small" style="margin-bottom:8px;padding:8px;border:1px solid var(--border);border-radius:8px;background:var(--panel-alt);">
        Line item <strong>${escapeHtml(resolvedProduct?.product_name || aiContext.itemNumber)}</strong>
        <br><code>${escapeHtml(aiContext.itemNumber)}</code>${Number.isFinite(aiContext.amount) ? ` • ${Utils.money(aiContext.amount)}` : ""}
      </div>`
    : "";

  // STEP 1: Ask user for context FIRST
  modalTitle.innerText = "AI Categorization";

  modalContent.innerHTML = `
    <div class="aiRequestPanel">
      ${contextPrompt}

      <div class="aiTaxYearPill">${bookYear ? `Book year suggestion ${bookYear} — filing year not determined` : "Book year needs review — filing year not determined"}</div>

      <div class="aiQuestionLabel">
        <strong>What was this purchase for?</strong>
      </div>

      <textarea id="aiUserInput" class="aiContextTextarea" placeholder="Example: we bought coffee for volunteers while they worked, packaging supplies for products, or finished goods for resale.">${escapeHtml(rememberedInput)}</textarea>

      <button class="aiPrimaryBtn touchButton" onclick="submitAIRequest()">
        Ask AI
      </button>

    </div>
  `;

  openModal();
}

async function submitAIRequest(options = {}){

  const item = data[currentIndex];
  const bookYear = getTransactionBookYear(item);
  const contextKey = getAIContextMemoryKey(item);
  const inputEl = document.getElementById("aiUserInput");
  const userInput = String(options.userInput ?? inputEl?.value ?? "").trim();

  if(!userInput){
    alert("Please enter a quick description.");
    return;
  }
  cancelActiveAiRequest();
  const requestId = ++aiRequestSequence;
  const requestController = new AbortController();
  activeAiRequestId = requestId;
  activeAiAbortController = requestController;
  aiLastContextKey = contextKey;
  aiLastUserInput = userInput;

  modalContent.innerHTML = `
    <div style="padding:10px;">
      <strong>${options.isFollowUp ? "Updating recommendation..." : "Analyzing transaction..."}</strong>
    </div>
  `;

  try {

    const response = await fetch(
      edgeFunctionUrl("ask-ai"),
      {
        method: "POST",
        headers: await getAuthHeaders(),
        signal: requestController.signal,
 body: JSON.stringify({
  userInput: userInput,
  taxYear: bookYear,
  categories: categories.map(c => {
    const taxMeta = getCategoryTaxMetadata(c.name);
    return {
      name: c.name,
      description: stripHtml(c.description || ""),
      tax_treatment: taxMeta.tax_treatment,
      tax_year: taxMeta.tax_year,
      tax_group: taxMeta.tax_group,
      deduction_treatment: taxMeta.deduction_treatment,
      schedule_c_reference: taxMeta.schedule_c_reference,
      tax_note: taxMeta.tax_note
    };
  }),
  transactionContext: {
    date: item?.Date || "",
    title: item?.Title || "",
    vendor: item?.Vendor || "",
    amount: Number(item?.Amount || 0),
    institution: item?.Institution || "",
    current_category: item?.Category || ""
  },
  receiptItemContext: aiContext?.type === "detected-receipt-item"
    ? {
      item_number: aiContext.itemNumber,
      product_name: SplitState.detectedResolvedProducts?.[aiContext.itemNumber]?.product_name || "",
      receipt_label: (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === String(aiContext.itemNumber))?.receipt_label || "",
      amount: Number(aiContext.amount || 0)
    }
    : null
})
      }
    );

    const result = await response.json();
    if(!isCurrentAiRequest(requestId)) return;

    if(!response.ok){
      throw new Error(result.error || "AI request failed");
    }

    const rawCategory = String(result?.category || "").trim();
    const safeResult = {
      category: getAllowedCategoryName(rawCategory),
      reasoning: String(result?.reasoning || "").trim(),
      confidence: ["High", "Medium", "Low"].includes(String(result?.confidence || "").trim())
        ? String(result.confidence).trim()
        : "Low",
      deduction_status: ["Deductible", "Inventory / COGS Input", "Review Required", "Potentially Non-Deductible"].includes(String(result?.deduction_status || "").trim())
        ? String(result.deduction_status).trim()
        : "Review Required",
      tax_consideration: String(result?.tax_consideration || "").trim(),
      follow_up_question: String(result?.follow_up_question || "").trim(),
      tax_research_used: Boolean(result?.tax_research_used),
      tax_research_sources: normalizeAiTaxResearchSources(result?.tax_research_sources),
      tax_year: Number(result?.book_year_suggestion || result?.tax_year || bookYear) || null,
      book_year_basis: String(result?.book_year_basis || (bookYear ? "transaction-date" : "review-required")),
      filing_year_determined: result?.filing_year_determined === true,
      user_input: userInput,
    };

    if(rawCategory && rawCategory !== safeResult.category){
      safeResult.reasoning = [
        safeResult.reasoning,
        `AI returned unsupported category "${rawCategory}", so this was routed to ${safeResult.category}.`
      ].filter(Boolean).join(" ");
    }

    aiSuggestionResult = safeResult;
    if(safeResult.follow_up_question && !options.isFollowUp){
      renderAIFollowUpQuestion(safeResult);
    } else {
      renderAISuggestionResult(safeResult);
    }

  } catch(err){
    if(err?.name === "AbortError" || !isCurrentAiRequest(requestId)) return;
    console.error(err);
    const message = String(err?.message || "AI request failed").trim();

    modalContent.innerHTML = `
      <div style="padding:10px; color:red;">
        <strong>Error getting AI suggestion</strong>
        <div class="small" style="margin-top:8px;color:#991b1b;">${escapeHtml(message)}</div>
      </div>
    `;
  } finally {
    if(activeAiRequestId === requestId){
      activeAiRequestId = 0;
      activeAiAbortController = null;
    }
  }
}

function renderAISuggestionResult(result){
  modalContent.innerHTML = `
    <div class="aiResultPanel">
      <div class="aiTaxYearPill">${result.tax_year ? `Book year suggestion ${escapeHtml(result.tax_year)}` : "Book year needs review"} — filing year not determined</div>

      <div class="aiSuggestedCategory">
        <span class="small">Suggested category</span>
        <strong>${escapeHtml(result.category)}</strong>
      </div>

      <div class="aiResultGrid">
        <div>
          <span class="small">Confidence</span>
          <strong>${escapeHtml(result.confidence)}</strong>
        </div>
        <div>
          <span class="small">Deduction status</span>
          <strong>${escapeHtml(result.deduction_status)}</strong>
        </div>
      </div>

      <div class="aiReasonBlock">
        <strong>Reasoning</strong>
        <p>${escapeHtml(result.reasoning || "No reasoning returned.")}</p>
      </div>

      ${result.tax_consideration ? `
        <div class="aiReasonBlock">
          <strong>Tax consideration</strong>
          <p>${escapeHtml(result.tax_consideration)}</p>
        </div>
      ` : ""}

      ${renderAiTaxResearchDisclosure(result)}

      ${result.follow_up_question ? `
        <div class="aiFollowUpPanel">
          <strong>Follow-up question</strong>
          <p>${escapeHtml(result.follow_up_question)}</p>
          <textarea id="aiFollowUpAnswer" class="aiContextTextarea" placeholder="Answer the missing fact here, then update the recommendation."></textarea>
          <button class="aiSecondaryBtn touchButton" onclick="submitAIFollowUpRequest()">Update Recommendation</button>
        </div>
      ` : ""}

      <div class="aiActionGrid">
        <button id="aiAcceptSuggestionBtn" class="aiPrimaryBtn touchButton" onclick="applyAISuggestion(${htmlJsString(result.category)})">
          Accept ${escapeHtml(result.category)}
        </button>
        <button class="aiMutedBtn touchButton" onclick="askAI()">
          Try Again
        </button>
      </div>
    </div>
  `;
}

function renderAIFollowUpQuestion(result){
  modalContent.innerHTML = `
    <div class="aiResultPanel">
      <div class="aiTaxYearPill">${result.tax_year ? `Book year suggestion ${escapeHtml(result.tax_year)}` : "Book year needs review"} — filing year not determined</div>

      <div class="aiFollowUpPanel">
        <strong>One more detail needed</strong>
        <p>${escapeHtml(result.follow_up_question)}</p>
        <textarea id="aiFollowUpAnswer" class="aiContextTextarea" placeholder="Answer this, then I will update the recommendation."></textarea>
        <button class="aiSecondaryBtn touchButton" onclick="submitAIFollowUpRequest()">Update Recommendation</button>
      </div>

      <div class="aiReasonBlock">
        <strong>Tentative read</strong>
        <p>${escapeHtml(result.reasoning || "The category depends on the missing detail above.")}</p>
      </div>

      ${renderAiTaxResearchDisclosure(result)}

      <button class="aiMutedBtn touchButton" onclick="askAI()">Start Over</button>
    </div>
  `;
}

function normalizeAiTaxResearchSources(input){
  if(!Array.isArray(input)) return [];

  const seen = new Set();
  return input
    .map((source) => {
      const url = String(source?.url || "").trim();
      if(!url) return null;

      let parsed;
      try {
        parsed = new URL(url);
      } catch(_err){
        return null;
      }

      const hostname = parsed.hostname.toLowerCase();
      if(parsed.protocol !== "https:") return null;
      if(hostname !== "irs.gov" && !hostname.endsWith(".irs.gov")) return null;
      if(seen.has(parsed.href)) return null;
      seen.add(parsed.href);

      return {
        url: parsed.href,
        title: String(source?.title || parsed.hostname).replace(/\s+/g, " ").trim(),
      };
    })
    .filter(Boolean)
    .slice(0, 5);
}

function renderAiTaxResearchDisclosure(result){
  if(!result?.tax_research_used) return "";

  const sources = Array.isArray(result.tax_research_sources) ? result.tax_research_sources.slice(0, 3) : [];
  const sourceLinks = sources.map((source, index) =>
    `<a href="${escapeHtml(source.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(source.title || `IRS source ${index + 1}`)}</a>`
  ).join(" | ");

  return `
    <div class="aiResearchDisclosure small">
      <strong>IRS research used</strong>
      ${sourceLinks
        ? `<span>${sourceLinks}</span>`
        : `<span>Live IRS research was used, but no citation URL was returned.</span>`}
    </div>
  `;
}

async function submitAIFollowUpRequest(){
  const answer = String(document.getElementById("aiFollowUpAnswer")?.value || "").trim();
  const previous = aiSuggestionResult || {};
  const question = String(previous.follow_up_question || "").trim();
  const originalInput = String(previous.user_input || aiLastUserInput || "").trim();

  if(!answer){
    alert("Please answer the follow-up question first.");
    return;
  }

  const enrichedInput = [
    originalInput,
    question ? `Follow-up question: ${question}` : "",
    `Follow-up answer: ${answer}`,
  ].filter(Boolean).join("\n\n");

  await submitAIRequest({ userInput: enrichedInput, isFollowUp: true });
}

async function applyAISuggestion(category){
  const categoryName = getAllowedCategoryName(category);

  if(aiContext?.type === "detected-receipt-item"){
    const selectedItem = aiContext.itemNumber;
    const amount = aiContext.amount;
    const parsed = (SplitState.detectedParsedItems || []).find((entry) => String(entry?.product_number || "") === String(selectedItem));
    const resolved = SplitState.detectedResolvedProducts?.[selectedItem] || null;
    const suggestion = aiSuggestionResult;
    aiContext = null;

    if(needsDetectedItemNameConfirmation(selectedItem, resolved)){
      alert("Confirm or edit the product name before applying an AI category suggestion.");
      openDetectedItemNameModal(selectedItem);
      return;
    }

    if(!selectedItem || !Number.isFinite(amount) || amount <= 0){
      alert("Missing detected item amount for AI assignment.");
      openDetectedReceiptItemsModal();
      return;
    }

    const success = await applySplit(categoryName, amount, {
      sourceProductNumber: selectedItem,
      sourceMerchant: SplitState.detectedMerchant || "misc",
      sourceIdentifierType: parsed?.identifier_type || "unknown",
      reviewStatus: suggestion?.deduction_status || "",
      deductionStatus: suggestion?.deduction_status || "",
      reviewNote: [
        suggestion?.reasoning,
        suggestion?.tax_consideration,
      ].filter(Boolean).join(" | ")
    });
    aiSuggestionResult = null;
    if(success){
      storeReceiptAnalysisCache(data[currentIndex]);
      openDetectedReceiptItemsModal();
    }
    return;
  }

  aiContext = null;

  // NORMAL FLOW
  const item = data[currentIndex];
  if(!item) return;
  if(categorySaveInFlight){
    showToast("Wait for the current category change to finish saving.");
    return;
  }

  const categoryMutationId = String(item.id || "");
  categorySaveInFlight = true;
  categorySaveTransactionId = categoryMutationId;
  item.CategorySavePending = true;
  const acceptButton = document.getElementById("aiAcceptSuggestionBtn");
  if(acceptButton){
    acceptButton.disabled = true;
    acceptButton.setAttribute("aria-busy", "true");
    acceptButton.innerText = "Saving suggestion…";
  }

  try {
  const previousState = {
    Category: item.Category,
    Splits: Array.isArray(item.Splits) ? clonePlainValue(item.Splits) : [],
    ReviewStatus: item.ReviewStatus,
    DeductionStatus: item.DeductionStatus,
    ReviewNote: item.ReviewNote,
  };
  const savedIndex = currentIndex;

  item.Category = categoryName;
  item.Splits = [];
  item.ReviewStatus = aiSuggestionResult?.deduction_status || "";
  item.DeductionStatus = aiSuggestionResult?.deduction_status || "";
  item.ReviewNote = [
    aiSuggestionResult?.reasoning,
    aiSuggestionResult?.tax_consideration,
  ].filter(Boolean).join(" | ");

  updateTotals();
  updateProgress();

  if(item.id){
    const { error } = await Api.updateTransaction(item.id, {
      category: categoryName,
      splits: [],
      review_status: item.ReviewStatus || "",
      deduction_status: item.DeductionStatus || "",
      review_note: item.ReviewNote || ""
    });

    if(error){
      Object.assign(item, previousState);
      updateTotals();
      updateProgress();
      console.error("AI category save error:", error);
      alert("Error saving AI suggestion.");
      return;
    }
  }

  rememberRecentCategory(categoryName);
  const appliedState = {
    Category: item.Category,
    Splits: clonePlainValue(item.Splits || []),
    ReviewStatus: item.ReviewStatus,
    DeductionStatus: item.DeductionStatus,
    ReviewNote: item.ReviewNote,
  };
  aiSuggestionResult = null;
  closeModal();
  goNext();
  showToast(`AI category saved as ${categoryName}.`, {
    actionLabel: "Undo",
    onAction: async () => {
      Object.assign(item, {
        ...previousState,
        Splits: clonePlainValue(previousState.Splits),
      });
      updateTotals();
      updateProgress();

      if(item.id){
        const { error } = await Api.updateTransaction(item.id, {
          category: previousState.Category || "",
          splits: previousState.Splits || [],
          review_status: previousState.ReviewStatus || "",
          deduction_status: previousState.DeductionStatus || "",
          review_note: previousState.ReviewNote || "",
        });
        if(error){
          Object.assign(item, {
            ...appliedState,
            Splits: clonePlainValue(appliedState.Splits),
          });
          updateTotals();
          updateProgress();
          showToast("Undo could not be saved.");
          return;
        }
      }

      currentIndex = savedIndex;
      showCard();
      showToast("AI category change undone.");
    },
  });
  } finally {
    categorySaveInFlight = false;
    if(categorySaveTransactionId === categoryMutationId) categorySaveTransactionId = "";
    item.CategorySavePending = false;
    if(acceptButton?.isConnected){
      acceptButton.disabled = false;
      acceptButton.removeAttribute("aria-busy");
      acceptButton.innerText = `Accept ${categoryName}`;
    }
    updateProgress();
    if(data[currentIndex] === item) showCard();
  }
}

function stripHtml(value){
  const container = document.createElement("div");
  container.innerHTML = String(value || "");
  return (container.textContent || container.innerText || "").replace(/\s+/g, " ").trim();
}

function escapeHtml(value){
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function selectCategory(category){
  const saved = await categorize(category);
  if(saved) closeModal();
}
