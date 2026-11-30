// 주 1회 Instagram · Facebook 페이지 댓글을 수집해
// 악플은 숨기기(기본) 또는 삭제하고 좋은 댓글만 요약해 리포트/웹훅으로 전달한다.
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ACCOUNT_KEYS, META_ACCOUNTS } from './lib/accounts.mjs';
import { classifyAccountComments } from './lib/classifier.mjs';
import {
  MetaRateLimitError,
  deleteMetaComment,
  hideFacebookComment,
  hideInstagramComment,
  isPermissionError,
  listFacebookComments,
  listInstagramComments,
  resolveFacebookPage,
  resolveInstagramAccount,
} from './lib/graph.mjs';
import { buildMetaCommentReport, sendSummaryWebhook } from './lib/notify.mjs';

const DEFAULT_LOOKBACK_DAYS = 7;
const MAX_LOOKBACK_DAYS = 30;
const DEFAULT_MAX_POSTS = 20;
const MAX_POSTS = 50;
const DEFAULT_MAX_ACTIONS = 50;
const MAX_ACTIONS = 100;
const DEFAULT_API_VERSION = 'v26.0';

export function kstIsoWeek(date = new Date()) {
  const kst = new Date(date.getTime() + 9 * 3600 * 1000);
  const y = kst.getUTCFullYear();
  const m = kst.getUTCMonth();
  const d = kst.getUTCDate();
  const target = new Date(Date.UTC(y, m, d));
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((target - yearStart) / 86400000) + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, '0')}`;
}

export function parseBoundedInt(raw, { name, defaultVal, min, max }) {
  const text = String(raw ?? '').trim();
  if (!text) return { value: defaultVal, warning: null, error: null };
  if (!/^\d+$/.test(text)) {
    return { value: null, warning: null, error: `${name} 값(${text})이 올바르지 않음 (${min}~${max} 정수)` };
  }
  const n = Number(text);
  if (n < min) {
    return { value: min, warning: `${name} ${n}은 하한 ${min} 미만이라 ${min}으로 조정`, error: null };
  }
  if (n > max) {
    return { value: max, warning: `${name} ${n}은 상한 ${max}을 넘어 ${max}으로 제한`, error: null };
  }
  return { value: n, warning: null, error: null };
}

export function parseAbuseAction(raw) {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return { value: 'hide', error: null };
  if (text === 'hide' || text === 'delete') return { value: text, error: null };
  return { value: null, error: `META_ABUSE_ACTION 값(${text})이 올바르지 않음 (hide | delete)` };
}

function writeSummary(env, md) {
  if (env.GITHUB_STEP_SUMMARY) {
    appendFileSync(env.GITHUB_STEP_SUMMARY, md, 'utf8');
  } else {
    console.log(md);
  }
}

function formatPermissionHint(platform, err) {
  if (!isPermissionError(err)) return err.message;
  if (platform === 'instagram') {
    return `${err.message} (Meta 앱에 instagram_basic, instagram_manage_comments 권한과 유효한 토큰이 필요합니다)`;
  }
  return `${err.message} (Meta 앱에 pages_read_engagement, pages_manage_engagement 권한과 유효한 페이지 토큰이 필요합니다)`;
}

export async function runMetaComments({
  env = process.env,
  fetchImpl = fetch,
  now = () => new Date(),
} = {}) {
  const dryRun = env.DRY_RUN !== 'false';
  const apiVersion = String(env.META_API_VERSION || DEFAULT_API_VERSION).trim() || DEFAULT_API_VERSION;

  const lookbackParsed = parseBoundedInt(env.META_LOOKBACK_DAYS, {
    name: 'META_LOOKBACK_DAYS',
    defaultVal: DEFAULT_LOOKBACK_DAYS,
    min: 1,
    max: MAX_LOOKBACK_DAYS,
  });
  const postsParsed = parseBoundedInt(env.META_MAX_POSTS, {
    name: 'META_MAX_POSTS',
    defaultVal: DEFAULT_MAX_POSTS,
    min: 1,
    max: MAX_POSTS,
  });
  const actionsParsed = parseBoundedInt(env.META_MAX_ACTIONS, {
    name: 'META_MAX_ACTIONS',
    defaultVal: DEFAULT_MAX_ACTIONS,
    min: 0,
    max: MAX_ACTIONS,
  });
  const actionParsed = parseAbuseAction(env.META_ABUSE_ACTION);

  for (const p of [lookbackParsed, postsParsed, actionsParsed, actionParsed]) {
    if (p.error) {
      console.error(p.error);
      writeSummary(env, `## meta-comments\n\n${p.error}. 실행하지 않음.\n`);
      return 1;
    }
    if (p.warning) console.warn(p.warning);
  }

  const lookbackDays = lookbackParsed.value;
  const maxPosts = postsParsed.value;
  const maxActions = actionsParsed.value;
  const abuseAction = actionParsed.value;

  const currentNow = now();
  const week = kstIsoWeek(currentNow);
  const sinceIso = new Date(currentNow.getTime() - lookbackDays * 86400 * 1000).toISOString();

  let apiCalls = 0;
  let rateLimitError = null;
  let hasFailure = false;
  const accountReports = [];

  for (const key of ACCOUNT_KEYS) {
    const cfg = META_ACCOUNTS[key];
    const token = String(env[cfg.tokenEnv] ?? '').trim();

    if (!token) {
      console.log(`[${cfg.name}] ${cfg.tokenEnv} 없음: 스킵`);
      accountReports.push({
        key,
        name: cfg.name,
        platform: cfg.platform,
        skipped: true,
        status: '스킵',
        note: `토큰 없음 (${cfg.tokenEnv})`,
        postsScanned: 0,
        totalComments: 0,
        abusiveHandled: 0,
        positives: [],
        positiveSummary: '',
        mode: 'rules',
      });
      continue;
    }

    if (rateLimitError) {
      accountReports.push({
        key,
        name: cfg.name,
        platform: cfg.platform,
        skipped: true,
        status: '이월',
        note: '호출 한도 초과 (다음 실행)',
        postsScanned: 0,
        totalComments: 0,
        abusiveHandled: 0,
        positives: [],
        positiveSummary: '',
        mode: 'rules',
      });
      continue;
    }

    const configuredId = String(env[cfg.idEnv] ?? '').trim();

    try {
      let accountId;
      let accountHandle = '';
      let activeToken = token;
      let listed;

      if (cfg.platform === 'instagram') {
        const resolved = await resolveInstagramAccount(token, {
          configuredId,
          expectedUsername: cfg.expectedUsername,
          apiVersion,
          fetchImpl,
        });
        if (!configuredId) apiCalls += 1;
        accountId = resolved.id;
        accountHandle = resolved.username || '';
        listed = await listInstagramComments(activeToken, accountId, {
          sinceIso,
          maxPosts,
          apiVersion,
          fetchImpl,
        });
      } else {
        const resolved = await resolveFacebookPage(token, {
          configuredId,
          expectedName: cfg.expectedName,
          apiVersion,
          fetchImpl,
        });
        if (!configuredId) apiCalls += 1;
        accountId = resolved.id;
        accountHandle = resolved.name || '';
        activeToken = resolved.pageToken || token;
        listed = await listFacebookComments(activeToken, accountId, {
          sinceIso,
          maxPosts,
          apiVersion,
          fetchImpl,
        });
      }
      apiCalls += listed.apiCalls;

      // 계정 본인이 작성한 댓글·답글은 제외
      const comments = listed.comments.filter((c) => {
        if (c.authorId && c.authorId === accountId) return false;
        if (cfg.platform === 'instagram' && accountHandle && c.authorName.toLowerCase() === accountHandle.toLowerCase()) {
          return false;
        }
        return true;
      });

      // 이미 숨김 처리된 댓글은 hide 모드에서 재처리·긍정 요약 대상에서 제외
      const candidates = comments.filter((c) => !(c.hidden && abuseAction === 'hide'));

      const { classifications, positiveSummary, mode } = await classifyAccountComments(cfg.name, candidates, {
        env,
        fetchImpl,
      });

      let actionsUsed = 0;
      let abusiveHandled = 0;
      let abusiveDeferred = 0;
      let accountFailures = 0;
      const positives = [];

      for (const c of candidates) {
        const cls = classifications.get(c.id) ?? { label: 'neutral', confidence: 'medium', reason: '' };
        const isHighAbusive = cls.label === 'abusive' && cls.confidence === 'high';

        if (isHighAbusive) {
          if (actionsUsed >= maxActions) {
            abusiveDeferred += 1;
            continue;
          }
          actionsUsed += 1;
          if (dryRun) {
            abusiveHandled += 1;
            console.log(`[${cfg.name}] [dry_run] 악플 ${abuseAction === 'delete' ? '삭제' : '숨김'} 예정: ${c.id} (${cls.reason})`);
            continue;
          }

          try {
            if (abuseAction === 'delete') {
              await deleteMetaComment(activeToken, c.id, { apiVersion, fetchImpl });
            } else if (cfg.platform === 'instagram') {
              await hideInstagramComment(activeToken, c.id, { apiVersion, fetchImpl });
            } else {
              await hideFacebookComment(activeToken, c.id, { apiVersion, fetchImpl });
            }
            apiCalls += 1;
            abusiveHandled += 1;
            console.log(`[${cfg.name}] 악플 ${abuseAction === 'delete' ? '삭제' : '숨김'} 완료: ${c.id} (${cls.reason})`);
          } catch (e) {
            if (e instanceof MetaRateLimitError) throw e;
            accountFailures += 1;
            console.error(`[${cfg.name}] 댓글 처리 실패(${c.id}): ${formatPermissionHint(cfg.platform, e)}`);
          }
          continue;
        }

        if (cls.label === 'positive' && !c.hidden) {
          positives.push(c);
        }
      }

      if (accountFailures > 0) hasFailure = true;
      const notes = [];
      if (abusiveDeferred > 0) {
        notes.push(`악플 ${abusiveDeferred}건 이월(조치 상한 ${maxActions})`);
        console.warn(
          `::warning::[${cfg.name}] 조치 상한(${maxActions})으로 악플 ${abusiveDeferred}건이 이월되었습니다. workflow_dispatch로 재실행하거나 META_MAX_ACTIONS를 조정하세요.`,
        );
      }
      if (accountFailures > 0) notes.push(`처리 실패 ${accountFailures}건`);

      accountReports.push({
        key,
        name: cfg.name,
        platform: cfg.platform,
        skipped: false,
        status: accountFailures > 0 ? '일부 실패' : (dryRun ? '완료 (dry_run)' : '완료'),
        note: notes.join(', '),
        postsScanned: listed.postsScanned,
        totalComments: candidates.length,
        abusiveHandled,
        positives,
        positiveSummary,
        mode,
      });
    } catch (e) {
      if (e instanceof MetaRateLimitError) {
        rateLimitError = e.message;
        console.error(`호출 한도 초과: ${e.message}. 재시도하지 않고 중단합니다.`);
        accountReports.push({
          key,
          name: cfg.name,
          platform: cfg.platform,
          skipped: false,
          error: e.message,
          status: '이월',
          note: '호출 한도 초과 (다음 실행)',
          postsScanned: 0,
          totalComments: 0,
          abusiveHandled: 0,
          positives: [],
          positiveSummary: '',
          mode: 'rules',
        });
      } else {
        hasFailure = true;
        const msg = formatPermissionHint(cfg.platform, e);
        console.error(`[${cfg.name}] 처리 실패: ${msg}`);
        accountReports.push({
          key,
          name: cfg.name,
          platform: cfg.platform,
          skipped: false,
          error: msg,
          status: '실패',
          note: msg,
          postsScanned: 0,
          totalComments: 0,
          abusiveHandled: 0,
          positives: [],
          positiveSummary: '',
          mode: 'rules',
        });
      }
    }
  }

  const report = buildMetaCommentReport({
    week,
    generatedAt: currentNow.toISOString(),
    dryRun,
    lookbackDays,
    abuseAction,
    apiCalls,
    accounts: accountReports,
    rateLimitError,
  });

  writeSummary(env, report.markdown);

  if (env.META_COMMENT_REPORT_FILE) {
    try {
      mkdirSync(dirname(env.META_COMMENT_REPORT_FILE), { recursive: true });
      writeFileSync(env.META_COMMENT_REPORT_FILE, report.markdown, 'utf8');
    } catch (e) {
      console.warn(`::warning::리포트 파일 쓰기 실패 (${e.code ?? e.message})`);
    }
  }

  const webhookUrl = String(env.META_SUMMARY_WEBHOOK_URL ?? '').trim()
    || String(env.COMMENT_SUMMARY_WEBHOOK_URL ?? '').trim();
  if (!dryRun && webhookUrl) {
    try {
      const res = await sendSummaryWebhook(webhookUrl, report, { fetchImpl });
      if (res.sent) console.log('인스타·페북 댓글 요약 웹훅 전송 완료');
      else console.warn(`::warning::웹훅 전송 건너뜀: ${res.reason}`);
    } catch (e) {
      console.warn(`::warning::웹훅 전송 실패 (댓글 처리는 유지): ${e.message}`);
    }
  } else if (!dryRun) {
    console.log('META_SUMMARY_WEBHOOK_URL 없음: 요약 전송 건너뜀');
  }

  if (rateLimitError || hasFailure) return 1;
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runMetaComments()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
