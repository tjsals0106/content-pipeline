#!/usr/bin/env node
// 주 1회 세 채널(Seonmin MOV, Meliv Music, Viriditas Worship)의 공개·보류함 댓글을 수집한다.
// - 악플(고신뢰)은 즉시 숨기기(comments.setModerationStatus=rejected, 선택 시 작성자 숨기기 포함) 처리한다.
// - 모든 댓글이 보류(heldForReview)로 설정된 채널도 함께 수집하며, 선택 변수(YT_AUTO_APPROVE_HELD_CHANNELS)에 지정된 채널은 정상 댓글을 자동 승인한다.
// - 좋은 댓글만 요약해 Step Summary, 선택 리포트 파일, 선택 웹훅(COMMENT_SUMMARY_WEBHOOK_URL)으로 전달한다.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { CHANNELS, CHANNEL_KEYS, channelRefreshToken, expectedChannelId } from './lib/channels.mjs';
import { QuotaExceededError, getAccessToken } from './lib/google.mjs';
import {
  getMyChannel,
  listChannelCommentThreads,
  setCommentModerationStatus,
} from './lib/youtube.mjs';
import { classifyChannelComments } from './lib/comment-classifier.mjs';
import { sendCommentSummary } from './lib/notify.mjs';
import { kstIsoWeek } from './lib/time.mjs';
import { markdownTable, writeSummary } from './lib/summary.mjs';
import { writeResult } from './lib/result.mjs';

export const DEFAULT_LOOKBACK_DAYS = 7;
export const MAX_LOOKBACK_DAYS = 30;
export const DEFAULT_MAX_ACTIONS = 50;
export const MAX_ACTIONS_CAP = 100;
export const DEFAULT_MAX_PAGES = 5;
export const MAX_PAGES_CAP = 10;

function parseBoundedInt(raw, { name, defaultValue, min, max }) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) throw new Error(`${name} 값(${raw})이 올바르지 않음 (${min}~${max} 정수)`);
  const n = Number.parseInt(s, 10);
  if (n < min) throw new Error(`${name} 값(${raw})이 올바르지 않음 (${min}~${max} 정수)`);
  if (n > max) {
    console.warn(`${name} ${n}은 상한 ${max}을 넘어 ${max}으로 제한`);
    return max;
  }
  return n;
}

export function parseLookbackDays(raw) {
  return parseBoundedInt(raw, {
    name: 'COMMENT_LOOKBACK_DAYS',
    defaultValue: DEFAULT_LOOKBACK_DAYS,
    min: 1,
    max: MAX_LOOKBACK_DAYS,
  });
}

export function parseMaxActions(raw) {
  return parseBoundedInt(raw, {
    name: 'COMMENT_MAX_ACTIONS',
    defaultValue: DEFAULT_MAX_ACTIONS,
    min: 0,
    max: MAX_ACTIONS_CAP,
  });
}

export function parseMaxPages(raw) {
  return parseBoundedInt(raw, {
    name: 'COMMENT_MAX_PAGES',
    defaultValue: DEFAULT_MAX_PAGES,
    min: 1,
    max: MAX_PAGES_CAP,
  });
}

export function parseAutoApproveChannels(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return new Set();
  const s = String(raw).trim();
  if (s.toLowerCase() === 'all') return new Set(CHANNEL_KEYS);
  const out = new Set();
  for (const part of s.split(',')) {
    const key = part.trim();
    if (!key) continue;
    if (!CHANNELS[key]) {
      throw new Error(`YT_AUTO_APPROVE_HELD_CHANNELS 값에 알 수 없는 채널(${key})이 포함됨 (${CHANNEL_KEYS.join('|')}|all)`);
    }
    out.add(key);
  }
  return out;
}

function commentUrl(c) {
  if (!c.videoId) return '';
  return `https://www.youtube.com/watch?v=${encodeURIComponent(c.videoId)}&lc=${encodeURIComponent(c.id)}`;
}

function sanitizeInline(text, maxLen = 160) {
  const clean = String(text ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
}

function formatScopeHint(err) {
  if (err?.status === 403 && err?.reason === 'insufficientPermissions') {
    return `${err.message} (youtube.force-ssl 스코프로 채널 토큰 재발급 필요: get-refresh-token.mjs --scope youtube)`;
  }
  return err?.message ?? String(err);
}

function buildReports({
  week,
  dryRun,
  lookbackDays,
  banAuthor,
  autoApproveChannels,
  units,
  quotaError,
  channelReports,
  tableRows,
}) {
  const lines = [
    `## yt-comments${dryRun ? ' (dry_run)' : ''}`,
    '',
    `- 기준 주차(KST): ${week} (최근 ${lookbackDays}일)`,
    `- 악플 처리: 숨기기(setModerationStatus=rejected${banAuthor ? ', 작성자 숨기기 포함' : ''})`,
    `- 보류함 정상 댓글 자동 승인 채널: ${autoApproveChannels.size ? [...autoApproveChannels].join(', ') : '없음 (보류함 유지·요약 포함)'}`,
    `- 추정 쿼터 사용: ${units} units (channels.list·commentThreads.list 1, setModerationStatus 50)`,
  ];
  if (quotaError) lines.push(`- **쿼터 초과로 중단**: ${quotaError.message}`);
  lines.push(
    '',
    markdownTable(
      ['채널', '수집 (공개/보류)', '악플 숨김', '보류함 승인', '좋은 댓글', '분류', '결과', '비고'],
      tableRows,
    ),
  );

  lines.push('', '### 좋은 댓글 요약');
  const shortLines = [`[유튜브 주간 댓글 요약 ${week}]${dryRun ? ' (dry_run)' : ''}`];

  for (const cr of channelReports) {
    lines.push('', `#### ${cr.channelName}`);
    if (cr.skipped) {
      lines.push(`- 스킵: ${cr.note}`);
      continue;
    }
    if (cr.error && !cr.totalCount) {
      lines.push(`- 실패: ${cr.error}`);
      continue;
    }
    lines.push(`- ${cr.positiveSummary}`);
    shortLines.push(
      `\n[${cr.channelName}] 수집 ${cr.totalCount}건(공개 ${cr.publishedCount}/보류 ${cr.heldCount}), 악플 처리 ${cr.abusiveCount}건, 좋은 댓글 ${cr.positives.length}건`,
    );
    shortLines.push(cr.positiveSummary);

    if (cr.positives.length) {
      for (const p of cr.positives.slice(0, 15)) {
        const badge = p.moderationStatus === 'heldForReview'
          ? (p.approvedFromHeld ? '[보류함→승인] ' : '[보류함] ')
          : '';
        const url = commentUrl(p);
        const author = sanitizeInline(p.authorDisplayName || '익명', 40);
        const snippet = sanitizeInline(p.text, 160);
        const linkPart = url ? ` ([댓글 보기](${url}))` : '';
        lines.push(`  - ${badge}**${author}**: ${snippet}${linkPart}`);
      }
      for (const p of cr.positives.slice(0, 5)) {
        const badge = p.moderationStatus === 'heldForReview'
          ? (p.approvedFromHeld ? '[보류함→승인] ' : '[보류함] ')
          : '';
        const author = sanitizeInline(p.authorDisplayName || '익명', 30);
        const snippet = sanitizeInline(p.text, 100);
        shortLines.push(`- ${badge}${author}: ${snippet}`);
      }
    }
  }

  return {
    markdown: lines.join('\n'),
    shortText: shortLines.join('\n'),
  };
}

export async function runComments({ env = process.env, fetchImpl = fetch, now = () => new Date() } = {}) {
  const dryRun = env.DRY_RUN !== 'false';
  const banAuthor = env.COMMENT_BAN_AUTHOR === 'true';

  let lookbackDays;
  let maxActions;
  let maxPages;
  let autoApproveChannels;
  try {
    lookbackDays = parseLookbackDays(env.COMMENT_LOOKBACK_DAYS);
    maxActions = parseMaxActions(env.COMMENT_MAX_ACTIONS);
    maxPages = parseMaxPages(env.COMMENT_MAX_PAGES);
    autoApproveChannels = parseAutoApproveChannels(env.YT_AUTO_APPROVE_HELD_CHANNELS);
  } catch (e) {
    console.error(e.message);
    writeSummary(`## yt-comments${dryRun ? ' (dry_run)' : ''}\n\n${e.message}. 실행하지 않음.`, env);
    writeResult(env, { workflow: 'yt-comments', dryRun, error: e.message });
    return 1;
  }

  const currentNow = now();
  const week = kstIsoWeek(currentNow);
  const sinceIso = new Date(currentNow.getTime() - lookbackDays * 86400000).toISOString();

  const tableRows = [];
  const channelReports = [];
  const resultItems = [];
  let units = 0;
  let actionsUsed = 0;
  let failures = 0;
  let quotaError = null;

  try {
    for (const key of CHANNEL_KEYS) {
      const ch = CHANNELS[key];
      const refreshToken = channelRefreshToken(key, env);
      if (!refreshToken) {
        console.log(`[${ch.name}] ${ch.tokenEnv} 없음: 스킵`);
        const note = `토큰 없음 (${ch.tokenEnv})`;
        tableRows.push([ch.name, '-', '-', '-', '-', '-', '스킵', note]);
        channelReports.push({ channelKey: key, channelName: ch.name, skipped: true, note, positives: [] });
        resultItems.push({ channel: ch.name, manifest: '', result: '스킵', youtube_id: '', note });
        continue;
      }

      let token;
      let channel;
      let publishedRes;
      let heldRes;
      try {
        token = await getAccessToken(refreshToken, { fetchImpl, env });
        channel = await getMyChannel(token, { fetchImpl });
        units += 1;
        const expected = expectedChannelId(key, env);
        if (expected && expected !== channel.id) {
          throw new Error(`토큰 채널(${channel.id})이 ${ch.channelIdEnv}(${expected})와 다름`);
        }

        publishedRes = await listChannelCommentThreads(token, channel.id, {
          moderationStatus: 'published',
          sinceIso,
          maxPages,
          fetchImpl,
        });
        units += publishedRes.pagesFetched;

        // 보류함(heldForReview)은 미처리 대기열이므로 lookback 기간으로 자르지 않아
        // 조치 상한으로 이월된 보류 댓글도 다음 실행에서 누락 없이 재시도된다(maxPages로 상한 방어).
        heldRes = await listChannelCommentThreads(token, channel.id, {
          moderationStatus: 'heldForReview',
          sinceIso: null,
          maxPages,
          fetchImpl,
        });
        units += heldRes.pagesFetched;
      } catch (e) {
        if (e instanceof QuotaExceededError) throw e;
        const msg = formatScopeHint(e);
        console.error(`[${ch.name}] 채널 준비/수집 실패: ${msg}`);
        tableRows.push([ch.name, '-', '-', '-', '-', '-', '실패', msg]);
        channelReports.push({ channelKey: key, channelName: ch.name, error: msg, totalCount: 0, positives: [] });
        resultItems.push({ channel: ch.name, manifest: '', result: '실패', youtube_id: '', note: msg });
        failures += 1;
        continue;
      }

      // 공개·보류함 댓글 병합 및 중복 제거, 채널 소유자 본인 댓글 제외
      const byId = new Map();
      for (const c of publishedRes.comments) {
        if (c.authorChannelId && c.authorChannelId === channel.id) continue;
        byId.set(c.id, c);
      }
      for (const c of heldRes.comments) {
        // 보류 답글 스레드의 공개 부모 댓글은 publishedRes(lookback 적용)에서만 처리한다.
        if (c.moderationStatus !== 'heldForReview') continue;
        if (c.authorChannelId && c.authorChannelId === channel.id) continue;
        // 이미 published 조회에서 확인된 공개 부모 댓글은 보류 상태로 덮어쓰지 않는다.
        if (!byId.has(c.id)) byId.set(c.id, c);
      }
      const comments = [...byId.values()];
      const publishedCount = comments.filter((c) => c.moderationStatus === 'published').length;
      const heldCount = comments.filter((c) => c.moderationStatus === 'heldForReview').length;

      const { classifications, positiveSummary, mode, llmConfigured } = await classifyChannelComments(ch.name, comments, {
        env,
        fetchImpl,
        prioritizeHeld: autoApproveChannels.has(key),
      });

      let abusiveHandled = 0;
      let abusiveDeferred = 0;
      let heldApproved = 0;
      let heldApproveDeferred = 0;
      let channelFailures = 0;
      const positives = [];

      for (const c of comments) {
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
            console.log(`[${ch.name}] [dry_run] 악플 숨김 예정: ${c.id} (${cls.reason})`);
            continue;
          }

          try {
            await setCommentModerationStatus(token, c.id, 'rejected', { banAuthor, fetchImpl });
            units += 50;
            abusiveHandled += 1;
            console.log(`[${ch.name}] 악플 숨김 완료: ${c.id} (${cls.reason})`);
          } catch (e) {
            if (e instanceof QuotaExceededError) throw e;
            channelFailures += 1;
            console.error(`[${ch.name}] 댓글 숨김 실패(${c.id}): ${formatScopeHint(e)}`);
          }
          continue;
        }

        // LLM이 설정된 경우, LLM 검토를 거치지 못한(예산 초과·호출 실패) 보류 댓글은 자동 승인하지 않고 보류 유지한다.
        const reviewedForApproval = !llmConfigured || cls.source !== 'rules';
        if (c.moderationStatus === 'heldForReview' && autoApproveChannels.has(key) && cls.label !== 'abusive' && reviewedForApproval) {
          if (actionsUsed >= maxActions) {
            heldApproveDeferred += 1;
          } else {
            actionsUsed += 1;
            if (dryRun) {
              heldApproved += 1;
              c.approvedFromHeld = true;
            } else {
              try {
                await setCommentModerationStatus(token, c.id, 'published', { fetchImpl });
                units += 50;
                heldApproved += 1;
                c.approvedFromHeld = true;
              } catch (e) {
                if (e instanceof QuotaExceededError) throw e;
                channelFailures += 1;
                console.error(`[${ch.name}] 보류함 승인 실패(${c.id}): ${formatScopeHint(e)}`);
              }
            }
          }
        }

        if (cls.label === 'positive') positives.push(c);
      }

      failures += channelFailures;
      const notes = [];
      if (publishedRes.truncated || heldRes.truncated) notes.push(`페이지 상한(${maxPages}) 도달`);
      if (abusiveDeferred > 0) {
        notes.push(`악플 ${abusiveDeferred}건 이월(조치 상한 ${maxActions})`);
        console.warn(
          `::warning::[${ch.name}] 조치 상한(${maxActions})으로 악플 ${abusiveDeferred}건이 이월되었습니다. 공개 댓글은 ${lookbackDays}일이 지나면 조회 창에서 제외되므로 workflow_dispatch로 재실행하거나 lookback_days를 늘려 처리하세요.`,
        );
      }
      if (heldApproveDeferred > 0) notes.push(`보류함 승인 ${heldApproveDeferred}건 이월(조치 상한 ${maxActions})`);
      if (channelFailures > 0) notes.push(`조치 실패 ${channelFailures}건`);

      const statusLabel = channelFailures > 0
        ? '부분 실패'
        : (dryRun ? '완료 (dry_run)' : '완료');
      const abusiveCell = dryRun ? `${abusiveHandled} (예정)` : String(abusiveHandled);
      const approveCell = dryRun && heldApproved > 0 ? `${heldApproved} (예정)` : String(heldApproved);
      const noteText = notes.join(', ');

      tableRows.push([
        ch.name,
        `${comments.length} (${publishedCount}/${heldCount})`,
        abusiveCell,
        approveCell,
        String(positives.length),
        mode,
        statusLabel,
        noteText,
      ]);
      channelReports.push({
        channelKey: key,
        channelName: ch.name,
        totalCount: comments.length,
        publishedCount,
        heldCount,
        abusiveCount: abusiveHandled,
        heldApprovedCount: heldApproved,
        positives,
        positiveSummary,
        mode,
      });
      resultItems.push({
        channel: ch.name,
        manifest: `${comments.length}건(공개${publishedCount}/보류${heldCount})`,
        result: statusLabel,
        youtube_id: '',
        note: `악플 ${abusiveHandled}건, 보류승인 ${heldApproved}건, 좋은댓글 ${positives.length}건${noteText ? ` / ${noteText}` : ''}`,
      });
    }
  } catch (e) {
    if (!(e instanceof QuotaExceededError)) throw e;
    quotaError = e;
    console.error(`쿼터 초과: ${e.message}. 재시도하지 않고 중단.`);
    const done = new Set(tableRows.map((r) => r[0]));
    for (const key of CHANNEL_KEYS) {
      const ch = CHANNELS[key];
      if (done.has(ch.name)) continue;
      tableRows.push([ch.name, '-', '-', '-', '-', '-', '이월', '쿼터 초과 (다음 실행)']);
      resultItems.push({ channel: ch.name, manifest: '', result: '이월', youtube_id: '', note: '쿼터 초과 (다음 실행)' });
    }
  }

  const { markdown, shortText } = buildReports({
    week,
    dryRun,
    lookbackDays,
    banAuthor,
    autoApproveChannels,
    units,
    quotaError,
    channelReports,
    tableRows,
  });

  writeSummary(markdown, env);

  if (env.YT_COMMENTS_REPORT_FILE) {
    try {
      fs.writeFileSync(env.YT_COMMENTS_REPORT_FILE, `${markdown}\n`, 'utf8');
    } catch (e) {
      console.warn(`::warning::댓글 요약 파일 쓰기 실패 (${e.code ?? e.name})`);
    }
  }

  writeResult(env, {
    workflow: 'yt-comments',
    dryRun,
    error: quotaError ? `쿼터 초과: ${quotaError.message}` : null,
    items: resultItems,
  });

  if (!dryRun || env.COMMENT_NOTIFY_ON_DRY_RUN === 'true') {
    await sendCommentSummary({
      env,
      fetchImpl,
      report: {
        week,
        generatedAt: currentNow.toISOString(),
        dryRun,
        shortText,
        markdown,
        channels: channelReports.map((cr) => ({
          channel: cr.channelName,
          total: cr.totalCount ?? 0,
          published: cr.publishedCount ?? 0,
          held: cr.heldCount ?? 0,
          abusive: cr.abusiveCount ?? 0,
          held_approved: cr.heldApprovedCount ?? 0,
          positive_count: cr.positives?.length ?? 0,
          positive_summary: cr.positiveSummary ?? '',
        })),
      },
    });
  }

  return failures > 0 || quotaError ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runComments().then((code) => { process.exitCode = code; }, (e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
}
