// 주간 Instagram/Facebook 댓글 요약 리포트 생성 및 선택적 웹훅 전송.

function clip(text, max = 140) {
  const s = String(text ?? '').replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

function escapeMarkdown(text) {
  return String(text ?? '').replace(/[\\`*_{}[\]()<>|]/g, '\\$&');
}

export function buildMetaCommentReport({
  week,
  generatedAt,
  dryRun,
  lookbackDays,
  abuseAction,
  apiCalls,
  accounts,
  rateLimitError = null,
}) {
  const title = dryRun ? '## meta-comments (dry_run)' : '## meta-comments';
  const actionLabel = abuseAction === 'delete'
    ? '삭제(DELETE /{comment_id}, 복구 불가)'
    : '숨기기(Instagram hide=true / Facebook is_hidden=true)';

  const lines = [
    title,
    '',
    `- 기준 주차(KST): ${week} (최근 ${lookbackDays}일)`,
    `- 악플 처리: ${actionLabel} (Meta API는 댓글 신고 엔드포인트 미제공)`,
    `- Graph API 호출 수: ${apiCalls}회`,
  ];
  if (rateLimitError) lines.push(`- **호출 한도 초과로 중단**: ${rateLimitError}`);

  lines.push(
    '',
    '| 계정 | 게시물 | 수집 댓글 | 악플 처리 | 좋은 댓글 | 분류 | 결과 | 비고 |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |',
  );

  for (const a of accounts) {
    const posts = a.skipped ? '-' : String(a.postsScanned);
    const total = a.skipped ? '-' : String(a.totalComments);
    const abusive = a.skipped ? '-' : `${a.abusiveHandled}${dryRun && a.abusiveHandled ? ' (예정)' : ''}`;
    const pos = a.skipped ? '-' : String(a.positives.length);
    const mode = a.skipped ? '-' : a.mode;
    lines.push(`| ${a.name} | ${posts} | ${total} | ${abusive} | ${pos} | ${mode} | ${a.status} | ${a.note ?? ''} |`);
  }

  lines.push('', '### 좋은 댓글 요약');
  for (const a of accounts) {
    lines.push('', `#### ${a.name}`);
    if (a.skipped) {
      lines.push(`- 스킵: ${a.note}`);
      continue;
    }
    if (a.error) {
      lines.push(`- 실패: ${a.error}`);
      continue;
    }
    lines.push(`- ${escapeMarkdown(a.positiveSummary)}`);
    if (a.positives.length) {
      for (const p of a.positives.slice(0, 10)) {
        const link = p.permalink ? ` ([게시물 보기](${p.permalink}))` : '';
        lines.push(`  - **${escapeMarkdown(p.authorName)}**: ${escapeMarkdown(clip(p.text, 120))}${link}`);
      }
      if (a.positives.length > 10) {
        lines.push(`  - 외 ${a.positives.length - 10}건 (아티팩트 리포트 참조)`);
      }
    }
  }

  const markdown = `${lines.join('\n')}\n`;

  const shortLines = [`[주간 인스타·페북 댓글 요약 ${week}]${dryRun ? ' (dry_run)' : ''}`];
  for (const a of accounts) {
    if (a.skipped) continue;
    if (a.error) {
      shortLines.push(`• ${a.name}: 실패 (${a.error})`);
      continue;
    }
    const actionWord = abuseAction === 'delete' ? '삭제' : '숨김';
    shortLines.push(
      `• ${a.name}: 댓글 ${a.totalComments}건 / 악플 ${actionWord} ${a.abusiveHandled}건 / 좋은 댓글 ${a.positives.length}건`,
    );
    shortLines.push(`  - ${a.positiveSummary}`);
    for (const p of a.positives.slice(0, 3)) {
      shortLines.push(`  - "${clip(p.text, 80)}" (${p.authorName})`);
    }
  }
  if (shortLines.length === 1) shortLines.push('• 실행된 계정이 없습니다.');

  return {
    week,
    generatedAt,
    dryRun,
    markdown,
    shortText: shortLines.join('\n'),
    accounts,
  };
}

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
    source: 'content-pipeline-meta-comments',
    week: report.week,
    generated_at: report.generatedAt,
    dry_run: report.dryRun,
    text: report.shortText,
    markdown: report.markdown,
    accounts: report.accounts,
  };
}

export async function sendSummaryWebhook(url, report, { fetchImpl = fetch } = {}) {
  if (!url) return { sent: false, reason: 'META_SUMMARY_WEBHOOK_URL 없음' };
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { sent: false, reason: 'META_SUMMARY_WEBHOOK_URL 형식이 올바르지 않음' };
  }
  if (parsed.protocol !== 'https:') {
    return { sent: false, reason: '웹훅 URL은 https만 허용' };
  }

  const res = await fetchImpl(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildWebhookBody(url, report)),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`웹훅 전송 실패 (HTTP ${res.status}): ${body.slice(0, 200)}`);
  }
  return { sent: true };
}
