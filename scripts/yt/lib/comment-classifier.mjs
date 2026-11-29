// 유튜브 댓글 분류(악플/좋은 댓글/일반) 및 좋은 댓글 요약 모듈.
// 1) 규칙 기반 필터는 API 키 없이 항상 동작한다.
// 2) 무료 티어 LLM(gemini, groq, githubmodels, openrouter) 키가 있으면 정밀 분류 + 한국어 요약을 수행한다.
//    LLM 호출이 실패하면 규칙 기반으로 안전하게 폴백한다.

const SPAM_PATTERNS = [
  /(?:카톡|카카오톡|텔레그램|telegram|whatsapp|라인)\s*(?:아이디|id|문의|링크|상담)/i,
  /(?:무료\s*코인|수익\s*보장|주식\s*리딩|리딩방|급등주|투자\s*상담|재테크\s*문의)/i,
  /(?:토토\s*사이트|안전\s*놀이터|바카라|카지노\s*사이트|성인\s*방송|19금\s*링크)/i,
  /(?:crypto\s*signal|whatsapp\s*\+?\d|telegram\s*@|earn\s*\$\d+\s*(?:daily|per\s*day)|free\s*bitcoin)/i,
  /(?:t\.me\/|wa\.me\/|bit\.ly\/.*(?:free|earn|crypto|bonus))/i,
];

const ABUSIVE_PATTERNS = [
  /(?:씨발|시발(?!점|역)|씨빨|시빨|ㅅㅂ|ㅆㅂ|개새끼|개세끼|개새키|병신|ㅂㅅ|븅신)/i,
  /(?:미친놈|미친년|미친새끼|닥쳐|꺼져라|뒤져라|뒤져(?!보|봤|봐|볼|서)|죽어라|좆같|존나\s*(?:못|싫|구려|쓰레기)|지랄|ㅈㄹ)/i,
  /(?:쓰레기\s*같은|역겹다|토나온|꼴보기\s*싫|노답\s*새끼|한심한\s*새끼)/i,
  /\b(?:fuck\s*you|f\*ck\s*you|stfu|kill\s*yourself|kys|piece\s*of\s*shit|go\s*die|dumb\s*ass)\b/i,
];

const POSITIVE_PATTERNS = [
  /(?:감사|고마워|고맙|좋아요|최고|응원|잘\s*봤|잘\s*들었|힐링|은혜|아멘|감동|멋져|멋있|예뻐|예쁘|사랑해|파이팅|화이팅|구독|추천|유익|도움\s*됐|위로|따뜻|행복)/i,
  /\b(?:thank(?:s|\s+you)|awesome|amazing|beautiful|love\s+this|great\s+(?:video|music|work)|blessing|amen|inspiring|wonderful|helpful)\b/i,
  /[❤️❤💕🙏👏✨🌟💛💚💙💜🥰😍😊👍🎵🎶]/u,
];

export const DEFAULT_MODELS = Object.freeze({
  gemini: 'gemini-2.5-flash',
  groq: 'llama-3.3-70b-versatile',
  githubmodels: 'openai/gpt-4o-mini',
  openrouter: 'meta-llama/llama-3.3-70b-instruct:free',
});

export function classifyByRules(comment) {
  const text = String(comment.text ?? '').trim();
  if (!text) return { label: 'neutral', confidence: 'medium', reason: '빈 댓글', source: 'rules' };

  for (const re of SPAM_PATTERNS) {
    if (re.test(text)) return { label: 'abusive', confidence: 'high', reason: '스팸/홍보 패턴', source: 'rules' };
  }
  for (const re of ABUSIVE_PATTERNS) {
    if (re.test(text)) return { label: 'abusive', confidence: 'high', reason: '욕설/비하 패턴', source: 'rules' };
  }
  for (const re of POSITIVE_PATTERNS) {
    if (re.test(text)) return { label: 'positive', confidence: 'medium', reason: '응원/감사 표현', source: 'rules' };
  }
  return { label: 'neutral', confidence: 'medium', reason: '일반 댓글', source: 'rules' };
}

export function resolveLlmConfig(env = process.env) {
  const explicit = (env.COMMENT_LLM_PROVIDER ?? '').trim().toLowerCase();
  if (explicit === 'none' || explicit === 'rules') return null;

  const modelOverride = (env.COMMENT_LLM_MODEL ?? '').trim() || null;
  const candidates = [
    { provider: 'gemini', keyEnv: 'GEMINI_API_KEY' },
    { provider: 'groq', keyEnv: 'GROQ_API_KEY' },
    { provider: 'githubmodels', keyEnv: 'GITHUB_MODELS_TOKEN' },
    { provider: 'openrouter', keyEnv: 'OPENROUTER_API_KEY' },
  ];

  if (explicit) {
    const found = candidates.find((c) => c.provider === explicit);
    if (!found) throw new Error(`지원하지 않는 COMMENT_LLM_PROVIDER: ${explicit} (gemini|groq|githubmodels|openrouter|none)`);
    const apiKey = (env[found.keyEnv] ?? '').trim();
    if (!apiKey) return null;
    return { provider: found.provider, apiKey, model: modelOverride ?? DEFAULT_MODELS[found.provider] };
  }

  for (const c of candidates) {
    const apiKey = (env[c.keyEnv] ?? '').trim();
    if (apiKey) return { provider: c.provider, apiKey, model: modelOverride ?? DEFAULT_MODELS[c.provider] };
  }
  return null;
}

function buildPrompt(channelName, comments) {
  const payload = comments.map((c) => ({
    id: c.id,
    text: String(c.text ?? '').slice(0, 500),
    held: c.moderationStatus === 'heldForReview',
  }));
  return [
    `당신은 유튜브 채널 "${channelName}"의 댓글 관리자입니다.`,
    '아래 댓글 목록을 분류하고 좋은 댓글을 한국어로 간결하게 요약하세요.',
    '',
    '분류 기준:',
    '- abusive: 명백한 욕설, 인신공격, 혐오, 악의적 조롱, 사기·도박·성인·코인 등 스팸 홍보',
    '- positive: 응원, 감사, 감상, 칭찬, 은혜/힐링 표현, 건설적 질문·피드백',
    '- neutral: 단순 감탄/이모지/애매한 표현/판단 보류',
    '',
    '중요: 건설적 비판이나 애매한 댓글은 abusive로 분류하지 말고 neutral로 두세요.',
    'confidence는 명백할 때만 "high", 애매하면 "medium" 또는 "low"로 적으세요.',
    '',
    '반드시 아래 JSON 형식만 출력하세요(마크다운 코드블록 없이 순수 JSON):',
    '{"classifications":[{"id":"...","label":"abusive|positive|neutral","confidence":"high|medium|low","reason":"15자 이내 한국어 사유"}],"positive_summary":"좋은 댓글 핵심 요약 1~3문장(좋은 댓글이 없으면 빈 문자열)"}',
    '',
    `댓글 목록:\n${JSON.stringify(payload)}`,
  ].join('\n');
}

function extractJsonObject(rawText) {
  const trimmed = String(rawText ?? '').trim();
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start < 0 || end <= start) throw new Error('LLM 응답에서 JSON 객체를 찾을 수 없음');
  return JSON.parse(candidate.slice(start, end + 1));
}

async function callLlm(config, prompt, { fetchImpl = fetch } = {}) {
  if (config.provider === 'gemini') {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.1, responseMimeType: 'application/json' },
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`gemini HTTP ${res.status}`);
    const json = await res.json();
    return json.candidates?.[0]?.content?.parts?.[0]?.text ?? '';
  }

  const endpoints = {
    groq: 'https://api.groq.com/openai/v1/chat/completions',
    githubmodels: 'https://models.inference.ai.azure.com/chat/completions',
    openrouter: 'https://openrouter.ai/api/v1/chat/completions',
  };
  const headers = {
    Authorization: `Bearer ${config.apiKey}`,
    'Content-Type': 'application/json',
  };
  const res = await fetchImpl(endpoints[config.provider], {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: config.model,
      temperature: 0.1,
      messages: [{ role: 'user', content: prompt }],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`${config.provider} HTTP ${res.status}`);
  const json = await res.json();
  return json.choices?.[0]?.message?.content ?? '';
}

export function buildFallbackPositiveSummary(positives) {
  if (!positives.length) return '이번 주 집계된 좋은 댓글이 없습니다.';
  const preview = positives
    .slice(0, 3)
    .map((c) => `"${String(c.text).replace(/\s+/g, ' ').trim().slice(0, 50)}"`)
    .join(', ');
  return `좋은 댓글 ${positives.length}건이 수집되었습니다. 주요 반응: ${preview}`;
}

const VALID_LABELS = new Set(['abusive', 'positive', 'neutral']);
const VALID_CONFIDENCE = new Set(['high', 'medium', 'low']);

export async function classifyChannelComments(
  channelName,
  comments,
  { env = process.env, fetchImpl = fetch, batchSize = 40 } = {},
) {
  const results = new Map();
  for (const c of comments) results.set(c.id, classifyByRules(c));

  if (!comments.length) {
    return { classifications: results, positiveSummary: '이번 주 새 댓글이 없습니다.', mode: 'rules' };
  }

  const llmConfig = resolveLlmConfig(env);
  if (!llmConfig) {
    const positives = comments.filter((c) => results.get(c.id)?.label === 'positive');
    return {
      classifications: results,
      positiveSummary: buildFallbackPositiveSummary(positives),
      mode: 'rules',
    };
  }

  const summaryParts = [];
  let llmUsed = false;

  for (let i = 0; i < comments.length; i += batchSize) {
    const batch = comments.slice(i, i + batchSize);
    try {
      const raw = await callLlm(llmConfig, buildPrompt(channelName, batch), { fetchImpl });
      const parsed = extractJsonObject(raw);
      llmUsed = true;

      for (const item of parsed.classifications ?? []) {
        if (!item?.id || !results.has(item.id)) continue;
        if (!VALID_LABELS.has(item.label)) continue;
        const conf = VALID_CONFIDENCE.has(item.confidence) ? item.confidence : 'medium';
        const existing = results.get(item.id);
        // 규칙 기반에서 고신뢰 악플로 이미 잡힌 경우 유지한다.
        if (existing.label === 'abusive' && existing.confidence === 'high') continue;
        // LLM이 악플로 판정했더라도 high confidence가 아니면 오탐 방지를 위해 neutral로 보수 처리한다.
        const label = item.label === 'abusive' && conf !== 'high' ? 'neutral' : item.label;
        results.set(item.id, {
          label,
          confidence: conf,
          reason: String(item.reason ?? '').slice(0, 40) || existing.reason,
          source: llmConfig.provider,
        });
      }
      if (typeof parsed.positive_summary === 'string' && parsed.positive_summary.trim()) {
        summaryParts.push(parsed.positive_summary.trim());
      }
    } catch (e) {
      console.warn(`::warning::[${channelName}] LLM(${llmConfig.provider}) 분류 실패, 규칙 기반으로 폴백: ${e.message}`);
    }
  }

  const positives = comments.filter((c) => results.get(c.id)?.label === 'positive');
  const positiveSummary = summaryParts.length
    ? summaryParts.join(' ')
    : buildFallbackPositiveSummary(positives);

  return {
    classifications: results,
    positiveSummary,
    mode: llmUsed ? llmConfig.provider : 'rules',
  };
}
