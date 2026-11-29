// Meta Graph API 클라이언트 (Instagram · Facebook 페이지 댓글 조회·숨기기·삭제).
// 참고: Meta Graph API는 댓글 신고(report) 엔드포인트를 제공하지 않으며,
// 숨기기(Instagram: POST /{id} hide=true, Facebook: POST /{id} is_hidden=true)와
// 삭제(DELETE /{id})만 공식 지원한다.

const GRAPH_HOST = 'https://graph.facebook.com';
const DEFAULT_API_VERSION = 'v26.0';
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613]);
const PERMISSION_CODES = new Set([10, 190, 200]);

export class MetaRateLimitError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MetaRateLimitError';
  }
}

export class MetaApiError extends Error {
  constructor(message, { status = 0, code = 0, subcode = 0 } = {}) {
    super(message);
    this.name = 'MetaApiError';
    this.status = status;
    this.code = code;
    this.subcode = subcode;
  }
}

export function isPermissionError(err) {
  return err instanceof MetaApiError && (err.status === 401 || err.status === 403 || PERMISSION_CODES.has(err.code));
}

function buildUrl(apiVersion, path, query = {}) {
  const clean = String(path).replace(/^\/+/, '');
  const url = new URL(`${GRAPH_HOST}/${apiVersion}/${clean}`);
  for (const [k, v] of Object.entries(query)) {
    if (v !== undefined && v !== null && v !== '') url.searchParams.set(k, String(v));
  }
  return url.toString();
}

export async function graphRequest(
  token,
  path,
  { method = 'GET', query = {}, form = null, apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  const url = buildUrl(apiVersion, path, query);
  const headers = {
    Authorization: `Bearer ${token}`,
  };
  const init = { method, headers };

  if (form && method !== 'GET') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(form)) {
      if (v !== undefined && v !== null) params.set(k, String(v));
    }
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    init.body = params.toString();
  }

  const res = await fetchImpl(url, init);
  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = {};
  }

  if (!res.ok || data.error) {
    const errObj = data.error ?? {};
    const code = Number(errObj.code ?? 0);
    const subcode = Number(errObj.error_subcode ?? 0);
    const msg = errObj.message || text.slice(0, 200) || `HTTP ${res.status}`;
    const full = `Meta Graph API ${method} ${path} 실패 (HTTP ${res.status}${code ? `, code ${code}` : ''}): ${msg}`;
    if (res.status === 429 || RATE_LIMIT_CODES.has(code)) {
      throw new MetaRateLimitError(full);
    }
    throw new MetaApiError(full, { status: res.status, code, subcode });
  }

  return data;
}

// Instagram 계정 ID 확인: 환경변수 지정값이 있으면 우선 사용하고,
// 없으면 SUAT 기준 /me/assigned_instagram_accounts에서 찾는다.
export async function resolveInstagramAccount(
  token,
  { configuredId = '', expectedUsername = '', apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  if (configuredId) {
    return { id: String(configuredId), username: expectedUsername };
  }
  const assigned = await graphRequest(token, 'me/assigned_instagram_accounts', {
    query: { fields: 'id,username' },
    apiVersion,
    fetchImpl,
  });
  const rows = assigned.data ?? [];
  if (!rows.length) {
    throw new MetaApiError('연결된 Instagram 계정이 없습니다 (me/assigned_instagram_accounts 비어 있음).', { status: 404 });
  }
  if (rows.length === 1) {
    return { id: String(rows[0].id), username: rows[0].username ?? expectedUsername };
  }
  const match = rows.filter(
    (r) => expectedUsername && String(r.username ?? '').toLowerCase() === expectedUsername.toLowerCase(),
  );
  if (match.length === 1) {
    return { id: String(match[0].id), username: match[0].username ?? expectedUsername };
  }
  const names = rows.map((r) => r.username || r.id).join(', ');
  throw new MetaApiError(`토큰에 여러 Instagram 계정이 연결되어 특정할 수 없습니다 (${names}). ID 환경변수를 지정하세요.`);
}

// Facebook 페이지 ID 및 페이지 액세스 토큰 확인.
// Page Access Token이면 /me가 곧 페이지를 가리키고, System User 토큰이면 /me/accounts에서 찾는다.
export async function resolveFacebookPage(
  token,
  { configuredId = '', expectedName = '', apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  if (configuredId) {
    return { id: String(configuredId), name: expectedName, pageToken: token };
  }
  const me = await graphRequest(token, 'me', {
    query: { fields: 'id,name,category' },
    apiVersion,
    fetchImpl,
  });
  // 페이지 토큰은 보통 category 필드를 가진다.
  if (me.id && me.category) {
    return { id: String(me.id), name: me.name ?? expectedName, pageToken: token };
  }
  // System User / User 토큰이면 /me/accounts에서 페이지를 찾는다.
  const accounts = await graphRequest(token, 'me/accounts', {
    query: { fields: 'id,name,access_token' },
    apiVersion,
    fetchImpl,
  });
  const rows = accounts.data ?? [];
  if (!rows.length) {
    if (me.id) return { id: String(me.id), name: me.name ?? expectedName, pageToken: token };
    throw new MetaApiError('연결된 Facebook 페이지가 없습니다 (me/accounts 비어 있음).', { status: 404 });
  }
  if (rows.length === 1) {
    return {
      id: String(rows[0].id),
      name: rows[0].name ?? expectedName,
      pageToken: rows[0].access_token || token,
    };
  }
  const match = rows.filter(
    (r) => expectedName && String(r.name ?? '').toLowerCase() === expectedName.toLowerCase(),
  );
  if (match.length === 1) {
    return {
      id: String(match[0].id),
      name: match[0].name ?? expectedName,
      pageToken: match[0].access_token || token,
    };
  }
  const names = rows.map((r) => r.name || r.id).join(', ');
  throw new MetaApiError(`토큰에 여러 Facebook 페이지가 연결되어 특정할 수 없습니다 (${names}). 페이지 ID 환경변수를 지정하세요.`);
}

function normalizeInstagramComment(raw, { postId, postPermalink, parentId = null }) {
  return {
    id: String(raw.id),
    platform: 'instagram',
    postId: String(postId),
    parentId: parentId ? String(parentId) : null,
    isReply: Boolean(parentId),
    authorId: raw.from?.id ? String(raw.from.id) : '',
    authorName: raw.username ?? raw.from?.username ?? '알 수 없음',
    text: String(raw.text ?? ''),
    likeCount: Number(raw.like_count ?? 0),
    createdAt: raw.timestamp ?? '',
    hidden: Boolean(raw.hidden),
    permalink: postPermalink || '',
  };
}

export async function listInstagramComments(
  token,
  igUserId,
  { sinceIso = null, maxPosts = 20, maxCommentPages = 3, apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const mediaRes = await graphRequest(token, `${igUserId}/media`, {
    query: {
      fields: 'id,permalink,timestamp',
      limit: Math.min(Math.max(maxPosts, 1), 50),
    },
    apiVersion,
    fetchImpl,
  });
  const posts = (mediaRes.data ?? []).slice(0, maxPosts);
  const comments = [];
  let apiCalls = 1;

  for (const post of posts) {
    let after = null;
    for (let page = 0; page < maxCommentPages; page += 1) {
      const res = await graphRequest(token, `${post.id}/comments`, {
        query: {
          fields: 'id,text,timestamp,username,hidden,like_count,from,replies{id,text,timestamp,username,hidden,like_count,from}',
          limit: 50,
          ...(after ? { after } : {}),
        },
        apiVersion,
        fetchImpl,
      });
      apiCalls += 1;

      for (const item of res.data ?? []) {
        const top = normalizeInstagramComment(item, { postId: post.id, postPermalink: post.permalink });
        if (!sinceMs || !top.createdAt || Date.parse(top.createdAt) >= sinceMs) {
          comments.push(top);
        }
        for (const rep of item.replies?.data ?? []) {
          const reply = normalizeInstagramComment(rep, {
            postId: post.id,
            postPermalink: post.permalink,
            parentId: item.id,
          });
          if (!sinceMs || !reply.createdAt || Date.parse(reply.createdAt) >= sinceMs) {
            comments.push(reply);
          }
        }
      }

      const nextAfter = res.paging?.cursors?.after;
      if (!res.paging?.next || !nextAfter) break;
      after = nextAfter;
    }
  }

  return { comments, postsScanned: posts.length, apiCalls };
}

function normalizeFacebookComment(raw, { postId, postPermalink, parentId = null }) {
  return {
    id: String(raw.id),
    platform: 'facebook',
    postId: String(postId),
    parentId: parentId ? String(parentId) : null,
    isReply: Boolean(parentId),
    authorId: raw.from?.id ? String(raw.from.id) : '',
    authorName: raw.from?.name ?? '알 수 없음',
    text: String(raw.message ?? ''),
    likeCount: Number(raw.like_count ?? 0),
    createdAt: raw.created_time ?? '',
    hidden: Boolean(raw.is_hidden),
    permalink: raw.permalink_url || postPermalink || '',
  };
}

export async function listFacebookComments(
  pageToken,
  pageId,
  { sinceIso = null, maxPosts = 20, maxCommentPages = 3, apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  const sinceMs = sinceIso ? Date.parse(sinceIso) : 0;
  const postsRes = await graphRequest(pageToken, `${pageId}/published_posts`, {
    query: {
      fields: 'id,permalink_url,created_time',
      limit: Math.min(Math.max(maxPosts, 1), 50),
    },
    apiVersion,
    fetchImpl,
  });
  const posts = (postsRes.data ?? []).slice(0, maxPosts);
  const comments = [];
  let apiCalls = 1;

  for (const post of posts) {
    let after = null;
    for (let page = 0; page < maxCommentPages; page += 1) {
      const res = await graphRequest(pageToken, `${post.id}/comments`, {
        query: {
          fields: 'id,message,created_time,from,is_hidden,like_count,permalink_url,comments{id,message,created_time,from,is_hidden,like_count,permalink_url}',
          order: 'reverse_chronological',
          limit: 50,
          ...(after ? { after } : {}),
        },
        apiVersion,
        fetchImpl,
      });
      apiCalls += 1;

      const items = res.data ?? [];
      let allOlderThanSince = items.length > 0 && Boolean(sinceMs);

      for (const item of items) {
        const top = normalizeFacebookComment(item, { postId: post.id, postPermalink: post.permalink_url });
        const topInWindow = !sinceMs || !top.createdAt || Date.parse(top.createdAt) >= sinceMs;
        if (topInWindow) {
          comments.push(top);
          allOlderThanSince = false;
        }
        for (const rep of item.comments?.data ?? []) {
          const reply = normalizeFacebookComment(rep, {
            postId: post.id,
            postPermalink: post.permalink_url,
            parentId: item.id,
          });
          if (!sinceMs || !reply.createdAt || Date.parse(reply.createdAt) >= sinceMs) {
            comments.push(reply);
            allOlderThanSince = false;
          }
        }
      }

      const nextAfter = res.paging?.cursors?.after;
      if (!res.paging?.next || !nextAfter || allOlderThanSince) break;
      after = nextAfter;
    }
  }

  return { comments, postsScanned: posts.length, apiCalls };
}

export async function hideInstagramComment(
  token,
  commentId,
  { apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  await graphRequest(token, String(commentId), {
    method: 'POST',
    form: { hide: 'true' },
    apiVersion,
    fetchImpl,
  });
}

export async function hideFacebookComment(
  pageToken,
  commentId,
  { apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  await graphRequest(pageToken, String(commentId), {
    method: 'POST',
    form: { is_hidden: 'true' },
    apiVersion,
    fetchImpl,
  });
}

export async function deleteMetaComment(
  token,
  commentId,
  { apiVersion = DEFAULT_API_VERSION, fetchImpl = fetch } = {},
) {
  await graphRequest(token, String(commentId), {
    method: 'DELETE',
    apiVersion,
    fetchImpl,
  });
}
