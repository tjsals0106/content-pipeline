import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCOPES } from '../lib/google.mjs';
import { classifyByRules, classifyChannelComments } from '../lib/comment-classifier.mjs';
import { sendCommentSummary } from '../lib/notify.mjs';
import {
  parseLookbackDays,
  parseMaxActions,
  parseMaxPages,
  parseAutoApproveChannels,
  runComments,
} from '../comments.mjs';

const jsonRes = (body, status = 200) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

const emptyRes = (status = 204) => new Response(null, { status });

function makeThread({ id, videoId = 'VID1', author = '시청자', authorChannelId = 'UC_USER', text, publishedAt = '2026-11-28T10:00:00Z', replies = [] }) {
  return {
    id,
    snippet: {
      videoId,
      topLevelComment: {
        id,
        snippet: {
          videoId,
          authorDisplayName: author,
          authorChannelId: { value: authorChannelId },
          textOriginal: text,
          textDisplay: text,
          likeCount: 1,
          publishedAt,
          updatedAt: publishedAt,
        },
      },
    },
    replies: replies.length
      ? {
          comments: replies.map((r) => ({
            id: r.id,
            snippet: {
              videoId,
              parentId: id,
              authorDisplayName: r.author ?? '답글작성자',
              authorChannelId: { value: r.authorChannelId ?? 'UC_REPLY' },
              textOriginal: r.text,
              textDisplay: r.text,
              likeCount: 0,
              publishedAt: r.publishedAt ?? publishedAt,
              updatedAt: r.publishedAt ?? publishedAt,
            },
          })),
        }
      : undefined,
  };
}

function makeMockFetch({
  channels = { tok_sm: { id: 'UC_SM', title: 'Seonmin MOV' } },
  published = {},
  held = {},
  onModerate = () => emptyRes(204),
  onLlm = null,
  onWebhook = () => new Response('ok', { status: 200 }),
  onHeldError = null,
} = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    const method = init.method ?? 'GET';
    calls.push({ url: u, method, body: init.body });

    if (u.includes('oauth2.googleapis.com/token')) {
      const params = new URLSearchParams(String(init.body));
      const rt = params.get('refresh_token');
      return jsonRes({ access_token: `access_${rt}` });
    }
    if (u.includes('/youtube/v3/channels')) {
      const rt = String(init.headers?.Authorization ?? '').replace('Bearer access_', '');
      const ch = channels[rt];
      return jsonRes({ items: ch ? [{ id: ch.id, snippet: { title: ch.title } }] : [] });
    }
    if (u.includes('/youtube/v3/commentThreads')) {
      const parsed = new URL(u);
      const chId = parsed.searchParams.get('allThreadsRelatedToChannelId');
      const status = parsed.searchParams.get('moderationStatus');
      if (status === 'heldForReview' && onHeldError) return onHeldError(chId);
      const list = status === 'heldForReview' ? (held[chId] ?? []) : (published[chId] ?? []);
      return jsonRes({ items: list });
    }
    if (u.includes('/youtube/v3/comments/setModerationStatus')) {
      const parsed = new URL(u);
      return onModerate(parsed.searchParams.get('id'), parsed.searchParams.get('moderationStatus'), parsed.searchParams.get('banAuthor'));
    }
    if (u.includes('generativelanguage.googleapis.com') && onLlm) {
      return onLlm(u, init);
    }
    if (u.includes('webhook.example.test') || u.includes('discord.com') || u.includes('hooks.slack.com')) {
      return onWebhook(u, init);
    }
    throw new Error(`예상치 못한 URL 호출: ${method} ${u}`);
  };
  return { fetchImpl, calls };
}

test('SCOPES.youtube에 youtube.force-ssl 포함', () => {
  assert.ok(SCOPES.youtube.includes('https://www.googleapis.com/auth/youtube.force-ssl'));
});

test('안전 상한 경계값: COMMENT_LOOKBACK_DAYS / COMMENT_MAX_ACTIONS / COMMENT_MAX_PAGES', () => {
  assert.equal(parseLookbackDays(undefined), 7);
  assert.equal(parseLookbackDays(''), 7);
  assert.equal(parseLookbackDays('1'), 1);
  assert.equal(parseLookbackDays('30'), 30);
  assert.equal(parseLookbackDays('99'), 30);
  for (const bad of ['0', '-1', 'abc', '1.5']) assert.throws(() => parseLookbackDays(bad));

  assert.equal(parseMaxActions(undefined), 50);
  assert.equal(parseMaxActions('0'), 0);
  assert.equal(parseMaxActions('100'), 100);
  assert.equal(parseMaxActions('500'), 100);
  for (const bad of ['-1', 'abc', '2.5']) assert.throws(() => parseMaxActions(bad));

  assert.equal(parseMaxPages(undefined), 5);
  assert.equal(parseMaxPages('1'), 1);
  assert.equal(parseMaxPages('10'), 10);
  assert.equal(parseMaxPages('99'), 10);
  for (const bad of ['0', '-2', 'xyz']) assert.throws(() => parseMaxPages(bad));
});

test('YT_AUTO_APPROVE_HELD_CHANNELS 파싱 및 잘못된 채널 거부', () => {
  assert.equal(parseAutoApproveChannels('').size, 0);
  assert.deepEqual([...parseAutoApproveChannels('all')], ['seonmin_mov', 'meliv_music', 'viriditas_worship']);
  assert.deepEqual([...parseAutoApproveChannels('meliv_music, viriditas_worship')], ['meliv_music', 'viriditas_worship']);
  assert.throws(() => parseAutoApproveChannels('unknown_channel'));
});

test('잘못된 상한 설정 시 API 호출 없이 실패(exit 1)', async () => {
  const { fetchImpl, calls } = makeMockFetch();
  const code = await runComments({
    env: { DRY_RUN: 'false', COMMENT_LOOKBACK_DAYS: 'abc' },
    fetchImpl,
  });
  assert.equal(code, 1);
  assert.equal(calls.length, 0);
});

test('규칙 기반 분류기: 스팸·욕설은 고신뢰 악플, 응원·감사는 좋은 댓글, 시발점·뒤져보다 오탐 방지', () => {
  assert.equal(classifyByRules({ text: '무료 코인 리딩방 텔레그램 문의하세요' }).label, 'abusive');
  assert.equal(classifyByRules({ text: '씨발 진짜 쓰레기 같은 영상' }).label, 'abusive');
  assert.equal(classifyByRules({ text: '시발 욕설 테스트' }).label, 'abusive');
  assert.equal(classifyByRules({ text: '너 그냥 뒤져서 사라졌으면 좋겠다' }).label, 'abusive');
  assert.notEqual(classifyByRules({ text: '좋은 시발점이 되는 영상이네요 감사합니다' }).label, 'abusive');
  assert.notEqual(classifyByRules({ text: '시발역에서 출발하는 브이로그 잘 봤어요' }).label, 'abusive');
  assert.notEqual(classifyByRules({ text: '옛날 영상 뒤져보다가 찾았어요!' }).label, 'abusive');
  assert.equal(classifyByRules({ text: '너무 힐링되고 감사해요! 항상 응원합니다 ❤️' }).label, 'positive');
  assert.equal(classifyByRules({ text: '오늘 날씨가 흐리네요' }).label, 'neutral');
});

test('dry_run 기본값: 수집·분류·요약만 수행하고 신고·숨기기·승인·웹훅·search.list 미호출', async () => {
  const { fetchImpl, calls } = makeMockFetch({
    published: {
      UC_SM: [
        makeThread({ id: 'c_bad', text: '씨발 꺼져라' }),
        makeThread({ id: 'c_good', text: '영상 너무 잘 봤어요 감사합니다!' }),
      ],
    },
    held: {
      UC_SM: [
        makeThread({ id: 'c_held_good', text: '은혜 많이 받았습니다 아멘' }),
      ],
    },
  });

  const code = await runComments({
    env: {
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
      YT_AUTO_APPROVE_HELD_CHANNELS: 'seonmin_mov',
      COMMENT_SUMMARY_WEBHOOK_URL: 'https://webhook.example.test/hook',
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 0);
  assert.equal(calls.some((c) => c.url.includes('/search')), false);
  assert.equal(calls.some((c) => c.url.includes('markAsSpam')), false);
  assert.equal(calls.some((c) => c.url.includes('setModerationStatus')), false);
  assert.equal(calls.some((c) => c.url.includes('webhook.example.test')), false);
});

test('실제 실행: 악플은 숨기기(markAsSpam 미호출), 보류함 채널 댓글 수집 및 선택 자동 승인, 리포트에 악플 원문 미노출', async () => {
  const moderated = [];
  const webhookPayloads = [];
  const reportFile = path.join(os.tmpdir(), `yt-comments-report-${Date.now()}.md`);
  const resultFile = path.join(os.tmpdir(), `yt-comments-result-${Date.now()}.json`);

  const { fetchImpl, calls } = makeMockFetch({
    channels: {
      tok_sm: { id: 'UC_SM', title: 'Seonmin MOV' },
      tok_ml: { id: 'UC_ML', title: 'Meliv Music' },
    },
    published: {
      UC_SM: [
        makeThread({ id: 'c_owner', authorChannelId: 'UC_SM', text: '씨발 테스트 본인 댓글' }),
        makeThread({ id: 'c_bad_pub', text: '개새끼 뒤져라' }),
        makeThread({ id: 'c_good_pub', author: '팬1', text: '항상 응원합니다 최고예요!' }),
      ],
    },
    held: {
      UC_SM: [
        makeThread({ id: 'c_bad_held', text: '무료 코인 수익보장 카톡아이디 abc' }),
        makeThread({ id: 'c_good_held', author: '팬2', text: '감동이에요 감사합니다' }),
      ],
      UC_ML: [
        makeThread({ id: 'c_ml_held_good', author: '리스너', text: '음악 너무 힐링돼요 좋아요' }),
      ],
    },
    onModerate: (id, status, banAuthor) => { moderated.push({ id, status, banAuthor }); return emptyRes(204); },
    onWebhook: (_u, init) => { webhookPayloads.push(JSON.parse(init.body)); return new Response('ok', { status: 200 }); },
  });

  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      COMMENT_BAN_AUTHOR: 'true',
      YT_AUTO_APPROVE_HELD_CHANNELS: 'meliv_music',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
      YT_MELIV_REFRESH_TOKEN: 'tok_ml',
      YT_COMMENTS_REPORT_FILE: reportFile,
      YT_RESULT_FILE: resultFile,
      COMMENT_SUMMARY_WEBHOOK_URL: 'https://webhook.example.test/hook',
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 0);
  assert.equal(calls.some((c) => c.url.includes('/search')), false);
  assert.equal(calls.some((c) => c.url.includes('markAsSpam')), false);
  // 채널 본인 댓글(c_owner)은 무시되고, 공개/보류함 악플 2건만 숨김
  assert.deepEqual(moderated, [
    { id: 'c_bad_pub', status: 'rejected', banAuthor: 'true' },
    { id: 'c_bad_held', status: 'rejected', banAuthor: 'true' },
    { id: 'c_ml_held_good', status: 'published', banAuthor: null },
  ]);

  const md = fs.readFileSync(reportFile, 'utf8');
  assert.ok(md.includes('[보류함] **팬2**'));
  assert.ok(md.includes('[보류함→승인] **리스너**'));
  assert.ok(md.includes('**팬1**'));
  // 공개 레포 안전: 악플 원문이 리포트에 노출되지 않아야 함
  assert.equal(md.includes('개새끼'), false);
  assert.equal(md.includes('수익보장'), false);

  // 결과 JSON + 웹훅 전송 확인
  const resultJson = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  assert.equal(resultJson.workflow, 'yt-comments');
  assert.equal(resultJson.items.length, 3); // Viriditas는 토큰 없어 스킵
  assert.equal(webhookPayloads.length, 1);
  assert.equal(webhookPayloads[0].source, 'content-pipeline-yt-comments');

  fs.rmSync(reportFile, { force: true });
  fs.rmSync(resultFile, { force: true });
});

test('COMMENT_MAX_ACTIONS 상한 도달 시 초과 조치 이월 및 7일 이전 보류함 댓글 재시도 수집', async () => {
  const hidden = [];
  const { fetchImpl } = makeMockFetch({
    published: {
      UC_SM: [
        makeThread({ id: 'b1', text: '씨발 1' }),
        makeThread({ id: 'b2', text: '씨발 2' }),
        makeThread({ id: 'b3', text: '씨발 3' }),
      ],
    },
    held: {
      UC_SM: [
        makeThread({ id: 'old_held_good', text: '오래된 보류함 감사 댓글', publishedAt: '2026-11-10T10:00:00Z' }),
      ],
    },
    onModerate: (id) => { hidden.push(id); return emptyRes(204); },
  });

  const resultFile = path.join(os.tmpdir(), `yt-comments-defer-${Date.now()}.json`);
  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      COMMENT_MAX_ACTIONS: '2',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
      YT_RESULT_FILE: resultFile,
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 0);
  assert.deepEqual(hidden, ['b1', 'b2']);
  const resultJson = JSON.parse(fs.readFileSync(resultFile, 'utf8'));
  // 7일 이전 보류함 댓글(old_held_good)도 누락 없이 수집되어 좋은 댓글 1건으로 집계됨
  assert.ok(resultJson.items[0].note.includes('좋은댓글 1'));
  fs.rmSync(resultFile, { force: true });
});

test('보류 답글이 달린 공개 부모 댓글은 heldForReview로 오인하지 않고, lookback 이전 공개 부모는 재모더레이션하지 않음', async () => {
  const moderated = [];
  const oldPublicParent = makeThread({
    id: 'c_old_pub_parent',
    text: '씨발 오래전 공개 부모 댓글',
    publishedAt: '2026-10-01T10:00:00Z',
    replies: [
      {
        id: 'c_held_reply',
        snippet: {
          parentId: 'c_old_pub_parent',
          videoId: 'VID1',
          authorDisplayName: '답글러',
          authorChannelId: { value: 'UC_REPLY' },
          textOriginal: '저도 공감합니다 좋아요!',
          moderationStatus: 'heldForReview',
          publishedAt: '2026-11-28T10:00:00Z',
          updatedAt: '2026-11-28T10:00:00Z',
        },
      },
    ],
  });
  // YouTube가 heldForReview 조회 시 공개 부모 댓글에 snippet.moderationStatus='published'를 내려주는 경우
  const heldThreadWithPublicParent = structuredClone(oldPublicParent);
  heldThreadWithPublicParent.snippet.topLevelComment.snippet.moderationStatus = 'published';

  // published 목록에도 있고, held 목록에도 공개 부모가 함께 내려오는 케이스
  const publicParentWithoutSnippetStatus = makeThread({
    id: 'c_pub_in_both',
    text: '양쪽 응답에 포함된 공개 댓글 감사합니다',
  });

  const { fetchImpl } = makeMockFetch({
    published: {
      UC_SM: [publicParentWithoutSnippetStatus],
    },
    held: {
      UC_SM: [heldThreadWithPublicParent, publicParentWithoutSnippetStatus],
    },
    onModerate: (id, status) => { moderated.push({ id, status }); return emptyRes(204); },
  });

  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      YT_AUTO_APPROVE_HELD_CHANNELS: 'seonmin_mov',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 0);
  // lookback 이전 공개 부모(c_old_pub_parent)는 숨기지 않고, 오직 실제 보류 답글(c_held_reply) 1건만 승인되어야 함
  assert.deepEqual(moderated, [{ id: 'c_held_reply', status: 'published' }]);
});

test('quotaExceeded(403)는 재시도 없이 즉시 전체 중단하고 exit 1', async () => {
  let moderateCalled = 0;
  const { fetchImpl } = makeMockFetch({
    channels: {
      tok_sm: { id: 'UC_SM', title: 'Seonmin MOV' },
      tok_ml: { id: 'UC_ML', title: 'Meliv Music' },
    },
    published: {
      UC_SM: [makeThread({ id: 'b1', text: '씨발 악플' })],
      UC_ML: [makeThread({ id: 'b2', text: '씨발 악플2' })],
    },
    onModerate: () => {
      moderateCalled += 1;
      return jsonRes({ error: { errors: [{ reason: 'quotaExceeded' }], message: 'quota' } }, 403);
    },
  });

  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
      YT_MELIV_REFRESH_TOKEN: 'tok_ml',
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 1);
  assert.equal(moderateCalled, 1);
});

test('insufficientPermissions(403) 시 youtube.force-ssl 재발급 안내 포함해 실패', async () => {
  const reportFile = path.join(os.tmpdir(), `yt-comments-perm-${Date.now()}.md`);
  const { fetchImpl } = makeMockFetch({
    onHeldError: () => jsonRes({ error: { errors: [{ reason: 'insufficientPermissions' }], message: 'Insufficient Permission' } }, 403),
  });

  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
      YT_COMMENTS_REPORT_FILE: reportFile,
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });

  assert.equal(code, 1);
  const md = fs.readFileSync(reportFile, 'utf8');
  assert.ok(md.includes('youtube.force-ssl'));
  fs.rmSync(reportFile, { force: true });
});

test('LLM(gemini) 분류: 댓글별 독립 호출(ID·타 댓글 미포함), medium abusive 보류 유지, LLM 실패 시 규칙 폴백', async () => {
  const comments = [
    { id: 'cid_1', text: '목소리가 너무 별로네요 그냥 접으세요', moderationStatus: 'published' },
    { id: 'cid_2', text: '편집이 조금 아쉽네요', moderationStatus: 'heldForReview' },
    { id: 'cid_3', text: '영상 볼 때마다 힘이 납니다', moderationStatus: 'published' },
  ];

  const llmRequests = [];
  const llmOk = await classifyChannelComments('Seonmin MOV', comments, {
    env: { GEMINI_API_KEY: 'test-key' },
    fetchImpl: async (_u, init) => {
      const body = JSON.parse(init.body);
      const userText = body.contents[0].parts[0].text;
      llmRequests.push({ system: body.systemInstruction.parts[0].text, user: userText });

      // 요약 요청인 경우
      if (body.systemInstruction.parts[0].text.includes('요약기')) {
        return jsonRes({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ positive_summary: '시청자들이 영상에서 큰 힘을 얻었다는 응원을 남겼습니다.' }) }] } }],
        });
      }
      // 개별 분류 요청에는 댓글 ID나 다른 댓글 원문이 포함되지 않아야 함
      assert.equal(userText.includes('cid_1'), false);
      assert.equal(userText.includes('cid_2'), false);
      assert.equal(userText.includes('cid_3'), false);

      const parsed = JSON.parse(userText);
      const verdict = parsed.text.includes('접으세요')
        ? { label: 'abusive', confidence: 'high', reason: '인신공격/비하' }
        : parsed.text.includes('아쉽네요')
          ? { label: 'abusive', confidence: 'medium', reason: '비판적 의견' }
          : { label: 'positive', confidence: 'high', reason: '응원' };
      return jsonRes({
        candidates: [{ content: { parts: [{ text: JSON.stringify(verdict) }] } }],
      });
    },
  });

  // 3건 개별 분류 + 1건 긍정 요약 = 총 4회 호출
  assert.equal(llmRequests.length, 4);
  assert.equal(llmOk.mode, 'gemini');
  assert.equal(llmOk.classifications.get('cid_1').label, 'abusive');
  assert.equal(llmOk.classifications.get('cid_1').confidence, 'high');
  assert.equal(llmOk.classifications.get('cid_2').label, 'abusive');
  assert.equal(llmOk.classifications.get('cid_2').confidence, 'medium');
  assert.equal(llmOk.classifications.get('cid_3').label, 'positive');
  assert.ok(llmOk.positiveSummary.includes('큰 힘을 얻었다'));

  // 보류함 댓글이 medium abusive이면 자동 승인 채널에서도 공개(published)하거나 숨기지 않고 보류 유지
  const moderated = [];
  const { fetchImpl } = makeMockFetch({
    held: {
      UC_SM: [makeThread({ id: 'h_suspect', text: '조금 거친 비판 댓글' })],
    },
    onModerate: (id, status) => { moderated.push({ id, status }); return emptyRes(204); },
    onLlm: () => jsonRes({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({ label: 'abusive', confidence: 'medium', reason: '악플 의심' }),
          }],
        },
      }],
    }),
  });
  const code = await runComments({
    env: {
      DRY_RUN: 'false',
      YT_AUTO_APPROVE_HELD_CHANNELS: 'seonmin_mov',
      GEMINI_API_KEY: 'test-key',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
    },
    fetchImpl,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });
  assert.equal(code, 0);
  assert.deepEqual(moderated, []);

  // LLM이 설정되었으나 오류(500)로 검토하지 못한 보류 댓글도 자동 승인하지 않고 보류 유지
  const moderatedOnLlmErr = [];
  const { fetchImpl: fetchLlmErr } = makeMockFetch({
    held: {
      UC_SM: [makeThread({ id: 'h_unreviewed', text: '교묘한 악플 테스트' })],
    },
    onModerate: (id, status) => { moderatedOnLlmErr.push({ id, status }); return emptyRes(204); },
    onLlm: () => new Response('error', { status: 500 }),
  });
  const codeErr = await runComments({
    env: {
      DRY_RUN: 'false',
      YT_AUTO_APPROVE_HELD_CHANNELS: 'seonmin_mov',
      GEMINI_API_KEY: 'test-key',
      YT_CLIENT_ID: 'cid',
      YT_CLIENT_SECRET: 'csec',
      YT_SEONMINMOV_REFRESH_TOKEN: 'tok_sm',
    },
    fetchImpl: fetchLlmErr,
    now: () => new Date('2026-11-29T12:00:00Z'),
  });
  assert.equal(codeErr, 0);
  assert.deepEqual(moderatedOnLlmErr, []);

  // 자동 승인 미설정 채널에서는 보류함 백로그가 많아도 공개 댓글이 LLM 예산을 먼저 사용
  const reviewedOrder = [];
  const budgetRes = await classifyChannelComments(
    'Seonmin MOV',
    [
      { id: 'h1', text: '보류 댓글 1', moderationStatus: 'heldForReview' },
      { id: 'h2', text: '보류 댓글 2', moderationStatus: 'heldForReview' },
      { id: 'p1', text: '공개 댓글 1', moderationStatus: 'published' },
    ],
    {
      env: { GEMINI_API_KEY: 'test-key' },
      maxLlmComments: 1,
      prioritizeHeld: false,
      fetchImpl: async (_u, init) => {
        const body = JSON.parse(init.body);
        reviewedOrder.push(JSON.parse(body.contents[0].parts[0].text).text);
        return jsonRes({
          candidates: [{ content: { parts: [{ text: JSON.stringify({ label: 'neutral', confidence: 'medium', reason: '일반' }) }] } }],
        });
      },
    },
  );
  assert.deepEqual(reviewedOrder, ['공개 댓글 1']);
  assert.equal(budgetRes.classifications.get('p1').source, 'gemini');
  assert.equal(budgetRes.classifications.get('h1').source, 'rules');

  // LLM 실패 시 규칙 기반으로 폴백
  const llmFail = await classifyChannelComments('Seonmin MOV', [
    { id: 'a', text: '씨발 욕설', moderationStatus: 'published' },
    { id: 'b', text: '정말 감사합니다!', moderationStatus: 'published' },
  ], {
    env: { GEMINI_API_KEY: 'test-key' },
    fetchImpl: async () => new Response('error', { status: 500 }),
  });

  assert.equal(llmFail.mode, 'rules');
  assert.equal(llmFail.classifications.get('a').label, 'abusive');
  assert.equal(llmFail.classifications.get('b').label, 'positive');
});

test('sendCommentSummary: URL 미설정 스킵, Discord/Slack 멘션 차단 포맷, 오류 시 failed 반환', async () => {
  const report = {
    week: '2026-W48',
    generatedAt: '2026-11-29T00:00:00Z',
    dryRun: false,
    shortText: '요약 본문 @everyone <!channel> <@U12345>',
    markdown: '# 요약',
    channels: [],
  };
  assert.equal(await sendCommentSummary({ env: {}, report }), 'skipped');

  let discordBody;
  assert.equal(await sendCommentSummary({
    env: { COMMENT_SUMMARY_WEBHOOK_URL: 'https://discord.com/api/webhooks/1/abc' },
    fetchImpl: async (_u, init) => { discordBody = JSON.parse(init.body); return new Response(null, { status: 204 }); },
    report,
  }), 'sent');
  assert.equal(discordBody.content, report.shortText);
  assert.deepEqual(discordBody.allowed_mentions, { parse: [] });

  let slackBody;
  assert.equal(await sendCommentSummary({
    env: { COMMENT_SUMMARY_WEBHOOK_URL: 'https://hooks.slack.com/services/T/B/X' },
    fetchImpl: async (_u, init) => { slackBody = JSON.parse(init.body); return new Response('ok', { status: 200 }); },
    report,
  }), 'sent');
  assert.equal(slackBody.text.includes('<!channel>'), false);
  assert.equal(slackBody.text.includes('<@U12345>'), false);
  assert.equal(slackBody.text.includes('@everyone'), false);
  assert.ok(slackBody.text.includes('&lt;!channel&gt;'));
  assert.ok(slackBody.text.includes('&lt;@U12345&gt;'));

  assert.equal(await sendCommentSummary({
    env: { COMMENT_SUMMARY_WEBHOOK_URL: 'https://webhook.example.test/fail' },
    fetchImpl: async () => new Response('err', { status: 500 }),
    report,
  }), 'failed');
});
