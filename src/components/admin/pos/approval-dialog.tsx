"use client";

import { useState, useTransition } from "react";
import { ShieldCheck, X } from "lucide-react";
import { requestApprovalAction } from "@/app/admin/pos/actions";
import { buttonClass } from "@/components/ui/button";

export type ApprovalGrantState = { approvalId: string; approverName: string; reason: string };

export function ApprovalDialog({
  kind,
  title,
  details,
  metadata,
  initialReason = "",
  onApproved,
  onClose,
}: {
  kind: "price_override" | "discount" | "void" | "cash_out" | "refund";
  title: string;
  details: React.ReactNode;
  metadata: Record<string, string | number | boolean | null>;
  initialReason?: string;
  onApproved: (grant: ApprovalGrantState) => void;
  onClose: () => void;
}) {
  const [reason, setReason] = useState(initialReason);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function submit(event: React.FormEvent) {
    event.preventDefault();
    setError("");
    startTransition(async () => {
      const result = await requestApprovalAction({ kind, reason, email, password, metadata });
      setPassword("");
      if (result.ok) onApproved({ approvalId: result.approvalId, approverName: result.approverName, reason: reason.trim() });
      else setError(result.error);
    });
  }

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 sm:items-center sm:p-6"
      role="dialog"
      aria-modal="true"
      aria-labelledby="approval-title"
      onClick={onClose}
    >
      <form
        onSubmit={submit}
        className="admin-panel max-h-[90dvh] w-full max-w-md overflow-y-auto p-5"
        onClick={(event) => event.stopPropagation()}
        autoComplete="off"
      >
        <div className="flex items-start justify-between gap-3">
          <h2 id="approval-title" className="flex items-center gap-2 text-lg leading-tight">
            <ShieldCheck className="size-5 text-accent" aria-hidden />
            {title}
          </h2>
          <button
            type="button"
            onClick={onClose}
            className="inline-flex size-10 items-center justify-center text-muted hover:text-foreground"
            aria-label="Close"
          >
            <X className="size-5" aria-hidden />
          </button>
        </div>
        <div className="mt-2 text-sm">{details}</div>
        <label className="mt-4 block text-sm">
          Why
          <input
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            required
            minLength={3}
            maxLength={300}
            className="input mt-1 h-12 min-h-12"
          />
        </label>
        <p className="mt-4 text-sm text-muted">Hand the till to a manager. They sign in here to approve.</p>
        <label className="mt-2 block text-sm">
          Manager email
          <input
            type="email"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            required
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            className="input mt-1 h-12 min-h-12"
          />
        </label>
        <label className="mt-3 block text-sm">
          Manager password
          <input
            type="password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
            autoComplete="new-password"
            className="input mt-1 h-12 min-h-12"
          />
        </label>
        {error ? (
          <p className="mt-3 border border-accent/30 bg-accent/10 px-3 py-2 text-sm text-accent" role="alert">
            {error}
          </p>
        ) : null}
        <button type="submit" disabled={pending} className={buttonClass("primary", "mt-4 h-12 min-h-12 w-full disabled:opacity-50")}>
          {pending ? "Checking…" : "Approve"}
        </button>
      </form>
    </div>
  );
}
