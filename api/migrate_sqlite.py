"""예전 SQLite DB의 데이터를 PostgreSQL(RDS)로 한 번 옮긴다.

사용법 (compose 폴더에서, SQLite 파일이 든 볼륨을 붙여 실행):
    docker compose run --rm -v food_truck_data:/data api python migrate_sqlite.py /data/food_truck.db

- 대상 DB에 영업 회차나 주문이 하나라도 있으면 아무것도 하지 않는다 (두 번 돌려도 안전).
- 서버가 처음 뜰 때 넣은 예시 메뉴만 있으면 지우고 SQLite의 메뉴로 바꾼다.
- 모두 한 트랜잭션이라 중간에 실패하면 아무것도 바뀌지 않는다.
"""
import sqlite3
import sys

import db

# 옮길 표와 칸 (외래 키 순서대로)
TABLES = {
    "business_sessions": ["id", "started_at", "ended_at", "accepting"],
    "menus": ["id", "name", "price", "sold_out", "sort_order", "stock"],
    "orders": [
        "id", "session_id", "channel", "seq", "order_no", "status", "total", "payment_method",
        "idempotency_key", "created_at", "status_changed_at", "paid_at", "payment_deadline",
        "canceled_at", "cancel_reason", "refund_method",
    ],
    "order_items": ["id", "order_id", "menu_id", "menu_name", "unit_price", "quantity"],
    "order_status_log": ["id", "order_id", "from_status", "to_status", "changed_at", "actor"],
}


def main(path: str) -> None:
    src = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    if src.execute("PRAGMA user_version").fetchone()[0] != 2:
        sys.exit("SQLite DB가 마지막 구조(user_version 2)가 아닙니다. 예전 서버로 한 번 띄워 옮긴 뒤 다시 실행해 주세요.")
    src_tables = {r[0] for r in src.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}

    db.init_db()  # 표가 없으면 만든다
    raw = db._connect_with_retry()
    conn = db.Conn(raw)
    try:
        conn.begin_write()
        used = conn.execute(
            "SELECT (SELECT COUNT(*) FROM business_sessions) + (SELECT COUNT(*) FROM orders)"
        ).fetchone()[0]
        if used:
            print("대상 DB에 이미 영업·주문 데이터가 있어 옮기지 않았어요.")
            conn.rollback()
            return
        conn.execute("DELETE FROM menus")  # 예시 메뉴만 있는 상태

        for table, columns in TABLES.items():
            if table not in src_tables:
                continue
            rows = src.execute(f"SELECT {', '.join(columns)} FROM {table} ORDER BY id").fetchall()
            if rows:
                conn.executemany(
                    f"INSERT INTO {table} ({', '.join(columns)}) VALUES ({', '.join('?' * len(columns))})",
                    rows,
                )
            # id를 그대로 옮겼으니 다음 번호가 겹치지 않게 시퀀스를 맞춘다
            conn.execute(
                f"SELECT setval(pg_get_serial_sequence('{table}', 'id'),"
                f" COALESCE((SELECT MAX(id) FROM {table}), 0) + 1, false)"
            )
            print(f"{table}: {len(rows)}행")
        conn.commit()
        print("옮기기를 마쳤어요.")
    except BaseException:
        if conn.in_transaction:
            conn.rollback()
        raise
    finally:
        raw.close()
        src.close()


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(sys.argv[1])
