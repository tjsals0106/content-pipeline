# 유튜브 주간 댓글 정리 파이프라인 (GitHub Actions)

- 레포: `tjsals0106/content-pipeline` (공개 레포, 기본 브랜치 `main`)
- 대상 채널: Seonmin MOV(`seonmin_mov`), Meliv Music(`meliv_music`), Viriditas Worship(`viriditas_worship`)
- 기존 유튜브 영상 파이프라인([`docs/youtube-pipeline.md`](youtube-pipeline.md))과 같은 방식(GitHub Actions, 채널별 리프레시 토큰 시크릿, 무료 요금제, `search.list` 금지)으로 동작한다.

## 1. 요약

1. 매주 월요일 **09:13 KST**(`13 0 * * 1` UTC)에 `yt-comments.yml`이 실행된다.
2. 세 채널의 **공개 댓글(`published`)**과 **보류함 댓글(`heldForReview`)**을 모두 수집한다(모든 댓글을 보류로 설정한 채널 포함). 채널 소유자 본인이 작성한 댓글·답글은 제외한다.
3. 댓글을 `abusive`(악플·스팸) / `positive`(좋은 댓글) / `neutral`(일반)로 분류한다.
   - 기본은 무료 규칙 기반 필터로 동작하며, 무료 티어 LLM 키(`GEMINI_API_KEY`, `GROQ_API_KEY`, `GITHUB_MODELS_TOKEN`, `OPENROUTER_API_KEY` 중 하나)를 등록하면 LLM 분류와 한국어 요약이 자동으로 켜진다.
4. 고신뢰 악플(`abusive` + `high`)은 즉시 **신고(`comments.markAsSpam`) + 숨기기(`comments.setModerationStatus=rejected`)** 처리한다.
   - YouTube Data API v3는 별도 혐오/괴롭힘 카테고리 신고 엔드포인트를 제공하지 않으므로 공식 신고 API인 `comments.markAsSpam`을 사용한다.
   - 저장소 변수 `COMMENT_BAN_AUTHOR=true`를 설정하면 작성자 숨기기(`banAuthor=true`)까지 함께 적용한다(기본값 `false`).
5. **보류함(`heldForReview`) 정상 댓글**은 기본으로 보류함에 유지하고 좋은 댓글 요약에 `[보류함]`으로 표시한다. 자동 승인을 원하는 채널은 저장소 변수 `YT_AUTO_APPROVE_HELD_CHANNELS`에 등록하면 `published`로 전환하고 `[보류함→승인]`으로 표시한다.
6. **좋은 댓글만 요약**해 GitHub Actions Step Summary, 30일 보관 아티팩트(`yt-comments-summary-<run_id>.md`), 선택 웹훅(`COMMENT_SUMMARY_WEBHOOK_URL`)으로 전달한다. 공개 레포이므로 악플 원문은 로그·요약에 남기지 않는다.

## 2. OAuth 스코프 (중요)

댓글 보류함 조회(`moderationStatus=heldForReview`), 신고(`comments.markAsSpam`), 숨기기/승인(`comments.setModerationStatus`)에는 **`https://www.googleapis.com/auth/youtube.force-ssl`** 스코프가 필수다.

- `scripts/yt/lib/google.mjs`의 `SCOPES.youtube`에 `youtube.force-ssl`이 포함되어 있다.
- 기존 영상 업로드·공개용으로 발급했던 채널 토큰(`YT_SEONMINMOV_REFRESH_TOKEN`, `YT_MELIV_REFRESH_TOKEN`, `YT_VIRIDITAS_REFRESH_TOKEN`)에 이 스코프가 없으면 `HTTP 403 (insufficientPermissions)`로 실패한다.
- 아래 명령으로 채널 토큰을 1회 재발급해 시크릿을 갱신한다(토큰은 화면에 출력되지 않고 `0600` 파일에만 저장된다).

```bash
YT_CLIENT_ID=... YT_CLIENT_SECRET=... node scripts/yt/get-refresh-token.mjs --scope youtube
```

채널 토큰이 비어 있는 채널은 실패가 아니라 **스킵**한다.

## 3. 시크릿과 저장소 변수

### 3.1 Actions secrets

| 이름 | 필수 | 내용 |
| --- | --- | --- |
| `YT_CLIENT_ID`, `YT_CLIENT_SECRET` | 필수 | 공용 OAuth 클라이언트 (기존 파이프라인과 공유) |
| `YT_SEONMINMOV_REFRESH_TOKEN` | 채널별 | Seonmin MOV 채널 토큰 (`youtube.force-ssl` 포함) |
| `YT_MELIV_REFRESH_TOKEN` | 채널별 | Meliv Music 채널 토큰 (`youtube.force-ssl` 포함) |
| `YT_VIRIDITAS_REFRESH_TOKEN` | 채널별 | Viriditas Worship 채널 토큰 (`youtube.force-ssl` 포함) |
| `GEMINI_API_KEY` / `GROQ_API_KEY` / `GITHUB_MODELS_TOKEN` / `OPENROUTER_API_KEY` | 선택 | 무료 티어 LLM 키(등록된 첫 제공자 자동 선택, 없으면 규칙 기반 동작) |
| `COMMENT_SUMMARY_WEBHOOK_URL` | 선택 | 좋은 댓글 요약 전송 웹훅 URL (Discord, Slack, Apps Script 등 일반 JSON 웹훅 지원) |
| `LOG_SHEET_WEBHOOK_URL` | 선택 | 기존 로그 시트 웹앱 URL (없으면 건너뜀) |

### 3.2 Repository variables (선택)

| 이름 | 기본값 | 내용 |
| --- | --- | --- |
| `YT_COMMENTS_ENABLED` | 미설정 | `true`일 때만 월요일 cron이 실제 조치·웹훅 전송을 수행. 그 전에는 `dry_run`으로만 동작 |
| `COMMENT_LOOKBACK_DAYS` | `7` | 조회 기간(일). 1~30 정수만 허용(31 이상은 30으로 제한, 잘못된 값은 오류) |
| `COMMENT_MAX_ACTIONS` | `50` | 1회 실행당 최대 조치 댓글 수(세 채널 합산). 0~100 정수만 허용(101 이상은 100으로 제한) |
| `COMMENT_MAX_PAGES` | `5` | 채널·상태별 최대 페이지 수(페이지당 최대 100스레드). 1~10 정수만 허용(11 이상은 10으로 제한) |
| `COMMENT_BAN_AUTHOR` | `false` | `true`면 악플 숨기기 시 작성자 숨기기(`banAuthor=true`) 포함 |
| `YT_AUTO_APPROVE_HELD_CHANNELS` | 없음 | 보류함 정상 댓글을 자동 승인(`published`)할 채널 키 목록(예: `meliv_music,viriditas_worship` 또는 `all`) |
| `COMMENT_LLM_PROVIDER` | 자동 | `gemini` \| `groq` \| `githubmodels` \| `openrouter` \| `none` |
| `COMMENT_LLM_MODEL` | 제공자 기본 | 모델 ID 재정의 (기본: Gemini `gemini-2.5-flash`, Groq `llama-3.3-70b-versatile`, GitHub Models `openai/gpt-4o-mini`, OpenRouter `meta-llama/llama-3.3-70b-instruct:free`) |

## 4. YouTube API 할당량

프로젝트 일일 10,000 units 풀을 기존 업로드·공개 파이프라인과 공유한다(`search.list`는 호출하지 않는다).

| 호출 | 단가 | 용도 |
| --- | --- | --- |
| `channels.list` | 1 | 채널 ID 확인 |
| `commentThreads.list` | 1 | 채널 전체 공개/보류함 댓글 수집 (`allThreadsRelatedToChannelId`) |
| `comments.markAsSpam` | 50 | 악플 신고 |
| `comments.setModerationStatus` | 50 | 악플 숨기기(`rejected`) 또는 보류함 승인(`published`) |

- 악플 1건 처리(신고 + 숨기기)는 100 units, 보류함 1건 승인은 50 units다.
- `COMMENT_MAX_ACTIONS` 기본 상한 50건으로 1회 실행 최대 쿼터를 5,000 units 이내로 방어한다.
- `quotaExceeded`(403)가 발생하면 재시도하지 않고 즉시 실행 전체를 중단하며, 실패 이슈(`[yt] yt-comments 실패`)가 자동으로 열린다.

## 5. 운영 시작 절차

1. 세 채널 중 운영할 채널의 리프레시 토큰을 `youtube.force-ssl` 포함으로 재발급해 GitHub Actions secrets에 등록한다.
2. Actions 탭 → `yt-comments` → **Run workflow**를 기본값(`dry_run: true`)으로 실행해 Step Summary와 아티팩트에서 수집·분류·요약 결과를 확인한다.
3. 모든 댓글이 보류로 설정된 채널에서 정상 댓글 자동 승인을 원하면 `YT_AUTO_APPROVE_HELD_CHANNELS` 변수를 설정한다.
4. 필요하면 무료 LLM 키(예: `GEMINI_API_KEY`)와 요약 전달용 `COMMENT_SUMMARY_WEBHOOK_URL` 시크릿을 등록한다.
5. 준비가 끝나면 Repository Variables에 `YT_COMMENTS_ENABLED=true`를 설정해 주간 자동 실행을 켠다.
