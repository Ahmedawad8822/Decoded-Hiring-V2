import { getIndexNowKey } from "@/lib/indexnow";

// ============================================================================
// INDEXNOW KEY FILE (search-engine ownership proof)
// ----------------------------------------------------------------------------
// Served at the public path `/<key>.txt` via the hex-scoped rewrite in
// next.config.ts (only hex-looking .txt names rewrite here; /robots.txt and
// every other route are untouched). Answers 200 text/plain with the key only
// when the path segment exactly equals the configured INDEXNOW_KEY;
// everything else (mismatch, unset/invalid key) is a 404 with no body that
// leaks configuration. The 200 is cacheable; the 404 is private no-store.
// ============================================================================

export const dynamic = "force-dynamic";

function notFound(): Response {
  return new Response("Not found", {
    status: 404,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export async function GET(
  _request: Request,
  { params }: { params: Promise<{ key: string }> },
) {
  const { key } = await params;
  const configured = getIndexNowKey();
  if (!configured || key !== configured) {
    return notFound();
  }
  return new Response(configured, {
    status: 200,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      // The key only changes when the operator rotates it; cacheable.
      "Cache-Control": "public, max-age=86400",
    },
  });
}
