export class ApiError extends Error {
  constructor(message, { status, body, retryable, codes } = {}) {
    super(message);
    this.status = status;
    this.body = body;
    // Machine-readable error codes the platform sent, used to explain the error.
    this.codes = codes ?? codesFrom(body);
    // Network trouble, rate limits and server errors are worth another try;
    // a rejected request (bad token, bad media) will fail the same way again.
    this.retryable = retryable ?? (status === undefined || status === 429 || status >= 500);
  }
}

/** Every error code a platform put in its response, whatever its shape. */
export function codesFrom(body) {
  if (!body || typeof body !== 'object') return [];
  const out = [];
  const e = body.error;
  if (typeof e === 'string') out.push(e); // OAuth: { error: 'invalid_grant' }
  if (e && typeof e === 'object') {
    out.push(e.code, e.error_subcode, e.status); // Meta, TikTok, Google
    for (const x of e.errors || []) out.push(x.reason); // YouTube: errors[].reason
  }
  if (body.fail_reason) out.push(body.fail_reason); // TikTok publish status
  return out.filter((c) => c !== undefined && c !== null && c !== '').map(String);
}

function messageFrom(body, status) {
  if (body && typeof body === 'object') {
    const e = body.error;
    if (e && typeof e === 'object') return e.error_user_msg || e.message || e.code;
    if (typeof e === 'string') return body.error_description || e;
    if (body.message) return body.message;
  }
  return typeof body === 'string' && body ? body.slice(0, 300) : `HTTP ${status}`;
}

/** fetch + JSON parsing + one error shape for every platform. */
export async function request(url, { method = 'GET', headers = {}, json, form, body, token } = {}) {
  const h = { ...headers };
  if (token) h.Authorization = `Bearer ${token}`;
  if (json !== undefined) {
    h['Content-Type'] = 'application/json; charset=UTF-8';
    body = JSON.stringify(json);
  } else if (form !== undefined && !(form instanceof FormData)) {
    h['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(Object.entries(form).filter(([, v]) => v !== undefined && v !== null)).toString();
  } else if (form instanceof FormData) {
    body = form;
  }
  let res;
  try {
    res = await fetch(url, { method, headers: h, body });
  } catch (err) {
    throw new ApiError(`Network error: ${err.cause?.message || err.message}`);
  }
  const text = await res.text();
  let parsed = text;
  try { parsed = text ? JSON.parse(text) : {}; } catch { /* keep text */ }
  if (!res.ok) throw new ApiError(messageFrom(parsed, res.status), { status: res.status, body: parsed });
  return { status: res.status, headers: res.headers, body: parsed };
}
