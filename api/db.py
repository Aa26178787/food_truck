"""PostgreSQL(AWS RDS) 연결, 스키마 초기화, KST 시각 도우미.

DATABASE_URL 하나로 어디에 붙을지 정한다.
- 로컬: compose의 db 컨테이너 (postgresql://foodtruck:...@db:5432/foodtruck)
- AWS: RDS 엔드포인트 (postgresql://...@xxxx.rds.amazonaws.com:5432/foodtruck?sslmode=require)

app.py의 SQL은 '?' 자리표시자로 적고, 여기서 psycopg의 '%s'로 바꿔 보낸다.
"""
import os
import time
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import psycopg
from psycopg.pq import TransactionStatus
from psycopg_pool import ConnectionPool
from flask import g

KST = ZoneInfo("Asia/Seoul")
DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://foodtruck:foodtruck@localhost:5432/foodtruck")
SCHEMA_PATH = Path(__file__).with_name("schema.sql")
POOL_MAX = int(os.environ.get("DB_POOL_MAX") or 10)
# 쓰기 트랜잭션을 한 줄로 세우는 advisory lock 번호 (SQLite의 BEGIN IMMEDIATE 역할)
WRITE_LOCK_KEY = 7_202_612

IntegrityError = psycopg.IntegrityError

# 메뉴 표가 비어 있을 때만 넣는 예시 메뉴 (이름, 가격, 표시 순서)
SAMPLE_MENUS = [
    ("닭꼬치", 4000, 1), ("떡볶이", 5000, 2), ("회오리감자", 4500, 3), ("어묵꼬치", 3000, 4), ("레몬에이드", 3500, 5),
]


def now_kst() -> str:
    """모든 시각은 한국 시간으로 저장한다 (명세 9.1 시간 기준)."""
    return datetime.now(KST).isoformat(timespec="seconds")


class Row(tuple):
    """row[0]처럼 순서로도, row["name"]처럼 열 이름으로도 읽는 행."""

    def __new__(cls, names, values):
        row = super().__new__(cls, values)
        row._index = names
        return row

    def __getitem__(self, key):
        if isinstance(key, str):
            return tuple.__getitem__(self, self._index[key])
        return tuple.__getitem__(self, key)

    def keys(self):
        return list(self._index)


def row_factory(cursor):
    names = {d.name: i for i, d in enumerate(cursor.description or [])}
    return lambda values: Row(names, values)


def _sql(query: str) -> str:
    return query.replace("%", "%%").replace("?", "%s")


class Conn:
    """요청 하나가 쓰는 연결. 자동 커밋으로 두고, 여러 문장을 묶을 때만 begin_write()로 트랜잭션을 연다."""

    def __init__(self, raw: psycopg.Connection):
        self.raw = raw

    def execute(self, query: str, params=()):
        return self.raw.execute(_sql(query), params)

    def executemany(self, query: str, params_seq) -> None:
        with self.raw.cursor() as cur:
            cur.executemany(_sql(query), list(params_seq))

    def begin_write(self) -> None:
        """쓰기 트랜잭션을 연다. 다른 쓰기 트랜잭션이 끝날 때까지 기다리므로
        확인(영업 여부·남은 수량)과 변경(차감·순번) 사이에 다른 요청이 끼어들지 못한다."""
        self.raw.execute("BEGIN")
        self.raw.execute("SELECT pg_advisory_xact_lock(%s)", (WRITE_LOCK_KEY,))

    @property
    def in_transaction(self) -> bool:
        return self.raw.info.transaction_status != TransactionStatus.IDLE

    def commit(self) -> None:
        self.raw.commit()

    def rollback(self) -> None:
        self.raw.rollback()


_pool: ConnectionPool | None = None


def _configure(raw: psycopg.Connection) -> None:
    raw.autocommit = True
    raw.row_factory = row_factory


def pool() -> ConnectionPool:
    global _pool
    if _pool is None:
        _pool = ConnectionPool(
            DATABASE_URL, min_size=1, max_size=POOL_MAX, configure=_configure,
            check=ConnectionPool.check_connection, open=True,
        )
    return _pool


def get_db() -> Conn:
    """요청마다 풀에서 연결 하나를 빌리고 요청이 끝나면 돌려준다."""
    if "db" not in g:
        g.db = Conn(pool().getconn())
    return g.db


def close_db(_exc=None) -> None:
    conn = g.pop("db", None)
    if conn is not None:
        if conn.in_transaction:  # 예외로 끝난 요청이 열어 둔 트랜잭션은 버린다
            conn.rollback()
        pool().putconn(conn.raw)


def get_open_session(conn: Conn) -> Row | None:
    """영업 중인 회차를 돌려준다. 영업 중이 아니면 None (주문 접수 가능 여부 판단에도 쓴다)."""
    return conn.execute(
        "SELECT id, started_at, accepting FROM business_sessions WHERE ended_at IS NULL"
    ).fetchone()


def _connect_with_retry(timeout_s: float = 60) -> psycopg.Connection:
    """DB가 막 뜨는 중이면(로컬 컨테이너·RDS 재시작) 잠시 기다렸다가 붙는다."""
    deadline = time.monotonic() + timeout_s
    while True:
        try:
            raw = psycopg.connect(DATABASE_URL, connect_timeout=5)
            _configure(raw)
            return raw
        except psycopg.OperationalError:
            if time.monotonic() > deadline:
                raise
            time.sleep(1)


def init_db() -> None:
    """표를 만들고(이미 있으면 그대로), 메뉴가 없으면 예시 메뉴를 넣는다."""
    raw = _connect_with_retry()
    try:
        conn = Conn(raw)
        conn.begin_write()  # 서버 여러 대가 동시에 떠도 한 번만 만든다
        raw.execute(SCHEMA_PATH.read_text(encoding="utf-8"))
        if conn.execute("SELECT COUNT(*) FROM menus").fetchone()[0] == 0:
            conn.executemany("INSERT INTO menus (name, price, sort_order) VALUES (?, ?, ?)", SAMPLE_MENUS)
        conn.commit()
    finally:
        raw.close()


def init_app(app) -> None:
    init_db()
    app.teardown_appcontext(close_db)
