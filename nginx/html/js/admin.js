// 운영자 화면: PIN 잠금, 영업 시작(수량 입력)·마감 점검·종료, 현장 주문, 주문 관리(입금 확인·픽업·되돌리기),
// 메뉴 관리(등록·수정·품절·수량), 내역 조회·검색·정산.
const $ = (id) => document.getElementById(id);
const panel = $("panel");

function showPanel(loggedIn) {
  $("lock").hidden = loggedIn;
  panel.hidden = !loggedIn;
  if (loggedIn) {
    knownOrderIds = null; // 다시 들어오면 이미 있던 주문은 '새 주문'으로 알리지 않는다
    loadBusinessSession();
    loadMenus();
    loadOrders();
  } else {
    $("pin").focus();
  }
}

// 운영자 인증이 풀리면(서버 재시작 등) 잠금 화면으로 돌아간다
function handleAuthError(err) {
  if (err.status === 401) showPanel(false);
}

function showError(id, message) {
  $(id).textContent = message;
  $(id).hidden = !message;
}

// 메인은 현장 주문만 보여 준다. 주문 현황 · 영업 · 메뉴 관리 · 내역 조회는 오른쪽 위 '설정' 안에 있다
let settingsSub = "orders";

// name: "counter"(메인) 또는 "settings". sub는 설정 안에서 열 칸
function selectTab(name, sub) {
  document.querySelectorAll("[data-panel]").forEach((section) => {
    section.hidden = section.dataset.panel !== name;
  });
  $("open-settings").setAttribute("aria-pressed", String(name === "settings"));
  if (name === "settings") selectSettings(sub ?? settingsSub);
  window.scrollTo(0, 0);
}

function selectSettings(sub) {
  settingsSub = sub;
  document.querySelectorAll("[data-sub]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.sub === sub)));
  document.querySelectorAll("[data-sub-panel]").forEach((p) => { p.hidden = p.dataset.subPanel !== sub; });
  if (sub === "history") loadHistory(historyDate.value || undefined); // 열 때마다 최신 상태로 (처음엔 오늘)
  if (sub === "menus") renderMenuAdmin();
}

$("open-settings").addEventListener("click", () => {
  selectTab($("panel").querySelector('[data-panel="settings"]').hidden ? "settings" : "counter");
});
$("close-settings").addEventListener("click", () => selectTab("counter"));
document.querySelectorAll("[data-sub]").forEach((b) => {
  b.addEventListener("click", () => selectSettings(b.dataset.sub));
});

const CHANNEL_LABELS = { H: "현장", M: "모바일" };
const channelBadge = (channel) => el("span", { className: `badge b-${channel}`, textContent: CHANNEL_LABELS[channel] });
const statusBadge = (status, text = STATUS_LABELS[status], lg = false) =>
  el("span", { className: `badge${lg ? " lg" : ""} s-${status}`, textContent: text });
const itemsText = (order) => order.items.map((i) => `${i.name} ${i.quantity}`).join(", ");

// ---------- 메뉴 (현장 주문·메뉴 관리 공용) ----------

const MENU_POLL_MS = 3000;
let menus = [];
let menusKey = "";

async function loadMenus() {
  try {
    const next = await apiFetch("/api/menus");
    showError("counter-menu-error", "");
    const key = JSON.stringify(next);
    if (key === menusKey) return;
    menus = next;
    menusKey = key;
    const message = fitMessage(counterCart.fitTo(menus));
    if (message) showCounterError(message);
    renderCounter();
    renderMenuAdmin();
  } catch (err) {
    showError("counter-menu-error", err.message);
    handleAuthError(err);
  }
}

setInterval(() => {
  if (!panel.hidden) loadMenus();
}, MENU_POLL_MS);

// ---------- 현장 주문 (T-03, ORD-01·02) ----------

const counterCart = createCart();
let counterMethod = "CARD";
let counterKey = null; // 번호 발급 한 번에 키 하나. 주문 내용이 바뀌면 버린다
let counterBusy = false;

const showCounterError = (message) => showError("counter-error", message);

function counterChanged() {
  counterKey = null;
  $("counter-issued").hidden = true;
  renderCounter();
}

function renderCounter() {
  $("counter-menus").replaceChildren(
    ...menus.map((menu) => {
      const count = counterCart.get(menu.id);
      const price = menu.remaining == null || menu.soldOut
        ? formatPrice(menu.price)
        : `${formatPrice(menu.price)} · ${menu.remaining}개 남음`;
      const badge = menu.soldOut
        ? el("span", { className: "badge s-sold", textContent: "품절" })
        : count
          ? el("span", { className: "badge s-COOKING", textContent: `${count}개 담음` })
          : el("span", { className: "badge b-H", textContent: "눌러서 담기" });
      return el(
        "button",
        {
          type: "button",
          className: `tile${count ? " on" : ""}`,
          disabled: menu.soldOut,
          ariaLabel: `${menu.name} 담기`,
          onclick: () => {
            if (counterCart.get(menu.id) >= maxFor(menu)) {
              showCounterError(`${menu.name}${josa(menu.name, "은", "는")} ${maxFor(menu)}개까지 담을 수 있어요.`);
              return;
            }
            counterCart.change(menu.id, 1);
            showCounterError("");
            counterChanged();
          },
        },
        menuArt(menu.name, 52, menu.soldOut),
        el("span", { className: "t-info" },
          el("span", { className: "t-name", textContent: menu.name }),
          el("span", { className: "t-price", textContent: price })),
        badge
      );
    })
  );

  const { lines, total } = counterCart.summarize(menus);
  $("counter-lines").replaceChildren(
    ...lines.map(({ menu, quantity }) =>
      el("div", { className: "t-line" },
        el("div", { className: "t-top" },
          el("span", { className: "nm", textContent: menu.name }),
          el("span", { className: "amt", textContent: formatPrice(menu.price * quantity) })),
        el("div", { className: "stepper" },
          el("button", {
            type: "button", className: "btn square", textContent: "−", ariaLabel: `${menu.name} 빼기`,
            onclick: () => { counterCart.change(menu.id, -1); showCounterError(""); counterChanged(); },
          }),
          el("span", { className: "qty", textContent: String(quantity) }),
          el("button", {
            type: "button", className: "btn square", textContent: "+", ariaLabel: `${menu.name} 더 담기`,
            disabled: quantity >= maxFor(menu),
            onclick: () => { counterCart.change(menu.id, 1); counterChanged(); },
          })))
    )
  );
  $("counter-empty").hidden = lines.length > 0;
  $("counter-total").textContent = formatPrice(total);
  const submit = $("counter-submit");
  submit.disabled = counterBusy || !canOrder() || counterCart.isEmpty();
  submit.textContent = !business.open
    ? "영업 시작 전"
    : !business.accepting
      ? "주문 접수 마감"
      : `${counterMethod === "CARD" ? "카드 결제 완료" : "계좌이체 입금 확인"} · ${formatPrice(total)}`;
}

bindChoiceGroup($("counter-methods"), (value) => {
  counterMethod = value;
  counterKey = null;
  renderCounter();
});

$("counter-clear").addEventListener("click", () => {
  counterCart.clear();
  showCounterError("");
  counterChanged();
});

$("counter-submit").addEventListener("click", async () => {
  const { lines, total } = counterCart.summarize(menus);
  const card = counterMethod === "CARD";
  const ok = await openModal({
    title: "결제를 확인했나요?",
    body: [
      el("p", { textContent: card
        ? "카드 단말기에서 승인된 것을 확인한 뒤 번호를 발급해 주세요."
        : "손님이 보낸 입금 내역을 확인한 뒤 번호를 발급해 주세요." }),
      linesBox(lines.map(({ menu, quantity }) => ({ name: menu.name, quantity, amount: menu.price * quantity })), total),
    ],
    buttons: [{ label: "취소", value: false }, { label: "확인, 번호 발급", className: "primary", value: true }],
  });
  if (!ok) return;
  counterBusy = true;
  renderCounter();
  counterKey ??= newIdempotencyKey(); // 네트워크 오류 뒤 다시 눌러도 같은 키를 보낸다
  try {
    const order = await apiFetch("/api/admin/orders", {
      method: "POST",
      body: JSON.stringify({ items: counterCart.toRequestItems(), paymentMethod: counterMethod, idempotencyKey: counterKey }),
    });
    counterCart.clear();
    counterKey = null;
    showCounterError("");
    renderCounter();
    $("issued-no").textContent = order.orderNo;
    $("issued-txt").textContent =
      `${itemsText(order)} · ${formatPrice(order.total)} · ${PAYMENT_LABELS[order.paymentMethod]}. 손님에게 번호를 알려 주세요. 설정 › 주문 현황의 '접수'에 올라갔어요.`;
    $("counter-issued").hidden = false;
    showToast(`주문번호 ${order.orderNo} 발급 완료`);
    menusKey = ""; // 줄어든 남은 수량을 바로 보여 준다
    loadMenus();
    loadOrders();
  } catch (err) {
    showCounterError(err.message);
    handleAuthError(err);
    if (err.body?.soldOut || err.body?.insufficient) {
      menusKey = "";
      await loadMenus();
    }
    if (err.body?.closed) await loadBusinessSession();
  } finally {
    counterBusy = false;
    renderCounter();
  }
});

// ---------- 영업 시작·마감 점검·종료 (T-10, STK-01, MNU-03·04) ----------

let business = { open: false, accepting: false };
const canOrder = () => business.open && business.accepting;

function renderBusinessSession(state) {
  business = { ...business, ...state };
  if (!state.open) { delete business.round; delete business.startedAt; }
  if (business.truckName) $("truck-name").textContent = `${business.truckName} 운영`;
  $("counter-closed").textContent = business.open
    ? "주문 접수를 마감했어요. 남은 주문을 처리한 뒤 '설정 › 영업'에서 영업을 종료해 주세요."
    : "영업을 시작해야 주문을 받을 수 있어요. '설정 › 영업'에서 시작해 주세요.";
  $("counter-closed").hidden = canOrder();
  renderCounter();
  const badge = $("session-badge");
  if (!business.open) {
    badge.className = "badge lg s-off";
    badge.textContent = "영업 종료 · 주문 접수 닫힘";
  } else if (business.accepting) {
    badge.className = "badge lg s-open";
    badge.textContent = `영업 중 · ${business.round ?? 1}회차 · ${formatTime(business.startedAt)} 시작`;
  } else {
    badge.className = "badge lg s-wait";
    badge.textContent = "주문 마감 · 남은 주문 처리 중";
  }
  $("session-desc").textContent = !business.open
    ? "영업을 시작하면 메뉴별 판매 수량을 정하고 주문을 받기 시작해요."
    : business.accepting
      ? `${formatTime(business.startedAt)}에 시작한 ${business.round ?? 1}회차 영업 중이에요. 종료하면 새 주문 접수를 멈추고 정산해요.`
      : "새 주문 접수를 멈췄어요. 남은 주문을 처리한 뒤 다시 '영업 종료'를 누르거나, 주문을 다시 받을 수 있어요.";
  const toggle = $("session-toggle");
  toggle.textContent = business.open ? "영업 종료" : "영업 시작";
  toggle.className = business.open ? "btn big danger" : "btn big primary";
  toggle.disabled = false;
  $("session-resume").hidden = !business.open || business.accepting;
}

async function loadBusinessSession() {
  try {
    renderBusinessSession(await apiFetch("/api/session"));
  } catch (err) {
    showError("session-error", err.message);
  }
}

setInterval(() => {
  if (!panel.hidden) loadBusinessSession();
}, MENU_POLL_MS);

// 영업 시작 창: 메뉴마다 판매 가능 수량을 적는다 (비우면 제한 없음)
function openStartDialog() {
  showError("start-error", "");
  $("start-stocks").replaceChildren(
    ...menus.map((menu) =>
      el("div", { className: "stock-row" },
        el("label", { htmlFor: `stock-${menu.id}` },
          menuArt(menu.name, 32),
          el("span", { textContent: `${menu.name} · ${formatPrice(menu.price)}` })),
        el("input", {
          id: `stock-${menu.id}`, className: "input", type: "number", inputMode: "numeric",
          min: "0", max: "9999", placeholder: "제한 없음",
          value: menu.remaining == null ? "" : String(menu.remaining),
        }))
    )
  );
  $("start-ov").hidden = false;
  $("start-stocks").querySelector("input")?.focus();
}

const closeStartDialog = () => { $("start-ov").hidden = true; };

// 수량 입력 칸 → 숫자 또는 null(제한 없음). 잘못 적었으면 undefined
function readStock(input) {
  const raw = input.value.trim();
  if (raw === "") return null;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 && value <= 9999 ? value : undefined;
}

$("start-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const stocks = [];
  for (const menu of menus) {
    const stock = readStock($(`stock-${menu.id}`));
    if (stock === undefined) {
      showError("start-error", `${menu.name}의 수량은 0~9999 사이 정수로 적어 주세요.`);
      return;
    }
    stocks.push({ menuId: menu.id, stock });
  }
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  try {
    renderBusinessSession(await apiFetch("/api/admin/session/start", { method: "POST", body: JSON.stringify({ stocks }) }));
    showError("session-error", "");
    closeStartDialog();
    showToast("영업을 시작했어요");
    menusKey = "";
    loadMenus();
    loadBusinessSession(); // 회차 번호를 받아 온다
  } catch (err) {
    showError("start-error", err.message);
    handleAuthError(err);
    if (err.status === 409) loadBusinessSession();
  } finally {
    if (submit) submit.disabled = false;
  }
});

$("start-cancel").addEventListener("click", closeStartDialog);
$("start-ov").addEventListener("click", (e) => { if (e.target === $("start-ov")) closeStartDialog(); });
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("start-ov").hidden) closeStartDialog(); });

const UNFINISHED = ["PENDING_PAYMENT", "RECEIVED", "COOKING", "DONE"];

function countByStatus(list) {
  const counts = {};
  for (const o of list) counts[o.status] = (counts[o.status] || 0) + 1;
  return UNFINISHED.filter((s) => counts[s]).map((s) => `${STATUS_LABELS[s]} ${counts[s]}건`).join(", ");
}

async function endBusiness() {
  const left = lastOrders.filter((o) => UNFINISHED.includes(o.status));
  const ok = await openModal({
    title: "영업을 종료할까요?",
    body: left.length
      ? [el("p", { className: "notice warn", textContent: `아직 처리하지 않은 주문이 있어요: ${countByStatus(left)}` }),
         el("p", { textContent: "종료를 누르면 새 주문 접수만 멈춰요. 남은 주문을 픽업 완료나 취소로 처리한 뒤 다시 종료해 주세요." })]
      : [el("p", { textContent: "새 주문 접수를 멈추고 이번 회차를 정산해요." })],
    buttons: [{ label: "계속 영업", value: false }, { label: "영업 종료", className: "red", value: true }],
  });
  if (!ok) return;
  $("session-toggle").disabled = true;
  try {
    const result = await apiFetch("/api/admin/session/end", { method: "POST" });
    renderBusinessSession(result);
    showError("session-error", "");
    showToast("영업을 종료했어요");
    selectTab("settings", "history"); // 종료했으면 정산을 확인한다 (MNU-04: 처리 → 정산)
  } catch (err) {
    handleAuthError(err);
    if (err.body?.unfinished) {
      // 마감 점검: 남은 주문을 상태별로 알려 주고 주문 관리로 보낸다
      showError("session-error",
        `${err.message} (${countByStatus(err.body.unfinished)}) 모두 픽업 완료나 취소로 처리한 뒤 다시 '영업 종료'를 눌러 주세요.`);
      renderBusinessSession(err.body.session);
      selectTab("settings", "orders");
    } else {
      showError("session-error", err.message);
      await loadBusinessSession(); // 409 등: 서버의 실제 상태로 다시 맞춘다
    }
  }
}

$("session-toggle").addEventListener("click", () => {
  if (business.open) endBusiness();
  else openStartDialog();
});

$("session-resume").addEventListener("click", async () => {
  try {
    renderBusinessSession(await apiFetch("/api/admin/session/resume", { method: "POST" }));
    showError("session-error", "");
    showToast("주문을 다시 받아요");
  } catch (err) {
    showError("session-error", err.message);
    handleAuthError(err);
  }
});

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await apiFetch("/api/admin/login", { method: "POST", body: JSON.stringify({ pin: $("pin").value }) });
    $("pin").value = "";
    showError("login-error", "");
    showPanel(true);
  } catch (err) {
    showError("login-error", err.message);
  }
});

$("logout").addEventListener("click", async () => {
  await apiFetch("/api/admin/logout", { method: "POST" }).catch(() => {});
  showPanel(false);
});

// ---------- 주문 관리 (T-06, PAY-02·04, QUE-01·02·05, CUS-04): 2초마다 반영 ----------

const ORDER_POLL_MS = 2000;
const PAYMENT_URGENT_MIN = 2;  // 입금 기한이 이만큼 남으면 강조 (PAY-04)
const PICKUP_STALE_MIN = 10;   // 완료 뒤 이만큼 안 찾아가면 강조 (CUS-04)
const ORDER_ACTIONS = {
  PENDING_PAYMENT: [
    { to: "RECEIVED", label: "입금 확인", className: "primary grow" },
    { to: "CANCELED", label: "취소", className: "danger" },
  ],
  RECEIVED: [
    { to: "COOKING", label: "조리 시작", className: "dark grow" },
    { to: "CANCELED", label: "취소", className: "danger" },
  ],
  COOKING: [
    { to: "DONE", label: "완료", className: "primary grow" },
    { to: "RECEIVED", label: "↩ 접수로", className: "undo" },
  ],
  DONE: [
    { to: "PICKED_UP", label: "픽업 완료", className: "dark grow" },
    { to: "COOKING", label: "↩ 조리 중으로", className: "undo" },
  ],
  PICKED_UP: [{ to: "DONE", label: "↩ 완료로", className: "undo" }],
};
const COLUMNS = [
  ["PENDING_PAYMENT", "입금 대기"],
  ["RECEIVED", "접수"],
  ["COOKING", "조리 중"],
  ["DONE", "완료 · 픽업 대기"],
];

let lastOrders = [];
let ordersKey = "";
let knownOrderIds = null; // 새 모바일 주문을 알리려고 이미 본 주문을 기억한다
const pendingOrderIds = new Set(); // 상태 변경 요청 중인 주문 (버튼 연타 방지)

function minutesSince(iso) {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 60000));
}

// 카드의 시간 표시와 강조는 다시 그리지 않고 매번 이 함수로 고친다
function updateCardTime(node) {
  const { kind, at } = node.dataset;
  const card = node.closest(".o-card");
  if (kind === "deadline") {
    const left = minutesLeft(at);
    node.textContent = `입금 기한 ${formatTime(at)} · ${left}분 남음`;
    card.classList.toggle("urgent", left <= PAYMENT_URGENT_MIN);
  } else if (kind === "pickup") {
    const waited = minutesSince(at);
    node.textContent = waited < 1 ? "방금 완료" : `완료 후 ${waited}분`;
    card.classList.toggle("stale", waited >= PICKUP_STALE_MIN);
  } else {
    const waited = minutesSince(at);
    node.textContent = `${formatTime(at)} · ${waited < 1 ? "방금" : `${waited}분 전`}`;
  }
}

function orderCard(order) {
  const [kind, at] = {
    PENDING_PAYMENT: ["deadline", order.paymentDeadline],
    DONE: ["pickup", order.statusChangedAt],
    PICKED_UP: ["elapsed", order.statusChangedAt],
  }[order.status] ?? ["elapsed", order.paidAt ?? order.createdAt];
  const time = el("span", { className: "o-time" });
  Object.assign(time.dataset, { kind, at });

  const actions = ORDER_ACTIONS[order.status].map((action) =>
    el("button", {
      type: "button",
      className: `btn ${action.className}`,
      textContent: action.label,
      disabled: pendingOrderIds.has(order.id),
      ariaLabel: `${order.orderNo} ${action.label}`,
      onclick: () => changeOrderStatus(order, action),
    })
  );
  const card = el("article", { className: "o-card" },
    el("div", { className: "o-top" },
      el("span", { className: "o-no", textContent: order.orderNo }), channelBadge(order.channel), time),
    el("p", { className: "o-items", textContent: itemsText(order) }),
    el("p", { className: "o-meta", textContent: `${formatPrice(order.total)} · ${PAYMENT_LABELS[order.paymentMethod]}` }),
    el("div", { className: "o-actions" }, ...actions));
  updateCardTime(time);
  return card;
}

function renderOrders() {
  const byStatus = (status) => {
    const list = lastOrders.filter((o) => o.status === status);
    // 대기열은 결제 순서대로, 완료·픽업 완료는 최근 것부터
    if (status === "DONE" || status === "PICKED_UP") list.sort((a, b) => b.statusChangedAt.localeCompare(a.statusChangedAt));
    return list;
  };
  $("board").replaceChildren(
    ...COLUMNS.map(([status, label]) => {
      const list = byStatus(status);
      return el("section", { className: "col", ariaLabel: label },
        el("div", { className: "col-head" }, statusBadge(status, label, true), el("span", { className: "cnt", textContent: `${list.length}건` })),
        ...(list.length ? list.map(orderCard) : [el("p", { className: "empty", textContent: "주문이 없어요." })]));
    })
  );
  const picked = byStatus("PICKED_UP");
  $("count-PICKED_UP").textContent = picked.length;
  $("list-PICKED_UP").replaceChildren(...picked.map(orderCard));
  // 다른 탭을 보고 있어도 처리할 주문(입금 대기 + 접수)이 있는 걸 알 수 있게 탭에 띄운다
  const waiting = lastOrders.filter((o) => o.status === "RECEIVED" || o.status === "PENDING_PAYMENT").length;
  $("orders-tab").textContent = waiting ? `주문 현황 · ${waiting}` : "주문 현황";
  // 메인 화면에서도 처리할 주문이 있는 걸 알 수 있게 설정 버튼에 건수를 띄운다
  $("open-settings").textContent = waiting ? `설정 · 주문 ${waiting}` : "설정";
}

function announceNewOrders(orders) {
  const ids = new Set(orders.map((o) => o.id));
  if (knownOrderIds) {
    const fresh = orders.filter((o) => !knownOrderIds.has(o.id) && o.channel === "M");
    if (fresh.length) showToast(`새 모바일 주문이 들어왔어요 · ${fresh.map((o) => o.orderNo).join(", ")}`, 4000);
  }
  knownOrderIds = ids;
}

async function loadOrders() {
  try {
    const data = await apiFetch("/api/admin/orders");
    showError("orders-error", "");
    announceNewOrders(data.orders);
    const key = JSON.stringify(data.orders) + [...pendingOrderIds].join();
    if (key !== ordersKey) {
      // 바뀐 게 있을 때만 다시 그린다 (누르려던 버튼이 사라지지 않게)
      ordersKey = key;
      lastOrders = data.orders;
      renderOrders();
    }
    document.querySelectorAll(".o-card [data-kind]").forEach(updateCardTime);
  } catch (err) {
    showError("orders-error", err.message);
    handleAuthError(err);
  }
}

async function confirmCancel(order) {
  const message = order.status === "PENDING_PAYMENT"
    ? "입금 전 주문이에요. 취소하면 잡아 둔 수량을 되돌려요."
    : `결제를 취소하고 ${PAYMENT_LABELS[order.paymentMethod]}${josa(PAYMENT_LABELS[order.paymentMethod], "으로", "로")} ${formatPrice(order.total)}을 환불해 주세요.`;
  return openModal({
    title: `${order.orderNo} 주문을 취소할까요?`,
    body: [el("p", { textContent: message }), linesBox(orderLines(order), order.total)],
    buttons: [{ label: "닫기", value: false }, { label: "주문 취소", className: "red", value: true }],
  });
}

async function changeOrderStatus(order, action) {
  if (action.to === "CANCELED" && !(await confirmCancel(order))) return;
  pendingOrderIds.add(order.id);
  renderOrders();
  try {
    // 화면에서 본 상태(from)를 함께 보낸다: 그 사이 바뀌었으면 서버가 409로 막는다
    await apiFetch(`/api/admin/orders/${order.id}`, {
      method: "PATCH",
      body: JSON.stringify({ from: order.status, status: action.to }),
    });
    showError("orders-error", "");
    if (action.to === "CANCELED") {
      showToast(`${order.orderNo} 주문을 취소했어요`);
      menusKey = ""; // 되돌린 수량을 바로 보여 준다
      loadMenus();
    }
  } catch (err) {
    showError("orders-error", `${order.orderNo}: ${err.message}`);
    handleAuthError(err);
  } finally {
    pendingOrderIds.delete(order.id);
    ordersKey = "";
    await loadOrders();
  }
}

setInterval(() => {
  if (!panel.hidden) loadOrders();
}, ORDER_POLL_MS);

// ---------- 메뉴 관리 (MNU-01 등록·수정, T-02 품절, STK-05 수량 조정) ----------

const pendingMenuIds = new Set(); // 요청 중인 메뉴 (버튼 연타 방지)
let editingMenuId = null;         // 고치는 중인 메뉴. 고치는 동안에는 목록을 다시 그리지 않는다
let menuAdminDirty = false;

function menuStateBadge(menu) {
  if (menu.manualSoldOut) return el("span", { className: "badge lg state s-sold", textContent: "품절" });
  if (menu.soldOut) return el("span", { className: "badge lg state s-sold", textContent: "품절 (소진)" });
  return el("span", { className: "badge lg state s-open", textContent: "판매 중" });
}

function menuRow(menu) {
  const busy = pendingMenuIds.has(menu.id);
  const label = menu.manualSoldOut ? "판매 재개" : "품절로 바꾸기";
  return el("div", { className: "m-row" },
    menuArt(menu.name, 44, menu.soldOut),
    el("span", { className: "nm", textContent: menu.name }),
    el("span", { className: "pr", textContent: formatPrice(menu.price) }),
    el("span", { className: "stock", textContent: menu.remaining == null ? "수량 제한 없음" : `${menu.remaining}개 남음` }),
    menuStateBadge(menu),
    el("span", { className: "acts" },
      el("button", {
        type: "button",
        className: `btn toggle ${menu.manualSoldOut ? "dark" : "danger"}`,
        textContent: label,
        disabled: busy,
        ariaLabel: `${menu.name} ${label}`,
        // 바꿀 값을 그대로 보낸다: 요청이 두 번 가도 결과가 같다
        onclick: async () => {
          if (await saveMenu(menu, { soldOut: !menu.manualSoldOut })) {
            showToast(menu.manualSoldOut ? `${menu.name} 판매를 다시 시작했어요` : `${menu.name}${josa(menu.name, "을", "를")} 품절로 바꿨어요`);
          }
        },
      }),
      el("button", {
        type: "button", className: "btn", textContent: "수정", disabled: busy, ariaLabel: `${menu.name} 수정`,
        onclick: () => { editingMenuId = menu.id; renderMenuAdmin(true); },
      })));
}

// 고치는 줄: 이름, 가격(영업 중에는 잠금), 남은 수량, 삭제
function menuEditRow(menu) {
  const name = el("input", { className: "input", value: menu.name, maxLength: 30 });
  const price = el("input", {
    className: "input", type: "number", inputMode: "numeric", min: "0", max: "1000000", step: "100",
    value: String(menu.price), disabled: business.open,
  });
  const stock = el("input", {
    className: "input", type: "number", inputMode: "numeric", min: "0", max: "9999", placeholder: "제한 없음",
    value: menu.remaining == null ? "" : String(menu.remaining),
  });
  const finish = () => {
    editingMenuId = null;
    renderMenuAdmin(true);
  };
  return el("div", { className: "m-row editing" },
    menuArt(menu.name, 44),
    el("div", { className: "m-edit" },
      el("label", { className: "field name" }, "이름", name),
      el("label", { className: "field" }, "가격(원)", price),
      el("label", { className: "field" }, "남은 수량", stock),
      business.open ? el("p", { className: "hint", textContent: "영업 중에는 가격을 바꿀 수 없어요." }) : ""),
    el("span", { className: "acts" },
      el("button", {
        type: "button", className: "btn primary", textContent: "저장",
        onclick: async () => {
          const stockValue = readStock(stock);
          const priceValue = Number(price.value);
          if (stockValue === undefined) return showError("menus-error", "남은 수량은 0~9999 사이 정수로 적어 주세요.");
          if (!Number.isInteger(priceValue) || priceValue < 0) return showError("menus-error", "가격을 0원 이상 정수로 적어 주세요.");
          const changes = { name: name.value, stock: stockValue };
          if (!business.open) changes.price = priceValue;
          if (await saveMenu(menu, changes)) {
            finish();
            showToast(`${name.value.trim()} 메뉴를 저장했어요`);
          }
        },
      }),
      el("button", { type: "button", className: "btn", textContent: "취소", onclick: finish }),
      el("button", {
        type: "button", className: "btn danger", textContent: "삭제",
        onclick: async () => {
          const ok = await openModal({
            title: `${menu.name}${josa(menu.name, "을", "를")} 지울까요?`,
            body: [el("p", { textContent: "주문 내역에 남아 있는 메뉴는 지울 수 없어요. 그럴 때는 품절로 바꿔 주세요." })],
            buttons: [{ label: "닫기", value: false }, { label: "메뉴 삭제", className: "red", value: true }],
          });
          if (!ok) return;
          try {
            await apiFetch(`/api/admin/menus/${menu.id}`, { method: "DELETE" });
            showError("menus-error", "");
            finish();
            showToast(`${menu.name} 메뉴를 지웠어요`);
            menusKey = "";
            loadMenus();
          } catch (err) {
            showError("menus-error", `${menu.name}: ${err.message}`);
            handleAuthError(err);
          }
        },
      })));
}

function renderMenuAdmin(force = false) {
  if (editingMenuId != null && !force) {
    menuAdminDirty = true; // 고치는 중이면 입력이 지워지지 않게 미뤘다가 끝나면 그린다
    return;
  }
  menuAdminDirty = false;
  if (editingMenuId != null && !menus.some((m) => m.id === editingMenuId)) editingMenuId = null;
  $("menu-admin-list").replaceChildren(
    ...(menus.length
      ? menus.map((menu) => (menu.id === editingMenuId ? menuEditRow(menu) : menuRow(menu)))
      : [el("p", { className: "empty", textContent: "메뉴가 없어요. 위에서 추가해 주세요." })])
  );
}

// 메뉴 하나를 고친다. 성공하면 true
async function saveMenu(menu, changes) {
  pendingMenuIds.add(menu.id);
  if (editingMenuId == null) renderMenuAdmin();
  try {
    await apiFetch(`/api/admin/menus/${menu.id}`, { method: "PATCH", body: JSON.stringify(changes) });
    showError("menus-error", "");
    return true;
  } catch (err) {
    showError("menus-error", `${menu.name}: ${err.message}`);
    handleAuthError(err);
    return false;
  } finally {
    pendingMenuIds.delete(menu.id);
    menusKey = ""; // 현장 주문 화면과 메뉴 관리 화면을 서버 값으로 다시 그린다
    await loadMenus();
    if (menuAdminDirty) renderMenuAdmin();
  }
}

$("menu-add-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = event.target;
  const stock = readStock(form.elements.stock);
  if (stock === undefined) return showError("menus-error", "남은 수량은 0~9999 사이 정수로 적어 주세요.");
  const submit = event.submitter;
  if (submit) submit.disabled = true;
  try {
    const name = form.elements.name.value.trim();
    await apiFetch("/api/admin/menus", {
      method: "POST",
      body: JSON.stringify({ name, price: Number(form.elements.price.value), stock }),
    });
    form.reset();
    showError("menus-error", "");
    showToast(`${name} 메뉴를 추가했어요`);
    menusKey = "";
    await loadMenus();
  } catch (err) {
    showError("menus-error", err.message);
    handleAuthError(err);
  } finally {
    if (submit) submit.disabled = false;
  }
});

// ---------- 내역 조회·정산 (T-08, HIS-01·03·04) ----------

const historyDate = $("history-date");
const historyFilter = $("history-filter");
let historyRequest = 0; // 날짜를 빨리 바꿔도 마지막으로 고른 날짜의 결과만 그린다
let historyData = null;

for (const [value, label] of Object.entries(STATUS_LABELS)) {
  historyFilter.elements.status.append(el("option", { value, textContent: label }));
}

// 날짜 문자열 "2026-12-15"를 하루 앞뒤로 옮긴다 (UTC로 계산해 시간대 영향을 받지 않는다)
function shiftDate(day, delta) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + delta);
  return d.toISOString().slice(0, 10);
}

// 고른 날짜의 주문이면 시:분만, 자정을 넘긴 주문이면 월-일도 붙인다
function historyTime(iso, day) {
  return iso.slice(0, 10) === day ? formatTime(iso) : `${iso.slice(5, 10)} ${formatTime(iso)}`;
}

function statusText(order) {
  if (order.status !== "CANCELED") return STATUS_LABELS[order.status];
  if (order.cancelReason === "EXPIRED") return "취소 · 입금 기한 초과";
  return order.refundMethod ? `취소 · ${PAYMENT_LABELS[order.refundMethod]} 환불` : "취소 · 결제 전";
}

function matchesFilter(order) {
  const f = historyFilter.elements;
  const no = f.orderNo.value.trim().toUpperCase().replace(/^([HM])-?0*([0-9]+)$/, "$1-$2");
  if (no && !order.orderNo.replace(/-0+([0-9])/, "-$1").startsWith(no)) return false;
  if (f.status.value && order.status !== f.status.value) return false;
  if (f.method.value && order.paymentMethod !== f.method.value) return false;
  if (f.menu.value && !order.items.some((i) => i.name === f.menu.value)) return false;
  if (f.min.value !== "" && order.total < Number(f.min.value)) return false;
  if (f.max.value !== "" && order.total > Number(f.max.value)) return false;
  return true;
}

function summaryBlock(s) {
  const stat = (label, value, main = false) =>
    el("div", { className: `stat${main ? " main" : ""}` }, el("span", { textContent: label }), el("strong", { textContent: value }));
  return [
    el("div", { className: "stats" },
      stat("매출", formatPrice(s.sales), true),
      stat("카드", formatPrice(s.byMethod.CARD)),
      stat("계좌이체", formatPrice(s.byMethod.TRANSFER)),
      stat("결제 주문", `${s.paidCount}건`),
      stat("취소", `${s.canceledCount}건${s.expiredCount ? ` (기한 초과 ${s.expiredCount})` : ""}`),
      stat("환불", `${s.refundCount}건 · ${formatPrice(s.refundAmount)}`),
      ...(s.pendingCount ? [stat("입금 대기", `${s.pendingCount}건`)] : [])),
    s.menus.length
      ? el("p", { className: "menu-sales",
          textContent: `메뉴별 판매량: ${s.menus.map((m) => `${m.name} ${m.quantity}개(${formatPrice(m.amount)})`).join(", ")}` })
      : "",
  ];
}

function historySession(session, index, day) {
  const end = session.endedAt ? historyTime(session.endedAt, day) : "영업 중";
  const shown = session.orders.filter(matchesFilter);
  const canceled = (o) => o.status === "CANCELED";
  const rows = shown.map((order) =>
    el("tr", { className: canceled(order) ? "canceled" : "" },
      el("th", { scope: "row", textContent: order.orderNo }),
      el("td", {}, channelBadge(order.channel)),
      el("td", { textContent: historyTime(order.createdAt, day) }),
      el("td", { className: "strike", textContent: itemsText(order) }),
      el("td", { className: "num strike", textContent: formatPrice(order.total) }),
      el("td", { textContent: PAYMENT_LABELS[order.paymentMethod] }),
      el("td", {}, statusBadge(order.status, statusText(order))))
  );
  const head = el("tr", {}, ...["주문번호", "경로", "주문 시각", "메뉴", "금액", "결제", "최종 상태"].map((t, i) =>
    el("th", { scope: "col", className: i === 4 ? "num" : "", textContent: t })));
  const filtered = shown.length !== session.orders.length;
  return el("section", { className: "h-session" },
    el("div", { className: "h-head" },
      el("h3", { textContent: `${index + 1}회차 · ${historyTime(session.startedAt, day)} – ${end}` }),
      el("span", { textContent: !session.orders.length
        ? "주문 없음"
        : filtered ? `주문 ${session.orders.length}건 중 ${shown.length}건이 검색 조건에 맞아요` : `주문 ${session.orders.length}건` })),
    ...summaryBlock(session.summary),
    rows.length
      ? el("div", { className: "table-wrap" }, el("table", { className: "t" }, el("thead", {}, head), el("tbody", {}, ...rows)))
      : "");
}

function renderHistory() {
  if (!historyData) return;
  // 메뉴 검색 목록은 그날 주문에 나온 메뉴 이름으로 채운다 (지운 메뉴·바뀐 이름도 찾을 수 있게)
  const menuSelect = historyFilter.elements.menu;
  const chosen = menuSelect.value;
  const names = [...new Set(historyData.sessions.flatMap((s) => s.orders.flatMap((o) => o.items.map((i) => i.name))))].sort();
  menuSelect.replaceChildren(el("option", { value: "", textContent: "전체" }), ...names.map((n) => el("option", { value: n, textContent: n })));
  menuSelect.value = names.includes(chosen) ? chosen : "";

  $("history-result").replaceChildren(
    ...(historyData.sessions.length
      ? historyData.sessions.map((s, i) => historySession(s, i, historyData.date))
      : [el("p", { className: "empty", textContent: `${historyData.date}에 시작한 영업이 없어요.` })])
  );
}

async function loadHistory(day) {
  const request = ++historyRequest;
  try {
    const query = day ? `?date=${encodeURIComponent(day)}` : ""; // 날짜를 비우면 서버가 오늘(KST)로 답한다
    const data = await apiFetch(`/api/admin/history${query}`);
    if (request !== historyRequest) return;
    showError("history-error", "");
    historyDate.value = data.date;
    historyData = data;
    renderHistory();
  } catch (err) {
    if (request !== historyRequest) return;
    showError("history-error", err.message);
    handleAuthError(err);
  }
}

historyDate.addEventListener("change", () => {
  if (historyDate.value) loadHistory(historyDate.value);
});
$("history-prev").addEventListener("click", () => {
  if (historyDate.value) loadHistory(shiftDate(historyDate.value, -1));
});
$("history-next").addEventListener("click", () => {
  if (historyDate.value) loadHistory(shiftDate(historyDate.value, 1));
});
$("history-today").addEventListener("click", () => loadHistory());
$("history-form").addEventListener("submit", (event) => event.preventDefault());
historyFilter.addEventListener("submit", (event) => event.preventDefault());
historyFilter.addEventListener("input", renderHistory);
historyFilter.addEventListener("reset", () => setTimeout(renderHistory)); // reset은 값이 지워지기 전에 불린다

// ---------- 시작: 이미 로그인한 세션이면 바로 패널을 연다 ----------

apiFetch("/api/admin/me")
  .then(() => showPanel(true))
  .catch(() => showPanel(false));
