# 검증·운영 적용·복구 절차

기준일 2026-12-23. 소스는 GitHub xgfox54/jc-live-ai의 main, 운영은 Cloudflare Worker jc-live와 데스크톱·랩탑 PC. 보안 기준은 [SECURITY.md](../SECURITY.md), Cloudflare 구성과 배포 이력은 [CLOUDFLARE.md](CLOUDFLARE.md), 장애 전환은 [LAPTOP-STANDBY.md](LAPTOP-STANDBY.md) 참조.

이전 Vercel 사이트(2026-12-17 삭제)와 GitLab 저장소(사용 중지) 기준 절차는 폐기. 해당 내용은 Git 이력에 보존.

## 적용 대상

| 대상 | 위치 | 변경이 필요한 경우 |
|---|---|---|
| 소스·CI | GitHub main, Actions 작업 흐름 CI(.github/workflows/ci.yml) | 모든 변경 |
| 공개 화면·API | Cloudflare Worker jc-live, D1 jc-live-archives | cloudflare/, public/, web/ 변경 |
| 전사 엔진 | 데스크톱 127.0.0.1:4320·4321 | src/, scripts/, 설정 변경 |
| 전사 작업자 | 데스크톱 bin/cuda/jc-live-worker.exe(CUDA 89), 랩탑 같은 경로(CUDA 75, 휴대용 빌드) | worker/ 변경 |
| 대기 처리 | 랩탑 엔진 폴더와 대기 게이트 | 엔진·게이트 코드 변경 |

## 로컬 검증 명령

저장소 루트 PowerShell 기준. 시험은 임시 DB와 가짜 저장소 사용.

```powershell
& ./bin/node/node.exe --test test/*.test.mjs
& ./bin/node/node.exe scripts/check-osv.mjs
& ./bin/node/node.exe scripts/release-impact.mjs --base <마지막 Cloudflare 배포 커밋>
git diff --check
```

- check-osv.mjs는 web, cloudflare, worker 잠금 파일을 OSV에 조회하고 취약 버전이 있으면 종료 코드 1을 반환.
- release-impact.mjs는 docs/·test/만 바뀐 경우 화면 재배포 불필요로 판정. 기준 커밋을 모르거나 미커밋 변경이 있으면 재배포 필요로 판정.
- 전체 시험 기준 결과는 2026-12-23 데스크톱 494개 중 493개 통과, 1개 건너뜀.
- 2026-12-25 회의록 찾기·인용·서비스 안내 변경 작업 사본(실행 파일·모델 없음): 500개 중 494개 통과, 6개 건너뜀.

## GitHub 반영

1. 커밋 전 훅(scripts/check-secrets.mjs) 설치 확인. 새 복제본은 node scripts/check-secrets.mjs --install 실행.
2. main에 push. 강제 push 금지.
3. Actions 작업 흐름 CI의 test(npm ci, build-web.mjs, 전체 시험)와 osv 작업 통과 확인. 실패 시 운영 적용 보류.
4. Dependabot은 보안 수정 풀 요청만 생성(.github/dependabot.yml에서 버전 갱신 풀 요청 0개로 제한). 보안 수정 풀 요청은 로컬 시험과 CI 통과 뒤 병합.

GitHub CI는 Linux에서 Node 시험과 의존성 조회만 실행. GPU 전사, 방송 수집, Windows 실행 스크립트는 운영 PC에서 확인.

## 운영 적용 순서

1. 수집 상태 확인. 관리자 화면의 수집 세션 0개, yt-dlp 프로세스 없음, 다음 방송 시각 확인. 수집 중에는 엔진·작업자 재시작 금지.
2. DB 백업. 매일 04:30 예약 작업 JC-LIVE Daily Backup이 D:\JC-LIVE-backup에 사본 생성. 적용 직전에는 node scripts/backup-db.mjs config.local.json으로 추가 백업.
3. Cloudflare 변경 적용. Worker 판 ID와 직전 판 ID를 CLOUDFLARE.md에 기록.

   ```powershell
   $env:JC_LIVE_DESKTOP_ORIGIN = 'https://jc-live.xgfox54.workers.dev'
   & ./bin/node/node.exe cloudflare/build.mjs
   & ./bin/node/node.exe scripts/cloudflare-cli.mjs deploy --dry-run
   & ./bin/node/node.exe scripts/cloudflare-cli.mjs deploy
   & ./bin/node/node.exe scripts/verify-cloudflare.mjs
   ```

4. 엔진 변경 적용. node scripts/stop-live.mjs config.local.json으로 인증된 정상 종료 후 ./scripts/start-cloudflare.ps1 -Mode Engine 실행. http://127.0.0.1:4320/health/ready의 ready·transcription 값 확인.
5. 작업자 변경 적용. scripts/build-worker.ps1 -Backend cuda로 빌드(랩탑용은 -Portable -CudaArchitectures 75 추가). 기존 bin/cuda/jc-live-worker.exe는 파일 이름 끝에 날짜를 넣어 보존하고 새 파일로 교체한 뒤 4번 절차로 엔진 재시작.
6. 랩탑 반영. 랩탑 data/standby/state.json의 role이 desktop(대기)인지 확인. 바뀐 파일을 백업한 뒤 교체하고 SHA-256 비교, 보안 시험 실행.
7. 공개 확인. 사이트 200 응답, 응답 헤더 X-JC-Active-Processor의 desktop 값, 실시간 연결과 회의록 조회 확인.

게시 자료 형식이 바뀐 배포는 3번(Worker)을 4번(엔진)보다 먼저 적용. 이전 Worker는 새 필드를 지운 내용으로 게시 해시를 계산해 새 엔진의 게시를 거부함. 새 Worker는 이전 형식 게시(랩탑 대기 엔진 포함)도 받음. 해당 변경: 2026-12-25 회의록 목록의 회기·위원회·한 줄 요약, 회의록의 `official_minutes`·`agenda_checked_ms`. 같은 변경의 SEGMENT_SCHEMA 6은 엔진 재시작 뒤 첫 게시에서 기존 회의록 Markdown(출처 머리말)을 모두 한 번 다시 보냄.

## 게시 차단 점검·재개

실제 DB 경로는 config.local.json의 database 값과 대조. 기본 동작은 읽기 전용이며 키·본문을 출력하지 않음.

```powershell
& ./bin/node/node.exe scripts/publication-state.mjs --db data/live.sqlite --settings data/cloudflare-sync.secret
```

queued, blocked_reason, metrics 확인. 인증·소유권·한도 원인을 해결하기 전 재개 금지. 원인을 해결하고 게시자를 정상 중지한 뒤에만 같은 명령에 --resume 추가. 응답을 받지 못한 요청은 같은 요청 ID로 재전송하고, 서버가 거부한 대기 요청은 다음 게시 때 현재 내용으로 새로 생성.

형식 버전(src/cloud-publisher.mjs의 SEGMENT_SCHEMA)을 올린 배포는 엔진 재시작 뒤 회의록을 모두 다시 보내므로, 재게시가 끝날 때까지 위 명령으로 차단 여부 확인. 2026-12-25 재게시 중 큰 회의록 연속 게시 뒤 retry_exhausted 차단 1회 발생([Cloudflare 운영 문서](CLOUDFLARE.md) 기록).

## 중지·롤백

- Worker 코드: scripts/cloudflare-cli.mjs rollback <검증된 이전 판 ID>. D1 데이터 복원과는 별개. 2026-12-23 이전 판(80cdb0ee 등)은 LAPTOP_LIVE 경로가 없어 랩탑 전환이 동작하지 않음.
- 엔진 코드: 해당 커밋을 git revert로 되돌려 push하고 운영 PC에서 4번 절차로 재시작.
- 작업자: 보존한 이전 실행 파일을 bin/cuda/jc-live-worker.exe로 복사하고 엔진 재시작.
- 원격 게시 장애: 로컬 수집은 계속하고 게시 차단 상태 유지. 원문·회의록·D1 행 삭제로 우회 금지.
- 데이터 복원: 현재 DB를 먼저 백업한 뒤 D:\JC-LIVE-backup 또는 data/backups의 사본으로 복원. 복원 시점 이후 기록이 사라지므로 운영자 판단 필요.
