"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { cashMovementAction, closeShiftAction, openShiftAction, voidSaleAction } from "@/app/admin/pos/actions";
import { ApprovalDialog } from "@/components/admin/pos/approval-dialog";
import { buttonClass } from "@/components/ui/button";
import { formatGhs } from "@/lib/money";
import { cn } from "@/lib/utils";

function Problem({ text }: { text: string }) {
  if (!text) return null;
  return (
    <p className="mt-3 border border-accent/30 bg-accent/10 px-3 py-2 text-sm text-accent" role="alert">
      {text}
    </p>
  );
}

export function OpenShiftForm() {
  const router = useRouter();
  const [float, setFloat] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();
  return (
    <form
      className="admin-panel max-w-md p-5"
      onSubmit={(event) => {
        event.preventDefault();
        setError("");
        startTransition(async () => {
          const result = await openShiftAction({ openingFloat: Number(float || 0) });
          if (result.ok) router.refresh();
          else setError(result.error);
        });
      }}
    >
      <h2 className="text-lg">Open the till</h2>
      <p className="mt-1 text-sm text-muted">
        Count the cash in the drawer before the first sale. Everything you sell is counted against this shift.
      </p>
      <label className="mt-4 block text-sm">
        Cash in the drawer now (GH₵)
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          required
          value={float}
          onChange={(event) => setFloat(event.target.value)}
          autoFocus
          className="input mt-1 h-12 min-h-12 text-lg tabular-nums"
        />
      </label>
      <Problem text={error} />
      <button type="submit" disabled={pending} className={buttonClass("primary", "mt-4 h-12 min-h-12 w-full disabled:opacity-50")}>
        {pending ? "Opening…" : "Open the till"}
      </button>
    </form>
  );
}

const MOVEMENT_OPTIONS = [
  { kind: "drop", label: "To the safe", hint: "Cash taken out of the drawer and locked away." },
  { kind: "pay_out", label: "Paid out", hint: "Cash spent from the drawer, such as transport. Needs a manager." },
  { kind: "pay_in", label: "Put in", hint: "Extra change added to the drawer." },
] as const;

export function CashMovementForm({ shiftId, canApprove }: { shiftId: string; canApprove: boolean }) {
  const router = useRouter();
  const [kind, setKind] = useState<(typeof MOVEMENT_OPTIONS)[number]["kind"]>("drop");
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [done, setDone] = useState("");
  const [approving, setApproving] = useState(false);
  const [pending, startTransition] = useTransition();
  const needsApproval = kind === "pay_out" && !canApprove;

  function save(approvalId?: string) {
    setError("");
    setDone("");
    startTransition(async () => {
      const result = await cashMovementAction({ shiftId, kind, amount: Number(amount), reason, approvalId });
      if (result.ok) {
        setDone(`${MOVEMENT_OPTIONS.find((o) => o.kind === kind)?.label}: ${formatGhs(Number(amount))} saved.`);
        setAmount("");
        setReason("");
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (needsApproval) setApproving(true);
        else save();
      }}
    >
      <div className="grid grid-cols-3 gap-1" role="radiogroup" aria-label="What the cash is for">
        {MOVEMENT_OPTIONS.map((option) => (
          <button
            key={option.kind}
            type="button"
            role="radio"
            aria-checked={kind === option.kind}
            onClick={() => setKind(option.kind)}
            className={cn(
              buttonClass("ghost", "h-11 min-h-11 border border-border px-2 text-sm"),
              kind === option.kind && "border-foreground bg-foreground text-background hover:bg-foreground",
            )}
          >
            {option.label}
          </button>
        ))}
      </div>
      <p className="text-xs text-muted">{MOVEMENT_OPTIONS.find((o) => o.kind === kind)?.hint}</p>
      <div className="grid gap-3 sm:grid-cols-[10rem_1fr]">
        <label className="block text-sm">
          Amount (GH₵)
          <input
            type="number"
            inputMode="decimal"
            step="0.01"
            min="0.01"
            required
            value={amount}
            onChange={(event) => setAmount(event.target.value)}
            className="input mt-1 h-11 min-h-11 tabular-nums"
          />
        </label>
        <label className="block text-sm">
          What for
          <input
            required
            minLength={3}
            maxLength={300}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            className="input mt-1 h-11 min-h-11"
          />
        </label>
      </div>
      <Problem text={error} />
      {done ? (
        <p className="text-sm text-emerald-700" role="status">
          {done}
        </p>
      ) : null}
      <button type="submit" disabled={pending} className={buttonClass("secondary", "h-11 min-h-11 w-full disabled:opacity-50 sm:w-auto")}>
        {pending ? "Saving…" : needsApproval ? "Get manager approval" : "Save"}
      </button>
      {approving ? (
        <ApprovalDialog
          kind="cash_out"
          title="Approve cash paid out"
          details={<p>{formatGhs(Number(amount))} out of the drawer.</p>}
          metadata={{ amount: Number(amount), shiftId }}
          initialReason={reason}
          onApproved={(grant) => {
            setApproving(false);
            setReason(grant.reason);
            save(grant.approvalId);
          }}
          onClose={() => setApproving(false)}
        />
      ) : null}
    </form>
  );
}

export function VoidSaleButton({ orderId, label, total, canApprove }: { orderId: string; label: string; total: number; canApprove: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [approving, setApproving] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState("");
  const [pending, startTransition] = useTransition();

  function run(approvalId?: string, why = reason) {
    setError("");
    startTransition(async () => {
      const result = await voidSaleAction({ orderId, reason: why, approvalId });
      if (result.ok) {
        setOpen(false);
        router.refresh();
      } else {
        setError(result.error);
      }
    });
  }

  if (!open) {
    return (
      <button type="button" onClick={() => setOpen(true)} className="min-h-11 text-sm text-accent hover:underline">
        Void
      </button>
    );
  }
  return (
    <div className="mt-2 w-full space-y-2 border border-accent/30 p-3">
      <p className="text-sm">
        Void {label} for {formatGhs(total)}? The stock goes back on the shelf and the money comes off the drawer total. Give
        the customer their money back.
      </p>
      <label className="block text-sm">
        Why
        <input value={reason} onChange={(event) => setReason(event.target.value)} maxLength={300} className="input mt-1 h-11 min-h-11" />
      </label>
      <Problem text={error} />
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={pending || reason.trim().length < 3}
          onClick={() => (canApprove ? run() : setApproving(true))}
          className={buttonClass("primary", "h-11 min-h-11 disabled:opacity-50")}
        >
          {pending ? "Voiding…" : canApprove ? "Void the sale" : "Get manager approval"}
        </button>
        <button type="button" onClick={() => setOpen(false)} className={buttonClass("ghost", "h-11 min-h-11")}>
          Keep it
        </button>
      </div>
      {approving ? (
        <ApprovalDialog
          kind="void"
          title="Approve a void"
          details={
            <p>
              {label} for {formatGhs(total)}.
            </p>
          }
          metadata={{ orderId, total }}
          initialReason={reason}
          onApproved={(grant) => {
            setApproving(false);
            setReason(grant.reason);
            run(grant.approvalId, grant.reason);
          }}
          onClose={() => setApproving(false)}
        />
      ) : null}
    </div>
  );
}

export function CloseShiftForm({ shiftId, ownTill }: { shiftId: string; ownTill: boolean }) {
  const router = useRouter();
  const [counted, setCounted] = useState("");
  const [notes, setNotes] = useState("");
  const [error, setError] = useState("");
  const [closed, setClosed] = useState("");
  const [pending, startTransition] = useTransition();

  if (closed) {
    return (
      <div className="space-y-3" role="status">
        <p className="text-base">{closed}</p>
        <Link href={ownTill ? "/admin/pos" : "/admin/shifts"} className={buttonClass("primary", "h-12 min-h-12")}>
          {ownTill ? "Back to the till" : "All shifts"}
        </Link>
      </div>
    );
  }
  return (
    <form
      className="space-y-3"
      onSubmit={(event) => {
        event.preventDefault();
        setError("");
        startTransition(async () => {
          const result = await closeShiftAction({ shiftId, countedCash: Number(counted), notes });
          if (result.ok) {
            setClosed(result.message ?? "Till closed.");
            router.refresh();
          } else {
            setError(result.error);
          }
        });
      }}
    >
      <label className="block text-sm">
        Cash counted in the drawer (GH₵)
        <span className="mt-0.5 block text-xs text-muted">Count every note and coin, including the float.</span>
        <input
          type="number"
          inputMode="decimal"
          step="0.01"
          min="0"
          required
          value={counted}
          onChange={(event) => setCounted(event.target.value)}
          className="input mt-1 h-12 min-h-12 text-lg tabular-nums"
        />
      </label>
      <label className="block text-sm">
        Note (needed if the count is off)
        <textarea value={notes} onChange={(event) => setNotes(event.target.value)} maxLength={500} rows={2} className="input mt-1" />
      </label>
      <Problem text={error} />
      <button type="submit" disabled={pending} className={buttonClass("primary", "h-12 min-h-12 w-full disabled:opacity-50 sm:w-auto")}>
        {pending ? "Closing…" : "Close the till"}
      </button>
    </form>
  );
}
