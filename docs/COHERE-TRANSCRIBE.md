# 전사 모델 Cohere Transcribe 2

작성일: 2027-01-03. 대상: 데스크톱 엔진. 랩탑 반영은 첫 실제 회의 확인 뒤 진행.

## 설정

config.local.json의 `recognizer` 값으로 전사 프로그램 선택. 값을 바꾼 뒤 엔진 재시작 필요.

| recognizer | 전사 프로그램 | 모델 |
|---|---|---|
| `whisper`(기본값) | `worker`의 jc-live-worker.exe | `model` |
| `cohere` | worker/cohere_worker.py(`cohere.python`으로 실행) | `cohere.model`. 실행 라이브러리는 `cohere.directory` |

- 두 프로그램의 입출력 형식 동일. 실시간 전사, 다시보기 복구, 관리자 재전사, 파일 전사가 모두 src/engine.mjs를 거쳐 선택된 모델 사용.
- Cohere는 한국어 고정. 용어 안내(`prompt`)와 `decode`, `beam` 미사용.
- 단어 시각으로 문장 조각(`spans`) 생성. 회의 뒤 발언자 분석이 이 조각에서 문장을 나눔.
- GPU 오류가 나면 전사 프로그램 종료. 엔진이 다시 시작하고 보관한 음성을 재처리. 잘못된 음성 입력은 오류만 응답.

## 설치

1. licenses/cohere-transcribe/provenance.json의 주소에서 파일을 받고 SHA-256 대조.
2. transcribe-native 압축의 DLL과 contract.json을 bin/cohere/lib에, transcribe_cpp 폴더를 bin/cohere/python에 복사.
3. NVIDIA 묶음 2개에서 cudart64_12.dll, cublas64_12.dll, cublasLt64_12.dll을 bin/cohere/lib에 복사. 저장소에는 올리지 않음.
4. 모델을 models/cohere-transcribe-2.0-Q8_0.gguf로 저장. 설치 파일 해시는 ASSETS.json.
5. Python 3.10 이상 필요. 추가 Python 모듈 없음.

## Whisper로 되돌리기

1. 수집 중인 방송이 없는지 확인.
2. config.local.json의 `recognizer`를 `whisper`로 변경.
3. `node scripts/stop-live.mjs config.local.json`, `./scripts/start-cloudflare.ps1 -Mode Engine` 차례로 실행.
4. http://127.0.0.1:4320/health/ready 확인.

전환 전 설정은 data/backups/before-cohere-20270103/config.local.json, 전환 전 소스는 로컬 git 태그 before-cohere-20270103. Whisper 모델과 프로그램은 그대로 보관.

## 정확도 시험

공식 회의록과 비교한 글자 차이(CER). 공식 회의록은 군말을 다듬은 글이라 차이 전체가 오류는 아님. 데스크톱 GPU, 8~10초 분할, Whisper는 용어 안내 없이 실행.

| 자료 | 단계 | Whisper | Cohere |
|---|---|---:|---:|
| 시험 회의 8건(84분) | 보정 전 | 13.44% | 12.20% |
| 시험 회의 8건, 8개 동시 시험의 공개문(회의당 앞 12분) | 보정 후, 2회 | 12.82%, 12.73% | 10.85%, 10.12% |
| 추가 회의 8건(94분) | 보정 전 | 18.60% | 19.96% |
| 추가 회의 8건 | 보정 후 | 17.25% | 15.36% |

숫자 509개(회의 16건, 보정 전). 2024년과 24년처럼 표기만 다른 것은 맞음으로 처리.

| 결과 | Whisper | Cohere |
|---|---:|---:|
| 맞음 | 470 | 478 |
| 틀림 | 25 | 27 |
| 문장째 빠짐 | 14 | 4 |

- 시험 회의 8건만 보면 숫자 오류가 Whisper 10개, Cohere 17개. 추가 회의 8건은 Whisper 15개, Cohere 10개.
- Cohere의 반복 오류: 12월을 10월로 3회, 구간이 숫자 가운데서 끊기면 '2020 8년', '600. 천 개'처럼 나뉨, 제3항을 '제 사망'으로 표기.
- 위원 등 이름 37곳: 보정 전 Whisper 20, Cohere 16. 보정 후 31, 30.
- 무음과 잡음 20개(랩탑 시험): Whisper는 20개 모두 없는 말을 씀. Cohere는 0개.

## 방송 8개 동시 시험

scripts/latency/live8.mjs, 12분, 화자 구분 사용, 운영 설정과 같은 분할·후보정 모델, 시험 DB 사용. 모델마다 2회.

| 항목 | Whisper | Cohere |
|---|---:|---:|
| 음성 누락, 전사 오류, 화자 구분 오류 | 0, 0, 0 | 0, 0, 0 |
| 채널별 최대 대기 | 2 | 2 |
| 전사 시간 평균 | 0.30초 | 0.19초 |
| 1차 받아쓰기 표시 지연 p95(2회 합산) | 13.24초 | 12.91초 |
| 보정문 표시 지연 p95(2회 합산) | 16.51초 | 16.56초 |
| PC 전체 GPU 메모리 최대 | 2.8GB | 4.0GB |
| 공개 보류 문장(회당) | 8, 6 | 10, 10 |

- 지연은 음성 구간의 시작 시각부터 계산. 8~10초의 구간 수집 시간 포함.
- GPU 메모리에는 대기 중인 운영 엔진과 화면 표시 사용량 포함.
- 다른 작업이 CPU를 모두 쓴 시험 3회는 화자 구분이 30초 제한을 넘겨 재시작됨(Cohere 1회, Whisper 2회). 판정에서 제외. 회의 중 CPU가 100%가 되면 모델과 관계없이 실시간 화자 구분이 빠질 수 있음.

## 미확인

- 실제 의회 생방송. 확인 전에는 전환 완료로 기록하지 않음.
- 랩탑에서 화자 구분과 함께 실행.
