// Thin HTTP client for the Project Tracker v1 API.
//
// Kept separate from the MCP wiring so the error mapping can be unit-tested
// without standing up a protocol session.

/**
 * A failure from the tracker API, or from trying to reach it.
 *
 * `code` mirrors the API's stable error code (`validation_failed`, `not_found`,
 * ...) so tool handlers can branch on it, plus two client-side codes:
 * `network_error` (could not reach the server) and `bad_response` (reached it but
 * the body was not the documented envelope).
 */
export class TrackerApiError extends Error {
  constructor(message, { status = 0, code = 'unknown', details, url } = {}) {
    super(message);
    this.name = 'TrackerApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.url = url;
  }

  /**
   * A message aimed at an LLM caller: says what went wrong and, when the server
   * told us which fields were invalid, lists them so the model can correct its
   * own arguments and retry instead of guessing.
   */
  toAgentMessage() {
    const parts = [`${this.code}: ${this.message}`];
    if (Array.isArray(this.details) && this.details.length) {
      parts.push(
        'Invalid fields:\n' +
          this.details.map((d) => `  - ${d.field}: ${d.message}`).join('\n')
      );
    }
    if (this.code === 'precondition_failed') {
      parts.push('The project changed since you read it. Re-read the project and retry.');
    }
    if (this.code === 'still_referenced') {
      parts.push('Clear or reassign the referencing tasks first, then delete.');
    }
    if (this.code === 'network_error') {
      parts.push(`Could not reach the tracker at ${this.url}. Check TRACKER_URL and that the server is running.`);
    }
    if (this.status === 401 || this.status === 403) {
      parts.push('The tracker requires a bearer token. Set TRACKER_TOKEN.');
    }
    return parts.join('\n');
  }
}

export class TrackerClient {
  constructor({ baseUrl, token = '', timeoutMs = 15000, fetchImpl = globalThis.fetch } = {}) {
    if (!baseUrl) throw new Error('baseUrl is required');
    // Normalise: accept with or without a trailing slash, with or without /api/v1.
    const trimmed = String(baseUrl).replace(/\/+$/, '');
    this.origin = trimmed.replace(/\/api\/v1$/, '');
    this.apiBase = `${this.origin}/api/v1`;
    this.token = token;
    this.timeoutMs = timeoutMs;
    this.fetch = fetchImpl;
  }

  /** Build a URL with only the defined query params. */
  #url(path, query) {
    const url = new URL(this.apiBase + path);
    for (const [k, v] of Object.entries(query || {})) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
    return url.toString();
  }

  async request(method, path, { body, query, ifMatch, raw = false } = {}) {
    const url = this.#url(path, query);
    const headers = { Accept: raw ? '*/*' : 'application/json' };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (ifMatch) headers['If-Match'] = ifMatch;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let res;
    try {
      res = await this.fetch(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = e && (e.name === 'AbortError' || e.name === 'TimeoutError');
      throw new TrackerApiError(
        aborted ? `request timed out after ${this.timeoutMs}ms` : `request failed: ${e.message}`,
        { code: 'network_error', url }
      );
    } finally {
      clearTimeout(timer);
    }

    const etag = res.headers.get('etag') || undefined;

    if (res.status === 204) return { status: 204, etag, data: null };

    const text = await res.text();

    if (raw && res.ok) return { status: res.status, etag, data: text };

    let parsed;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        if (res.ok) {
          throw new TrackerApiError('server returned a non-JSON body', {
            status: res.status, code: 'bad_response', url,
          });
        }
      }
    }

    if (!res.ok) {
      const env = parsed && parsed.error;
      throw new TrackerApiError(
        (env && env.message) || `HTTP ${res.status}`,
        {
          status: res.status,
          code: (env && env.code) || `http_${res.status}`,
          details: env && env.details,
          url,
        }
      );
    }

    return { status: res.status, etag, data: parsed === undefined ? null : parsed };
  }

  get(path, opts) { return this.request('GET', path, opts); }
  post(path, body, opts) { return this.request('POST', path, { ...opts, body }); }
  patch(path, body, opts) { return this.request('PATCH', path, { ...opts, body }); }
  del(path, opts) { return this.request('DELETE', path, opts); }
}
