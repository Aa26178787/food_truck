// 두 화면이 함께 쓰는 도우미.

// API 호출. 실패하면 서버가 보낸 error 문구로 예외를 던지고, 본문은 err.body에 담는다.
async function apiFetch(path, options = {}) {
  const res = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(body.error || `요청에 실패했습니다 (${res.status})`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function formatPrice(won) {
  return `${won.toLocaleString("ko-KR")}원`;
}

const PAYMENT_LABELS = { CARD: "카드", TRANSFER: "계좌이체" };
const STATUS_LABELS = {
  PENDING_PAYMENT: "입금 대기",
  RECEIVED: "접수",
  COOKING: "조리 중",
  DONE: "완료",
  PICKED_UP: "픽업 완료",
  CANCELED: "취소",
};

// "2026-12-15T10:34:37+09:00" → "10:34" (서버가 KST로 보낸다)
const formatTime = (iso) => (iso ? iso.slice(11, 16) : "");

// 남은 시간(분 단위, 올림). 이미 지났으면 0
function minutesLeft(iso) {
  return Math.max(0, Math.ceil((new Date(iso).getTime() - Date.now()) / 60000));
}

// 한 메뉴를 더 담을 수 있는 최대 수량: 남은 수량이 있으면 그만큼, 없으면 99
const MAX_PER_MENU = 99;
function maxFor(menu) {
  return menu.remaining == null ? MAX_PER_MENU : Math.min(MAX_PER_MENU, menu.remaining);
}

// 요소를 만드는 짧은 도우미. 글자는 textContent로만 넣어 HTML이 해석되지 않게 한다.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  node.append(...children);
  return node;
}

// 주문 한 건을 구분하는 멱등 키. 같은 키로 다시 보내면 서버는 처음 주문을 돌려준다.
// crypto.randomUUID는 HTTPS·localhost에서만 동작하므로 getRandomValues로 만든다.
function newIdempotencyKey() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

// 장바구니: 메뉴 ID → 수량
function createCart(maxQuantity = MAX_PER_MENU) {
  const counts = new Map();
  return {
    get: (id) => counts.get(id) || 0,
    isEmpty: () => counts.size === 0,
    change(id, delta) {
      const next = Math.min(maxQuantity, Math.max(0, (counts.get(id) || 0) + delta));
      if (next) counts.set(id, next);
      else counts.delete(id);
    },
    clear: () => counts.clear(),
    // 최신 메뉴에 맞춘다: 품절됐거나 사라진 메뉴는 빼고, 남은 수량보다 많이 담긴 메뉴는 줄인다.
    // 바꾼 내용을 { removed: [이름], reduced: [{ name, to }] }로 돌려준다
    fitTo(menus) {
      const byId = new Map(menus.map((m) => [m.id, m]));
      const removed = [];
      const reduced = [];
      for (const [id, count] of [...counts]) {
        const menu = byId.get(id);
        if (!menu || menu.soldOut) {
          counts.delete(id);
          removed.push(menu ? menu.name : `메뉴 ${id}`);
        } else if (count > maxFor(menu)) {
          counts.set(id, maxFor(menu));
          reduced.push({ name: menu.name, to: maxFor(menu) });
        }
      }
      return { removed, reduced };
    },
    summarize(menus) {
      const byId = new Map(menus.map((m) => [m.id, m]));
      const lines = [];
      let count = 0;
      let total = 0;
      for (const [id, quantity] of counts) {
        const menu = byId.get(id);
        if (!menu) continue;
        lines.push({ menu, quantity });
        count += quantity;
        total += menu.price * quantity;
      }
      return { lines, count, total };
    },
    toRequestItems: () => [...counts].map(([menuId, quantity]) => ({ menuId, quantity })),
  };
}

// 받침이 있으면 a, 없으면 b ("떡볶이" + 이/가)
function josa(word, a, b) {
  const code = word.charCodeAt(word.length - 1) - 0xac00;
  return code >= 0 && code <= 11171 && code % 28 ? a : b;
}

// fitTo 결과를 손님·운영자에게 보여 줄 문장으로
function fitMessage({ removed, reduced }) {
  const parts = [];
  if (removed.length) {
    const names = removed.join(", ");
    parts.push(`${names}${josa(names, "이", "가")} 방금 품절되어 주문에서 뺐어요.`);
  }
  for (const r of reduced) parts.push(`${r.name}${josa(r.name, "은", "는")} 남은 수량에 맞춰 ${r.to}개로 줄였어요.`);
  return parts.length ? `${parts.join(" ")} 메뉴를 다시 확인해 주세요.` : "";
}

// aria-pressed로 하나만 고르는 버튼 묶음 (결제수단 선택)
function bindChoiceGroup(container, onChange) {
  const buttons = container.querySelectorAll("button[data-value]");
  buttons.forEach((button) => {
    button.addEventListener("click", () => {
      buttons.forEach((b) => b.setAttribute("aria-pressed", String(b === button)));
      onChange(button.dataset.value);
    });
  });
}

// ---------- 메뉴 일러스트 (디자인 캔버스의 MenuArt) ----------
// 이름으로 그림을 고른다. 모르는 메뉴는 첫 글자를 넣은 원을 그린다.
const SVG_NS = "http://www.w3.org/2000/svg";
const MENU_ART = [
  ["닭꼬치", "#FDE8D7", [
    ["line", { x1: 12, y1: 54, x2: 54, y2: 12, stroke: "#A16207", "stroke-width": 3, "stroke-linecap": "round" }],
    ["rect", { x: 15, y: 36, width: 14, height: 12, rx: 4, fill: "#C2410C", transform: "rotate(-45 22 42)" }],
    ["rect", { x: 27, y: 31, width: 8, height: 5, rx: 2, fill: "#65A30D", transform: "rotate(-45 31 33)" }],
    ["rect", { x: 33, y: 20, width: 14, height: 12, rx: 4, fill: "#B45309", transform: "rotate(-45 40 26)" }],
    ["rect", { x: 18, y: 38, width: 6, height: 2.5, rx: 1.2, fill: "#FDBA74", transform: "rotate(-45 21 39)" }],
    ["rect", { x: 36, y: 22, width: 6, height: 2.5, rx: 1.2, fill: "#FDBA74", transform: "rotate(-45 39 23)" }],
  ]],
  ["떡볶이", "#FEE2E2", [
    ["path", { d: "M10 30 Q12 51 32 52 Q52 51 54 30 Z", fill: "#FFFFFF", stroke: "#D6D3D1", "stroke-width": 1.5 }],
    ["ellipse", { cx: 32, cy: 30, rx: 22, ry: 7, fill: "#DC2626" }],
    ["rect", { x: 15, y: 25, width: 13, height: 5, rx: 2.5, fill: "#FFF7ED", transform: "rotate(-12 21 27)" }],
    ["rect", { x: 29, y: 28, width: 13, height: 5, rx: 2.5, fill: "#FFF7ED", transform: "rotate(10 35 30)" }],
    ["rect", { x: 37, y: 23, width: 12, height: 5, rx: 2.5, fill: "#FFF7ED", transform: "rotate(-20 43 25)" }],
    ["path", { d: "M24 31 L30 27 L31 33 Z", fill: "#FCD34D" }],
    ["line", { x1: 26, y1: 24, x2: 29, y2: 23, stroke: "#16A34A", "stroke-width": 2, "stroke-linecap": "round" }],
  ]],
  ["감자", "#FEF3C7", [
    ["line", { x1: 32, y1: 6, x2: 32, y2: 58, stroke: "#A16207", "stroke-width": 3, "stroke-linecap": "round" }],
    ["ellipse", { cx: 30, cy: 15, rx: 10, ry: 3.5, fill: "#F59E0B", stroke: "#B45309", "stroke-width": 1.2 }],
    ["ellipse", { cx: 34, cy: 22, rx: 13, ry: 4, fill: "#F59E0B", stroke: "#B45309", "stroke-width": 1.2 }],
    ["ellipse", { cx: 30, cy: 29, rx: 14, ry: 4, fill: "#FBBF24", stroke: "#B45309", "stroke-width": 1.2 }],
    ["ellipse", { cx: 34, cy: 36, rx: 13, ry: 4, fill: "#F59E0B", stroke: "#B45309", "stroke-width": 1.2 }],
    ["ellipse", { cx: 30, cy: 43, rx: 10, ry: 3.5, fill: "#FBBF24", stroke: "#B45309", "stroke-width": 1.2 }],
    ["circle", { cx: 24, cy: 22, r: 1, fill: "#DC2626" }],
    ["circle", { cx: 38, cy: 29, r: 1, fill: "#DC2626" }],
    ["circle", { cx: 26, cy: 36, r: 1, fill: "#DC2626" }],
  ]],
  ["어묵", "#E0F2FE", [
    ["line", { x1: 32, y1: 6, x2: 32, y2: 58, stroke: "#A16207", "stroke-width": 3, "stroke-linecap": "round" }],
    ["path", { d: "M22 13 L42 19 L22 26 L42 33 L22 40 L42 46", fill: "none", stroke: "#B7791F", "stroke-width": 10, "stroke-linejoin": "round", "stroke-linecap": "round" }],
    ["path", { d: "M22 13 L42 19 L22 26 L42 33 L22 40 L42 46", fill: "none", stroke: "#F2C46D", "stroke-width": 7, "stroke-linejoin": "round", "stroke-linecap": "round" }],
  ]],
  ["에이드", "#ECFCCB", [
    ["line", { x1: 31, y1: 20, x2: 37, y2: 6, stroke: "#2563EB", "stroke-width": 3, "stroke-linecap": "round" }],
    ["path", { d: "M19 18 L45 18 L41 55 L23 55 Z", fill: "#FEF9C3", stroke: "#CA8A04", "stroke-width": 1.5, "stroke-linejoin": "round" }],
    ["path", { d: "M20.5 26 L43.5 26 L41 55 L23 55 Z", fill: "#FDE047", opacity: 0.7 }],
    ["circle", { cx: 28, cy: 38, r: 1.5, fill: "#FFFFFF" }],
    ["circle", { cx: 35, cy: 45, r: 1.2, fill: "#FFFFFF" }],
    ["circle", { cx: 46, cy: 19, r: 8, fill: "#FDE047", stroke: "#EAB308", "stroke-width": 1.5 }],
    ["path", { d: "M46 12 V26 M39 19 H53 M41 14 L51 24 M51 14 L41 24", stroke: "#EAB308", "stroke-width": 1 }],
  ]],
];
const ART_FALLBACK_COLORS = ["#FDE8D7", "#E0F2FE", "#ECFCCB", "#FEF3C7", "#EDE9FE", "#FCE7F3"];

function svgNode(tag, attrs) {
  const node = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}

function menuArt(name, size = 56, dim = false) {
  const svg = svgNode("svg", { viewBox: "0 0 64 64", width: size, height: size, "aria-hidden": "true" });
  svg.classList.add("art");
  if (dim) svg.classList.add("dim");
  const found = MENU_ART.find(([key]) => name.includes(key));
  if (found) {
    svg.append(svgNode("circle", { cx: 32, cy: 32, r: 32, fill: found[1] }));
    for (const [tag, attrs] of found[2]) svg.append(svgNode(tag, attrs));
  } else {
    const code = [...name].reduce((sum, ch) => sum + ch.codePointAt(0), 0);
    svg.append(svgNode("circle", { cx: 32, cy: 32, r: 32, fill: ART_FALLBACK_COLORS[code % ART_FALLBACK_COLORS.length] }));
    const text = svgNode("text", { x: 32, y: 41, "text-anchor": "middle", "font-size": 26, "font-weight": 800, fill: "#9A3412" });
    text.textContent = [...name.trim()][0] || "?";
    svg.append(text);
  }
  return svg;
}

// ---------- 토스트 ----------
let toastTimer = null;
function showToast(message, ms = 2600) {
  let node = document.getElementById("toast");
  if (!node) {
    node = el("div", { id: "toast", className: "toast", role: "status" });
    document.body.append(node);
  }
  const check = svgNode("svg", { viewBox: "0 0 20 20", width: 18, height: 18, "aria-hidden": "true" });
  check.append(svgNode("path", { d: "M4 10.5 L8.5 15 L16 6", fill: "none", stroke: "#4ADE80", "stroke-width": 2.5, "stroke-linecap": "round", "stroke-linejoin": "round" }));
  node.replaceChildren(check, el("span", { textContent: message }));
  node.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { node.hidden = true; }, ms);
}

// ---------- 확인 창 ----------
// openModal({ title, body: [노드...], buttons: [{ label, className, value }], center })
// → 누른 버튼의 value를 돌려준다. 바깥을 누르거나 Esc를 누르면 null.
function openModal({ title, body = [], buttons = [], center = false }) {
  return new Promise((resolve) => {
    const prevFocus = document.activeElement;
    const close = (value) => {
      overlay.remove();
      document.removeEventListener("keydown", onKey);
      if (prevFocus && prevFocus.focus) prevFocus.focus();
      resolve(value);
    };
    const onKey = (e) => { if (e.key === "Escape") close(null); };
    const row = el("div", { className: "row" },
      ...buttons.map((b) => el("button", { type: "button", className: `btn ${b.className || ""}`, textContent: b.label, onclick: () => close(b.value) })));
    const modal = el("div", { className: `modal${center ? " center" : ""}`, role: "dialog", ariaModal: "true", ariaLabel: title },
      el("h2", { textContent: title }), ...body, row);
    const overlay = el("div", { className: "ov" }, modal);
    overlay.addEventListener("click", (e) => { if (e.target === overlay) close(null); });
    document.addEventListener("keydown", onKey);
    document.body.append(overlay);
    (row.lastElementChild || modal).focus();
  });
}

// 주문 줄 목록 상자: [{ name, quantity, amount }] + 합계
function linesBox(lines, total) {
  return el("div", { className: "lines-box" },
    ...lines.map((l) => el("div", { className: "line" }, el("span", { textContent: `${l.name} × ${l.quantity}` }), el("span", { textContent: formatPrice(l.amount) }))),
    el("div", { className: "line sum" }, el("span", { textContent: "합계" }), el("span", { textContent: formatPrice(total) })));
}

const orderLines = (order) =>
  order.items.map((i) => ({ name: i.name, quantity: i.quantity, amount: i.unitPrice * i.quantity }));
