# 주간 Instagram · Facebook 댓글 정리 파이프라인

매주 1회(월요일 09:23 KST) Instagram 계정과 Facebook 페이지의 최근 댓글을 수집해 고신뢰 악플·스팸은 **숨기기(기본) 또는 삭제**하고, 좋은 댓글만 요약해 GitHub Actions 요약·아티팩트·선택 웹훅으로 전달합니다.

## 플랫폼별 API 지원 범위

| 플랫폼 | 댓글 조회 | 악플 숨기기 | 악플 삭제 | 악플 신고(Report) | 비고 |
| --- | --- | --- | --- | --- | --- |
| Instagram (비즈니스/크리에이터) | 지원 | 지원 (`POST /{id}` `hide=true`) | 지원 (`DELETE /{id}`) | 미지원 | Meta Graph API에 신고 엔드포인트 없음 |
| Facebook 페이지 | 지원 | 지원 (`POST /{id}` `is_hidden=true`) | 지원 (`DELETE /{id}`) | 미지원 | Meta Graph API에 신고 엔드포인트 없음 |
| TikTok | 제한적 | 미지원 | 미지원 | 미지원 | 공식 API에 댓글 관리(숨김·삭제) 기능 없어 본 파이프라인 대상 제외 |

## 동작 요약

1. 토큰이 등록된 Instagram·Facebook 계정만 순회합니다(토큰이 없는 계정은 스킵).
2. 계정별 최근 게시물(`META_MAX_POSTS`, 기본 20개)에서 최근 `META_LOOKBACK_DAYS`(기본 7일) 이내의 댓글·답글을 수집합니다.
3. 계정 본인이 작성한 댓글·답글과 `hide` 모드에서 이미 숨겨진 댓글은 건너뜁니다.
4. 무료 규칙 기반 분류기(선택적으로 Gemini·Groq·GitHub Models·OpenRouter 무료 티어 보강)로 댓글을 `abusive / positive / neutral`로 분류합니다.
   - `abusive` + `confidence: high`만 `META_ABUSE_ACTION`에 따라 **숨기기(`hide`, 기본값)** 또는 **삭제(`delete`, 복구 불가)**합니다.
   - 계정당 조치 상한(`META_MAX_ACTIONS`, 기본 50건)을 넘으면 나머지는 이월하고 경고를 남깁니다.
   - Meta 호출 한도 초과(HTTP 429 또는 에러 코드 4·17·32·613)는 재시도하지 않고 즉시 중단합니다.
5. `positive` 댓글만 모아 한국어로 요약하고 Step Summary, 30일 보관 아티팩트, 선택 웹훅(`META_SUMMARY_WEBHOOK_URL` 또는 `COMMENT_SUMMARY_WEBHOOK_URL`)으로 전달합니다.

## 필요한 Meta 권한

- **Instagram**: `instagram_basic`, `instagram_manage_comments` (기존 `instagram.gs`의 시스템 사용자 액세스 토큰 SUAT 재사용 가능, 단 `instagram_manage_comments` 권한 추가 필요)
- **Facebook 페이지**: `pages_read_engagement`, `pages_manage_engagement` (페이지 액세스 토큰 또는 페이지가 할당된 시스템 사용자 토큰)

## GitHub Secrets / Variables 설정

### Secrets (사용할 계정만 등록)

| 이름 | 용도 |
| --- | --- |
| `IG_TOKEN_ON` | Instagram `seonmin.on` 토큰 (`instagram.gs`와 동일) |
| `IG_TOKEN_OFF` | Instagram `seonmin.off` 토큰 |
| `IG_TOKEN_MELIV` | Instagram `Meliv Music` 토큰 |
| `IG_TOKEN_VIRIDITAS` | Instagram `Viriditas Worship` 토큰 |
| `FB_TOKEN_SEONMIN` | Facebook `Seonmin` 페이지 토큰 |
| `FB_TOKEN_MELIV` | Facebook `Meliv Music` 페이지 토큰 |
| `FB_TOKEN_VIRIDITAS` | Facebook `Viriditas Worship` 페이지 토큰 |
| `META_SUMMARY_WEBHOOK_URL` | (선택) 주간 요약 웹훅 URL(Discord/Slack/범용 JSON, 미설정 시 `COMMENT_SUMMARY_WEBHOOK_URL` 폴백) |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `GITHUB_MODELS_TOKEN` / `OPENROUTER_API_KEY` | (선택) 무료 LLM 분류·요약 보강용 |

### Variables (모두 선택)

| 이름 | 기본값 | 설명 |
| --- | --- | --- |
| `META_COMMENTS_ENABLED` | `false` | `true`로 설정해야 정기 스케줄이 실제 숨김·삭제 및 웹훅 전송을 수행 |
| `META_ABUSE_ACTION` | `hide` | 악플 처리 방식 (`hide`: 숨기기 / `delete`: 영구 삭제) |
| `META_API_VERSION` | `v26.0` | Meta Graph API 버전 |
| `META_LOOKBACK_DAYS` | `7` | 최근 댓글 조회 일수 (1~30) |
| `META_MAX_POSTS` | `20` | 계정당 조회할 최근 게시물 수 (1~50) |
| `META_MAX_ACTIONS` | `50` | 계정당 1회 최대 악플 조치 수 (0~100) |
| `IG_*_USER_ID` / `FB_PAGE_ID_*` | 자동 조회 | 토큰에 계정이 여러 개 연결되어 자동 특정이 안 될 때 직접 지정 |

## 운영 시작 순서

1. Meta 앱에서 사용할 계정의 토큰에 댓글 관리 권한(`instagram_manage_comments` / `pages_manage_engagement`)을 포함해 발급하고 GitHub Secrets에 저장합니다.
2. Actions 탭에서 `meta-comments` 워크플로를 `dry_run: true`로 수동 실행해 수집·분류·요약 결과를 확인합니다.
3. 결과가 만족스러우면 Repository Variables에 `META_COMMENTS_ENABLED=true`를 추가해 매주 월요일 자동 실행을 켭니다.

## 로컬 테스트

```bash
npm test --prefix scripts/meta
```
