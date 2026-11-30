# 주간 발행 누락 점검

`check.gs`는 매주 일요일 오전에 지난주(서울 기준 일 00:00 ~ 토 23:59) `CHANNEL_MAP`의 11개 채널이 실제로 발행됐는지 확인하고, 누락을 로그 시트와 메일로 알린다.

로그 시트만으로는 발행 여부를 알 수 없다. `SUCCESS`는 초안 문서를 만들 때도 찍히고, WordPress는 draft로 올라가며, 네이버·티스토리·아메바·샤오홍슈는 사람이 직접 발행한다. 그래서 채널마다 **외부 근거**로 판정하고, 로그는 누락 원인을 짚는 데만 쓴다.

## 채널별 근거

| 채널 | 근거 소스 | 정상 기준 |
| --- | --- | --- |
| insta_on, insta_off, meliv | Instagram Graph API `/{user-id}/media` (기존 `IG_TOKEN_*`) | 기간 안 게시물 |
| naver_blog | RSS `rss.blog.naver.com/{NAVER_BLOG_ID}.xml` | 기간 안 pubDate |
| tistory | RSS `{TISTORY_BLOG}.tistory.com/rss` | 기간 안 pubDate |
| ameba | RSS `rssblog.ameba.jp/{AMEBA_ID}/rss20.xml` | 기간 안 pubDate |
| wordpress | REST v1.1 `posts?status=publish` (draft도 따로 조회) | 기간 안 publish 글 |
| tumblr | API v2 `posts` (`TUMBLR_CLIENT_ID`를 api_key로), 초안은 `posts/draft` | 기간 안 게시물 |
| seonmin_mov, viriditas | 이 레포 `videos/*.yml`의 `published_at` (GitHub API) | 기간 안 public 전환 |
| xiaohongshu | API·RSS 없음. `주간 점검` 탭의 `수동 확인 URL` | URL 입력됨 |

- `meliv`는 코드(`IG_CHANNELS`)대로 Instagram Meliv 계정으로 본다. 유튜브 영상은 `seonmin_mov`, `viriditas`(매니페스트 `viriditas_worship`)만 대조한다. 바꾸려면 `CHECK_SOURCES`만 고친다.
- 유튜브는 매니페스트의 `youtube_id`만 쓰고 제목으로 영상을 찾지 않는다. YouTube API를 호출하지 않으므로 쿼터를 쓰지 않는다.

## 판정 상태

| 상태 | 뜻 |
| --- | --- |
| 정상 | 배정 요일 또는 그 전에 발행됨 (수동 확인 URL 포함) |
| 지연 | 같은 주 안이지만 배정 요일 이후에 발행됨 |
| 미공개 | WordPress·Tumblr 초안만 있거나, 유튜브가 unlisted 업로드만 됨 (미리 올린 영상은 매니페스트 `publish_week`의 금요일 주에 잡음) |
| 누락 | 기간 안에 근거가 없음 |
| 확인 불가 | API·RSS 오류, 블로그 ID 속성 없음, 샤오홍슈 URL 미입력 |

정상이 아닌 행에는 같은 주 로그 시트에서 찾은 원인 메모를 붙인다: 해당 채널의 마지막 `ERROR`·`SKIP` 메시지, 배정 요일에 `실행 완료 … 처리 0건`(인박스 메모 없음), 배정 요일 실행 기록 없음.

## 결과

- **원장**: 로그 스프레드시트의 `주간 점검` 탭. 열은 `주, 채널, 배정 요일, 상태, 근거 URL, 근거 시각, 근거 소스, 원인 메모, 수동 확인 URL, 점검 시각`. 주 값은 `2026-11-22 주`처럼 그 주 일요일 날짜다.
- **메일**: 매주 한 통. 제목 예 `[주간 발행 점검] 2026-11-22 주: 누락 2 · 미공개 1 (정상 8/11)`, 본문에는 정상이 아닌 채널과 원장 링크만 넣는다. 수신은 `CHECK_REPORT_EMAIL`, 없으면 스크립트 실행 계정이다.
- 같은 주를 다시 점검하면 그 주의 행만 새로 쓰고, 사람이 적은 `수동 확인 URL`은 남긴다.

## 설치

1. Apps Script 프로젝트에 `check.gs`를 추가한다(기존 파일은 그대로). 프로젝트 시간대는 Asia/Seoul이어야 한다.
2. 스크립트 속성에 블로그 ID를 넣는다: `NAVER_BLOG_ID`, `TISTORY_BLOG`, `AMEBA_ID`. 선택으로 `CHECK_REPORT_EMAIL`, 레포가 비공개면 `CHECK_GITHUB_TOKEN`(videos 읽기 전용).
3. `checkWeek('2026-11-22')`처럼 지난 일요일 날짜로 한 번 실행해 권한(UrlFetch, 메일)을 승인하고 탭이 채워지는지 확인한다.
4. `installWeeklyCheckTrigger()`를 한 번 실행한다. 매주 일요일 10시대에 `runWeeklyCheck()`가 직전 주를 점검한다. 토요일 20시 `runDaily`와 토요일 밤 수동 발행을 기다린 뒤라 이 시각으로 잡았다.

## 운영

- 샤오홍슈나 RSS로 잡히지 않은 글은 `주간 점검` 탭의 `수동 확인 URL`에 링크를 적고 `checkWeek('<그 주 일요일>')`을 다시 실행한다. 편집기에서 인자 없이 `checkWeek`를 실행하면 직전 주를 다시 점검한다.
- 확인 불가가 반복되면 원인 메모의 속성 이름이나 API 오류를 먼저 고친다.
- Instagram은 최근 50개, Tumblr는 최근 20개만 보므로 한 주에 그보다 많이 올리면 앞부분이 빠질 수 있다.
