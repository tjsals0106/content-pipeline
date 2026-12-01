/**
 * 콘텐츠 파이프라인 v0.5
 * 인박스 메모 → 요일 담당 채널별 초안/프롬프트 자동 생성
 * v0.2: dryRun 플래그, 파일명 타임스탬프, 메모 스키마, 로그 개선
 * v0.3: 로그 시트 컬럼 확장(시각·상태·채널·제목·파일·메시지·재시도), 재시도 횟수 기록
 * v0.4: API 키 스크립트 속성화(하드코딩 금지), GEMINI 모드 사전 점검, 로그 시트 캐싱, 제목 길이 제한
 * v0.5: 채널별 처리 기록(스크립트 속성)으로 실패 채널만 다음 실행에서 재시도, 실행 잠금(LockService)
 * 주의: 프로젝트 설정(Project Settings)에서 시간대를 Asia/Seoul(서울)로
 *       맞춰야 트리거가 한국 시간 기준으로 실행된다.
 */

const CONFIG = {
  ROOT_NAME: '콘텐츠 파이프라인',
  PARENT_NAME: '02_Creative Studio',
  LLM_MODE: 'GEMINI',        // 'PROMPT_ONLY' 또는 'GEMINI'
  DRY_RUN: false,            // true면 초안 생성·processed 이동 없이 로그만 남긴다
  // GEMINI_API_KEY는 코드에 직접 넣지 않는다(하드코딩 금지. 깃허브 공개 대비).
  // 프로젝트 설정 → 스크립트 속성(Script Properties)에 'GEMINI_API_KEY' 이름으로 등록하면
  // getApiKey_()가 읽어 쓴다. 키 발급: aistudio.google.com (무료). GEMINI 모드 때만 필요.
  GEMINI_MODEL: 'gemini-3.8-flash',
  LLM_PROVIDER: 'gemini',    // 'gemini', 'githubmodels', 'groq', 'openrouter'
  LLM_MODEL: '',             // 비 Gemini 제공자의 모델명
  RETRY_LIMIT: 3,
  RETRY_DELAY_MS: 5000,
  MAX_RUN_ATTEMPTS: 3,       // 실패 채널이 남은 메모를 다시 처리하는 최대 실행 횟수(첫 실행 포함)
  LOG_SHEET_NAME: '콘텐츠 파이프라인 로그',
};

// 요일 매핑 (일=0 … 토=6)
const CHANNEL_MAP = {
  0: ['insta_on', 'naver_blog'],
  1: ['insta_off'],
  2: ['tistory', 'wordpress'],
  3: ['meliv'],
  4: ['tumblr', 'ameba'],
  5: ['seonmin_mov'],
  6: ['xiaohongshu', 'viriditas'],
};

// 메모 스키마에서 지원하는 필드
const SCHEMA_FIELDS = ['title', 'core_message', 'target_channels', 'target_languages', 'reference_url', 'keywords', 'source', 'image_url'];

// ---------- 초기 설치 ----------

function setupFolders() {
  const parent = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.PARENT_NAME);
  const pipe = getOrCreateFolder_(parent, CONFIG.ROOT_NAME);
  ['인박스', 'processed', 'templates', '초안'].forEach(function (n) {
    getOrCreateFolder_(pipe, n);
  });
  ensureLogSheet_();
  Logger.log('설치 완료: ' + pipe.getUrl());
}

function installTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === 'runDaily') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('runDaily').timeBased().atHour(20).nearMinute(0).everyDays(1).create();
  Logger.log('트리거 설치 완료: 매일 20시경 자동 실행 (프로젝트 시간대 기준)');
}

// ---------- 메인 ----------

function runDaily() {
  // 트리거 실행과 수동 실행이 겹치면 같은 메모를 두 번 발행할 수 있으므로 한 번에 하나만 실행한다.
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) {
    log_('SKIP', '-', '-', '다른 실행이 진행 중이라 이번 실행은 건너뜀');
    return;
  }
  try {
    runDailyLocked_();
  } finally {
    lock.releaseLock();
  }
}

function runDailyLocked_() {
  // 선택한 제공자의 키/모델을 먼저 점검해 인박스가 초안 없이 처리되지 않게 한다.
  if (CONFIG.LLM_MODE === 'GEMINI') {
    try {
      const provider = llmProviderConfig_();
      if (!PropertiesService.getScriptProperties().getProperty(provider.key)) {
        throw new Error('스크립트 속성에 ' + provider.key + '가 없음');
      }
      if (provider.name !== 'gemini' && !CONFIG.LLM_MODEL) {
        throw new Error('CONFIG.LLM_MODEL에 모델명을 지정하세요 (' + provider.name + ')');
      }
    } catch (e) {
      log_('ERROR', '-', '-', e.message + '. 인박스를 처리하지 않고 중단');
      return;
    }
  }
  const channels = CHANNEL_MAP[seoulDay_()] || [];
  if (!channels.length) {
    log_('INFO', '-', '-', '오늘 담당 채널 없음');
    return;
  }
  const inbox = getFolder_('인박스');
  const files = inbox.getFiles();
  let count = 0;
  while (files.hasNext()) {
    const file = files.next();
    try {
      processMemo_(file, channels);
      count++;
    } catch (e) {
      log_('ERROR', file.getName(), '-', e.message);
    }
  }
  log_('INFO', '-', '-', '실행 완료 (모드: ' + CONFIG.LLM_MODE + (CONFIG.DRY_RUN ? ', DRY_RUN' : '') + '): 처리 ' + count + '건, 채널 [' + channels.join(', ') + ']');
}

// 서울(Asia/Seoul) 기준 요일을 반환 (일=0 … 토=6).
// new Date().getDay()는 스크립트 시간대를 따라가므로, 시간대 설정과 무관하게
// 항상 서울 기준으로 계산한다. KST는 UTC+9, 서머타임 없음.
function seoulDay_() {
  const seoulMs = new Date().getTime() + 9 * 60 * 60 * 1000;
  return new Date(seoulMs).getUTCDay();
}

function processMemo_(file, channels) {
  if (!isSupportedMemo_(file)) {
    moveToProcessed_(file);
    log_('SKIP', file.getName(), '-', '지원하지 않는 파일 형식 (구글 문서 또는 텍스트 파일만)');
    return;
  }
  const raw = readMemo_(file);
  if (!raw || !raw.trim()) {
    moveToProcessed_(file);
    log_('SKIP', file.getName(), '-', '빈 메모');
    return;
  }
  const parsed = parseMemo_(raw);
  const f = parsed.fields;
  const fieldKeys = Object.keys(f);
  if (fieldKeys.length) {
    log_('INFO', file.getName(), '-', '스키마 메모 인식 (필드: ' + fieldKeys.join(', ') + ')');
  }
  const memoBody = (f.core_message || parsed.body || '').trim();
  if (!memoBody) {
    moveToProcessed_(file);
    log_('SKIP', file.getName(), '-', '본문 없음 (core_message도 본문도 비어 있음)');
    return;
  }
  const title = sanitizeTitle_(f.title || firstLine_(memoBody));
  // 이전 실행에서 실패 채널이 남은 메모면 저장된 처리 기록을 이어서 쓴다.
  // 대상 채널은 첫 실행 때 고정해 두므로 요일이 바뀌어도 다른 요일 채널로 발행되지 않는다.
  let state = loadPubState_(file);
  if (state) {
    log_('INFO', file.getName(), '-', '재시도 실행 (' + (state.attempts + 1) + '/' + CONFIG.MAX_RUN_ATTEMPTS
      + '회차): 남은 채널 [' + pendingChannels_(state).join(', ') + ']');
  } else {
    // 대상 채널: 스키마의 target_channels가 있으면 요일 매핑 대신 그 채널로 발행한다.
    let targets = channels;
    if (f.target_channels) {
      targets = f.target_channels.split(',')
        .map(function (s) { return s.trim(); })
        .filter(function (s) { return s.length > 0; });
      log_('INFO', file.getName(), '-', '채널 지정 발행: [' + targets.join(', ') + '] (요일 매핑 무시)');
    }
    state = { targets: targets, attempts: 0, channels: {} };
  }
  state.attempts++;
  savePubState_(file, state);
  const meta = {
    TITLE: title,
    MEMO: memoBody,
    LANG: f.target_languages || '',
    URL: f.reference_url || '',
    KEYWORDS: f.keywords || '',
    SOURCE: f.source || '',
    IMAGE_URL: f.image_url || '',
  };
  const failed = [];
  const unknown = [];
  state.targets.forEach(function (ch) {
    const r = processChannel_(file, ch, title, meta, state);
    if (r === 'failed') failed.push(ch);
    if (r === 'unknown') unknown.push(ch);
  });
  if (!failed.length) {
    if (unknown.length) {
      log_('ERROR', file.getName(), '-', '발행 여부 확인 필요 채널 [' + unknown.join(', ')
        + ']. 자동 재발행하지 않고 processed로 이동하니 채널에서 직접 확인하세요', title);
    }
    moveToProcessed_(file);
    return;
  }
  if (state.attempts >= CONFIG.MAX_RUN_ATTEMPTS) {
    log_('ERROR', file.getName(), '-', '재시도 한도(' + CONFIG.MAX_RUN_ATTEMPTS + '회) 초과: 실패 채널 ['
      + failed.concat(unknown).join(', ') + ']. processed로 이동하니 수동으로 처리하세요', title);
    moveToProcessed_(file);
    return;
  }
  // 실패 채널이 남으면 메모를 인박스에 남겨 다음 실행에서 그 채널만 다시 처리한다.
  // 성공한 채널은 처리 기록에 done으로 남아 다시 발행되지 않는다.
  log_('INFO', file.getName(), '-', '실패 채널 [' + failed.join(', ') + ']은 다음 실행에서 재시도 ('
    + state.attempts + '/' + CONFIG.MAX_RUN_ATTEMPTS + '회차 종료). 메모는 인박스에 남김', title);
}

// 채널 하나를 처리하고 결과를 돌려준다.
// 'done' = 초안 문서 생성 + (발행 성공 또는 자동 발행 미지원), 'failed' = 다음 실행에서 재시도,
// 'unknown' = 이전 실행이 발행 호출 중에 끊겨 발행 여부를 알 수 없음(중복 발행을 막기 위해 재시도하지 않음).
// 단계마다 처리 기록을 저장해, 실행이 중간에 끊겨도 이미 끝난 단계는 다시 하지 않는다.
function processChannel_(file, ch, title, meta, state) {
  const cs = state.channels[ch] || {};
  state.channels[ch] = cs;
  if (cs.done) {
    log_('SKIP', file.getName(), ch, '이전 실행에서 처리 완료된 채널이라 다시 발행하지 않음', title);
    return 'done';
  }
  if (cs.publishing) {
    log_('ERROR', file.getName(), ch, '이전 실행이 발행 도중 끊겨 발행 여부를 알 수 없음. 중복 발행을 막기 위해 다시 발행하지 않음', title);
    return 'unknown';
  }
  let body = null;
  if (cs.draftId) {
    // 초안은 이미 만들었고 발행만 실패한 채널: 초안을 새로 만들지 않고 기존 초안 문서 본문으로 발행만 다시 한다.
    try {
      body = DocumentApp.openById(cs.draftId).getBody().getText();
      log_('INFO', file.getName(), ch, '기존 초안 문서로 발행 재시도: ' + (cs.draftUrl || cs.draftId), title);
    } catch (e) {
      log_('INFO', file.getName(), ch, '기존 초안 문서를 열 수 없어 초안을 다시 만듦: ' + e.message, title);
      delete cs.draftId;
      delete cs.draftUrl;
    }
  }
  if (body === null) {
    const template = getTemplate_(ch);
    if (!template) {
      log_('SKIP', file.getName(), ch, '템플릿 없음: templates/' + ch + '.txt (다음 실행에서 재시도)', title);
      return 'failed';
    }
    const prompt = fillTemplate_(template, meta);
    if (CONFIG.LLM_MODE === 'GEMINI') {
      try {
        body = withRetry_(function () { return callLLM_(prompt + TITLE_FORMAT_NOTICE); }, ch);
      } catch (e) {
        log_('ERROR', file.getName(), ch, e.message, title, e.retries || 0);
        return 'failed'; // 이 채널은 건너뛰고 나머지 채널은 계속 처리
      }
    } else {
      body = prompt + PROMPT_ONLY_NOTICE;
    }
    if (CONFIG.DRY_RUN) {
      log_('SUCCESS', file.getName(), ch, '[DRYRUN] 초안 생성 생략', title);
      return 'done';
    }
    try {
      const doc = createDraftDoc_(ch, title, body);
      cs.draftId = doc.getId();
      cs.draftUrl = doc.getUrl();
      savePubState_(file, state);
      log_('SUCCESS', file.getName(), ch, '초안 생성 완료: ' + doc.getUrl(), title);
    } catch (e) {
      log_('ERROR', file.getName(), ch, '초안 문서 생성 실패: ' + e.message, title);
      return 'failed';
    }
  }
  if (CONFIG.DRY_RUN) {
    log_('SUCCESS', file.getName(), ch, '[DRYRUN] 발행 생략', title);
    return 'done';
  }
  // 완성 글 생성 모드가 아니면 게시하지 않는다(canPublish_가 SKIP을 남김). 초안은 만들었으므로 처리 완료로 본다.
  if (!canPublish_(ch)) {
    cs.done = true;
    savePubState_(file, state);
    return 'done';
  }
  // 발행기는 되돌릴 수 없는 생성 요청 직전에 onBeforePublish를 호출하고, 그때 표시를 남긴다.
  // 그 뒤 기록 저장 전에 실행이 끊기면 표시가 남아 다음 실행이 같은 글을 다시 발행하지 않는다('unknown').
  // 준비 단계(Instagram 컨테이너 생성·대기 등)에서 끊기면 표시가 없으므로 다음 실행에서 재시도한다.
  const pubMeta = Object.assign({}, meta, {
    onBeforePublish: function () {
      cs.publishing = true;
      savePubState_(file, state);
    },
    // 요청이 예외로 끝났으면 발행되지 않은 것이므로, 재시도 대기 중에 끊겨도 다음 실행에서 재시도되게 표시를 지운다.
    onPublishFailed: function () {
      if (!cs.publishing) return;
      delete cs.publishing;
      savePubState_(file, state);
    },
  });
  // 생성 본문 첫 줄의 '제목: ...'을 발행 제목으로 쓰고 본문에서 뗀다. 번역 제목이 필요한 채널은 없으면 원문 제목으로 발행하지 않는다.
  const generated = splitGeneratedTitle_(body);
  if (!generated.title && TRANSLATED_TITLE_CHANNELS.indexOf(ch) !== -1) {
    log_('ERROR', file.getName(), ch, '생성 본문 첫 줄에 번역 제목(제목: ...)이 없어 원문 제목으로 발행하지 않음. 초안 문서 첫 줄에 "제목: ..."을 넣으면 다음 실행에서 발행만 재시도: ' + (cs.draftUrl || ''), title);
    return 'failed';
  }
  if (generated.title && !generated.body) {
    log_('ERROR', file.getName(), ch, '생성 본문에 제목 줄만 있고 본문이 비어 발행하지 않음. 초안 문서에 본문을 채우면 다음 실행에서 발행만 재시도: ' + (cs.draftUrl || ''), title);
    return 'failed';
  }
  const pubTitle = generated.title || title;
  const pubBody = generated.title ? generated.body : body;
  let result;
  try {
    // publish_ 내부의 채널 필터에 따라 지원하지 않는 채널은 건너뛴다.
    result = publishWithRetry_(ch, pubTitle, pubBody, pubMeta, file.getName());
  } catch (e) {
    pubMeta.onPublishFailed();
    log_('ERROR', file.getName(), ch, '발행 실패 (최대 2회 재시도 종료): ' + e.message + ' (다음 실행에서 발행만 재시도)', title, e.retries || 0);
    return 'failed';
  }
  delete cs.publishing;
  cs.done = true;
  savePubState_(file, state);
  if (result) {
    log_('SUCCESS', file.getName(), ch, '발행 완료: ' + (result.URL || ''), title);
  } else {
    log_('SKIP', file.getName(), ch, '자동 발행 미지원 채널', title);
  }
  return 'done';
}

// ---------- 채널별 처리 기록 ----------
// 메모 파일 ID별로 스크립트 속성 'PUB_STATE_<파일ID>'에 JSON으로 저장한다.
// { targets: [채널], attempts: 처리한 실행 수, channels: { 채널: { draftId, draftUrl, publishing, done } } }
// 메모가 processed로 이동하면 지운다. DRY_RUN에서는 저장하지 않는다.

const PUB_STATE_PREFIX = 'PUB_STATE_';

function loadPubState_(file) {
  const raw = PropertiesService.getScriptProperties().getProperty(PUB_STATE_PREFIX + file.getId());
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error('처리 기록 손상 (' + PUB_STATE_PREFIX + file.getId() + '). 성공 채널 중복 발행을 막기 위해 이 메모를 건너뜀');
  }
}

function savePubState_(file, state) {
  if (CONFIG.DRY_RUN) return;
  PropertiesService.getScriptProperties().setProperty(PUB_STATE_PREFIX + file.getId(), JSON.stringify(state));
}

function clearPubState_(file) {
  if (CONFIG.DRY_RUN) return;
  PropertiesService.getScriptProperties().deleteProperty(PUB_STATE_PREFIX + file.getId());
}

function pendingChannels_(state) {
  return state.targets.filter(function (ch) {
    return !(state.channels[ch] && state.channels[ch].done);
  });
}

// 완성 글 생성 모드에서만 발행한다. 수동 테스트/공개 전환도 예외 없이 막는다.
function canPublish_(channel) {
  if (CONFIG.LLM_MODE === 'GEMINI') return true;
  log_('SKIP', '-', channel || '-', CONFIG.LLM_MODE === 'PROMPT_ONLY'
    ? 'PROMPT_ONLY 모드라 게시 생략'
    : '완성 글 생성 모드가 아니라 게시 생략 (LLM_MODE)');
  return false;
}

// 최초 시도 + 최대 2회 재시도. 초안 문서는 다시 만들지 않는다.
function publishWithRetry_(channel, title, body, meta, fileName) {
  if (!canPublish_(channel)) return null;
  if (isPromptOnlyBody_(body)) {
    throw new Error('PROMPT_ONLY 프롬프트/작성 지시가 포함된 본문은 발행할 수 없음 (' + channel + ')');
  }
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      return publish_(channel, title, body, meta);
    } catch (e) {
      if (meta && typeof meta.onPublishFailed === 'function') meta.onPublishFailed();
      if (attempt === 2) {
        e.retries = attempt;
        throw e;
      }
      log_('INFO', fileName, channel, '발행 실패, 2초 후 재시도 ' + (attempt + 1) + '/2: ' + e.message, title, attempt + 1);
      Utilities.sleep(2000);
    }
  }
}

// ---------- 헬퍼 ----------

// GEMINI 모드 출력 형식: 첫 줄에 템플릿 지시대로 다듬은(번역한) 제목을 따로 받아 발행 제목으로 쓴다.
const TITLE_FORMAT_NOTICE = '\n\n[출력 형식] 첫 줄에는 "제목: " 뒤에 위 제목 지시대로 다듬은 최종 제목만 쓰고(번역 지시가 있으면 번역한 제목), 빈 줄 다음부터 본문을 쓴다. 본문에 제목을 다시 쓰지 않는다.';
// 템플릿이 제목 번역을 지시하는 자동 발행 채널. 번역 제목이 없으면 발행하지 않는다.
const TRANSLATED_TITLE_CHANNELS = ['tumblr', 'wordpress'];

// 본문 첫 줄이 '제목: ...'(앞의 # 허용)이면 { title, body }로 나눈다. 없으면 title은 ''.
function splitGeneratedTitle_(text) {
  const lines = String(text || '').replace(/^\s+/, '').split('\n');
  const m = lines[0].match(/^\s*(?:#+\s*)?(?:\*\*)?\s*(?:제목|title)\s*(?:\*\*)?\s*[:：]\s*(.+?)\s*(?:\*\*)?\s*$/i);
  if (!m || !m[1].replace(/\*/g, '').trim()) return { title: '', body: String(text || '') };
  return { title: m[1].replace(/\*/g, '').trim(), body: lines.slice(1).join('\n').trim() };
}

const PROMPT_ONLY_MARKER = '[PROMPT_ONLY 모드] 위 프롬프트를 챗봇에 붙여넣어';
const PROMPT_ONLY_NOTICE = '\n\n---\n\n' + PROMPT_ONLY_MARKER + ' 초안을 만든 뒤 이 문서를 교체하세요. 이 줄부터는 복사하지 마세요.';

// 본문이 PROMPT_ONLY 안내 문구나 미생성 프롬프트 템플릿인지 검사한다.
function isPromptOnlyBody_(body) {
  const text = String(body || '');
  if (text.indexOf(PROMPT_ONLY_MARKER) !== -1) return true;
  return text.indexOf('[역할]') !== -1
    && text.indexOf('[원본 메모]') !== -1
    && text.indexOf('[작성 지시]') !== -1;
}

function pipeRoot_() {
  const parent = getOrCreateFolder_(DriveApp.getRootFolder(), CONFIG.PARENT_NAME);
  return getOrCreateFolder_(parent, CONFIG.ROOT_NAME);
}

function getFolder_(name) {
  return getOrCreateFolder_(pipeRoot_(), name);
}

function getOrCreateFolder_(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// 구글 문서와 텍스트 계열 파일만 메모로 인정한다. 이미지·PDF 등이 인박스에
// 들어와도 읽지 않고 SKIP 처리된다.
function isSupportedMemo_(file) {
  const mt = file.getMimeType();
  return mt === 'application/vnd.google-apps.document' || mt.indexOf('text/') === 0;
}

function readMemo_(file) {
  let text;
  if (file.getMimeType() === 'application/vnd.google-apps.document') {
    text = DocumentApp.openById(file.getId()).getBody().getText();
  } else {
    text = file.getBlob().getDataAsString('UTF-8');
  }
  return text.replace(/\r\n?/g, '\n'); // 윈도우 개행(CRLF/CR) 정규화
}

// 메모 텍스트 파싱. 문서 첫 줄부터 '필드: 값' 형식의 줄이 이어지면 스키마로
// 인식하고, 나머지는 본문으로 돌려준다. 첫 줄이 필드 형식이 아니면 스키마 없음
// (일반 메모)으로 판정해 전체가 본문이 된다. 하위호환 유지.
function parseMemo_(text) {
  const lines = text.split('\n');
  const fields = {};
  let i = 0;
  while (i < lines.length) {
    const m = lines[i].match(/^([A-Za-z_]+)\s*:\s*(.*)$/);
    if (!m) break;
    const key = m[1].toLowerCase();
    if (SCHEMA_FIELDS.indexOf(key) === -1) break;
    fields[key] = m[2].trim();
    i++;
  }
  const body = lines.slice(i).join('\n').trim();
  return { fields: fields, body: body };
}

// 템플릿의 {{...}} 자리를 메타데이터로 채운다. 정의되지 않은 자리는 그대로 둔다.
function fillTemplate_(template, meta) {
  let out = template;
  Object.keys(meta).forEach(function (k) {
    out = out.split('{{' + k + '}}').join(meta[k]);
  });
  return out;
}

function firstLine_(text) {
  const line = text.trim().split('\n')[0].replace(/^#+\s*/, '');
  return line.slice(0, 50) || '무제';
}

function sanitizeTitle_(title) {
  // 파일명에 쓸 수 없는 문자 치환 + 50자 제한(스키마 title이 아주 길 때 대비).
  const cleaned = title.replace(/[\\/:*?"<>|]/g, '-').trim();
  return cleaned.length > 50 ? cleaned.slice(0, 50) : cleaned;
}

function getTemplate_(channel) {
  const it = getFolder_('templates').getFilesByName(channel + '.txt');
  if (!it.hasNext()) return null;
  return it.next().getBlob().getDataAsString('UTF-8');
}

function createDraftDoc_(channel, title, body) {
  const folder = getOrCreateFolder_(getFolder_('초안'), channel);
  const stamp = Utilities.formatDate(new Date(), 'Asia/Seoul', 'yyyy-MM-dd_HHmmss');
  const doc = DocumentApp.create(stamp + '_' + channel + '_' + title);
  doc.getBody().setText(body);
  DriveApp.getFileById(doc.getId()).moveTo(folder);
  return doc;
}

function moveToProcessed_(file) {
  if (CONFIG.DRY_RUN) {
    log_('INFO', file.getName(), '-', '[DRYRUN] processed 이동 생략');
    return;
  }
  file.moveTo(getFolder_('processed'));
  clearPubState_(file);
}

function withRetry_(fn, channel) {
  let lastErr;
  for (let i = 0; i < CONFIG.RETRY_LIMIT; i++) {
    try {
      return fn();
    } catch (e) {
      lastErr = e;
      // 마지막 시도 뒤에는 불필요하게 대기하지 않는다.
      if (i < CONFIG.RETRY_LIMIT - 1) Utilities.sleep(CONFIG.RETRY_DELAY_MS);
    }
  }
  const err = new Error('재시도 ' + CONFIG.RETRY_LIMIT + '회 실패 (' + channel + '): ' + lastErr.message);
  err.retries = CONFIG.RETRY_LIMIT; // log_가 이 값을 재시도 컬럼에 기록한다.
  throw err;
}

// API 키는 스크립트 속성에서만 읽는다. 코드와 깃허브 레포에 키가 노출되지 않는다.
function getApiKey_() {
  const key = PropertiesService.getScriptProperties().getProperty('GEMINI_API_KEY');
  if (!key) throw new Error('스크립트 속성에 GEMINI_API_KEY가 없음');
  return key;
}

function callGemini_(prompt) {
  const url = 'https://generativelanguage.googleapis.com/v1beta/models/'
    + CONFIG.GEMINI_MODEL + ':generateContent?key=' + getApiKey_();
  const res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let data;
  try {
    data = JSON.parse(res.getContentText());
  } catch (e) {
    throw new Error('Gemini API ' + code + ': 응답을 파싱할 수 없음');
  }
  if (code !== 200) {
    throw new Error('Gemini API ' + code + ': ' + (data.error ? data.error.message : '알 수 없음'));
  }
  const cand = data.candidates && data.candidates[0];
  const part = cand && cand.content && cand.content.parts && cand.content.parts[0];
  if (!part || part.text === undefined) {
    throw new Error('Gemini 응답에 본문 없음 (안전 필터 차단 가능성)');
  }
  return part.text;
}

// 제공자는 CONFIG에서 수동 선택한다. 자동 폴백은 하지 않는다.
function llmProviderConfig_() {
  const provider = CONFIG.LLM_PROVIDER || 'gemini';
  switch (provider) {
    case 'gemini':
      return { name: provider, key: 'GEMINI_API_KEY' };
    case 'githubmodels':
      return { name: provider, key: 'GITHUB_MODELS_TOKEN', url: 'https://models.github.ai/inference/chat/completions' };
    case 'groq':
      return { name: provider, key: 'GROQ_API_KEY', url: 'https://api.groq.com/openai/v1/chat/completions' };
    case 'openrouter':
      return { name: provider, key: 'OPENROUTER_API_KEY', url: 'https://openrouter.ai/api/v1/chat/completions' };
    default:
      throw new Error('지원하지 않는 LLM_PROVIDER: ' + provider);
  }
}

function callLLM_(prompt) {
  if ((CONFIG.LLM_PROVIDER || 'gemini') === 'gemini') return callGemini_(prompt);
  return callOpenAICompat_(prompt);
}

function callOpenAICompat_(prompt) {
  const provider = llmProviderConfig_();
  if (!provider.url) throw new Error('OpenAI 호환 제공자가 아님: ' + provider.name);
  const key = PropertiesService.getScriptProperties().getProperty(provider.key);
  if (!key) throw new Error('스크립트 속성에 ' + provider.key + '가 없음');
  if (!CONFIG.LLM_MODEL) throw new Error('CONFIG.LLM_MODEL에 모델명을 지정하세요 (' + provider.name + ')');
  const res = UrlFetchApp.fetch(provider.url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + key },
    payload: JSON.stringify({ model: CONFIG.LLM_MODEL, messages: [{ role: 'user', content: prompt }] }),
    muteHttpExceptions: true,
  });
  const code = res.getResponseCode();
  let data;
  try {
    data = JSON.parse(res.getContentText());
  } catch (e) {
    throw new Error(provider.name + ' API ' + code + ': 응답을 파싱할 수 없음');
  }
  if (code !== 200) {
    throw new Error(provider.name + ' API ' + code + ': ' + (data.error ? (data.error.message || data.error) : '알 수 없음'));
  }
  const choice = data.choices && data.choices[0];
  const message = choice && choice.message;
  if (!message || typeof message.content !== 'string') {
    throw new Error(provider.name + ' 응답에 본문 없음');
  }
  return message.content;
}

// ---------- 로그 ----------

// 로그 스프레드시트는 한 번 열면 전역 캐시에 둔다. log_가 호출될 때마다 드라이브를
// 다시 검색하면 실행 시간과 쿼터를 불필요하게 소모한다.
let logSheetCache_ = null;

function ensureLogSheet_() {
  if (logSheetCache_) return logSheetCache_;
  const it = DriveApp.getFilesByName(CONFIG.LOG_SHEET_NAME);
  let ss = null;
  while (it.hasNext()) {
    const f = it.next();
    // 같은 이름의 일반 파일이 있을 수 있으므로 스프레드시트만 대상으로 한다.
    if (f.getMimeType() === 'application/vnd.google-apps.spreadsheet') {
      ss = SpreadsheetApp.openById(f.getId());
      break;
    }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(CONFIG.LOG_SHEET_NAME);
    DriveApp.getFileById(ss.getId()).moveTo(pipeRoot_());
  }
  logSheetCache_ = ss;
  const sh = ss.getSheets()[0];
  if (sh.getLastRow() === 0) sh.appendRow(['시각', '상태', '채널', '제목', '파일', '메시지', '재시도']);
  return ss;
}

// 로그 시트에 한 줄 기록. 컬럼 순서: 시각, 상태, 채널, 제목, 파일, 메시지, 재시도.
// 상태: SUCCESS(초안 생성 완료) / ERROR(재시도 후에도 실패) / SKIP(처리하지 않고 넘어감) / INFO(실행 요약 등 참고 기록).
// 재시도 횟수는 withRetry_가 실패 에러에 담아 넘긴 e.retries 값이 그대로 기록된다(성공·비해당은 0).
function log_(status, file, channel, message, title, retries) {
  try {
    ensureLogSheet_().getSheets()[0].appendRow(
      [new Date(), status, channel || '-', title || '-', file || '-', message || '', retries || 0]);
  } catch (e) {
    Logger.log('로그 기록 실패: ' + e.message);
  }
}
