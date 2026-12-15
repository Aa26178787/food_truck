"""푸드트럭 주문·결제 관리 API.

요구기능명세서 9장 테스트 버전(T-01~T-10)에 5장 1단계 필수 기능을 더해 간다.
구현한 API 목록은 README.md의 'API 계획'을 참고한다.
"""
import hmac
import os
import re
import secrets
from datetime import date, datetime, timedelta
from functools import wraps

from flask import Flask, jsonify, request, session

import db

app = Flask(__name__)
# SECRET_KEY가 없으면 실행할 때마다 새로 만든다 (재시작하면 운영자가 다시 로그인해야 함)
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY") or secrets.token_hex(32)
app.config["SESSION_COOKIE_HTTPONLY"] = True
app.config["SESSION_COOKIE_SAMESITE"] = "Lax"
app.json.ensure_ascii = False

OPERATOR_PIN = os.environ.get("OPERATOR_PIN", "")
# 화면에 보일 트럭 이름
TRUCK_NAME = os.environ.get("TRUCK_NAME") or "[트럭 이름]"
# 계좌이체: 운영자가 입금을 확인할 기한(분)과 손님에게 보여 줄 입금 계좌 (PAY-02)
TRANSFER_TIMEOUT_MINUTES = int(os.environ.get("TRANSFER_TIMEOUT_MINUTES") or 10)
TRANSFER_INFO = {
    "bank": os.environ.get("TRANSFER_BANK") or "[은행]",
    "account": os.environ.get("TRANSFER_ACCOUNT") or "[계좌번호]",
    "holder": os.environ.get("TRANSFER_HOLDER") or "[예금주]",
}
TRANSFER_ACCOUNT = f"{TRANSFER_INFO['bank']} {TRANSFER_INFO['account']} (예금주 {TRANSFER_INFO['holder']})"

db.init_app(app)


class ApiError(Exception):
    """검사에 걸린 요청. 상태 코드와 손님·운영자에게 보여 줄 문구를 담는다."""

    def __init__(self, status: int, message: str, **extra):
        super().__init__(message)
        self.status = status
        self.message = message
        self.extra = extra


@app.errorhandler(ApiError)
def handle_api_error(err: ApiError):
    return jsonify(error=err.message, **err.extra), err.status


def operator_required(view):
    """운영자 화면 API는 PIN 로그인 후에만 쓸 수 있다."""

    @wraps(view)
    def wrapped(*args, **kwargs):
        if not session.get("operator"):
            return jsonify(error="운영자 인증이 필요합니다."), 401
        return view(*args, **kwargs)

    return wrapped


def json_body() -> dict:
    payload = request.get_json(silent=True)
    return payload if isinstance(payload, dict) else {}


def now_kst() -> datetime:
    return datetime.now(db.KST).replace(microsecond=0)


@app.get("/api/health")
def health():
    db.get_db().execute("SELECT 1")
    return jsonify(status="ok")


# ---------- 주문 상태 ----------

STATUS_LABELS = {
    "PENDING_PAYMENT": "입금 대기",
    "RECEIVED": "접수",
    "COOKING": "조리 중",
    "DONE": "완료",
    "PICKED_UP": "픽업 완료",
    "CANCELED": "취소",
}
# (바꾸기 전, 바꾼 뒤). 앞으로 한 단계씩 진행하고, 잘못 넘긴 상태는 한 단계 되돌린다 (QUE-05).
# 취소는 조리를 시작하기 전(입금 대기·접수)에만 한다.
TRANSITIONS = {
    ("PENDING_PAYMENT", "RECEIVED"),   # 입금 확인
    ("PENDING_PAYMENT", "CANCELED"),
    ("RECEIVED", "COOKING"),
    ("RECEIVED", "CANCELED"),          # 결제 취소·환불
    ("COOKING", "DONE"),
    ("DONE", "PICKED_UP"),             # 픽업 확인 (CUS-04)
    ("COOKING", "RECEIVED"),           # 되돌리기
    ("DONE", "COOKING"),
    ("PICKED_UP", "DONE"),
}
# 영업을 끝내기 전에 처리해야 하는 상태 (MNU-04)
UNFINISHED = ("PENDING_PAYMENT", "RECEIVED", "COOKING", "DONE")


def log_status(conn, order_id: int, from_status: str | None, to_status: str, now: str, actor: str) -> None:
    conn.execute(
        "INSERT INTO order_status_log (order_id, from_status, to_status, changed_at, actor)"
        " VALUES (?, ?, ?, ?, ?)",
        (order_id, from_status, to_status, now, actor),
    )


def transition(conn, order_id: int, from_status: str, to_status: str, now: str,
               actor: str = "OPERATOR", reason: str = "OPERATOR") -> bool:
    """트랜잭션 안에서 부른다. 주문이 아직 from_status일 때만 바꾸고, 바꿨으면 True.

    조건부 UPDATE라 두 화면에서 동시에 눌러도 한 번만 바뀐다.
    """
    sets = ["status = ?", "status_changed_at = ?"]
    params: list = [to_status, now]
    if (from_status, to_status) == ("PENDING_PAYMENT", "RECEIVED"):
        sets.append("paid_at = ?")
        params.append(now)
    if to_status == "CANCELED":
        sets += ["canceled_at = ?", "cancel_reason = ?"]
        params += [now, reason]
        if from_status != "PENDING_PAYMENT":  # 이미 결제한 주문이면 결제한 수단으로 환불한다 (PAY-05)
            sets.append("refund_method = payment_method")
    cur = conn.execute(
        f"UPDATE orders SET {', '.join(sets)} WHERE id = ? AND status = ?",
        (*params, order_id, from_status),
    )
    if cur.rowcount == 0:
        return False
    if to_status == "CANCELED":
        # 잡아 두었던 수량을 되돌린다 (STK-02). 수량 제한이 없는 메뉴는 그대로
        conn.execute(
            "UPDATE menus SET stock = stock + ("
            "  SELECT SUM(quantity) FROM order_items WHERE order_id = ? AND menu_id = menus.id)"
            " WHERE stock IS NOT NULL AND id IN (SELECT menu_id FROM order_items WHERE order_id = ?)",
            (order_id, order_id),
        )
    log_status(conn, order_id, from_status, to_status, now, actor)
    return True


def expire_in_transaction(conn, now: str) -> None:
    for row in conn.execute(
        "SELECT id FROM orders WHERE status = 'PENDING_PAYMENT' AND payment_deadline <= ?", (now,)
    ).fetchall():
        transition(conn, row["id"], "PENDING_PAYMENT", "CANCELED", now, actor="SYSTEM", reason="EXPIRED")


def expire_pending_payments(conn) -> None:
    """입금 기한이 지난 계좌이체 주문을 취소한다 (PAY-02).

    따로 도는 작업 없이, 화면들이 몇 초마다 부르는 API에서 먼저 정리한다.
    시각은 모두 +09:00 ISO 문자열이라 문자열 비교로 앞뒤를 가린다.
    """
    now = now_kst().isoformat()
    if conn.execute(
        "SELECT 1 FROM orders WHERE status = 'PENDING_PAYMENT' AND payment_deadline <= ? LIMIT 1", (now,)
    ).fetchone() is None:
        return
    conn.begin_write()
    try:
        expire_in_transaction(conn, now)
        conn.commit()
    except BaseException:
        conn.rollback()
        raise


def orders_json(conn, orders: list[db.Row]) -> list[dict]:
    """주문 여러 건을 주문 항목과 함께 JSON으로 만든다. 항목은 한 번의 쿼리로 읽는다."""
    if not orders:
        return []
    ids = [o["id"] for o in orders]
    items: dict[int, list[dict]] = {i: [] for i in ids}
    for row in conn.execute(
        "SELECT order_id, menu_id, menu_name, unit_price, quantity FROM order_items "
        f"WHERE order_id IN ({','.join('?' * len(ids))}) ORDER BY id",
        ids,
    ):
        items[row["order_id"]].append(
            {
                "menuId": row["menu_id"],
                "name": row["menu_name"],
                "unitPrice": row["unit_price"],
                "quantity": row["quantity"],
            }
        )
    return [
        {
            "id": o["id"],
            "orderNo": o["order_no"],
            "channel": o["channel"],
            "status": o["status"],
            "total": o["total"],
            "paymentMethod": o["payment_method"],
            "createdAt": o["created_at"],
            "statusChangedAt": o["status_changed_at"],
            "paidAt": o["paid_at"],
            "paymentDeadline": o["payment_deadline"],
            "canceledAt": o["canceled_at"],
            "cancelReason": o["cancel_reason"],
            "refundMethod": o["refund_method"],
            "items": items[o["id"]],
        }
        for o in orders
    ]


def order_json(conn, order: db.Row) -> dict:
    data = orders_json(conn, [order])[0]
    if order["status"] == "PENDING_PAYMENT":
        data["transferAccount"] = TRANSFER_ACCOUNT
    return data


def current_or_latest_session(conn) -> db.Row | None:
    """영업 중인 회차. 영업을 종료했으면 직전 회차 (남은 주문 처리·손님 조회용)."""
    return db.get_open_session(conn) or conn.execute(
        "SELECT id, started_at, accepting FROM business_sessions ORDER BY id DESC LIMIT 1"
    ).fetchone()


# ---------- 메뉴: T-01 표시 · T-02/STK-05 품절·수량 · MNU-01 등록·수정 ----------

MAX_STOCK = 9999
MAX_PRICE = 1_000_000
MAX_NAME = 30


def menu_json(row: db.Row) -> dict:
    stock = row["stock"]
    return {
        "id": row["id"],
        "name": row["name"],
        "price": row["price"],
        # 화면은 soldOut만 보면 된다: 운영자가 품절로 바꿨거나 남은 수량이 0이면 품절 (STK-04)
        "soldOut": bool(row["sold_out"]) or stock == 0,
        "manualSoldOut": bool(row["sold_out"]),
        "remaining": stock,  # None이면 수량 제한 없음
    }


def parse_stock(value):
    if value is None:
        return None
    if type(value) is not int or not 0 <= value <= MAX_STOCK:  # bool은 int의 하위 타입이라 type()으로 비교
        raise ApiError(400, f"남은 수량은 0~{MAX_STOCK} 사이 숫자로 적어 주세요. 비우면 제한 없음이에요.")
    return value


def parse_name(value) -> str:
    name = value.strip() if isinstance(value, str) else ""
    if not 1 <= len(name) <= MAX_NAME:
        raise ApiError(400, f"메뉴 이름은 1~{MAX_NAME}자로 적어 주세요.")
    return name


def parse_price(value) -> int:
    if type(value) is not int or not 0 <= value <= MAX_PRICE:
        raise ApiError(400, f"가격은 0~{MAX_PRICE:,}원 사이로 적어 주세요.")
    return value


def get_menu_row(conn, menu_id: int) -> db.Row:
    row = conn.execute(
        "SELECT id, name, price, sold_out, stock FROM menus WHERE id = ?", (menu_id,)
    ).fetchone()
    if row is None:
        raise ApiError(404, "없는 메뉴입니다.")
    return row


@app.get("/api/menus")
def list_menus():
    conn = db.get_db()
    expire_pending_payments(conn)  # 입금 기한이 지난 주문의 수량을 손님 화면에 바로 돌려준다
    rows = conn.execute(
        "SELECT id, name, price, sold_out, stock FROM menus ORDER BY sort_order, id"
    ).fetchall()
    return jsonify([menu_json(r) for r in rows])


@app.post("/api/admin/menus")
@operator_required
def create_menu():  # MNU-01
    payload = json_body()
    name = parse_name(payload.get("name"))
    price = parse_price(payload.get("price"))
    stock = parse_stock(payload.get("stock"))
    conn = db.get_db()
    menu_id = conn.execute(
        "INSERT INTO menus (name, price, stock, sort_order)"
        " VALUES (?, ?, ?, (SELECT COALESCE(MAX(sort_order), 0) + 1 FROM menus)) RETURNING id",
        (name, price, stock),
    ).fetchone()[0]
    return jsonify(menu_json(get_menu_row(conn, menu_id))), 201


@app.patch("/api/admin/menus/<int:menu_id>")
@operator_required
def update_menu(menu_id: int):
    """보낸 칸만 고친다: name, price (MNU-01), soldOut (T-02), stock (STK-05).

    품절 여부와 수량은 '바꾸기'가 아니라 '정하기'로 받는다.
    {"soldOut": true}를 두 번 보내도 품절 그대로라, 연타·재전송에도 결과가 같다.
    """
    payload = json_body()
    changes: dict[str, object] = {}
    if "name" in payload:
        changes["name"] = parse_name(payload["name"])
    if "price" in payload:
        changes["price"] = parse_price(payload["price"])
    if "soldOut" in payload:
        if not isinstance(payload["soldOut"], bool):
            raise ApiError(400, "품절 여부(soldOut)를 true 또는 false로 보내 주세요.")
        changes["sold_out"] = int(payload["soldOut"])
    if "stock" in payload:
        changes["stock"] = parse_stock(payload["stock"])
    if not changes:
        raise ApiError(400, "고칠 내용(name, price, soldOut, stock)을 보내 주세요.")

    conn = db.get_db()
    conn.begin_write()
    try:
        menu = get_menu_row(conn, menu_id)
        # 장바구니에 담긴 금액과 실제 결제 금액이 달라지지 않게, 영업 중에는 가격을 고정한다
        if "price" in changes and changes["price"] != menu["price"] and db.get_open_session(conn):
            raise ApiError(409, "영업 중에는 가격을 바꿀 수 없어요. 영업을 종료한 뒤 바꿔 주세요.")
        conn.execute(
            f"UPDATE menus SET {', '.join(f'{k} = ?' for k in changes)} WHERE id = ?",
            (*changes.values(), menu_id),
        )
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    return jsonify(menu_json(get_menu_row(conn, menu_id)))


@app.delete("/api/admin/menus/<int:menu_id>")
@operator_required
def delete_menu(menu_id: int):
    conn = db.get_db()
    get_menu_row(conn, menu_id)
    if conn.execute("SELECT 1 FROM order_items WHERE menu_id = ? LIMIT 1", (menu_id,)).fetchone():
        raise ApiError(409, "주문 내역에 남아 있는 메뉴라 지울 수 없어요. 품절로 바꿔 주세요.")
    conn.execute("DELETE FROM menus WHERE id = ?", (menu_id,))
    conn.commit()
    return jsonify(ok=True)


# ---------- 운영자 인증 ----------

@app.post("/api/admin/login")
def operator_login():
    if not OPERATOR_PIN:
        return jsonify(error="서버에 운영자 PIN이 설정되지 않았습니다."), 503
    pin = str(json_body().get("pin", ""))
    if not hmac.compare_digest(pin.encode(), OPERATOR_PIN.encode()):
        return jsonify(error="PIN이 올바르지 않습니다."), 401
    session["operator"] = True
    return jsonify(ok=True)


@app.post("/api/admin/logout")
def operator_logout():
    session.pop("operator", None)
    return jsonify(ok=True)


@app.get("/api/admin/me")
@operator_required
def operator_me():
    return jsonify(ok=True)


# ---------- T-10 영업 시작·종료 · STK-01 수량 설정 · MNU-04 마감 점검 ----------

def business_session_json(row: db.Row | None) -> dict:
    if row is None:
        return {"open": False, "accepting": False}
    # round: 그날(KST) 몇 번째 영업인지. 화면에 'N회차'로 보여 준다
    round_no = db.get_db().execute(
        "SELECT COUNT(*) FROM business_sessions WHERE substr(started_at, 1, 10) = ? AND id <= ?",
        (row["started_at"][:10], row["id"]),
    ).fetchone()[0]
    return {
        "open": True, "accepting": bool(row["accepting"]), "id": row["id"],
        "startedAt": row["started_at"], "round": round_no,
    }


@app.get("/api/session")
def get_business_session():
    """손님·운영자 화면이 주문 접수 가능 여부(open이고 accepting)와 트럭·입금 계좌 정보를 확인한다."""
    return jsonify(
        business_session_json(db.get_open_session(db.get_db()))
        | {"truckName": TRUCK_NAME, "transfer": TRANSFER_INFO, "transferTimeoutMinutes": TRANSFER_TIMEOUT_MINUTES}
    )


@app.post("/api/admin/session/start")
@operator_required
def start_business_session():
    """영업을 시작하며 메뉴별 판매 가능 수량을 정한다 (STK-01, MNU-03).

    본문(선택): {"stocks": [{"menuId": 1, "stock": 30}, {"menuId": 2, "stock": null}]}
    stock이 null이면 제한 없음. 목록에 없는 메뉴는 수량을 그대로 둔다.
    새 영업은 새로 준비한 재료로 시작하므로, 지난 영업에서 손으로 걸어 둔 품절은 푼다.
    """
    stocks = json_body().get("stocks", [])
    if not isinstance(stocks, list):
        raise ApiError(400, "수량 목록(stocks)이 올바르지 않습니다.")
    parsed: dict[int, int | None] = {}
    for entry in stocks:
        menu_id = entry.get("menuId") if isinstance(entry, dict) else None
        if type(menu_id) is not int or "stock" not in entry:
            raise ApiError(400, "수량 목록(stocks)이 올바르지 않습니다.")
        parsed[menu_id] = parse_stock(entry["stock"])

    conn = db.get_db()
    conn.begin_write()
    try:
        if parsed:
            found = conn.execute(
                f"SELECT COUNT(*) FROM menus WHERE id IN ({','.join('?' * len(parsed))})", list(parsed)
            ).fetchone()[0]
            if found != len(parsed):
                raise ApiError(400, "없는 메뉴가 포함되어 있습니다.")
        try:
            conn.execute("INSERT INTO business_sessions (started_at) VALUES (?)", (now_kst().isoformat(),))
        except db.IntegrityError:  # one_open_session 인덱스: 이미 영업 중
            raise ApiError(409, "이미 영업 중입니다.") from None
        conn.execute("UPDATE menus SET sold_out = 0")
        conn.executemany("UPDATE menus SET stock = ? WHERE id = ?", [(s, i) for i, s in parsed.items()])
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    # 순번은 회차마다 따로 매기므로 새 회차의 주문은 H-001, M-001부터 시작한다
    return jsonify(business_session_json(db.get_open_session(conn))), 201


@app.post("/api/admin/session/end")
@operator_required
def end_business_session():
    """남은 주문이 있으면 종료하지 않고 새 주문 접수만 멈춘 뒤 남은 주문을 알려 준다 (MNU-04).

    남은 주문을 모두 처리(픽업 완료·취소)한 뒤 다시 부르면 영업을 종료한다.
    """
    conn = db.get_db()
    expire_pending_payments(conn)
    conn.begin_write()
    try:
        business = db.get_open_session(conn)
        if business is None:
            raise ApiError(409, "영업 중이 아닙니다.")
        unfinished = conn.execute(
            f"SELECT order_no, status FROM orders WHERE session_id = ?"
            f" AND status IN ({','.join('?' * len(UNFINISHED))}) ORDER BY id",
            (business["id"], *UNFINISHED),
        ).fetchall()
        if unfinished:
            conn.execute("UPDATE business_sessions SET accepting = 0 WHERE id = ?", (business["id"],))
            conn.commit()
            return jsonify(
                error=f"처리하지 않은 주문 {len(unfinished)}건이 있어 영업을 끝낼 수 없어요. 새 주문 접수는 멈췄어요.",
                unfinished=[{"orderNo": r["order_no"], "status": r["status"]} for r in unfinished],
                session=business_session_json(db.get_open_session(conn)),
            ), 409
        conn.execute(
            "UPDATE business_sessions SET ended_at = ?, accepting = 0 WHERE id = ?",
            (now_kst().isoformat(), business["id"]),
        )
        conn.commit()
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    return jsonify(business_session_json(None) | {"endedSessionId": business["id"]})


@app.post("/api/admin/session/resume")
@operator_required
def resume_business_session():
    """주문 마감을 풀고 다시 주문을 받는다."""
    conn = db.get_db()
    cur = conn.execute("UPDATE business_sessions SET accepting = 1 WHERE ended_at IS NULL")
    conn.commit()
    if cur.rowcount == 0:
        raise ApiError(409, "영업 중이 아닙니다.")
    return jsonify(business_session_json(db.get_open_session(conn)))


# ---------- T-03 현장 주문 · T-04 모바일 주문 · T-05 주문번호 · STK-02 수량 차감 · PAY-02 입금 대기 ----------

PAYMENT_METHODS = {"CARD", "TRANSFER"}
MAX_QUANTITY = 99      # 한 메뉴 최대 수량
MAX_LINES = 20         # 한 주문의 메뉴 종류 수 상한


def parse_order_request(payload) -> tuple[str, str, dict[int, int]]:
    """요청 본문을 검사해 (멱등 키, 결제수단, {메뉴 ID: 수량})을 돌려준다."""
    if not isinstance(payload, dict):
        raise ApiError(400, "주문 내용이 올바르지 않습니다.")

    key = payload.get("idempotencyKey")
    if not isinstance(key, str) or not 8 <= len(key) <= 64:
        raise ApiError(400, "주문 식별 키가 올바르지 않습니다.")

    method = payload.get("paymentMethod")
    if method not in PAYMENT_METHODS:
        raise ApiError(400, "결제수단을 골라 주세요.")

    items = payload.get("items")
    if not isinstance(items, list) or not items:
        raise ApiError(400, "메뉴를 하나 이상 골라 주세요.")

    quantities: dict[int, int] = {}
    for item in items:
        menu_id = item.get("menuId") if isinstance(item, dict) else None
        quantity = item.get("quantity") if isinstance(item, dict) else None
        if type(menu_id) is not int or type(quantity) is not int or quantity < 1:
            raise ApiError(400, "메뉴와 수량이 올바르지 않습니다.")
        quantities[menu_id] = quantities.get(menu_id, 0) + quantity

    if len(quantities) > MAX_LINES:
        raise ApiError(400, f"한 번에 {MAX_LINES}가지 메뉴까지 주문할 수 있습니다.")
    if any(q > MAX_QUANTITY for q in quantities.values()):
        raise ApiError(400, f"한 메뉴는 {MAX_QUANTITY}개까지 주문할 수 있습니다.")
    return key, method, quantities


def create_order(channel: str):
    """결제 버튼을 누른 순간 주문을 등록하고 주문번호를 발급한다.

    현장 주문(H)은 운영자가 결제를 확인한 뒤 등록하므로 바로 '접수'다.
    모바일 주문(M)은 카드면 바로 '접수', 계좌이체면 손님이 '입금 완료'를 누른 뒤
    '입금 대기'로 두었다가 운영자가 입금을 확인하면 대기열에 오른다.
    어느 쪽이든 수량은 이때 잡아 둔다 (STK-02).

    begin_write()로 쓰기 잠금(advisory lock)을 먼저 잡아, 동시에 들어온 주문도 한 건씩 처리한다.
    그래서 영업 여부·품절·남은 수량 확인과 차감·순번 계산 사이에 다른 주문이 끼어들지 못한다.
    """
    key, method, quantities = parse_order_request(request.get_json(silent=True))
    conn = db.get_db()
    conn.begin_write()
    try:
        # 같은 요청이 다시 오면(버튼 연타, 재전송) 새로 만들지 않고 처음 주문을 돌려준다
        existing = conn.execute("SELECT * FROM orders WHERE idempotency_key = ?", (key,)).fetchone()
        if existing is not None:
            if existing["channel"] != channel:
                raise ApiError(409, "이미 사용한 주문 식별 키입니다.")
            result = order_json(conn, existing)
            conn.rollback()
            return jsonify(result), 200

        now_dt = now_kst()
        now = now_dt.isoformat()
        expire_in_transaction(conn, now)  # 기한이 지난 입금 대기 주문의 수량을 먼저 돌려받는다

        business = db.get_open_session(conn)
        if business is None:
            raise ApiError(409, "지금은 영업 시간이 아니어서 주문할 수 없습니다.", closed=True)
        if not business["accepting"]:
            raise ApiError(409, "주문 접수를 마감했어요.", closed=True)

        ids = list(quantities)
        menus = {
            row["id"]: row
            for row in conn.execute(
                f"SELECT id, name, price, sold_out, stock FROM menus WHERE id IN ({','.join('?' * len(ids))})",
                ids,
            )
        }
        if len(menus) != len(ids):
            raise ApiError(400, "없는 메뉴가 포함되어 있습니다.")
        sold_out = [menus[i] for i in ids if menus[i]["sold_out"] or menus[i]["stock"] == 0]
        if sold_out:
            names = ", ".join(m["name"] for m in sold_out)
            raise ApiError(
                409, f"품절된 메뉴가 있어 주문할 수 없습니다: {names}",
                soldOut=[m["id"] for m in sold_out],
            )
        short = [menus[i] for i in ids if menus[i]["stock"] is not None and menus[i]["stock"] < quantities[i]]
        if short:
            names = ", ".join(f"{m['name']}({m['stock']}개 남음)" for m in short)
            raise ApiError(
                409, f"남은 수량보다 많이 담았어요: {names}",
                insufficient=[{"menuId": m["id"], "remaining": m["stock"]} for m in short],
            )

        # 순번은 영업 회차·경로마다 따로 매긴다 (명세 9.3)
        seq = conn.execute(
            "SELECT COALESCE(MAX(seq), 0) + 1 FROM orders WHERE session_id = ? AND channel = ?",
            (business["id"], channel),
        ).fetchone()[0]
        order_no = f"{channel}-{seq:03d}"
        total = sum(menus[i]["price"] * q for i, q in quantities.items())
        if method == "CARD" or channel == "H":
            status, paid_at, deadline = "RECEIVED", now, None
        else:
            status, paid_at = "PENDING_PAYMENT", None
            deadline = (now_dt + timedelta(minutes=TRANSFER_TIMEOUT_MINUTES)).isoformat()

        order_id = conn.execute(
            "INSERT INTO orders (session_id, channel, seq, order_no, status, total, payment_method,"
            " idempotency_key, created_at, status_changed_at, paid_at, payment_deadline)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id",
            (business["id"], channel, seq, order_no, status, total, method, key, now, now, paid_at, deadline),
        ).fetchone()[0]
        conn.executemany(
            "INSERT INTO order_items (order_id, menu_id, menu_name, unit_price, quantity)"
            " VALUES (?, ?, ?, ?, ?)",
            [(order_id, i, menus[i]["name"], menus[i]["price"], q) for i, q in quantities.items()],
        )
        conn.executemany(
            "UPDATE menus SET stock = stock - ? WHERE id = ? AND stock IS NOT NULL",
            [(q, i) for i, q in quantities.items()],
        )
        log_status(conn, order_id, None, status, now, "CUSTOMER" if channel == "M" else "OPERATOR")
        order = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
        result = order_json(conn, order)
        conn.commit()
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    return jsonify(result), 201


@app.post("/api/orders")
def create_mobile_order():  # T-04
    return create_order("M")


@app.post("/api/admin/orders")
@operator_required
def create_counter_order():  # T-03
    return create_order("H")


# ---------- T-06 주문 관리 · 입금 확인 · 픽업 확인 · 되돌리기 ----------

@app.get("/api/admin/orders")
@operator_required
def list_orders():
    """영업 중인 회차의 주문 목록. 영업을 종료한 뒤에도 직전 회차를 보여 준다.

    대기열은 결제(입금 확인)한 순서다. 입금 대기 주문은 등록 순서로 따로 본다.
    """
    conn = db.get_db()
    expire_pending_payments(conn)
    business = current_or_latest_session(conn)
    if business is None:
        return jsonify(sessionId=None, orders=[])
    rows = conn.execute(
        "SELECT * FROM orders WHERE session_id = ? AND status != 'CANCELED'"
        " ORDER BY COALESCE(paid_at, created_at), id",
        (business["id"],),
    ).fetchall()
    return jsonify(sessionId=business["id"], orders=orders_json(conn, rows))


@app.patch("/api/admin/orders/<int:order_id>")
@operator_required
def change_order_status(order_id: int):
    """본문: {"from": "RECEIVED", "status": "COOKING"}.

    바꾸기 전 상태(from)를 함께 받아, 화면이 본 상태 그대로일 때만 바꾼다.
    같은 '접수'로 가는 요청도 입금 확인(입금 대기→접수)인지 되돌리기(조리 중→접수)인지 구분된다.
    """
    payload = json_body()
    from_status, to_status = payload.get("from"), payload.get("status")
    if (from_status, to_status) not in TRANSITIONS:
        raise ApiError(400, "바꿀 수 없는 상태입니다.")

    conn = db.get_db()
    expire_pending_payments(conn)
    conn.begin_write()
    try:
        changed = transition(conn, order_id, from_status, to_status, now_kst().isoformat())
        conn.commit()
    except BaseException:
        conn.rollback()
        raise
    order = conn.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if order is None:
        raise ApiError(404, "없는 주문입니다.")
    if not changed:
        current = STATUS_LABELS[order["status"]]
        return jsonify(error=f"이미 '{current}' 상태라 바꿀 수 없습니다.", order=order_json(conn, order)), 409
    return jsonify(order_json(conn, order))


# ---------- T-07 손님 주문 조회 (CUS-01) ----------

# "M-001", "m001", "M-1"처럼 적어도 같은 주문번호로 읽는다
ORDER_NO_PATTERN = re.compile(r"([HM])-?([0-9]{1,4})")


@app.get("/api/orders/<order_no>")
def get_customer_order(order_no: str):
    """주문번호로 현재 영업 회차의 주문을 찾는다 (명세 9.7: 테스트 버전은 주문번호만으로 조회 허용).

    영업을 종료한 뒤에도 기다리던 손님이 상태를 볼 수 있게 직전 회차에서 찾는다.
    결제·환불 같은 운영 정보는 빼고, 앞에 기다리는 주문 수(ahead)를 더해 돌려준다.
    """
    match = ORDER_NO_PATTERN.fullmatch(order_no.strip().upper())
    if match is None:
        raise ApiError(400, "H-002처럼 H 또는 M과 숫자로 입력해 주세요.")
    normalized = f"{match[1]}-{int(match[2]):03d}"

    conn = db.get_db()
    expire_pending_payments(conn)
    business = current_or_latest_session(conn)
    order = None
    if business is not None:
        order = conn.execute(
            "SELECT * FROM orders WHERE session_id = ? AND order_no = ?", (business["id"], normalized)
        ).fetchone()
    if order is None:
        raise ApiError(404, f"{normalized}번 주문을 현재 영업 회차에서 찾을 수 없어요.")

    data = order_json(conn, order)
    for key in ("paymentMethod", "refundMethod", "paidAt"):
        data.pop(key)
    data["ahead"] = None
    if order["status"] in ("RECEIVED", "COOKING"):
        data["ahead"] = conn.execute(
            "SELECT COUNT(*) FROM orders WHERE session_id = ? AND status IN ('RECEIVED', 'COOKING')"
            " AND (paid_at, id) < (?, ?)",
            (order["session_id"], order["paid_at"], order["id"]),
        ).fetchone()[0]
    return jsonify(data)


# ---------- T-08 영업 후 내역 조회 · HIS-04 정산 ----------

DATE_PATTERN = re.compile(r"[0-9]{4}-[0-9]{2}-[0-9]{2}")  # \d는 전각 숫자도 받아서 쓰지 않는다


def settlement(orders: list[dict]) -> dict:
    """회차 하나의 정산 요약 (HIS-04). 매출은 결제됐고 취소되지 않은 주문만 센다."""
    paid = [o for o in orders if o["paidAt"] and o["status"] != "CANCELED"]
    by_method = {"CARD": 0, "TRANSFER": 0}
    menus: dict[int, dict] = {}
    for o in paid:
        by_method[o["paymentMethod"]] += o["total"]
        for i in o["items"]:
            line = menus.setdefault(i["menuId"], {"name": i["name"], "quantity": 0, "amount": 0})
            line["quantity"] += i["quantity"]
            line["amount"] += i["unitPrice"] * i["quantity"]
    canceled = [o for o in orders if o["status"] == "CANCELED"]
    refunds = [o for o in canceled if o["refundMethod"]]
    return {
        "orderCount": len(orders),
        "paidCount": len(paid),
        "sales": sum(by_method.values()),
        "byMethod": by_method,
        "menus": sorted(menus.values(), key=lambda m: -m["quantity"]),
        "canceledCount": len(canceled),
        "expiredCount": sum(1 for o in canceled if o["cancelReason"] == "EXPIRED"),
        "refundCount": len(refunds),
        "refundAmount": sum(o["total"] for o in refunds),
        "pendingCount": sum(1 for o in orders if o["status"] == "PENDING_PAYMENT"),
    }


@app.get("/api/admin/history")
@operator_required
def order_history():
    """고른 날짜(기본 오늘, KST)에 시작한 영업 회차별로 주문 전체, 최종 상태, 정산 요약을 돌려준다.

    자정을 넘긴 회차는 시작한 날짜에 묶는다 (명세 9.3). 취소한 주문도 '취소'로 남긴다 (명세 9.4).
    """
    raw = request.args.get("date") or now_kst().date().isoformat()
    try:
        if not DATE_PATTERN.fullmatch(raw):
            raise ValueError
        day = date.fromisoformat(raw).isoformat()
    except ValueError:
        raise ApiError(400, "날짜는 2026-12-15처럼 보내 주세요.") from None

    conn = db.get_db()
    expire_pending_payments(conn)
    # started_at은 '2026-12-15T10:34:37+09:00' 꼴이라 앞 10자가 KST 날짜다
    sessions = conn.execute(
        "SELECT id, started_at, ended_at FROM business_sessions"
        " WHERE substr(started_at, 1, 10) = ? ORDER BY id",
        (day,),
    ).fetchall()
    orders_by_session: dict[int, list[db.Row]] = {s["id"]: [] for s in sessions}
    if sessions:
        ids = list(orders_by_session)
        for row in conn.execute(
            f"SELECT * FROM orders WHERE session_id IN ({','.join('?' * len(ids))}) ORDER BY id", ids
        ).fetchall():
            orders_by_session[row["session_id"]].append(row)
    by_id = {o["id"]: o for o in orders_json(conn, [o for rows in orders_by_session.values() for o in rows])}

    result = []
    for s in sessions:
        session_orders = [by_id[o["id"]] for o in orders_by_session[s["id"]]]
        result.append(
            {
                "id": s["id"],
                "startedAt": s["started_at"],
                "endedAt": s["ended_at"],
                "orders": session_orders,
                "summary": settlement(session_orders),
            }
        )
    return jsonify(date=day, sessions=result)
