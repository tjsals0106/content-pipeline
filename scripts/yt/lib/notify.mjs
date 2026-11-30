// 주간 좋은 댓글 요약을 선택 웹훅(COMMENT_SUMMARY_WEBHOOK_URL)으로 전송한다.
// 시크릿이 없으면 조용히 건너뛰고, 전송 실패도 워크플로를 실패시키지 않는다(경고만).
// URL은 로그에 출력하지 않는다.

function escapeSlackMrkdwn(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@(everyone|here|channel)\b/gi, '@\u200b$1');
}

function buildWebhookBody(url, report) {
  if (/^https:\/\/(?:discord\.com|discordapp\.com)\/api\/webhooks\//i.test(url)) {
    return {
      content: report.shortText.slice(0, 1950),
      allowed_mentions: { parse: [] },
    };
  }
  if (/^https:\/\/hooks\.slack\.com\//i.test(url)) {
    return { text: escapeSlackMrkdwn(report.shortText) };
  }
  return {
    source: 'content-pipeline-yt-comments',
    week: report.week,
    generated_at: report.generatedAt,
    dry_run: report.dryRun,
    text: report.shortText,
    markdown: report.markdown,
    channels: report.channels,
  };
}

export async function sendCommentSummary({ env = process.env, fetchImpl = fetch, report } = {}) {
  const url = (env.COMMENT_SUMMARY_WEBHOOK_URL ?? '').trim();
  if (!url) {
    console.log('COMMENT_SUMMARY_WEBHOOK_URL 없음: 요약 전송 건너뜀');
    return 'skipped';
  }
  try {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildWebhookBody(url, report)),
      redirect: 'follow',
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) {
      console.warn(`::warning::댓글 요약 웹훅 전송 실패 (HTTP ${res.status})`);
      return 'failed';
    }
    console.log('댓글 요약 웹훅 전송 완료');
    return 'sent';
  } catch (e) {
    console.warn(`::warning::댓글 요약 웹훅 전송 실패 (${e.name})`);
    return 'failed';
  }
}
