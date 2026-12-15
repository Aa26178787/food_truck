# 푸드트럭 주문·결제 관리 시스템 (테스트 버전)

행사장 푸드트럭의 현장 주문과 손님 모바일 주문을 주문번호 하나로 묶어 관리한다.
요구사항: [요구기능명세서](https://claude.ai/artifact/X31rDNKEkuB5Kn9mWPYhex) 9장 테스트 버전 구현 기준.

## 1. 서비스 소개

- 대상 사용자: 푸드트럭 운영자 1명, 휴대폰 브라우저로 주문하는 손님
- 핵심 기능: 메뉴·품절 표시, 현장 주문, 모바일 주문, 주문 상태 확인, 영업 회차별 내역 조회
- 결제는 API를 연동하지 않고 결제 흐름 화면만 구현한다

## 2. AWS 구성도

```
손님 휴대폰 ─┐
             ├─ http://<탄력적 IP> ─▶ EC2(Ubuntu) ─▶ nginx :80 ─┬─ /        손님 화면
운영자 태블릿 ┘                                                  ├─ /admin/  운영자 화면
                                                                 └─ /api/   ─▶ Flask :5000 ─▶ RDS PostgreSQL :5432
```

| 서비스 | 역할 | 선택 이유 |
|---|---|---|
| EC2 | Docker Compose로 nginx·Flask 실행 | 서버에는 상태를 두지 않아 다시 만들어도 데이터가 남는다 |
| RDS (PostgreSQL 16) | 메뉴·영업 회차·주문·상태 기록 저장 | 백업·장애 복구를 AWS가 맡고, 서버를 늘려도 모두 같은 DB를 본다 |
| 탄력적 IP | 고정 주소 | 인스턴스를 중지·시작해도 손님에게 준 QR 주소가 유지됨 |
| 보안 그룹 | EC2: HTTP 80 전체, SSH 22 내 IP만 / RDS: 5432를 EC2 보안 그룹에서만 | 손님 휴대폰에서 접속해야 하고, DB는 외부에 열지 않는다 |

### ELB·Auto Scaling·Redis 검토

- 적용하지 않음: 트럭 1대·운영자 1명 규모라 서버 1대로 충분하다.
- 도입 조건: DB가 이미 RDS로 분리돼 있어, 트럭이 늘면 ALB 뒤에 EC2를 여러 대 두기만 하면 된다.
  (주문 동시 처리는 DB의 advisory lock으로 한 줄로 세우므로 서버가 여러 대여도 수량·번호가 겹치지 않는다.)
  실시간 알림을 서버 간에 전달해야 하면 그때 Redis Pub/Sub을 추가한다.

## 3. 실행·배포

### 로컬 실행 (Docker Desktop)

```bash
cp .env.example .env        # OPERATOR_PIN, SECRET_KEY 값 변경, COMPOSE_PROFILES=localdb 켜기
docker compose up -d --build   # localdb 프로필: RDS 대신 postgres 컨테이너를 함께 띄운다
curl -i http://localhost:8080/api/health
```

- 손님 화면: http://localhost:8080/
- 운영자 화면: http://localhost:8080/admin/
- 종료: `docker compose down` (데이터는 `pgdata` 볼륨에 남음. 볼륨까지 지우려면 `docker compose down -v`)

### RDS 만들기

1. RDS → 데이터베이스 생성: PostgreSQL 16, 템플릿 '프리 티어', 인스턴스 db.t4g.micro(또는 db.t3.micro)
2. DB 이름 `foodtruck`, 마스터 사용자 `foodtruck`, 암호 설정. 퍼블릭 액세스 '아니요', EC2와 같은 VPC
3. RDS 보안 그룹 인바운드: PostgreSQL 5432, 소스 = EC2 인스턴스의 보안 그룹
4. 생성 후 '엔드포인트'를 복사해 EC2의 `.env`에 적는다

```
DATABASE_URL=postgresql://foodtruck:<암호>@<엔드포인트>:5432/foodtruck?sslmode=require
```

표는 서버가 처음 뜰 때 자동으로 만든다 (`api/schema.sql`).

### EC2 배포

```bash
git clone <본인 저장소 주소> food_truck && cd food_truck
cp .env.example .env        # WEB_PORT=80, OPERATOR_PIN, SECRET_KEY, DATABASE_URL(RDS) 설정. COMPOSE_PROFILES는 비워 둔다
sudo docker compose up -d --build
sudo docker compose ps
curl -i http://localhost/api/health
```

| 항목 | 값 |
|---|---|
| 외부 포트 | `WEB_PORT` (로컬 8080, EC2 80) → nginx 80 |
| 내부 API | nginx → `api:5000` (외부 미공개) |
| 데이터 | `DATABASE_URL`의 PostgreSQL (AWS: RDS, 로컬: `db` 컨테이너 + `pgdata` 볼륨) |

### 예전 SQLite 데이터 옮기기 (한 번만)

SQLite 시절 데이터는 `food_truck_data` 볼륨에 그대로 남아 있다. 새 DB에 영업·주문이 없을 때만 옮기므로 두 번 돌려도 안전하다.

```bash
docker compose run --rm -T -v food_truck_data:/data api python migrate_sqlite.py /data/food_truck.db
```

## 4. API 계획

명세 9장 테스트 버전(T-01~T-10)에 5장 1단계 필수 기능 일부를 더했다.

| 기능 | 메서드·경로 | 화면 | 상태 |
|---|---|---|---|
| 상태 확인 | `GET /api/health` | 공통 | 구현 |
| T-01 메뉴 표시 · ORD-02 남은 수량 | `GET /api/menus` (`soldOut`, `manualSoldOut`, `remaining`) | 공통 | 구현 |
| 운영자 인증 | `POST /api/admin/login`, `POST /api/admin/logout`, `GET /api/admin/me` | 운영자 | 구현 |
| T-10 영업 시작·종료 · STK-01 수량 설정 · MNU-04 마감 점검 | `GET /api/session`, `POST /api/admin/session/start` (`{"stocks": [...]}`), `POST /api/admin/session/end`, `POST /api/admin/session/resume` | 공통·운영자 | 구현 |
| MNU-01 메뉴 등록·수정·삭제 | `POST /api/admin/menus`, `PATCH /api/admin/menus/<id>`, `DELETE /api/admin/menus/<id>` | 운영자 | 구현 (옵션 제외) |
| T-02 품절 · STK-05 수량 조정 | `PATCH /api/admin/menus/<id>` (`{"soldOut": true}`, `{"stock": 30}`) | 운영자 | 구현 |
| T-03 현장 주문 | `POST /api/admin/orders` | 운영자 | 구현 |
| T-04 모바일 주문 | `POST /api/orders` | 손님 | 구현 |
| T-05 주문번호 발급 | T-03·T-04 응답에 포함 (H-001, M-001) | 공통 | 구현 |
| STK-02·04 수량 차감·복원·자동 품절 | 주문 등록 때 차감, 취소·입금 기한 초과 때 복원 | 서버 | 구현 |
| PAY-02 계좌이체 입금 대기·자동 취소 · PAY-05 환불 기록 | 주문 상태 `PENDING_PAYMENT`, 취소 시 `refundMethod` | 공통 | 구현 |
| T-06 상태 변경 · QUE-05 되돌리기 · CUS-04 픽업 확인 | `GET /api/admin/orders`, `PATCH /api/admin/orders/<id>` (`{"from", "status"}`) | 운영자 | 구현 |
| T-07 손님 주문 조회 · CUS-01 앞선 대기 수 | `GET /api/orders/<주문번호>` (`ahead`) | 손님 | 구현 |
| T-08 내역 조회 · HIS-03 검색 · HIS-04 정산 | `GET /api/admin/history?date=YYYY-MM-DD` (회차별 `summary`, 검색은 화면에서) | 운영자 | 구현 |
| T-09 데이터 유지 | RDS PostgreSQL. 예전 SQLite 데이터는 `migrate_sqlite.py`로 옮김 | 서버 | 구현 |

주문 상태: `PENDING_PAYMENT`(입금 대기) → `RECEIVED`(접수) → `COOKING`(조리 중) → `DONE`(완료) → `PICKED_UP`(픽업 완료). 한 단계씩 되돌릴 수 있고, 취소(`CANCELED`)는 입금 대기·접수 단계에서만 한다. 카드는 바로 접수, 계좌이체는 운영자가 입금을 확인하면 접수로 넘어가며, 기한(`TRANSFER_TIMEOUT_MINUTES`, 기본 10분)이 지나면 자동 취소된다. 모든 상태 변경은 `order_status_log`에 시각과 처리 주체로 남는다.

주문 요청 본문 (T-03·T-04 공통):

```json
{ "items": [{ "menuId": 1, "quantity": 2 }], "paymentMethod": "CARD", "idempotencyKey": "<화면에서 만든 32자 키>" }
```

| 응답 | 뜻 |
|---|---|
| 201 | 새 주문 등록, 주문번호 발급 |
| 200 | 같은 `idempotencyKey`로 다시 보낸 요청. 처음 주문을 그대로 돌려줌 |
| 400 | 메뉴·수량·결제수단·키가 올바르지 않음 |
| 409 | 영업 중이 아님·주문 마감(`closed: true`), 품절 메뉴 포함(`soldOut`), 남은 수량 부족(`insufficient`) |

영업 종료(MNU-04): 처리하지 않은 주문(입금 대기·접수·조리 중·완료)이 있으면 409와 함께 `unfinished` 목록을 돌려주고 새 주문 접수만 멈춘다. 모두 픽업 완료나 취소로 처리한 뒤 다시 부르면 종료된다.

손님 주문 조회 (T-07): `GET /api/orders/M-001`은 영업 중인 회차(영업 종료 뒤에는 직전 회차)에서 주문을 찾는다. `m001`, `M-1`처럼 적어도 같은 번호로 읽고, 결제·환불 정보는 빼고 돌려준다. 테스트 버전은 주문번호만으로 조회를 허용한다(명세 9.7). 손님 화면은 주문 ID도 함께 기억해, 새 회차에서 같은 번호가 다시 발급되면 남의 주문을 보여 주지 않는다.

아직 하지 않은 1단계 필수: ORD-01·MNU-01 옵션(맵기 등), ORD-05 현장 손님 QR, PAY-01 카드 단말 연동·승인번호(HIS-01), MNU-02 행사 관리, NFR-05 오프라인 동작, NFR-09 추측하기 어려운 조회 링크.

## 5. 검증 (배포 주소에서의 기능 시험)

| 기능 | 시험 입력 | 기대 결과 | 실제 결과 |
|---|---|---|---|
|  |  |  |  |

## 6. 기록

- 팀 역할:
- AI 활용: Claude Code로 요구사항 검토, 기술스택 구성, 프로젝트 뼈대 작성 (담당 교수 허락)
- 검사 후 자원 정리: EC2 중지·종료, 탄력적 IP 해제
