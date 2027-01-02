# 실행 환경 준비

## GitHub 배포 범위

원본 저장소는 GitHub xgfox54/jc-live-ai(공개). 소스·테스트·설정 예시·운영 안내 게시. GitHub Actions에서 시험과 의존성 취약점 조회 실행. 공개 화면·API는 Cloudflare Worker jc-live가 제공하고, 배포는 운영 PC에서 수동 실행([검증·운영 적용·복구 절차](DEPLOYMENT-RUNBOOK.md)).

GitLab 원격(gitlab.aigov.go.kr)은 2026-10-24 이후 사용하지 않았고 2026-11-14 확인 때 응답하지 않음. .gitlab-ci.yml은 이력용으로만 보존.

애플리케이션은 상시 실행 Node.js 서버·SQLite·음원 수집 프로세스·GPU 전사 워커 필요. 정적 웹 호스팅만으로 실행 불가.

## Windows 실행 자산

| 항목 | 위치·조건 |
|---|---|
| Node.js | 24.22.1 이상 25 미만 |
| 전사 모델(Whisper) | models/ggml-large-v3-turbo-q8_0.bin |
| 전사 워커(Whisper) | bin/cuda/jc-live-worker.exe (CUDA, 기본) 또는 bin/jc-live-worker.exe (Vulkan) |
| 전사 모델(Cohere) | models/cohere-transcribe-2.0-Q8_0.gguf, 실행 라이브러리 bin/cohere. 설치와 전환은 [전사 모델 문서](COHERE-TRANSCRIBE.md) |
| FFmpeg | bin/ffmpeg.exe |
| yt-dlp | bin/yt-dlp.exe |
| cloudflared | bin/cloudflared/cloudflared.exe. 데스크톱은 이 파일이 없으면 C:\Program Files (x86)\cloudflared의 설치본 사용 |
| GPU | CUDA 13.3 이상 지원 NVIDIA 드라이버(CUDA 워커) 또는 Vulkan 지원 드라이버 |
| 실행 설정 | config.example.json을 config.local.json으로 복사 |

모델·실행 파일은 별도 관리. 기존 승인된 JC-LIVE 실행 자산을 해당 위치에 복사하거나 신뢰하는 공식 배포 경로에서 준비. 기준 해시는 저장소의 ASSETS.json, yt-dlp 출처는 licenses/yt-dlp/provenance.json 참조. cloudflared는 GitHub cloudflare/cloudflared 릴리스의 cloudflared-windows-amd64.exe 사용. 다른 버전의 자산 사용 시 실제 실행 검증과 출처 기록 필요.

Windows 시작 스크립트는 `bin/node/node.exe` 우선 사용. 해당 파일이 없으면 PATH의 Node 사용. 지원 버전 미달 시 서비스 시작 차단. 테스트는 `bin/node/node.exe --test test/*.test.mjs`, 자동 방송 탐색·클라우드 동기화를 시작하지 않는 수동 실행은 `scripts/start-live.ps1 -Manual` 사용. 시스템 전체 Node 설치는 별도 관리.

Cloudflare Worker는 운영 PC의 Node와 별개인 Workers 런타임에서 실행. package.json의 engines 변경만으로 이미 실행 중인 로컬 서비스에 패치가 적용되지는 않으므로 엔진 재시작 필요.

워커를 새로 빌드하는 경우 Rust·Cargo, Visual Studio C++ 빌드 환경(CMake·Ninja 포함), LLVM·Clang 준비. Vulkan 워커는 Vulkan SDK 추가. 데스크톱의 2026-12-23 빌드는 C:\jcb\cuda13(CUDA 13.3 압축 해제본)과 빌드 폴더 C:\jcbc13c(데스크톱), C:\jcbc75d(랩탑 휴대용) 사용.

CUDA 워커는 NVIDIA CUDA 13.3.1 재배포 압축파일(cuda_nvcc, cuda_crt, libnvvm, cuda_cudart, cccl, libcublas, cuda_profiler_api)을 한 폴더에 풀어 빌드. 설치 프로그램 불필요. 실행 폴더 bin/cuda/에 cudart64_13.dll, cublas64_13.dll, cublasLt64_13.dll 복사.

```powershell
scripts/build-worker.ps1 -Backend cuda -VisualStudioEnvironment '개발자 환경 배치 경로' -CudaPath 'CUDA 압축 해제 경로' -ClangDirectory 'LLVM bin 경로' -TargetDirectory 'C:\jcbc'
Copy-Item 'C:\jcbc\release\jc-live-worker.exe' 'bin/cuda/jc-live-worker.exe'
```

후보정 2단계: 관리자 AI 설정의 후보정 모델(1차, 즉시 공개)과 정밀 후보정 모델(2차). 2차는 같은 방송의 다음 문장이 나오거나 10초가 지나면 실행하고 검사를 통과한 결과로 공개 문장 교체.

실시간 설정: workers 1(CUDA는 워커 1개가 가장 빠름), segmentSeconds [8, 10](무음 위치 분할, 8~10초), flashAttention true(워커 네 번째 인수 flash), decode.no_timestamps false(타임스탬프 해독). 2026-10-24 측정에서 GPU를 다른 작업과 나눠 쓰는 조건의 8개 방송 처리 여유 확보. 측정 근거는 reports/latency-throughput-20261023/RESULTS.md, reports/accuracy, reports/latency. flash attention 해제 시 flashAttention false 설정 후 재시작.

~~~powershell
scripts/build-worker.ps1 -VisualStudioEnvironment '개발자 환경 배치 경로' -VulkanSdk 'Vulkan SDK 경로' -ClangDirectory 'LLVM bin 경로' -TargetDirectory "$PWD\.build\target"
Copy-Item '.build/target/release/jc-live-worker.exe' 'bin/jc-live-worker.exe'
~~~

각 경로는 설치한 개발 도구의 실제 경로로 지정.
Windows 경로 길이 제한에 걸리면 짧은 TargetDirectory 지정. 제공 빌드 스크립트는 UTF-8 컴파일 옵션 적용.

## 최초 실행

~~~powershell
Copy-Item config.example.json config.local.json
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-live.ps1
~~~

이미 설정이 있으면 복사 생략. 프로젝트 루트에서 시작하며, config.local.json의 모델·실행 파일 경로 확인. service.ready 출력 후 http://127.0.0.1:4320/ 접속.

관리자는 http://127.0.0.1:4320/admin 에서 data/access.secret의 adminToken 입력. 최초 실행 시 키 자동 생성. 키 파일·DB·녹음 파일을 GitHub 저장소·이슈·Actions 변수에 복사하지 않음.

## 운영 동작

서버 시작 시 공식 YouTube 채널·의회 홈페이지의 신규 생방송 탐색 기본 활성화. 이전에 끈 설정은 SQLite에서 유지. 관리자 ‘신규 방송 자동 등록’ 메뉴에서 재개 가능. 회의록은 /minutes 에서 열람. 상세 동작은 [자동 등록·회의록 안내](AUTOMATION.md) 참조.

- 승인한 방송만 등록. 주소 방식은 자동 감지 선택 후 저장.
- 자동 감지는 30초 간격, 조회 실패 시 최대 5분 간격 재시도.
- 녹음 저장 한도 도달 또는 저장 오류는 자동 감지 중단 사유. 관리자 화면의 안내 확인 후 조치.
- 서버 중지·PC 절전·전원 종료 중에는 방송 감지 불가.
- 방송 주소를 변경할 때 수집 중지 후 등록. 등록·수정 내용은 이용자 화면에 실시간 반영.
- 보존 기간: `retentionDays`(기본 21일, 7~365일). 엔진 시작 2분 뒤와 그 뒤 하루마다 기간이 지난 운영 자료 삭제(`src/retention.mjs`). 수동 시험 모드(`--manual`)에서는 실행 안 함.
  - 삭제: 누락 기록을 뺀 이벤트 기록, 결정에 더 쓰이지 않는 AI 후보정 후보, 이전 발언자 검토 판, 기간이 지난 세션의 음성 특징과 원음 녹음, 기간이 지난 DB 백업 파일(가장 최근 백업 1개는 유지).
  - 유지: 받아쓰기, 보정 이력, 회의록, 요약, 최종 발언자 결과, 누락 기록, 수집 중인 세션의 자료.
  - 결과: 관리자 `/api/admin/discovery` 응답의 `retention`과 감사 기록 `retention.run`. DB 파일 크기는 VACUUM 전까지 줄지 않고, 비운 공간을 새 자료가 다시 사용.

## 업데이트·백업

정상 종료 후 설정과 data/ 백업, 소스 업데이트, 자동 테스트 실행 후 재시작. 기존 키와 DB를 새 실행 폴더로 옮기는 경우 접근 권한 보존. 운영 자료를 소스 압축파일에 추가하지 않음.

~~~powershell
node scripts/stop-live.mjs config.local.json
git pull --ff-only
npm test
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/start-live.ps1
~~~

로컬 변경이 있으면 pull 전에 변경 내용을 별도 보존·통합. 강제 덮어쓰기 금지.

## 운영 보조 스크립트

| 스크립트 | 용도 |
|---|---|
| `scripts/check-osv.mjs` | web·cloudflare(npm)와 전사 작업자(crates.io) 잠금 파일의 패키지를 OSV 취약점 DB에서 조회. 취약 버전이 있으면 종료 코드 1 |
| `scripts/package-backup.mjs <준비 폴더> <이전 인계 폴더>` | Google Drive 인계용 백업 묶음(소스, git bundle, 비공개 상태, 목록) 생성 |
| `scripts/web-licenses.mjs` | web/package-lock.json 기준 라이선스 고지를 licenses/web에 다시 생성 |
| `scripts/verify-cloudflare.mjs` | Cloudflare 운영 주소의 화면 파일, CORS, 조건부 요청, 실시간 연결 확인 |

## GitHub 검사

| 항목 | 내용 |
|---|---|
| Actions CI test | npm ci, build-web.mjs, 전체 시험. main push·풀 요청·매주 월요일 실행 |
| Actions CI osv | scripts/check-osv.mjs로 잠금 파일 취약점 조회 |
| 비밀 스캐닝·푸시 보호 | GitHub 저장소 설정에서 활성 |
| Dependabot | 취약점 알림과 보안 수정 풀 요청 활성. 버전 갱신 풀 요청은 생성하지 않음 |
| 비공개 취약점 신고 | 저장소 Security 탭에서 접수 |

소스 압축파일은 GitHub의 커밋·태그별 소스 내려받기 사용. 모델·실행 파일·GPU 실제 시험은 운영 PC에서 별도 확인. CI 통과만으로 실방송 인식 정확도나 운영 성능을 확인한 것으로 보지 않음.
