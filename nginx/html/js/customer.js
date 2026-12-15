// 손님 화면: 메뉴 → 결제 → 결제 창(60초) → '결제되었습니다' → 주문 상태.
// 카드는 '승인하기'로 바로 접수, 계좌이체는 '입금 완료했어요'로 입금 대기 → 운영자가 입금 확인.
const POLL_MS = 2000; // NFR-04: 운영자의 상태 변경을 2초 안에 반영
const PAID_TO_STATUS_MS = 1800; // '결제되었습니다'를 보여 준 뒤 주문 상태로 넘어가는 시간
const PAY_LIMIT_S = 60; // 결제 창 제한 시간. 넘기면 주문을 만들지 않는다
const HURRY_AT_S = 20; // 이만큼 남으면 서두르라고 알린다
const APPROVE_DELAY_MS = 1200; // '승인 중…'을 보여 주는 시간 (결제 API 없이 흐름만)
const STORAGE_KEY = "foodTruck.lastOrder"; // 새로 고침해도 방금 한 주문을 다시 열 수 있게 기억한다

const $ = (id) => document.getElementById(id);
const views = {
  menu: $("view-menu"),
  payment: $("view-payment"),
  paid: $("view-paid"),
  status: $("view-status"),
  lookup: $("view-lookup"),
};

let currentView = "menu";
let menus = [];
let menusKey = "";
let business = { open: false, accepting: false, transfer: {} };
let paymentMethod = "CARD";
let viewingOrder = null; // 주문 상태 화면에 띄운 주문 { id, orderNo }
let statusKey = "";
let paidTimer = null;
let paidOrder = null;
const cart = createCart();

const canOrder = () => business.open && business.accepting;

function showView(name) {
  currentView = name;
  clearTimeout(paidTimer);
  for (const [key, section] of Object.entries(views)) section.hidden = key !== name;
  renderClosedNotice();
  renderMyOrder();
  window.scrollTo(0, 0);
}

function renderClosedNotice() {
  const notice = $("closed-notice");
  notice.textContent = business.open
    ? "지금은 주문 접수를 마감했어요. 이미 한 주문은 그대로 준비해요."
    : "지금은 영업 시간이 아니에요. 영업이 시작되면 주문할 수 있어요.";
  notice.hidden = canOrder() || currentView !== "menu";
}

function showCartNotice(message) {
  $("cart-notice").textContent = message;
  $("cart-notice").hidden = !message;
}

function cartChanged() {
  renderMenus();
  renderFooter();
  if (currentView === "payment") {
    if (cart.isEmpty()) showView("menu");
    else renderPayment();
  }
}

// ---------- 1. 메뉴 ----------

function renderMenus() {
  $("menu-list").replaceChildren(
    ...menus.map((menu) => {
      const count = cart.get(menu.id);
      const info = el("div", { className: "info" },
        el("span", { className: "nm", textContent: menu.name }),
        el("span", { className: "pr", textContent: formatPrice(menu.price) }));
      if (!menu.soldOut && menu.remaining != null) {
        info.append(el("span", { className: "left", textContent: `${menu.remaining}개 남음` }));
      }
      const control = menu.soldOut
        ? el("span", { className: "badge lg s-sold", textContent: "품절" })
        : el("div", { className: "stepper" },
            el("button", {
              type: "button", className: "btn square", textContent: "−", disabled: count === 0,
              ariaLabel: `${menu.name} 빼기`,
              onclick: () => { cart.change(menu.id, -1); cartChanged(); },
            }),
            el("span", { className: "qty", textContent: String(count) }),
            el("button", {
              type: "button", className: "btn square", textContent: "+",
              disabled: count >= maxFor(menu) || !canOrder(), // 남은 수량까지만 담는다 (ORD-02)
              ariaLabel: `${menu.name} 담기`,
              onclick: () => { cart.change(menu.id, 1); showCartNotice(""); cartChanged(); },
            }));
      return el("div", { className: `c-menu${menu.soldOut ? " sold" : ""}` },
        menuArt(menu.name, 56, menu.soldOut), info, control);
    })
  );
}

function renderFooter() {
  const { count, total } = cart.summarize(menus);
  const button = $("go-payment");
  button.disabled = !count || !canOrder();
  button.textContent = !canOrder()
    ? "지금은 주문할 수 없어요"
    : count ? `${count}개 주문하기 · ${formatPrice(total)}` : "메뉴를 골라 주세요";
}

async function loadMenus() {
  try {
    const next = await apiFetch("/api/menus");
    $("menu-error").hidden = true;
    const key = JSON.stringify(next);
    if (key === menusKey) return; // 바뀐 게 없으면 다시 그리지 않는다 (누르는 중인 버튼 유지)
    menus = next;
    menusKey = key;
    const message = fitMessage(cart.fitTo(menus));
    if (message) showCartNotice(message);
    cartChanged();
  } catch (err) {
    $("menu-error").textContent = err.message;
    $("menu-error").hidden = false;
  }
}

async function loadBusinessSession() {
  try {
    const wasOpen = canOrder();
    business = await apiFetch("/api/session");
    $("truck-name").textContent = business.truckName;
    document.title = `${business.truckName} 모바일 주문`;
    renderClosedNotice();
    renderFooter();
    if (wasOpen !== canOrder()) renderMenus();
    $("pay").disabled = !canOrder();
  } catch {
    // 확인에 실패하면 이전 상태를 유지하고 다음 주기에 다시 묻는다
  }
}

$("go-payment").addEventListener("click", () => {
  if (cart.isEmpty()) return;
  renderPayment();
  showView("payment");
});

// ---------- 2. 결제 ----------

function cartLines() {
  const { lines, total } = cart.summarize(menus);
  return { lines: lines.map(({ menu, quantity }) => ({ name: menu.name, quantity, amount: menu.price * quantity })), total };
}

function renderPayment() {
  const { lines, total } = cartLines();
  $("payment-lines").replaceChildren(linesBox(lines, total));
  $("pay").textContent = `${formatPrice(total)} 결제하기`;
  $("pay").disabled = !canOrder();
}

bindChoiceGroup($("payment-methods"), (value) => { paymentMethod = value; });
$("back-to-menu").addEventListener("click", () => showView("menu"));
$("pay").addEventListener("click", () => openSheet());

// ---------- 결제 창 (60초) ----------

const sheet = {
  deadline: 0,
  tick: null,
  hurried: false,
  busy: false,
  key: null, // 결제 창 하나에 멱등 키 하나. 네트워크 오류 뒤 다시 눌러도 같은 키를 보낸다
};

function fillAccount(prefix) {
  const t = business.transfer || {};
  $(`${prefix}-bank`).textContent = t.bank ?? "";
  $(`${prefix}-account`).textContent = t.account ?? "";
  $(`${prefix}-holder`).textContent = t.holder ?? "";
}

function openSheet() {
  if (cart.isEmpty() || !canOrder()) return;
  const transfer = paymentMethod === "TRANSFER";
  $("sheet-title").textContent = transfer ? "계좌이체" : "카드 결제";
  $("sheet-card").hidden = transfer;
  $("sheet-transfer").hidden = !transfer;
  $("sheet-confirm").textContent = transfer ? "입금 완료했어요" : "승인하기";
  $("sheet-confirm").disabled = false;
  $("sheet-cancel").disabled = false;
  $("sheet-amount").textContent = formatPrice(cartLines().total);
  $("sheet-error").hidden = true;
  fillAccount("sh");
  sheet.key = newIdempotencyKey();
  sheet.busy = false;
  sheet.hurried = false;
  sheet.deadline = Date.now() + PAY_LIMIT_S * 1000;
  $("pay-sheet").hidden = false;
  updateTimer();
  clearInterval(sheet.tick);
  sheet.tick = setInterval(updateTimer, 250);
  $("sheet-confirm").focus();
}

function closeSheet() {
  clearInterval(sheet.tick);
  $("pay-sheet").hidden = true;
  $("hurry").hidden = true;
}

function updateTimer() {
  const left = Math.max(0, Math.ceil((sheet.deadline - Date.now()) / 1000));
  const low = left <= HURRY_AT_S;
  const mmss = `${Math.floor(left / 60)}:${String(left % 60).padStart(2, "0")}`;
  $("sheet-timer").textContent = `남은 시간 ${mmss}`;
  $("sheet-timer").className = `badge lg ${low ? "s-sold" : "s-wait"}`;
  $("sheet-bar").classList.toggle("low", low);
  $("sheet-bar").firstElementChild.style.width = `${(left / PAY_LIMIT_S) * 100}%`;
  if (sheet.busy) return; // 승인 요청 중이면 결과를 기다린다
  if (left <= 0) {
    closeSheet();
    $("timeout").hidden = false;
    $("timeout-retry").focus();
  } else if (low && !sheet.hurried) {
    sheet.hurried = true;
    $("hurry-title").textContent = `결제 시간이 ${mmss} 남았어요`;
    $("hurry").hidden = false;
    $("hurry-ok").focus();
  }
}

$("hurry-ok").addEventListener("click", () => { $("hurry").hidden = true; $("sheet-confirm").focus(); });
$("sheet-cancel").addEventListener("click", () => closeSheet());
$("timeout-menu").addEventListener("click", () => { $("timeout").hidden = true; showView("menu"); });
$("timeout-retry").addEventListener("click", () => { $("timeout").hidden = true; openSheet(); });

$("sheet-confirm").addEventListener("click", async () => {
  const button = $("sheet-confirm");
  const label = button.textContent;
  sheet.busy = true;
  button.disabled = true;
  $("sheet-cancel").disabled = true;
  $("sheet-error").hidden = true;
  button.textContent = paymentMethod === "TRANSFER" ? "확인 중…" : "승인 중…";
  await new Promise((r) => setTimeout(r, APPROVE_DELAY_MS));
  try {
    const order = await apiFetch("/api/orders", {
      method: "POST",
      body: JSON.stringify({ items: cart.toRequestItems(), paymentMethod, idempotencyKey: sheet.key }),
    });
    closeSheet();
    cart.clear();
    rememberOrder(order);
    renderPaid(order);
    showView("paid");
    cartChanged();
    paidTimer = setTimeout(() => openStatus(order), PAID_TO_STATUS_MS);
  } catch (err) {
    const b = err.body || {};
    if (b.soldOut || b.insufficient || b.closed) {
      // 결제 직전에 품절·수량 부족·접수 마감: 결제 창을 닫고 메뉴로 돌아가 안내한다
      closeSheet();
      showView("menu");
      if (b.closed) {
        await loadBusinessSession();
      } else {
        menusKey = "";
        await loadMenus();
        if ($("cart-notice").hidden) showCartNotice(err.message);
      }
      return;
    }
    $("sheet-error").textContent = err.message;
    $("sheet-error").hidden = false;
    button.disabled = false;
    $("sheet-cancel").disabled = false;
    button.textContent = label;
    sheet.busy = false;
    updateTimer(); // 기다리는 사이 시간이 다 됐으면 여기서 마감 창이 뜬다
  }
});

for (const button of document.querySelectorAll(".copy-account")) {
  button.addEventListener("click", async () => {
    const text = business.transfer?.account ?? "";
    try {
      await navigator.clipboard.writeText(text);
      showToast("계좌번호를 복사했어요");
    } catch {
      showToast(`계좌번호: ${text}`); // http에서는 클립보드를 쓸 수 없으니 번호를 보여 준다
    }
  });
}

// ---------- 3. 결제 완료 ----------

function renderPaid(order) {
  paidOrder = order;
  const pending = order.status === "PENDING_PAYMENT";
  $("paid-title").textContent = pending ? "입금 완료를 알렸어요" : "결제되었습니다";
  $("paid-order-no").textContent = order.orderNo;
  $("paid-sub").textContent = pending
    ? "트럭에서 입금을 확인하면 조리를 시작해요. 잠시 후 주문 상태 화면으로 넘어가요."
    : "잠시 후 주문 상태 화면으로 넘어가요.";
}

$("go-status").addEventListener("click", () => openStatus(paidOrder));

// ---------- 4. 주문 상태 (T-07, CUS-01·02) ----------

const STATUS_MESSAGES = {
  PENDING_PAYMENT: "입금 확인을 기다리고 있어요.",
  RECEIVED: "주문이 접수되었어요. 곧 조리를 시작해요.",
  COOKING: "조리 중이에요. 조금만 기다려 주세요.",
  DONE: "준비가 끝났어요. 트럭으로 와서 번호를 보여 주세요.",
  PICKED_UP: "픽업이 끝났어요. 맛있게 드세요!",
  CANCELED: "주문이 취소되었어요. 트럭에 문의해 주세요.",
};
const STEP_INDEX = { RECEIVED: 0, COOKING: 1, DONE: 2, PICKED_UP: 3 };

function rememberOrder(order) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ id: order.id, orderNo: order.orderNo }));
  } catch {
    // 사생활 보호 모드 등으로 저장할 수 없으면 기억하지 않는다
  }
}

function rememberedOrder() {
  try {
    const saved = JSON.parse(localStorage.getItem(STORAGE_KEY));
    return saved && typeof saved.orderNo === "string" ? saved : null;
  } catch {
    return null;
  }
}

function forgetOrder(id) {
  if (rememberedOrder()?.id === id) localStorage.removeItem(STORAGE_KEY);
  renderMyOrder();
}

function renderMyOrder() {
  const saved = rememberedOrder();
  $("my-order").hidden = !saved || currentView !== "menu";
  if (saved) $("my-order-no").textContent = saved.orderNo;
}

function openStatus(order) {
  viewingOrder = { id: order.id, orderNo: order.orderNo };
  statusKey = "";
  showStatusError("");
  if (order.status) {
    renderStatus(order);
  } else {
    $("status-order-no").textContent = order.orderNo;
    $("status-channel").hidden = true;
    $("status-box").textContent = "불러오는 중이에요";
    $("status-box").className = "status-box off";
    $("status-steps").hidden = true;
    $("status-transfer").hidden = true;
    $("status-detail-title").textContent = "";
    $("status-lines").replaceChildren();
    $("status-total").textContent = "";
  }
  showView("status");
  loadOrderStatus();
}

function renderStatus(order) {
  const key = JSON.stringify(order);
  if (key !== statusKey) {
    statusKey = key;
    const { status } = order;
    $("status-order-no").textContent = order.orderNo;
    $("status-channel").hidden = false;
    $("status-channel").textContent = order.channel === "M" ? "모바일 주문" : "현장 주문";
    $("status-channel").className = `badge lg b-${order.channel}`;

    const reached = STEP_INDEX[status] ?? -1;
    $("status-steps").hidden = reached < 0; // 입금 대기·취소일 때는 단계 표시를 숨긴다
    for (const step of $("status-steps").children) {
      const index = Number(step.dataset.step);
      const cur = index === reached || (reached === 3 && index === 2);
      step.classList.toggle("cur", cur);
      step.classList.toggle("past", index < reached && !cur);
      if (cur) step.setAttribute("aria-current", "step");
      else step.removeAttribute("aria-current");
    }

    const box = $("status-box");
    box.className = `status-box${
      status === "DONE" || status === "PICKED_UP" ? " done"
        : status === "CANCELED" ? " off"
        : status === "PENDING_PAYMENT" ? " wait" : ""}`;
    box.replaceChildren(
      status === "CANCELED" && order.cancelReason === "EXPIRED"
        ? "입금 기한이 지나 주문이 취소되었어요."
        : STATUS_MESSAGES[status] ?? ""
    );
    if (order.ahead != null) {
      box.append(el("span", { className: "ahead", textContent: order.ahead === 0 ? "다음 차례예요" : `앞에 ${order.ahead}건이 기다리고 있어요` }));
    }

    $("status-transfer").hidden = status !== "PENDING_PAYMENT";
    if (status === "PENDING_PAYMENT") {
      fillAccount("st");
      $("st-amount").textContent = formatPrice(order.total);
    }
    $("status-detail-title").textContent = `주문 내역 · ${formatTime(order.createdAt)} 주문`;
    $("status-lines").replaceChildren(
      ...orderLines(order).map((l) =>
        el("div", { className: "line", style: "display:flex;justify-content:space-between" },
          el("span", { textContent: `${l.name} × ${l.quantity}` }), el("span", { textContent: formatPrice(l.amount) })))
    );
    $("status-total").textContent = `합계 ${formatPrice(order.total)}`;
  }
  // 입금 기한은 남은 분이 줄어드니 매번 고친다
  if (order.status === "PENDING_PAYMENT" && order.paymentDeadline) {
    $("st-deadline").textContent =
      `${formatTime(order.paymentDeadline)}까지(${minutesLeft(order.paymentDeadline)}분 남음) 입금이 확인되지 않으면 주문이 자동으로 취소돼요.`;
  }
}

function showStatusError(message) {
  $("status-error").textContent = message;
  $("status-error").hidden = !message;
}

async function loadOrderStatus() {
  const target = viewingOrder;
  if (!target) return;
  try {
    const order = await apiFetch(`/api/orders/${encodeURIComponent(target.orderNo)}`);
    if (viewingOrder !== target) return; // 기다리는 사이 다른 주문을 열었다
    if (target.id != null && order.id !== target.id) {
      // 새 영업 회차에서 같은 번호가 다시 발급됐다: 남의 주문을 보여 주지 않는다
      showStatusError("지난 영업 회차의 주문이라 더 이상 상태를 볼 수 없어요.");
      forgetOrder(target.id);
      return;
    }
    viewingOrder = { id: order.id, orderNo: order.orderNo };
    showStatusError("");
    renderStatus(order);
  } catch (err) {
    if (viewingOrder !== target) return;
    if (err.status === 404) {
      showStatusError("지난 영업 회차의 주문이라 더 이상 상태를 볼 수 없어요.");
      forgetOrder(target.id);
    } else {
      showStatusError("상태를 불러오지 못했어요. 잠시 후 다시 확인할게요.");
    }
  }
}

$("new-order").addEventListener("click", () => showView("menu"));
$("status-lookup").addEventListener("click", () => openLookup());
$("open-my-order").addEventListener("click", () => {
  const saved = rememberedOrder();
  if (saved) openStatus(saved);
});

// ---------- 5. 주문번호로 조회 ----------

const ORDER_NO_RE = /^[HM]-?[0-9]{1,4}$/;

function openLookup() {
  $("lookup-error").hidden = true;
  showView("lookup");
  $("lookup-input").focus();
}

function showLookupError(message) {
  $("lookup-error").textContent = message;
  $("lookup-error").hidden = !message;
}

$("open-lookup").addEventListener("click", () => openLookup());
$("lookup-back").addEventListener("click", () => showView("menu"));

$("lookup-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const submit = event.submitter;
  const orderNo = $("lookup-input").value.trim().toUpperCase();
  if (!ORDER_NO_RE.test(orderNo)) {
    showLookupError("H-002처럼 H 또는 M과 숫자로 입력해 주세요.");
    return;
  }
  if (submit) submit.disabled = true;
  try {
    const order = await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}`);
    $("lookup-input").value = "";
    openStatus(order);
  } catch (err) {
    showLookupError(err.message);
  } finally {
    if (submit) submit.disabled = false;
  }
});

// ---------- 시작 ----------

function refresh() {
  loadBusinessSession();
  loadMenus();
  if (currentView === "status") loadOrderStatus();
}

renderMyOrder();
refresh();
setInterval(refresh, POLL_MS);
