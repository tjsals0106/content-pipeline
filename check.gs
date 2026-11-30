/**
 * check.gs v1 - 주간 발행 누락 점검
 * 콘텐츠 파이프라인 v0.4의 code.gs, publish.gs, instagram.gs, tumblr.gs와 함께 동작한다.
 *
 * 로그 시트의 SUCCESS는 초안 생성에도 찍히고 일부 채널은 손으로 발행하므로, 로그가 아니라
 * 채널마다 외부 근거(API, RSS, 유튜브 매니페스트, 수동 확인 URL)로 지난주(일~토, 서울 기준)
 * 발행 여부를 판정한다. 결과는 로그 시트의 '주간 점검' 탭에 쓰고 메일로 보낸다.
 *
 * 진입점:
 *   installWeeklyCheckTrigger() - 매주 일요일 10시대 자동 점검 트리거 등록 (최초 1회)
 *   runWeeklyCheck()            - 직전에 끝난 주를 점검 (트리거가 호출)
 *   checkWeek('2026-11-22')     - 그 날짜(일요일)로 시작하는 주를 다시 점검
 *
 * 선택 스크립트 속성:
 *   NAVER_BLOG_ID, TISTORY_BLOG, AMEBA_ID - RSS 주소에 들어갈 블로그 ID (없으면 '확인 불가')
 *   CHECK_REPORT_EMAIL                    - 보고 메일 수신 주소 (없으면 스크립트 실행 계정)
 *   CHECK_GITHUB_TOKEN                    - 레포가 비공개일 때만. videos/ 읽기용 토큰
 */

const CHECK_CONFIG = {
  SHEET_NAME: '주간 점검',
  GITHUB_REPO: 'tjsals0106/content-pipeline',  // 유튜브 매니페스트(videos/*.yml)를 읽을 레포
  SEND_MAIL: true,
  LOG_SCAN_ROWS: 3000,  // 원인 메모를 찾을 때 읽는 로그 시트 마지막 행 수
};

// CHANNEL_MAP의 채널 -> 발행 근거 소스
const CHECK_SOURCES = {
  insta_on: { type: 'instagram', account: 'on' },
  naver_blog: { type: 'rss', prop: 'NAVER_BLOG_ID', url: 'https://rss.blog.naver.com/{id}.xml' },
  insta_off: { type: 'instagram', account: 'off' },
  tistory: { type: 'rss', prop: 'TISTORY_BLOG', url: 'https://{id}.tistory.com/rss' },
  wordpress: { type: 'wordpress' },
  meliv: { type: 'instagram', account: 'meliv' },
  tumblr: { type: 'tumblr' },
  ameba: { type: 'rss', prop: 'AMEBA_ID', url: 'https://rssblog.ameba.jp/{id}/rss20.xml' },
  seonmin_mov: { type: 'youtube', manifestChannel: 'seonmin_mov' },
  xiaohongshu: { type: 'manual' },
  viriditas: { type: 'youtube', manifestChannel: 'viriditas_worship' },
};

const CHECK_HEADER = ['주', '채널', '배정 요일', '상태', '근거 URL', '근거 시각', '근거 소스', '원인 메모', '수동 확인 URL', '점검 시각'];
const CHECK_DAY_NAMES = ['일', '월', '화', '수', '목', '금', '토'];
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

// ---------- 진입점 ----------

function installWeeklyCheckTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runWeeklyCheck') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runWeeklyCheck').timeBased()
    .onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(10).create();
  Logger.log('주간 점검 트리거 설치 완료: 매주 일요일 10시대 (프로젝트 시간대 기준)');
}

function runWeeklyCheck() {
  return checkWeekWindow_(lastWeekWindow_(Date.now()));
}

// sundayYmd: 'yyyy-MM-dd' 형식의 일요일 날짜 (서울 기준)
// 인자 없이 실행하면(편집기의 실행 버튼) 직전에 끝난 주를 다시 점검한다.
function checkWeek(sundayYmd) {
  if (!sundayYmd) return runWeeklyCheck();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(sundayYmd || ''));
  if (!m) throw new Error("checkWeek 인자는 'yyyy-MM-dd' 형식의 일요일 날짜여야 함: " + sundayYmd);
  const startMs = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) - KST_OFFSET_MS;
  if (new Date(startMs + KST_OFFSET_MS).getUTCDay() !== 0) {
    throw new Error('일요일 날짜가 아님: ' + sundayYmd);
  }
  return checkWeekWindow_(weekWindow_(startMs));
}

// ---------- 주 기간 ----------

// 직전에 끝난 일~토 주. 일요일에 실행하면 바로 전날(토)에 끝난 주를 고른다.
function lastWeekWindow_(nowMs) {
  const kst = new Date(nowMs + KST_OFFSET_MS);
  const todayStartMs = Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate()) - KST_OFFSET_MS;
  const thisSundayMs = todayStartMs - kst.getUTCDay() * DAY_MS;
  return weekWindow_(thisSundayMs - 7 * DAY_MS);
}

function weekWindow_(startMs) {
  const d = new Date(startMs + KST_OFFSET_MS);
  const ymd = d.getUTCFullYear() + '-' + pad2_(d.getUTCMonth() + 1) + '-' + pad2_(d.getUTCDate());
  return { startMs: startMs, endMs: startMs + 7 * DAY_MS, label: ymd + ' 주' };
}

function kstDay_(ms) {
  return new Date(ms + KST_OFFSET_MS).getUTCDay();
}

function pad2_(n) {
  return (n < 10 ? '0' : '') + n;
}

function fmtKst_(ms) {
  return Utilities.formatDate(new Date(ms), 'Asia/Seoul', 'yyyy-MM-dd HH:mm');
}

// ---------- 점검 ----------

function checkWeekWindow_(win) {
  const ss = ensureLogSheet_();
  const sheet = checkSheet_(ss);
  const manual = readManualUrls_(sheet, win.label);
  const logRows = readLogRows_(ss, win);
  const ctx = { win: win, cache: {} };
  const checkedAt = fmtKst_(Date.now());
  const results = [];

  Object.keys(CHANNEL_MAP).forEach(function (day) {
    CHANNEL_MAP[day].forEach(function (ch) {
      const r = judgeChannel_(ch, Number(day), ctx, manual[ch]);
      if (r.status !== '정상') r.memo = [r.memo, causeMemo_(ch, Number(day), win, logRows)].filter(String).join(' / ');
      results.push(r);
    });
  });

  writeResults_(sheet, win.label, results, manual, checkedAt);
  const summary = summarize_(results);
  log_('INFO', 'runWeeklyCheck', '-', '주간 발행 점검 ' + win.label + ': ' + summary);
  if (CHECK_CONFIG.SEND_MAIL) sendCheckMail_(ss, win, results, summary);
  return results;
}

// 한 채널의 판정. 결과: { channel, day, status, url, time, source, memo }
function judgeChannel_(ch, day, ctx, manualUrl) {
  const src = CHECK_SOURCES[ch] || { type: 'manual' };
  const r = { channel: ch, day: day, status: '', url: '', time: '', source: src.type, memo: '' };
  if (manualUrl) {
    r.status = '정상';
    r.url = manualUrl;
    r.source = '수동 확인';
    return r;
  }
  if (src.type === 'manual') {
    r.status = '확인 불가';
    r.memo = "'수동 확인 URL' 칸에 발행 링크를 적고 checkWeek로 다시 점검";
    return r;
  }
  let ev;
  try {
    ev = collectEvidence_(ch, src, ctx);
  } catch (e) {
    r.status = '확인 불가';
    r.memo = '근거 조회 실패: ' + String(e.message || e).slice(0, 200);
    return r;
  }
  const win = ctx.win;
  const inWin = function (it) { return it.timeMs >= win.startMs && it.timeMs < win.endMs; };
  const published = ev.filter(function (it) { return it.state === 'public' && inWin(it); })
    .sort(function (a, b) { return a.timeMs - b.timeMs; });
  if (published.length) {
    const first = published[0];
    r.status = kstDay_(first.timeMs) > day ? '지연' : '정상';
    r.url = first.url || '';
    r.time = fmtKst_(first.timeMs);
    if (published.length > 1) r.memo = '이번 주 ' + published.length + '건';
    return r;
  }
  const pending = ev.filter(function (it) { return it.state === 'unpublished' && inWin(it); });
  if (pending.length) {
    r.status = '미공개';
    r.url = pending[0].url || '';
    r.time = fmtKst_(pending[0].timeMs);
    r.memo = pending[0].note || '초안 또는 비공개 상태';
    return r;
  }
  r.status = '누락';
  return r;
}

// 근거 목록: [{ timeMs, url, state: 'public' | 'unpublished', note }]
function collectEvidence_(ch, src, ctx) {
  switch (src.type) {
    case 'instagram': return instagramEvidence_(src.account);
    case 'rss': return rssEvidence_(src);
    case 'wordpress': return wordpressEvidence_(ctx.win);
    case 'tumblr': return tumblrEvidence_();
    case 'youtube': return youtubeEvidence_(src.manifestChannel, ctx);
    default: throw new Error('알 수 없는 소스 유형: ' + src.type);
  }
}

// ---------- 채널별 근거 ----------

function instagramEvidence_(account) {
  const token = igGetToken_(account);
  const userId = igGetUserId_(account, token);
  const data = igApi_('instagram_' + account, token, userId + '/media', 'get',
    { fields: 'id,timestamp,permalink', limit: 50 });
  return (data.data || []).map(function (m) {
    return { timeMs: parseTime_(m.timestamp), url: m.permalink || '', state: 'public' };
  });
}

function rssEvidence_(src) {
  const id = PropertiesService.getScriptProperties().getProperty(src.prop);
  if (!id) throw new Error('스크립트 속성 ' + src.prop + ' 없음');
  const res = UrlFetchApp.fetch(src.url.replace('{id}', encodeURIComponent(id)), { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('RSS ' + res.getResponseCode());
  const channel = XmlService.parse(res.getContentText()).getRootElement().getChild('channel');
  if (!channel) throw new Error('RSS 형식이 아님 (channel 없음)');
  return channel.getChildren('item').map(function (item) {
    return { timeMs: parseTime_(item.getChildText('pubDate')), url: item.getChildText('link') || '', state: 'public' };
  });
}

function wordpressEvidence_(win) {
  const token = PropertiesService.getScriptProperties().getProperty('WP_ACCESS_TOKEN');
  const headers = token ? { Authorization: 'Bearer ' + token } : {};
  const fetchPosts = function (status) {
    const url = WP_API_BASE + '/posts?status=' + status + '&number=50&fields=ID,URL,date,status'
      + '&after=' + encodeURIComponent(new Date(win.startMs).toISOString())
      + '&before=' + encodeURIComponent(new Date(win.endMs).toISOString());
    const res = UrlFetchApp.fetch(url, { headers: headers, muteHttpExceptions: true });
    let data = {};
    try { data = JSON.parse(res.getContentText()); } catch (err) {}
    if (res.getResponseCode() !== 200) {
      throw new Error('WordPress API ' + res.getResponseCode() + ': ' + (data.message || res.getContentText().slice(0, 200)));
    }
    return data.posts || [];
  };
  const out = fetchPosts('publish').map(function (p) {
    return { timeMs: parseTime_(p.date), url: p.URL || '', state: 'public' };
  });
  if (token) {
    fetchPosts('draft').forEach(function (p) {
      out.push({ timeMs: parseTime_(p.date), url: p.URL || '', state: 'unpublished', note: 'WordPress 초안(draft)으로만 있음' });
    });
  }
  return out;
}

function tumblrEvidence_() {
  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty('TUMBLR_CLIENT_ID');
  if (!apiKey) throw new Error('스크립트 속성 TUMBLR_CLIENT_ID 없음');
  const res = UrlFetchApp.fetch(TUMBLR_API_BASE + '/posts?limit=20&api_key=' + encodeURIComponent(apiKey),
    { muteHttpExceptions: true });
  let data = {};
  try { data = JSON.parse(res.getContentText()); } catch (err) {}
  if (res.getResponseCode() !== 200) {
    throw new Error('Tumblr API ' + res.getResponseCode() + ': ' + ((data.meta && data.meta.msg) || ''));
  }
  const out = ((data.response && data.response.posts) || []).map(function (p) {
    return { timeMs: Number(p.timestamp) * 1000, url: p.post_url || '', state: 'public' };
  });
  if (props.getProperty('TUMBLR_ACCESS_TOKEN')) {
    const dres = UrlFetchApp.fetch(TUMBLR_API_BASE + '/posts/draft',
      { headers: { Authorization: 'Bearer ' + tumblrGetToken_() }, muteHttpExceptions: true });
    let ddata = {};
    try { ddata = JSON.parse(dres.getContentText()); } catch (err) {}
    if (dres.getResponseCode() === 200) {
      ((ddata.response && ddata.response.posts) || []).forEach(function (p) {
        if (p.timestamp) out.push({ timeMs: Number(p.timestamp) * 1000, url: p.post_url || '', state: 'unpublished', note: 'Tumblr 초안(draft)으로만 있음' });
      });
    }
  }
  return out;
}

// 유튜브는 GitHub Actions가 매니페스트에 남긴 published_at(public 전환 시각)을 근거로 쓴다.
// youtube_id는 매니페스트 값만 쓰고, 제목으로 영상을 찾지 않는다.
function youtubeEvidence_(manifestChannel, ctx) {
  if (!ctx.cache.manifests) ctx.cache.manifests = loadManifests_();
  const out = [];
  ctx.cache.manifests.forEach(function (m) {
    if (m.channel !== manifestChannel || !m.youtube_id) return;
    const url = 'https://youtu.be/' + m.youtube_id;
    if (m.published_at) out.push({ timeMs: parseTime_(m.published_at), url: url, state: 'public' });
    if (m.uploaded_at) {
      const pubMs = m.published_at ? parseTime_(m.published_at) : Infinity;
      if (pubMs >= ctx.win.endMs) {
        const due = isoWeekFridayMs_(m.publish_week);
        out.push({ timeMs: isNaN(due) ? parseTime_(m.uploaded_at) : Math.max(due, parseTime_(m.uploaded_at)), url: url, state: 'unpublished', note: 'unlisted 업로드만 됨 (' + m.file + ')' });
      }
    }
  });
  return out;
}

// publish_week('2026-W48', ISO 주, KST)의 금요일 정오. 미리 올린 영상을 공개 예정 주에 '미공개'로 잡기 위해 쓴다.
function isoWeekFridayMs_(isoWeek) {
  const m = /^(\d{4})-W(\d{1,2})$/.exec(String(isoWeek || ''));
  if (!m) return NaN;
  const jan4 = Date.UTC(Number(m[1]), 0, 4);
  const week1Monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS;
  return week1Monday + ((Number(m[2]) - 1) * 7 + 4) * DAY_MS + 12 * 3600 * 1000 - KST_OFFSET_MS;
}

function loadManifests_() {
  const token = PropertiesService.getScriptProperties().getProperty('CHECK_GITHUB_TOKEN');
  const headers = { Accept: 'application/vnd.github+json' };
  if (token) headers.Authorization = 'Bearer ' + token;
  const res = UrlFetchApp.fetch('https://api.github.com/repos/' + CHECK_CONFIG.GITHUB_REPO + '/contents/videos?ref=main',
    { headers: headers, muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) throw new Error('GitHub API ' + res.getResponseCode() + ' (videos 목록)');
  return JSON.parse(res.getContentText())
    .filter(function (f) { return f.type === 'file' && /\.ya?ml$/.test(f.name) && f.name.charAt(0) !== '_'; })
    .map(function (f) {
      const r = UrlFetchApp.fetch(f.download_url, { headers: headers, muteHttpExceptions: true });
      if (r.getResponseCode() !== 200) throw new Error('GitHub ' + r.getResponseCode() + ' (' + f.name + ')');
      const m = parseManifest_(r.getContentText());
      m.file = f.name;
      return m;
    });
}

// 매니페스트의 최상위 한 줄 필드만 읽는다 (channel, youtube_id, uploaded_at, published_at).
function parseManifest_(text) {
  const out = {};
  ['channel', 'youtube_id', 'uploaded_at', 'published_at', 'publish_week'].forEach(function (k) {
    const m = new RegExp('^' + k + ':[ \\t]*(.*)$', 'm').exec(text);
    let v = m ? m[1].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2') : '';
    if (v === 'null' || v === '~') v = '';
    out[k] = v;
  });
  return out;
}

// ISO 8601(+0000 포함), RFC 2822 날짜를 ms로. 해석할 수 없으면 NaN(기간 밖으로 취급).
function parseTime_(s) {
  if (!s) return NaN;
  return new Date(String(s).trim().replace(/([+-]\d{2})(\d{2})$/, '$1:$2')).getTime();
}

// ---------- 원인 메모 (로그 시트) ----------

function readLogRows_(ss, win) {
  const sh = ss.getSheets()[0];
  const last = sh.getLastRow();
  if (last < 2) return [];
  const first = Math.max(2, last - CHECK_CONFIG.LOG_SCAN_ROWS + 1);
  return sh.getRange(first, 1, last - first + 1, 6).getValues()
    .map(function (v) {
      const t = v[0] instanceof Date ? v[0].getTime() : parseTime_(v[0]);
      return { timeMs: t, status: String(v[1]), channel: String(v[2]), message: String(v[5]) };
    })
    .filter(function (r) { return r.timeMs >= win.startMs && r.timeMs < win.endMs; });
}

function causeMemo_(ch, day, win, logRows) {
  const errs = logRows.filter(function (r) {
    return r.channel === ch && (r.status === 'ERROR' || r.status === 'SKIP');
  });
  if (errs.length) {
    const e = errs[errs.length - 1];
    return '로그 ' + e.status + ' (' + fmtKst_(e.timeMs) + '): ' + e.message.slice(0, 150);
  }
  const dayStart = win.startMs + day * DAY_MS;
  const runs = logRows.filter(function (r) {
    return r.timeMs >= dayStart && r.timeMs < dayStart + DAY_MS && r.message.indexOf('실행 완료') === 0;
  });
  if (!runs.length) return CHECK_DAY_NAMES[day] + '요일 runDaily 실행 기록 없음';
  if (runs.every(function (r) { return /처리 0건/.test(r.message); })) {
    return CHECK_DAY_NAMES[day] + '요일 인박스에 메모 없음 (처리 0건)';
  }
  return '';
}

// ---------- 시트 ----------

function checkSheet_(ss) {
  let sh = ss.getSheetByName(CHECK_CONFIG.SHEET_NAME);
  if (!sh) sh = ss.insertSheet(CHECK_CONFIG.SHEET_NAME);
  if (sh.getLastRow() === 0) sh.appendRow(CHECK_HEADER);
  return sh;
}

// 같은 주를 다시 점검해도 사람이 적은 '수동 확인 URL'은 남긴다.
function readManualUrls_(sheet, label) {
  const out = {};
  const last = sheet.getLastRow();
  if (last < 2) return out;
  sheet.getRange(2, 1, last - 1, CHECK_HEADER.length).getValues().forEach(function (v) {
    if (String(v[0]) === label && v[8]) out[String(v[1])] = String(v[8]);
  });
  return out;
}

function writeResults_(sheet, label, results, manual, checkedAt) {
  const last = sheet.getLastRow();
  if (last >= 2) {
    const keys = sheet.getRange(2, 1, last - 1, 1).getValues();
    for (let i = keys.length - 1; i >= 0; i--) {
      if (String(keys[i][0]) === label) sheet.deleteRow(i + 2);
    }
  }
  const rows = results.map(function (r) {
    return [label, r.channel, CHECK_DAY_NAMES[r.day], r.status, r.url, r.time, r.source, r.memo,
      manual[r.channel] || '', checkedAt];
  });
  if (rows.length) {
    const start = sheet.getLastRow() + 1;
    const range = sheet.getRange(start, 1, rows.length, CHECK_HEADER.length);
    range.setNumberFormat('@');
    range.setValues(rows);
  }
}

// ---------- 보고 ----------

function summarize_(results) {
  const bad = ['누락', '미공개', '지연', '확인 불가'];
  const counts = {};
  results.forEach(function (r) { counts[r.status] = (counts[r.status] || 0) + 1; });
  const ok = counts['정상'] || 0;
  const parts = bad.filter(function (s) { return counts[s]; }).map(function (s) { return s + ' ' + counts[s]; });
  return parts.length ? parts.join(' · ') + ' (정상 ' + ok + '/' + results.length + ')' : '전부 정상 ' + ok + '/' + results.length;
}

function sendCheckMail_(ss, win, results, summary) {
  const to = PropertiesService.getScriptProperties().getProperty('CHECK_REPORT_EMAIL')
    || Session.getEffectiveUser().getEmail();
  if (!to) {
    log_('ERROR', 'runWeeklyCheck', '-', '보고 메일 수신 주소 없음 (CHECK_REPORT_EMAIL)');
    return;
  }
  const lines = results.filter(function (r) { return r.status !== '정상'; }).map(function (r) {
    return '- ' + r.channel + ' (' + CHECK_DAY_NAMES[r.day] + '): ' + r.status
      + (r.url ? ' ' + r.url : '') + (r.memo ? ' / ' + r.memo : '');
  });
  const body = [win.label + ' 발행 점검: ' + summary, ''].concat(lines.length ? lines : ['모든 채널이 발행됐습니다.'])
    .concat(['', '원장: ' + ss.getUrl() + ' (' + CHECK_CONFIG.SHEET_NAME + ' 탭)']).join('\n');
  try {
    MailApp.sendEmail(to, '[주간 발행 점검] ' + win.label + ': ' + summary, body);
  } catch (e) {
    log_('ERROR', 'runWeeklyCheck', '-', '보고 메일 전송 실패: ' + e.message);
  }
}
