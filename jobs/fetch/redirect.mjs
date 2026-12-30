// Redirect rules for the fetch job's manual hop loop (RFC 7231 §6.4.2-6.4.4).
// Kept apart from fetch.mjs (which runs its job on import) so it can be tested.

/** Statuses the hop loop follows. fetch does not follow 300/304/305/306. */
export const FOLLOWED_REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function shouldFollowRedirect(status) {
  return FOLLOWED_REDIRECT_STATUSES.has(status);
}

/**
 * True when a hop with this status must turn the request into a GET with no
 * body: 303 answering anything but GET/HEAD, and 301/302 answering a POST.
 * 307/308 replay the request unchanged.
 */
export function downgradeForRedirect(status, method) {
  const m = String(method ?? 'GET').toUpperCase();
  if (status === 303) return m !== 'GET' && m !== 'HEAD';
  if (status === 301 || status === 302) return m === 'POST';
  return false;
}

// Fetch's request-body headers, plus the length of the discarded body.
const bodyHeaders = new Set(['content-encoding', 'content-language', 'content-location', 'content-type', 'content-length']);

/** A GET hop carries no body, so its content headers go with it. */
export function stripContentHeaders(headers) {
  const out = { ...headers };
  for (const name of Object.keys(out)) {
    if (bodyHeaders.has(name.toLowerCase())) delete out[name];
  }
  return out;
}

/**
 * Headers for a hop from `from` to `to`: a hop to another origin carries no
 * Authorization (or Cookie) header, as fetch strips both there -- a page's
 * token for one API must not ride its redirect to a different host (a signed
 * download URL, say). Same-origin hops keep them.
 */
export function stripCrossOriginHeaders(headers, from, to) {
  const out = { ...headers };
  let cross = false;
  try {
    cross = new URL(from).origin !== new URL(to).origin;
  } catch {
    cross = true;
  }
  if (cross) {
    for (const name of Object.keys(out)) {
      if (['authorization', 'cookie', 'host'].includes(name.toLowerCase())) delete out[name];
    }
  }
  return out;
}
