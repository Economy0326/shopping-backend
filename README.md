# Shopping Backend

상품 옵션, 주문, 재고, 인증 및 관리자 운영을 담당하는 쇼핑몰 Backend 프로젝트입니다.

단순한 상품 CRUD를 넘어 주문 과정에서 발생하는 재고 경쟁, 상태 변경 충돌, 중복 요청, 데이터 정합성 문제를 해결하는 데 집중했습니다.

무통장 입금 기반으로 회원 및 비회원 주문부터 배송, 취소, 반품, 환불 기록까지 연결합니다.

**관련 문서:** [Frontend Repository](https://github.com/Economy0326/shopping-frontend) | [상세 설계 및 개발 기록](https://app.notion.com/p/2d425931ce3580c98950e512d209cb54)

## 1. 핵심 설계

### 시스템 아키텍처

```mermaid
flowchart LR
    FE["React Frontend"] --> API["NestJS API"]

    API --> AUTH["Authentication"]
    API --> CATALOG["Catalog"]
    API --> ORDER["Order / Return"]
    API --> ADMIN["Admin"]
    API --> STORAGE["S3 Compatible Storage"]

    AUTH --> ORM["Prisma"]
    CATALOG --> ORM
    ORDER --> ORM
    ADMIN --> ORM

    MAINTENANCE["Order Maintenance"] --> ORDER

    ORM --> DB[("PostgreSQL")]
```

상품 가격, 옵션 조합, 주문 가능 여부와 상태 변경은 Backend에서 확정합니다.

외부 동시성 제어 인프라를 추가하지 않고 PostgreSQL의 조건부 갱신, 행 잠금, 트랜잭션 및 고유 제약을 활용했습니다.

## 2. 주문과 재고 정합성

### 주문 생성

Frontend에서 전달한 상품과 옵션을 실제 Variant로 변환하고, 서버의 판매 상태와 가격을 기준으로 주문을 검증합니다.

```mermaid
flowchart TD
    A["주문 요청"] --> B["멱등성 기록 확인"]
    B --> C{"기존 성공 기록"}
    C -->|있음| D["요청 일치 여부 확인 후 기존 결과 반환"]
    C -->|없음| E["상품 행 잠금"]
    E --> F["Variant 확정 및 수량 합산"]
    F --> G["판매 상태 및 가격 검증"]
    G --> H["조건부 재고 차감"]
    H --> I["주문 및 Snapshot 저장"]
    I --> J["멱등성 기록 저장"]
    J --> K["Transaction Commit"]
```

재고 차감은 `stock >= quantity` 조건을 만족하는 경우에만 수행합니다. 여러 상품 중 하나라도 주문할 수 없으면 이전 재고 변경까지 롤백합니다.

### 상품 변경과 주문 데이터 보존

상품 편집 과정에서 기존 Variant를 재생성하지 않고 식별자를 유지합니다. 판매 제외된 조합도 기존 주문에서 참조할 수 있도록 보존합니다.

관리자 재고 변경에는 `expectedStock`을 사용해 고객 주문으로 변경된 재고를 이전 값으로 덮어쓰는 문제를 방지합니다.

주문 당시 상품명, 옵션, 단가와 수량은 Snapshot으로 저장하므로 이후 상품 정보가 변경되어도 기존 주문 내역은 유지됩니다.

## 3. 동시성 제어와 주문 멱등성

| 처리 대상 | 적용 방식 |
| --- | --- |
| 초과 판매 | 재고 조건부 UPDATE |
| 관리자 재고 변경 | expectedStock 기반 충돌 검출 |
| 다중 상품 주문 | Variant ID 기준 잠금 순서 통일 |
| 판매 중지와 주문 경쟁 | 상품 행 FOR SHARE 잠금 |
| 주문 상태 변경 | 선행 상태 기반 조건부 UPDATE |
| 중복 주문 | Transaction Advisory Lock, 고유 제약 |
| Refresh Token 회전 | 사용자 행 잠금, 조건부 갱신 |

주문 생성은 `Idempotency-Key`와 인증 주체를 기준으로 동일한 요청을 구분합니다.

이미 처리된 요청은 기존 주문 ID를 반환하며, 같은 키에 다른 주문 내용이 전달되면 `409 IDEMPOTENCY_CONFLICT`로 거절합니다.

주문과 재고 차감, 멱등성 기록은 동일 트랜잭션에서 처리하여 서버 커밋 이후 응답이 유실되더라도 같은 주문 시도의 중복 생성을 방지합니다.

## 4. 주문 생명주기와 서버 자동화

```mermaid
stateDiagram-v2
    [*] --> AWAITING_DEPOSIT

    AWAITING_DEPOSIT --> DEPOSIT_CONFIRMED : 입금 확인
    AWAITING_DEPOSIT --> CANCELED : 고객 취소 또는 자동 만료

    DEPOSIT_CONFIRMED --> SHIPPED : 관리자 발송
    SHIPPED --> DELIVERED : 구매확정 또는 배송 완료

    DELIVERED --> REQUESTED : 반품 요청
    REQUESTED --> APPROVED : 관리자 승인
    REQUESTED --> REJECTED : 관리자 거절
    APPROVED --> REFUNDED : 전액 환불 기록
```

주문과 반품은 별도의 상태 모델로 관리하며, 재고는 미입금 취소 또는 환불 완료 시점에만 복구합니다.

환불 상태 전이, 환불 기록 생성, 재고 복구를 하나의 트랜잭션으로 처리합니다.

### 자동화 정책

| 작업 | 처리 기준 |
| --- | --- |
| 미입금 자동 취소 | 주문 후 12시간 |
| 자동 배송 완료 | 발송 후 7일 |
| 실행 주기 | 1분 |
| 회차별 처리 한도 | 작업별 50건 |

프로세스 내부의 실행 중복을 차단하고 개별 주문의 실패가 나머지 처리를 중단시키지 않도록 구성했습니다.

여러 서버가 동일한 주문을 조회하더라도 상태 전이에 성공한 작업만 재고를 복구합니다.

## 5. 인증과 접근 제어

Access Token은 Frontend 메모리, Refresh Token은 HttpOnly Cookie에 보관합니다. Refresh Session에는 토큰 전체의 SHA-256 다이제스트를 저장하고 원자적으로 회전합니다.

| 접근 주체 | 검증 기준 |
| --- | --- |
| 회원 | 인증된 사용자 ID와 주문 소유권 |
| 비회원 | UUID 기반 주문번호와 정규화된 연락처 |
| 관리자 | 인증 정보와 DB의 현재 역할 |

유효하지 않은 회원 인증을 비회원 주문으로 처리하지 않으며, 주문 연락처는 요청 URL이 아닌 본문으로 전달합니다.

## 6. 테스트 및 검증

독립 PostgreSQL 16 환경에서 실제 HTTP 요청, 트랜잭션 및 잠금 경쟁을 검증했습니다.

### 다수 요청에 대한 데이터 정합성

초기 재고 10개, 최대 동시 HTTP 요청 8건을 기준으로 실행했습니다.

| 측정 항목 | 서로 다른 주문 키 | 동일 키 및 요청 |
| --- | ---: | ---: |
| 전체 요청 | 100 | 20 |
| 성공 응답 | 10 | 20 |
| 재고 부족 응답 | 90 | 0 |
| 기타 오류 및 시간 초과 | 0 | 0 |
| 실제 생성 주문 | 10 | 1 |
| 성공 멱등성 기록 | 10 | 1 |
| 최종 재고 | 0 | 9 |

서로 다른 키는 독립 주문으로 처리하고, 동일한 주문 시도는 모든 성공 응답에서 같은 주문 ID를 반환했습니다.

운영 처리량이 아닌 격리 환경의 재고 및 주문 정합성 검증 결과입니다.

### 주요 회귀 검증

| 검증 대상 | 결과 |
| --- | --- |
| 상품 편집 | 전체 재고 4개 유지, 기존 Variant 및 주문 참조 보존 |
| 다중 상품 주문 실패 | 이전 상품의 재고 차감까지 롤백 |
| 입금 확인과 취소 경쟁 | 상태 전이 및 재고 일치 |
| 중복 환불 | 환불 기록 및 재고 복구 1회 |
| 주문 응답 유실 | 기존 주문 ID 반환, 중복 차감 없음 |
| Refresh Token 동시 회전 | 성공 1건, 거절 1건 |
| 자동화 적체 및 실패 | 합성 주문 51건 최종 처리 |

### 최종 검증 결과

| 구분 | 결과 |
| --- | --- |
| 단위 검증 | 27개 통과 |
| PostgreSQL 통합 테스트 | 96개 통과 |
| 통합 테스트 반복 실행 | 독립 클러스터 3회 통과 |
| Backend 전체 타입 검사 | 오류 0건 |
| Production Build | 성공 |
| Migration | 전체 10개 적용 및 기존 데이터 보존 검증 |
| Chrome 통합 검증 | 실제 FE, BE, PostgreSQL 연동 통과 |

검증 기준: 2026.12.03

상세 재현 조건, 수정 전후 결과 및 설계 대안은 [Notion](https://app.notion.com/p/2d425931ce3580c98950e512d209cb54)에 기록했습니다.

## 7. 한계 및 개선 과제

| 영역 | 현재 범위 및 개선 방향 |
| --- | --- |
| 결제와 배송 | 무통장 입금, 관리자 상태 관리, 외부 PG 및 택배사 API 미연동 |
| 주문 API | 기존 호환 요청에서 키 또는 확인 단가 생략 시 해당 보장 제외 |
| 인증 | Access Token 즉시 폐기, 이메일 비밀번호 복구 미지원 |
| 운영 보안 | 요청 제한, 프록시, HTTPS, 쿠키 및 잔여 의존성 점검 |
| 데이터 운영 | 기존 운영 데이터 정합성과 백업 복구 검증 |
| 확장성 | 장시간 부하 및 다중 인스턴스 운영 성능 검증 |

실제 송금이나 외부 결제 승인을 수행하는 서비스가 아니며, 운영 데이터와 배포 환경은 최종 검증 범위에서 제외했습니다.

## 8. 기술 스택

| 구분 | 기술 |
| --- | --- |
| Framework | NestJS 11 |
| Language | TypeScript |
| Database | PostgreSQL |
| ORM | Prisma 6.19.3 |
| Authentication | JWT, Passport, bcryptjs |
| Validation | class-validator |
| Storage | AWS SDK, S3 Compatible Storage |
| Test | Jest, Supertest, PostgreSQL, Playwright Core |

## 9. 로컬 실행

### 요구 환경

- Node.js, npm
- PostgreSQL
- Frontend Repository

검증 환경은 Node.js 24.19.0, npm 11.17.0, PostgreSQL 16.16입니다.

### 환경 변수

Backend 루트의 `.env`에 개발 환경 정보를 설정합니다.

```env
DATABASE_URL=

PORT=8081
CORS_ORIGIN=http://localhost:3001

JWT_ACCESS_SECRET=
JWT_REFRESH_SECRET=

ACCESS_EXPIRES_IN=15m
REFRESH_EXPIRES_IN=14d

REFRESH_COOKIE_NAME=shopping_refresh_token
COOKIE_SECURE=false
COOKIE_SAMESITE=lax
```

이미지 업로드를 사용하는 경우 스토리지 연결 설정이 추가로 필요합니다.

실제 비밀값과 DB 접속 정보는 Git에 포함하지 않습니다.

### Backend 실행

```bash
npm ci
npx prisma generate
npx prisma migrate deploy
npm run start:dev
```

Migration은 별도로 준비한 로컬 개발 DB를 대상으로 실행합니다.

| 구분 | 주소 |
| --- | --- |
| Backend | http://localhost:8081 |
| API | http://localhost:8081/api/v1 |
| Health | http://localhost:8081/api/v1/health |
| Frontend | http://localhost:3001 |

### 테스트 및 빌드

```bash
npm test -- --runInBand
npm run typecheck
npm run build
```

Windows 독립 PostgreSQL 통합 테스트:

```bash
npm run test:pg16:windows
npm run test:e2e -- --verbose
```

빈 DB Migration 검증:

```bash
npm run test:e2e -- --empty-migration
```

Chrome 통합 검증:

```bash
npm run test:browser:setup
npm run test:e2e -- --browser
```

브라우저 검증에는 Chrome 설치, FE/BE 의존성 설치 및 Backend 빌드가 필요합니다.

통합 테스트는 검증된 독립 PostgreSQL 클러스터에서 실행하며 기존 개발 DB와 운영 DB를 사용하지 않습니다.