# 보안 정책

기준일 2026-12-23. 소스는 GitHub 공개 저장소 xgfox54/jc-live-ai, 운영은 Cloudflare Worker jc-live와 데스크톱·랩탑 PC 기준.

## 취약점 신고

- GitHub 저장소 Security 탭의 Report a vulnerability(비공개 취약점 신고) 사용. 2026-12-23 활성화.
- 공개 이슈·토론·풀 요청·커밋에 세부 내용, 재현 방법, 키 값 기재 금지.
- 신고 내용은 영향 범위, 재현 조건, 확인한 커밋 또는 운영 주소, 확인 시각.
- 운영 주소는 https://jc-live.xgfox54.workers.dev/ 하나. 이전 Vercel 사이트(2026-12-17 삭제)와 GitLab 저장소(사용 중지)는 신고 대상 아님.

## 운영 구성

| 구성 | 위치 | 외부 노출 |
|---|---|---|
| 소스 | GitHub xgfox54/jc-live-ai | 공개. GitHub Actions 작업 흐름 CI(시험·의존성 조회, 읽기 권한만 사용) |
| 공개 화면·API | Cloudflare Worker jc-live, D1 jc-live-archives | 공개 화면, 조회 API, 종료 회의록 |
| 실시간 중계 | Cloudflare Tunnel jc-live-desktop·jc-live-laptop, Workers VPC 서비스 | Worker만 접근. 각 PC의 127.0.0.1:4321 조회 전용 포트로 고정 |
| 전사 엔진·관리 | 데스크톱 127.0.0.1:4320 | 외부 경로 없음 |
| 대기 처리 | 랩탑 엔진과 대기 게이트 | 데스크톱 장애 때만 Worker가 랩탑 게이트로 중계 |

## 적용 중인 보안 통제

| 영역 | 통제 |
|---|---|
| 관리자 기능 | 로컬 루프백(127.0.0.1:4320) 전용. 터널과 VPC 서비스는 이 포트를 가리키지 않음. 모든 /api/admin 경로에서 관리자 키를 상수 시간으로 비교. 인증 실패가 반복되면 10분간 인증 요청 제한 |
| 공개 경로 | Worker 공개 API와 PC 조회 포트는 조회 경로 5개의 GET 요청만 처리. Authorization 헤더·요청 본문 거부, 쿠키·Authorization 중계 차단, 리디렉션 거부 |
| 요청 출처 | Host·Origin·Sec-Fetch-Site 검사. CORS 허용 출처는 Worker 변수 JC_ALLOWED_ORIGINS의 공개 주소 1개 |
| 요청 제한 | Worker 요청 제한 바인딩 API_LIMIT(조회, 분당 600회)·EVENTS_LIMIT(실시간 연결, 분당 120회). 접속 주소와 Cloudflare 위치별 적용. 데스크톱 조회 포트는 한 접속 주소의 실시간 연결 100개까지 |
| 사용량 감시 | Workers 무료 일일 요청 한도 대비 사용량을 D1에 근사 집계. 50%·80%에서 데스크톱 운영 알림 |
| 기기 간 인증 | Worker 비밀값으로 경로별 키 확인(아래 비밀값 표). 랩탑 게시 키로 보낸 문서는 D1 laptop/ 아래에만 저장 |
| 화면 보호 | 콘텐츠 보안 정책(CSP), X-Frame-Options DENY, nosniff, Referrer-Policy, HSTS, COOP·CORP, Permissions-Policy |
| 입력 검증 | 식별자·URL·숫자 범위 검증, 요청 크기 제한, 공개 자료 스키마 검증 |
| 외부 요청 | 방송·의회 조회는 허용 호스트 고정과 리디렉션 거부. AI 프록시 주소의 링크 로컬·메타데이터 주소 차단 |
| 파일 처리 | 업로드 확장자·파일 서명·크기 검사, 서버 생성 파일 이름, 저장 경로 루트 검사 |
| 데이터베이스 | 로컬 SQLite와 D1 모두 준비된 문장과 값 바인딩 |
| 비밀 탐지 | 커밋 전 훅 scripts/check-secrets.mjs. GitHub 비밀 스캐닝과 푸시 보호 활성(2026-12-23 확인) |
| 의존성 | scripts/check-osv.mjs로 web, Cloudflare 배포 도구, Rust 전사 작업자의 잠금 파일을 OSV에 조회(배포 전 수동 실행, GitHub Actions에서 push·매주 실행). 취약 버전이 있으면 종료 코드 1. 수정 버전이 나온 하위 의존성은 package.json overrides로 고정. GitHub Dependabot 취약점 알림과 보안 수정 풀 요청 활성(2026-12-23) |

## 공개 범위

| 자료 | 공개 여부 |
|---|---|
| 실시간 화면 | 공개 검증을 거친 1차 받아쓰기를 먼저 표시하고 같은 구간의 AI 후보정문으로 교체 |
| 회의록·검색·내려받기·D1 종료 회의록 | AI 후보정이 끝난 공개 문장만 제공 |
| 녹음, 수정 이력, 관리 기록, 적용하지 않은 AI 후보 | 데스크톱에만 보관. 공개하지 않음 |
| 장애 전환용 인계 문장(D1 handoff_rows) | 데스크톱·랩탑 키로만 읽기 가능. 후보정 전 문장 포함 |

## 비밀값 위치와 교체

| 비밀값 | 보관 위치 | 교체 방법 |
|---|---|---|
| 관리자 접근키 | 데스크톱 data/access.secret | 서버 종료 후 node scripts/rotate-secrets.mjs config.local.json |
| 데스크톱 게시·인계 키 | 데스크톱 data/cloudflare-sync.secret, Worker 비밀 JC_SYNC_SECRET | 서버 종료 후 rotate-secrets.mjs에 --cloud 추가, node scripts/cloudflare-secrets.mjs로 Worker 비밀 갱신, 서버 시작 |
| 게시자 ID | Worker 비밀 JC_PUBLISHER_ID | 게시자 변경 때만 cloudflare-secrets.mjs로 함께 등록 |
| 랩탑 게시 키 | 랩탑 data/laptop-cloud-sync.json, Worker 비밀 JC_LAPTOP_SYNC_SECRET | 랩탑에서 rotate-secrets.mjs --cloud 실행 후 새 값을 데스크톱의 scripts/cloudflare-cli.mjs secret put JC_LAPTOP_SYNC_SECRET 입력창으로 등록 |
| 랩탑 키 | 랩탑 data/standby/gateway.secret(게이트·인계 공용), Worker 비밀 JC_LAPTOP_SECRET | 랩탑 대기 작업 정지, 파일 삭제 후 게이트를 다시 시작해 새 키 생성, secret put JC_LAPTOP_SECRET으로 등록, 대기 작업 재개 |
| 터널 토큰 | 데스크톱 data/jc-live-tunnel.secret, 랩탑 data/standby/tunnel.secret. 현재 사용자 전용 권한 | Cloudflare 대시보드 네트워크 > 터널 > 터널 이름(jc-live-desktop 또는 jc-live-laptop) > 개요 > 터널 상세 정보의 토큰 교체 실행. 새 토큰으로 파일 교체 후 cloudflared 재시작. cloudflared 재시작 중에는 해당 PC의 실시간 중계가 끊기므로 수집이 없을 때 진행 |
| Cloudflare 배포 권한 | 데스크톱 사용자 프로필의 Wrangler OAuth 로그인 | node scripts/cloudflare-cli.mjs logout 후 login |
| Cloudflare API 토큰 | JC-LIVE 배포에는 사용하지 않음(cloudflare-cli.mjs가 환경 변수의 토큰을 제외). 랩탑 환경 변수의 토큰은 2026-12-23 삭제 | 노출이 의심되면 대시보드 사용자 설정 > API 자격 증명 > API 토큰에서 해당 토큰의 롤 또는 삭제 실행 |

키 노출이 의심되면 해당 키를 교체하고 Worker 비밀을 갱신한 뒤 엔진·게이트를 다시 시작. 이전 키로 보낸 요청이 403을 받는지 확인.

## 운영 규칙

- data/, reports/, config.local*.json, cloudflare/wrangler.local*.json, .env 계열, DB 백업은 저장소·이슈·외부 저장소에 복사 금지.
- Worker 비밀은 wrangler secret 입력창이나 표준 입력으로만 등록. 명령 인자·로그·문서·채팅에 값 기록 금지.
- 새로 복제한 저장소는 node scripts/check-secrets.mjs --install로 커밋 전 훅 설치.
- 세부 점검표와 남은 위험 목록은 공개 저장소에 두지 않고 운영 PC의 비공개 보고서로 관리.
- .gitlab-ci.yml은 GitLab 원격을 다시 쓸 때를 위해 보존. 현재 실행하지 않음.
