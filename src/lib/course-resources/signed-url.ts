// ============================================================================
// SIGNED COURSE-RESOURCE DOWNLOAD LINKS (short-lived, learner-bound)
// ----------------------------------------------------------------------------
// A learner's download link is `/api/course-resources/<id>?t=<token>` where
// the token binds resourceId + userId + expiry with HMAC-SHA256 keyed by
// BETTER_AUTH_SECRET. A copied link stops working: it expires (~10 minutes)
// and never authorises a different user or resource.
//
// The download route still runs the full session + enrollment + drip /
// sequential / trash checks (defence in depth); the token is one gate, not
// a replacement. Never log tokens or the secret.
// ============================================================================

/** How long a minted download link stays usable. */
export const COURSE_RESOURCE_URL_TTL_MS = 10 * 60 * 1000;

function signingSecret(): string {
  const value = process.env.BETTER_AUTH_SECRET;
  if (!value) {
    throw new Error(
      "Missing BETTER_AUTH_SECRET environment variable. Cannot sign course-resource links."
    );
  }
  return value;
}

function toHex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array | null {
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));
  return toHex(sig);
}

/** Canonical signed payload: resource + learner + expiry seconds. */
function signedMessage(resourceId: string, userId: string, expSeconds: number): string {
  return `${resourceId}.${userId}.${expSeconds}`;
}

/**
 * Mint a `t` token for one learner and one resource. `expiresAt` defaults to
 * now + 10 minutes. Exposed for the lesson page (server-side only).
 */
export async function signCourseResourceToken(
  resourceId: string,
  userId: string,
  opts?: { expiresAt?: number; secret?: string }
): Promise<string> {
  if (!resourceId || !userId) throw new Error("resourceId and userId are required.");
  const secret = opts?.secret ?? signingSecret();
  const expSeconds = Math.floor((opts?.expiresAt ?? Date.now() + COURSE_RESOURCE_URL_TTL_MS) / 1000);
  const sig = await hmacHex(secret, signedMessage(resourceId, userId, expSeconds));
  return `${expSeconds}.${sig}`;
}

export type CourseResourceTokenVerdict =
  | { ok: true; expiresAt: Date }
  | { ok: false; reason: "missing" | "expired" | "invalid" };

/**
 * Verify a `t` token for the given resource + learner. Constant-time
 * signature comparison; wrong user, wrong resource, malformed and expired
 * tokens all fail closed. `now` is injectable for tests.
 */
export async function verifyCourseResourceToken(
  resourceId: string,
  userId: string,
  token: string | null | undefined,
  opts?: { now?: number; secret?: string }
): Promise<CourseResourceTokenVerdict> {
  if (!resourceId || !userId || !token) return { ok: false, reason: "missing" };
  const dot = token.indexOf(".");
  if (dot <= 0) return { ok: false, reason: "invalid" };
  const expSeconds = Number(token.slice(0, dot));
  const sigHex = token.slice(dot + 1);
  if (!Number.isInteger(expSeconds) || expSeconds <= 0) return { ok: false, reason: "invalid" };
  if (fromHex(sigHex) === null || sigHex.length !== 64) return { ok: false, reason: "invalid" };

  const nowSeconds = Math.floor((opts?.now ?? Date.now()) / 1000);
  if (expSeconds < nowSeconds) return { ok: false, reason: "expired" };

  let expected: string;
  try {
    const secret = opts?.secret ?? signingSecret();
    expected = await hmacHex(secret, signedMessage(resourceId, userId, expSeconds));
  } catch {
    return { ok: false, reason: "invalid" };
  }
  if (sigHex.length !== expected.length) return { ok: false, reason: "invalid" };
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1) {
    diff |= expected.charCodeAt(i) ^ sigHex.charCodeAt(i);
  }
  if (diff !== 0) return { ok: false, reason: "invalid" };
  return { ok: true, expiresAt: new Date(expSeconds * 1000) };
}

/** Signed download path for one resource + token. */
export function buildSignedCourseResourceUrl(resourceId: string, token: string): string {
  return `/api/course-resources/${resourceId}?t=${encodeURIComponent(token)}`;
}

/**
 * Mint signed download URLs for a lesson's resources, one token per
 * resource bound to the learner. Runs server-side on the lesson page.
 */
export async function signCourseResourceUrls(
  resources: Array<{ id: string }>,
  userId: string
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  await Promise.all(
    resources.map(async (r) => {
      const token = await signCourseResourceToken(r.id, userId);
      out.set(r.id, buildSignedCourseResourceUrl(r.id, token));
    })
  );
  return out;
}
