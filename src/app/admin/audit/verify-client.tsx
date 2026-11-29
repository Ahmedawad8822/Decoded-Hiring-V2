"use client";

import { useState } from "react";
import { Button, StatusPill } from "../_ui";
import { verifyAuditChainAction } from "@/features/audit/actions";

type State =
  | { ok: true; message: string }
  | { ok: false; message: string };

export function VerifyAuditLog() {
  const [result, setResult] = useState<State | null>(null);
  const [busy, setBusy] = useState(false);

  async function run() {
    setBusy(true);
    try {
      const res = await verifyAuditChainAction();
      if (!res.ok) {
        setResult({ ok: false, message: res.error });
        return;
      }
      if (res.data.ok) {
        const genesis =
          res.data.genesisSkipped > 0 ? ` (${res.data.genesisSkipped} pre-chain rows skipped)` : "";
        const capped = res.data.capped ? " (very large log: oldest entries checked)" : "";
        setResult({
          ok: true,
          message: `Audit log verified — ${res.data.checked} ${res.data.checked === 1 ? "entry" : "entries"} checked${genesis}${capped}.`,
        });
      } else {
        setResult({
          ok: false,
          message: `Chain broken at entry ${res.data.brokenRowId}: ${res.data.reason}`,
        });
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="s-row s-margin-top-16 s-align-items-center">
      <Button onClick={run} disabled={busy}>
        {busy ? "Verifying…" : "Verify audit log"}
      </Button>
      {result && (
        <span role="status">
          <StatusPill status={result.ok ? "published" : "failed"}>{result.ok ? "Verified" : "Broken"}</StatusPill>{" "}
          {result.message}
        </span>
      )}
    </div>
  );
}
