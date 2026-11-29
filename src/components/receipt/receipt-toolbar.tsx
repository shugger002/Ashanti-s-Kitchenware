"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { buttonClass } from "@/components/ui/button";
import { PAPER_LABEL, PAPERS, type Paper } from "@/lib/receipt";
import { cn } from "@/lib/utils";

export function ReceiptToolbar({
  paper,
  basePath,
  autoPrint = false,
  shareUrl,
  whatsAppHref,
  backHref,
}: {
  paper: Paper;
  basePath: string;
  autoPrint?: boolean;
  shareUrl?: string | null;
  whatsAppHref?: string | null;
  backHref?: string;
}) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!autoPrint) return;
    const timer = window.setTimeout(() => window.print(), 300);
    return () => window.clearTimeout(timer);
  }, [autoPrint]);

  async function copy() {
    if (!shareUrl) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      window.prompt("Copy this link", shareUrl);
    }
  }

  return (
    <div className="mx-auto mb-5 flex max-w-[210mm] flex-wrap items-center gap-2 print:hidden">
      {backHref ? (
        <Link href={backHref} className="mr-auto text-sm text-muted hover:text-accent">
          ← Back to the order
        </Link>
      ) : null}
      <div className="flex border border-border" role="group" aria-label="Paper size">
        {PAPERS.map((option) => (
          <Link
            key={option}
            href={`${basePath}?paper=${option}`}
            replace
            aria-current={option === paper ? "true" : undefined}
            className={cn(
              "flex h-11 items-center px-3 text-sm",
              option === paper ? "bg-foreground text-background" : "bg-white text-black hover:bg-black/5",
            )}
          >
            {PAPER_LABEL[option]}
          </Link>
        ))}
      </div>
      <button type="button" onClick={() => window.print()} className={buttonClass("primary", "h-11 min-h-11")}>
        Print
      </button>
      {shareUrl ? (
        <button type="button" onClick={copy} className={buttonClass("secondary", "h-11 min-h-11")} aria-live="polite">
          {copied ? "Link copied" : "Copy link"}
        </button>
      ) : null}
      {whatsAppHref ? (
        <a href={whatsAppHref} target="_blank" rel="noopener noreferrer" className={buttonClass("secondary", "h-11 min-h-11")}>
          Send on WhatsApp
        </a>
      ) : null}
    </div>
  );
}
