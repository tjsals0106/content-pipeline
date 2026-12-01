# content-pipeline

짧은 메모 한 줄이 채널별 콘텐츠 초안이 되는, Google Apps Script 기반 콘텐츠 파이프라인.

## 개요

혼자 여러 채널을 운영할 때 매일 반복되는 건 "무엇을 쓸지 정하는 것"과 "그 채널의 톤에 맞게 다시 쓰는 것"이다. 이 파이프라인은 그 앞단을 자동화한다. 드라이브 인박스 폴더에 일상 메모를 하나 던져 넣으면, 그날 담당 채널의 템플릿과 합쳐진 초안 문서가 자동으로 만들어진다.

## 작동 흐름

1. runDaily()가 매일 정해진 시간에 실행된다 (트리거는 installTrigger()로 등록)
2. 인박스 폴더에서 그날의 메모 파일을 찾는다
3. 요일별 채널 매핑에 따라 담당 채널을 정한다 (예: 금요일은 seonmin_mov)
4. 채널 템플릿과 메모 본문을 합성해 초안 폴더에 문서를 생성한다
5. 모든 대상 채널이 성공한 메모는 processed 폴더로 이동하고, 로그 시트에 결과가 기록된다. 실패한 채널이 있으면 메모는 인박스에 남고 다음 실행에서 그 채널만 다시 처리한다

## 입력 형식

인박스에는 구글 문서나 텍스트 파일(.txt)을 넣는다. 그 외 형식(이미지, PDF 등)은 읽지 않고 건너뛴다. 파일명 규칙은 없다.

메모는 두 방식 중 아무거나 쓸 수 있다. 첫 줄부터 "필드: 값" 형식의 줄이 이어지면 스키마 메모로 인식되고, 스키마 줄이 끝난 뒤 나머지는 전부 본문이 된다. 첫 줄이 필드 형식이 아니면 스키마 없는 일반 메모로 판정해 전체가 본문이 되고, 제목은 본문 첫 줄에서 가져온다(# 접두사 제거, 최대 50자). 필드 값은 한 줄 안에 끝나야 하고, 본문이 빈 메모는 처리되지 않는다.

스키마 필드는 전부 선택이며 다음 여덟 개다. 필드명 대소문자는 무시한다.

- title: 제목. 생략하면 본문 첫 줄을 제목으로 쓴다
- core_message: 본문. 지정하면 메모의 나머지 부분 대신 이 값이 본문이 된다
- target_channels: 발행할 채널. 쉼표로 여러 개를 쓸 수 있고, 지정하면 요일 매핑 대신 이 채널로 발행한다. 채널 ID는 templates 폴더의 템플릿 이름과 같다(naver_blog, insta_on 등). 미리 특정 채널용으로 써둔 글은 요일 매핑을 타지 않도록 target_channels을 지정한다
- target_languages: 언어 태그. 템플릿의 언어 자리에 전달된다
- reference_url: 참고 링크
- keywords: 키워드
- source: 출처
- image_url: 공개 이미지 URL. 일반 메모에서는 선택이지만 Instagram(insta_on, insta_off, meliv) 실제 발행에는 필수다

스키마 메모 예시:

```text
title: 아침 루틴을 바꾼 한 달 기록
target_channels: naver_blog, insta_on
keywords: 루틴, 아침, 기록
source: 개인 경험

폰을 열기 전에 물부터 마시는 걸 한 달 했다.
처음 일주일은 자꾸 깜빡했는데, 물병을 침대 머리맡에 두고 나서는 거의 매일 지켰다.
```

일반 메모 예시 (스키마 없이 그냥 글만 써도 된다):

```text
# 아침 루틴 한 달 기록

폰을 열기 전에 물부터 마시는 걸 한 달 했다.
```

## 파일 구조

- code.gs : 메모 처리·초안 생성·LLM 모드 발행 차단·발행 재시도 (v0.4)
- publish.gs : 채널 발행 분기 및 WordPress 인증·발행
- instagram.gs : Instagram 계정 연결·이미지/캡션 발행
- tumblr.gs : Tumblr OAuth 인증·NPF 발행
- scripts/yt/ : GitHub Actions용 YouTube 업로드·공개 전환 (Apps Script와 별도 실행)
- naver_blog.txt : 네이버 블로그 포스트 템플릿
- tistory.txt : 티스토리 매거진 포스트 템플릿
- tumblr.txt : 텀블러 영문 감성 포스트 템플릿
- wordpress.txt : 스페인어 에세이 템플릿
- ameba.txt : 아메바 블로그 일상 포스트 템플릿 (일본어)
- xiaohongshu.txt : 샤오홍슈 콘텐츠 템플릿 (중국어)
- insta_on.txt / insta_off.txt : 인스타그램 캡션 템플릿 (계정별)
- meliv.txt : 음악 콘텐츠 템플릿
- viriditas.txt : 묵상 콘텐츠 템플릿
- seonmin_mov.txt : 촬영·영상 스크립트 템플릿

각 템플릿은 채널의 언어, 톤, 구조, 제목 규칙까지 지정한다.

## 설계 결정

- PROMPT_ONLY 모드: 초안 문서는 완성된 글이 아니라 "템플릿 + 메모"를 합친 프롬프트다. 이걸 챗봇에 붙여넣어 실제 초안을 받은 다음 문서를 교체한다. 글의 목소리는 사람이 유지하고, 기계는 뼈대만 잡는 구조. `GEMINI`가 아닌 모든 모드에서는 발행 함수 호출 전에 차단하고 생략 로그만 남긴다. 수동 테스트·기존 글 공개 전환에도 동일하게 적용한다.
- 키 관리: API 키는 코드에 넣지 않고 Apps Script의 Script Properties(GEMINI_API_KEY)에서 읽는다.
- 실패 처리: 채널별 처리 기록을 스크립트 속성 `PUB_STATE_<메모 파일 ID>`에 저장하고, 실패 채널만 다음 실행에서 재시도한다.
  - 한 실행 안에서는 발행이 실패하면 2초 간격으로 최대 2회 재시도한다(최초 포함 최대 3회). 그래도 실패하면 그 채널을 실패로 기록하고 다음 실행에서 다시 처리한다.
  - 완성 글 생성 모드(`GEMINI`)가 아니면 초안만 만들고 게시는 생략하며, 그 채널은 처리 완료로 본다.
  - 대상 채널은 첫 실행 때 고정된다. 요일이 바뀌어도 재시도는 처음 정한 채널에만 하고 그날 요일의 채널로 새로 발행하지 않는다. 첫 실행 뒤 메모의 target_channels를 고쳐도 반영되지 않는다.
  - 성공한 채널(초안 생성 + 발행 성공 또는 자동 발행 미지원)은 기록에 완료로 남아 다시 발행되지 않는다.
  - 초안은 만들었지만 발행에 실패한 채널은 초안을 새로 만들지 않고 기존 초안 문서의 본문으로 발행만 다시 한다. 초안 생성(템플릿 없음, LLM 실패, 문서 생성 실패)에서 실패한 채널은 초안부터 다시 만든다.
  - 발행기(publish.gs, tumblr.gs, instagram.gs)가 글을 실제로 만드는 요청 직전에 기록에 발행 중 표시를 남긴다. 그 요청 도중이나 직후 기록 저장 전에 실행이 끊기면(6분 실행 제한 등) 표시가 남는다. Instagram 컨테이너 생성·대기처럼 그 전 준비 단계에서 끊기면 표시가 없으므로 다음 실행에서 재시도한다. 이 채널은 발행 여부를 알 수 없으므로 자동으로 다시 발행하지 않고 ERROR('발행 여부 확인 필요')를 남긴다. 해당 채널에 글이 올라갔는지 직접 확인한다. API가 오류를 돌려주거나 요청이 실패해 예외가 난 경우에는 실패로 보고 재시도한다. 요청은 서버에 도달했지만 응답만 받지 못한 시간 초과라면 중복 글이 생길 수 있다.
  - 재시도는 CONFIG.MAX_RUN_ATTEMPTS(기본 3, 첫 실행 포함) 회까지다. 한도를 넘기면 ERROR 행에 실패 채널을 남기고 processed로 이동하므로 그 채널은 수동으로 처리한다.
  - 메모가 processed로 이동하면 기록을 지운다. 기록이 손상돼 읽을 수 없으면 성공 채널 중복 발행을 막기 위해 그 메모를 건너뛰고 ERROR를 남긴다(스크립트 속성에서 해당 키를 확인·삭제 후 재실행).
  - DRY_RUN에서는 기록을 저장하지 않고 발행도 하지 않는다.
- 실행 잠금: runDaily는 LockService 스크립트 잠금으로 한 번에 하나만 실행된다. 트리거 실행 중에 수동 실행하면 SKIP 행을 남기고 건너뛴다.

## 설치

1. Apps Script 프로젝트를 만들고 code.gs, publish.gs, instagram.gs, tumblr.gs를 각각 같은 이름의 파일에 붙여넣는다
2. setupFolders()를 한 번 실행하면 인박스 / templates / 초안 / processed 폴더와 로그 시트가 자동으로 만들어진다
3. 폴더 위치를 바꾸고 싶으면 CONFIG의 ROOT_NAME을 수정한다. 폴더는 ID가 아니라 이름으로 찾는다
4. Script Properties에 GEMINI_API_KEY(또는 선택한 제공자의 키)를 등록한다. 기본값이 `GEMINI` 모드라 필수다 (`PROMPT_ONLY`로 되돌리면 필요 없다)
5. installTrigger()를 한 번 실행해 일일 트리거를 등록한다

## 기대 효과

주 11편(연 572편) 규모의 채널 운영 기준이다. 채널 글 한 편을 수작업으로 완성하는 데 평균 1시간이 걸린다면 연 572시간의 작업이다. 파이프라인을 쓰면 한 편당 메모 5분, 초안 생성 5분, 최종 다듬기 15-20분의 25-30분이 되고, 한 편당 30-35분이 절감된다.

- 수작업: 60분/편 x 572편 = 572시간/년
- 파이프라인: 25-30분/편 x 572편 = 약 239-286시간/년
- 절감: 30-35분/편 = 연간 약 290-330시간
- 운영 볼륨을 절반(주 5-6편)으로 줄여도 연간 약 150시간 절감

2026-11-20 naver_blog 첫 루프 실측(1회): 메모 작성 10분 37초, 파이프라인 실행(업로드-초안 생성-파일 오픈) 58초, 초안 완성(AI 왕복 포함) 2분 06초, 다듬기+발행 6분 51초. 합계 약 20분 30초로 추정치(25-30분)보다 짧았다. 수작업 60분/편 대비 절감은 약 40분/편, 주 11편 기준 연 약 380시간, 절반 볼륨(주 5-6편)로도 연 약 190시간이다. 구간별 시간은 메모 분량과 채널에 따라 달라지며, 실측 표본을 쌓아 수치를 계속 갱신한다.

## 현재 상태

2026-11-30 저장소 코드 기준: v0.4 설치·1차 실행과 11/20 naver_blog 첫 루프 실측을 완료했다(위 1회 실측 참고). 실제 Apps Script 배포 상태는 저장소만으로 확인할 수 없다.

현재 `CONFIG.LLM_MODE`는 `GEMINI`(실행 모드)다. 초안 문서는 완성 글로 생성되고 각 채널의 발행 설정이 그대로 적용된다: `IG_CONFIG.MODE`는 `publish`(실제 게시), `TUMBLR_CONFIG.STATUS`는 `published`(실제 게시), `WP_CONFIG.STATUS`는 `draft`(초안). 12/1 전환: 저장소 `code.gs`를 Apps Script 프로젝트에 다시 붙여넣고 스크립트 속성에 API 키를 등록해야 실제로 적용된다(붙여넣기 전까지 Apps Script는 이전 설정으로 동작). 발행을 멈추려면 `PROMPT_ONLY`로 되돌린다. GEMINI 모드에서는 생성 본문 첫 줄에 `제목: ...`(템플릿 지시대로 다듬거나 번역한 제목)을 받아 발행 제목으로 쓰고 본문에서 뗀다. 제목 번역이 필요한 Tumblr(영어)·WordPress(스페인어)는 이 줄이 없으면 한국어 원문 제목으로 발행하지 않고 ERROR를 남긴다. 초안 문서 첫 줄에 `제목: ...`을 넣으면 다음 실행에서 발행만 재시도한다. 이 차단은 Apps Script 채널에만 적용되며 YouTube에는 영향이 없다.

## LLM 제공자

자동 생성은 기존과 같이 `LLM_MODE: 'GEMINI'`로 켜고, `LLM_PROVIDER`로 제공자를 수동 선택합니다(자동 폴백 없음). 기본값은 `gemini`이며, 비 Gemini 제공자는 `LLM_MODEL`에 모델명을 지정하세요.

| LLM_PROVIDER | 스크립트 속성 키 | 무료 키 발급 |
| --- | --- | --- |
| `gemini` | `GEMINI_API_KEY` | https://aistudio.google.com |
| `githubmodels` | `GITHUB_MODELS_TOKEN` | https://github.com/marketplace/models (PAT에 `models:read` 권한) |
| `groq` | `GROQ_API_KEY` | https://console.groq.com |
| `openrouter` | `OPENROUTER_API_KEY` | https://openrouter.ai (모델명에 `:free`가 붙은 것만 무료) |

모델명 예: GitHub Models `openai/gpt-4o-mini`, Groq `llama-3.3-70b-versatile`, OpenRouter는 `:free` 모델 ID. 키는 프로젝트 설정 → **스크립트 속성**에만 저장하고 코드나 GitHub에는 절대 넣지 않습니다.

## 유튜브 영상 파이프라인 (GitHub Actions)

실행 환경과 스위치 모두 Apps Script와 별개다. 업로드·공개 스크립트는 `code.gs`의 `LLM_MODE`를 읽지 않으며, YouTube는 `DRY_RUN`(수동 실행 `dry_run`)과 저장소 변수 `YT_PUBLISH_ENABLED`로만 제어한다. dry_run 실행이나 토큰 없는 채널 스킵은 실행 화면에 `::warning::`으로 남아, 초록 체크인데 아무것도 안 올라간 상황을 바로 알 수 있다. 실패 영상은 성공 ID/공개 시각이 기록되지 않아 다음 예약 실행 때 다시 대상이 되는 기존 재시도 방식을 유지한다.

`videos/` 매니페스트와 GitHub Actions로 세 채널(Seonmin MOV, Meliv Music, Viriditas Worship)에 영상을 unlisted 업로드하고 매주 금요일 21:17 KST에 public으로 전환한다. 설계와 운영은 [docs/youtube-pipeline.md](docs/youtube-pipeline.md) 참고. 또한 매주 월요일 09:13 KST에 세 채널의 공개·보류함 댓글을 정리해 악플을 숨기고 좋은 댓글만 요약하는 파이프라인은 [docs/youtube-comments.md](docs/youtube-comments.md)를 본다.

### 리프레시 토큰 재발급

업로드·공개 잡이 `invalid_grant`로 실패하면(`[yt] ... 실패` 이슈가 자동으로 열림) 해당 토큰이 무효화된 것이다(6개월 미사용, 비밀번호 변경, 권한 철회, 동의 화면이 "테스트" 상태 등). 다음 절차로 재발급한다.

1. 실패 로그에서 어떤 secret이 실패했는지 확인한다 (채널 토큰 `YT_SEONMINMOV_REFRESH_TOKEN`·`YT_MELIV_REFRESH_TOKEN`·`YT_VIRIDITAS_REFRESH_TOKEN`, 드라이브 토큰 `DRIVE_REFRESH_TOKEN`).
2. 필요하면 해당 Google 계정의 [타사 앱 액세스](https://myaccount.google.com/connections)에서 이 앱의 권한을 철회한다(새 refresh token이 확실히 발급되도록).
3. 로컬에서 `npm ci --prefix scripts/yt` 후 도우미를 실행한다. `YT_CLIENT_ID`, `YT_CLIENT_SECRET`은 셸 환경변수로만 넘긴다.
   - 채널 토큰: `node scripts/yt/get-refresh-token.mjs --scope youtube` → 동의 화면에서 대상 **브랜드 채널**을 선택
   - 드라이브 토큰: `node scripts/yt/get-refresh-token.mjs --scope drive` → Drive 소유 계정(A)으로 동의
4. 도우미는 토큰을 화면에 출력하지 않고 권한 0600 파일(기본 `~/.yt-tokens/`)에 쓴 뒤 경로만 알려준다. 그 파일로 secret을 덮어쓰고 바로 지운다.
   ```sh
   gh secret set YT_SEONMINMOV_REFRESH_TOKEN < ~/.yt-tokens/<파일> && rm ~/.yt-tokens/<파일>
   ```
5. Actions 탭에서 실패한 워크플로를 다시 실행(공개는 `dry_run`으로 먼저 확인)하고, 성공하면 실패 이슈를 닫는다.


## 주간 발행 누락 점검

`check.gs`가 매주 일요일 10시대에 지난주(일~토) 11개 채널이 실제로 발행됐는지 API·RSS·유튜브 매니페스트로 확인한다. 결과는 로그 시트의 `주간 점검` 탭에 쓰고 메일로 보낸다. 설치와 판정 기준은 [docs/weekly-check.md](docs/weekly-check.md) 참고.
