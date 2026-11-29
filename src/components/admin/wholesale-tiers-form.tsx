"use client";

import { useState } from "react";
import { saveWholesaleAction } from "@/app/admin/products/wholesale-actions";
import { Button } from "@/components/ui/button";
import { AdminSection } from "@/components/admin/ui";
import { formatGhs } from "@/lib/money";
import { findTier, tierLabel, validateTiers } from "@/lib/wholesale-pricing";
import type { WholesaleSettings } from "@/server/wholesale/tiers";

type Row = { id?: string; min: string; max: string; price: string };

function toDraft(rows: Row[]) {
  return rows
    .filter((row) => row.min || row.max || row.price)
    .map((row, index) => ({
      id: row.id ?? `new-${index}`,
      minQty: row.min ? Number(row.min) : Number.NaN,
      maxQty: row.max ? Number(row.max) : null,
      unitPrice: row.price ? Number(row.price) : Number.NaN,
      isActive: true,
    }));
}

export function WholesaleTiersForm({
  settings,
  error,
  saved,
}: {
  settings: WholesaleSettings;
  error?: string;
  saved?: boolean;
}) {
  const [enabled, setEnabled] = useState(settings.wholesaleEnabled);
  const [unitLabel, setUnitLabel] = useState(settings.unitLabel);
  const [rows, setRows] = useState<Row[]>(() =>
    settings.tiers.length > 0
      ? settings.tiers.map((tier) => ({
          id: tier.id,
          min: String(tier.minQty),
          max: tier.maxQty == null ? "" : String(tier.maxQty),
          price: String(tier.unitPrice),
        }))
      : [{ min: "", max: "", price: "" }],
  );
  const [tryQty, setTryQty] = useState("");

  const retail = settings.salePrice ?? settings.retailPrice;
  const drafts = toDraft(rows);
  const problem = drafts.length > 0 ? validateTiers(drafts) : null;
  const sorted = [...drafts].sort((a, b) => a.minQty - b.minQty);
  const qty = Number(tryQty);
  const tryTier = !problem && Number.isInteger(qty) && qty > 0 ? findTier(sorted, qty) : null;

  const update = (index: number, patch: Partial<Row>) => {
    const next = [...rows];
    next[index] = { ...next[index], ...patch };
    setRows(next);
  };

  return (
    <form action={saveWholesaleAction} id="wholesale" className="mt-8 max-w-3xl scroll-mt-24">
      <input type="hidden" name="productId" value={settings.productId} />
      <AdminSection
        title="Wholesale prices"
        hint="Bulk buyers pay by quantity. The shop always works out the price itself from these tiers, so cashiers cannot change them. Walk-in and website customers keep the normal price."
      >
        {error ? (
          <p className="mb-4 border border-accent/30 bg-accent/10 px-4 py-3 text-sm text-accent" role="alert">
            {error}
          </p>
        ) : null}
        {saved && !error ? (
          <p className="mb-4 border border-border bg-white px-4 py-3 text-sm" role="status">
            Wholesale prices saved. Earlier invoices keep the prices they were sold at.
          </p>
        ) : null}

        <label className="flex min-h-11 items-center gap-3 text-sm font-medium">
          <input
            type="checkbox"
            name="wholesaleEnabled"
            checked={enabled}
            onChange={(event) => setEnabled(event.target.checked)}
            className="h-5 w-5 accent-[var(--accent)]"
          />
          Sell this at wholesale prices
        </label>

        <div className="mt-4 grid gap-3 sm:grid-cols-3">
          <label className="block text-sm">
            Sold by the
            <input
              name="unitLabel"
              value={unitLabel}
              onChange={(event) => setUnitLabel(event.target.value)}
              className="input mt-1"
              placeholder="piece"
              maxLength={30}
            />
          </label>
          <label className="block text-sm">
            Wholesale from (quantity)
            <input
              name="wholesaleMinQty"
              type="number"
              min={1}
              step={1}
              defaultValue={settings.wholesaleMinQty ?? ""}
              className="input mt-1"
              placeholder="Any"
            />
          </label>
          <label className="block text-sm">
            Cost price (staff only)
            <input
              name="costPrice"
              type="number"
              min={0}
              step="0.01"
              defaultValue={settings.costPrice ?? ""}
              className="input mt-1"
              placeholder="For profit reports"
            />
          </label>
        </div>

        <p className="mt-6 text-sm text-muted">
          Shelf price today: <span className="font-medium text-ink">{formatGhs(retail)}</span>
          {settings.salePrice != null ? " (on sale)" : ""}. Leave “to” empty on the last tier to cover any larger order.
        </p>

        <ul className="mt-3 space-y-3">
          {rows.map((row, index) => {
            const price = Number(row.price);
            const save = row.price && Number.isFinite(price) && price < retail ? retail - price : 0;
            return (
              <li
                key={row.id ?? `new-${index}`}
                className="grid gap-2 rounded-sm border border-[color-mix(in_srgb,var(--accent)_10%,#eadfd4)] bg-white p-3 sm:grid-cols-[1fr_1fr_1.3fr_auto]"
              >
                <input type="hidden" name="tierId" value={row.id ?? ""} />
                <label className="block text-sm">
                  From
                  <input
                    name="tierMin"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={row.min}
                    onChange={(event) => update(index, { min: event.target.value })}
                    className="input mt-1"
                  />
                </label>
                <label className="block text-sm">
                  To
                  <input
                    name="tierMax"
                    type="number"
                    min={1}
                    step={1}
                    inputMode="numeric"
                    value={row.max}
                    onChange={(event) => update(index, { max: event.target.value })}
                    className="input mt-1"
                    placeholder="and up"
                  />
                </label>
                <label className="block text-sm">
                  Price each (GH₵)
                  <input
                    name="tierPrice"
                    type="number"
                    min={0}
                    step="0.01"
                    inputMode="decimal"
                    value={row.price}
                    onChange={(event) => update(index, { price: event.target.value })}
                    className="input mt-1"
                  />
                  {save > 0 ? (
                    <span className="mt-1 block text-xs text-muted">{formatGhs(save)} under the shelf price</span>
                  ) : row.price && Number.isFinite(price) && price > retail ? (
                    <span className="mt-1 block text-xs text-accent">Higher than the shelf price</span>
                  ) : null}
                </label>
                <button
                  type="button"
                  className="min-h-11 self-end text-sm text-accent"
                  onClick={() => setRows(rows.filter((_, i) => i !== index))}
                >
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
        <button
          type="button"
          className="mt-4 min-h-11 text-sm font-medium text-accent"
          onClick={() => {
            const last = sorted[sorted.length - 1];
            const nextMin = last && last.maxQty != null ? String(last.maxQty + 1) : "";
            setRows([...rows, { min: nextMin, max: "", price: "" }]);
          }}
        >
          Add tier
        </button>

        {problem ? (
          <p className="mt-4 text-sm text-accent" role="alert">
            {problem}
          </p>
        ) : null}

        <div className="mt-6 flex flex-wrap items-end gap-3 border-t border-border pt-4">
          <label className="block text-sm">
            Try a quantity
            <input
              type="number"
              min={1}
              step={1}
              value={tryQty}
              onChange={(event) => setTryQty(event.target.value)}
              className="input mt-1 w-32"
            />
          </label>
          <p className="pb-3 text-sm text-muted" aria-live="polite">
            {tryQty && Number.isInteger(qty) && qty > 0
              ? tryTier
                ? `${qty} × ${formatGhs(tryTier.unitPrice)} = ${formatGhs(qty * tryTier.unitPrice)} (tier ${tierLabel(tryTier, unitLabel)})`
                : `${qty} × ${formatGhs(retail)} = ${formatGhs(qty * retail)} (shelf price, no tier matches)`
              : "See which price a bulk buyer would pay."}
          </p>
        </div>

        <Button type="submit" className="mt-4" disabled={Boolean(problem)}>
          Save wholesale prices
        </Button>
      </AdminSection>
    </form>
  );
}
