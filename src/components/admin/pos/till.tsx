"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState, useTransition } from "react";
import { Minus, Pencil, Plus, ScanLine, Search, ShieldCheck, Trash2, X } from "lucide-react";
import { completeTillSaleAction, completeWholesaleSaleAction } from "@/app/admin/pos/actions";
import type { TillSale } from "@/server/pos/sale";
import type { WholesaleSale } from "@/server/pos/wholesale-sale";
import {
  WholesaleCustomerPicker,
  WholesaleDone,
  WholesalePayment,
  wholesalePlan,
  type WholesalePaymentState,
} from "@/components/admin/pos/wholesale-panel";
import { ApprovalDialog } from "@/components/admin/pos/approval-dialog";
import {
  type AdjustedBasket,
  type PriceChange,
  type TillCustomer,
  adjustmentFingerprint,
  applyAdjustments,
  availableFor,
  cashChange,
  findBySku,
  lineKey,
  quickTenders,
  searchTill,
  tillPricingCatalog,
  TILL_METHODS,
  type TillMethod,
  type TillProduct,
} from "@/lib/till";
import { priceBasket, PricingError, type BasketLine, type PricedBasket } from "@/lib/wholesale-pricing";
import { formatGhs } from "@/lib/money";
import { buttonClass } from "@/components/ui/button";
import { TillReceiptActions } from "@/components/admin/pos/receipt-actions";
import { cn } from "@/lib/utils";

const METHOD_LABEL: Record<TillMethod, string> = {
  cash: "Cash",
  momo: "Mobile money",
  card: "Card",
};

function newKey() {
  return typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function priceOf(product: TillProduct) {
  return product.salePrice ?? product.price;
}

const EMPTY_WHOLESALE_PAYMENT: WholesalePaymentState = {
  paidNow: "",
  method: "cash",
  tendered: "",
  reference: "",
  fulfilment: "take_now",
  pickupNote: "",
  recipientName: "",
  recipientPhone: "",
  addressLine1: "",
  city: "",
  region: "",
  instructions: "",
  requestedDate: "",
  fee: "",
};

export function Till({
  products,
  cashierName,
  customers,
  appUrl,
  canApprove = false,
}: {
  products: TillProduct[];
  cashierName: string;
  /** Public site address used in receipt links sent to customers. */
  appUrl: string;
  /** Wholesale customers; leave out when this person cannot make wholesale sales. */
  customers?: TillCustomer[];
  /** Owners and managers change prices and give discounts without asking anyone. */
  canApprove?: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<"retail" | "wholesale">("retail");
  const [customerId, setCustomerId] = useState<string | null>(null);
  const [wholesalePayment, setWholesalePayment] = useState<WholesalePaymentState>(EMPTY_WHOLESALE_PAYMENT);
  const [wholesaleSale, setWholesaleSale] = useState<WholesaleSale | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [text, setText] = useState("");
  const [category, setCategory] = useState<string | null>(null);
  const [basket, setBasket] = useState<BasketLine[]>([]);
  const [picker, setPicker] = useState<TillProduct | null>(null);
  const [method, setMethod] = useState<TillMethod>("cash");
  const [tendered, setTendered] = useState("");
  const [reference, setReference] = useState("");
  const [customerOpen, setCustomerOpen] = useState(false);
  const [customerName, setCustomerName] = useState("");
  const [customerPhone, setCustomerPhone] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [sale, setSale] = useState<TillSale | null>(null);
  const [saleKey, setSaleKey] = useState(newKey);
  const [pending, startTransition] = useTransition();
  const [priceChanges, setPriceChanges] = useState<Record<string, PriceChange>>({});
  const [editingPrice, setEditingPrice] = useState<string | null>(null);
  const [priceDraft, setPriceDraft] = useState("");
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [discountText, setDiscountText] = useState("");
  const [adjustReason, setAdjustReason] = useState("");
  const [approval, setApproval] = useState<{ id: string; name: string; fingerprint: string } | null>(null);
  const [approvalOpen, setApprovalOpen] = useState(false);

  const byId = useMemo(() => new Map(products.map((product) => [product.productId, product])), [products]);
  const catalog = useMemo(() => tillPricingCatalog(products), [products]);
  const categories = useMemo(
    () => [...new Set(products.map((product) => product.category).filter((c): c is string => Boolean(c)))].sort(),
    [products],
  );
  const shown = useMemo(() => searchTill(products, text, category).slice(0, 120), [products, text, category]);

  const priced = useMemo((): {
    basket: PricedBasket | null;
    problem: string;
  } => {
    if (basket.length === 0) return { basket: null, problem: "" };
    try {
      return { basket: priceBasket(mode, basket, catalog), problem: "" };
    } catch (problem) {
      return {
        basket: null,
        problem: problem instanceof PricingError ? problem.message : "Something in the basket cannot be priced.",
      };
    }
  }, [basket, catalog, mode]);

  const wholesale = mode === "wholesale";
  const customer = customers?.find((c) => c.id === customerId) ?? null;
  const discountNumber = discountText.trim() ? Number(discountText) : 0;
  const adjusted = useMemo((): { value: AdjustedBasket | null; problem: string } => {
    if (wholesale || !priced.basket) return { value: null, problem: "" };
    try {
      return { value: applyAdjustments(priced.basket.lines, Object.values(priceChanges), discountNumber), problem: "" };
    } catch (problem) {
      return { value: null, problem: problem instanceof Error ? problem.message : "Check the price changes." };
    }
  }, [wholesale, priced.basket, priceChanges, discountNumber]);
  const goodsTotal = wholesale ? (priced.basket?.subtotal ?? 0) : (adjusted.value?.total ?? 0);
  const deliveryFee =
    wholesale && wholesalePayment.fulfilment === "delivery" && wholesalePayment.fee.trim() !== ""
      ? Number(wholesalePayment.fee)
      : 0;
  const total = goodsTotal + (Number.isFinite(deliveryFee) && deliveryFee > 0 ? deliveryFee : 0);
  const isAdjusted = !wholesale && Boolean(adjusted.value?.adjusted);
  const fingerprint = adjusted.value ? adjustmentFingerprint(adjusted.value.priceChanges, adjusted.value.discount) : "";
  const reasonOk = adjustReason.trim().length >= 3;
  const needsApproval = isAdjusted && !canApprove;
  const approved = Boolean(approval && approval.fingerprint === fingerprint);
  const adjustReady = !adjusted.problem && (!isAdjusted || (reasonOk && (!needsApproval || approved)));
  const tenderedNumber = tendered.trim() ? Number(tendered) : Number.NaN;
  const change = method === "cash" ? cashChange(total, tenderedNumber) : 0;
  const overStock = basket.filter((line) => {
    const product = byId.get(line.productId);
    return !product || line.quantity > availableFor(product, line.variantId);
  });
  const plan = wholesalePlan(customer, total, wholesalePayment);
  const paymentReady = wholesale
    ? Boolean(customer) && customer?.status !== "blocked" && !plan.paymentProblem && plan.problems.length === 0
    : adjustReady && (method === "cash" ? change != null : reference.trim().length >= 4);
  const canComplete = Boolean(priced.basket) && overStock.length === 0 && paymentReady && !pending;
  function switchMode(next: "retail" | "wholesale") {
    if (next === mode) return;
    setMode(next);
    setSale(null);
    setWholesaleSale(null);
    setError("");
    setSaleKey(newKey());
  }

  function changeBasket(next: BasketLine[]) {
    setBasket(next);
    setError("");
  }

  function add(product: TillProduct, variantId: string | null) {
    const stock = availableFor(product, variantId);
    const key = lineKey({ productId: product.productId, variantId });
    const current = basket.find((line) => lineKey(line) === key);
    const label = variantId
      ? `${product.name}, ${product.variants.find((v) => v.id === variantId)?.name}`
      : product.name;
    if ((current?.quantity ?? 0) + 1 > stock) {
      setNotice(stock === 0 ? `${label} is sold out.` : `Only ${stock} of ${label} on the shelf.`);
      return;
    }
    setNotice("");
    changeBasket(
      current
        ? basket.map((line) => (lineKey(line) === key ? { ...line, quantity: line.quantity + 1 } : line))
        : [...basket, { productId: product.productId, variantId, quantity: 1 }],
    );
  }

  function choose(product: TillProduct) {
    if (product.variants.length > 0) setPicker(product);
    else add(product, null);
  }

  function setQuantity(key: string, quantity: number) {
    if (!Number.isFinite(quantity)) return;
    const whole = Math.max(0, Math.min(9999, Math.floor(quantity)));
    changeBasket(
      whole === 0
        ? basket.filter((line) => lineKey(line) !== key)
        : basket.map((line) => (lineKey(line) === key ? { ...line, quantity: whole } : line)),
    );
  }

  function onSearchKey(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    const hit = findBySku(products, text);
    if (hit) {
      add(hit.product, hit.variantId);
      setText("");
      return;
    }
    if (shown.length === 1) {
      choose(shown[0]);
      setText("");
      return;
    }
    if (text.trim()) setNotice(`No product with the code “${text.trim()}”.`);
  }

  function clearSale() {
    setBasket([]);
    setTendered("");
    setReference("");
    setCustomerName("");
    setCustomerPhone("");
    setCustomerOpen(false);
    setMethod("cash");
    setWholesalePayment(EMPTY_WHOLESALE_PAYMENT);
    setPriceChanges({});
    setEditingPrice(null);
    setAdjustOpen(false);
    setDiscountText("");
    setAdjustReason("");
    setApproval(null);
    setError("");
    setNotice("");
  }

  function savePrice(key: string, line: { productId: string; variantId: string | null }) {
    const value = Number(priceDraft);
    if (!priceDraft.trim() || !Number.isFinite(value) || value < 0) {
      setNotice("Enter a price of 0 or more.");
      return;
    }
    setPriceChanges({ ...priceChanges, [key]: { productId: line.productId, variantId: line.variantId, unitPrice: value } });
    setEditingPrice(null);
    setAdjustOpen(true);
    setNotice("");
  }

  function resetPrice(key: string) {
    const next = { ...priceChanges };
    delete next[key];
    setPriceChanges(next);
    setEditingPrice(null);
  }

  function startNewSale() {
    clearSale();
    setSale(null);
    setWholesaleSale(null);
    setCustomerId(null);
    setSaleKey(newKey());
    searchRef.current?.focus();
  }

  function complete() {
    if (!canComplete || !priced.basket) return;
    setError("");
    if (wholesale && customer) {
      startTransition(async () => {
        const result = await completeWholesaleSaleAction({
          customerId: customer.id,
          lines: basket,
          paidNow: plan.paidNow,
          method: plan.paidNow > 0 ? wholesalePayment.method : null,
          amountTendered:
            plan.paidNow > 0 && wholesalePayment.method === "cash" && wholesalePayment.tendered.trim()
              ? Number(wholesalePayment.tendered)
              : null,
          reference: plan.paidNow > 0 && wholesalePayment.method !== "cash" ? wholesalePayment.reference : null,
          idempotencyKey: saleKey,
          expectedTotal: total,
          fulfilment: wholesalePayment.fulfilment,
          pickupNote: wholesalePayment.pickupNote,
          delivery:
            wholesalePayment.fulfilment === "delivery"
              ? {
                  recipientName: wholesalePayment.recipientName,
                  recipientPhone: wholesalePayment.recipientPhone,
                  addressLine1: wholesalePayment.addressLine1,
                  city: wholesalePayment.city,
                  region: wholesalePayment.region,
                  instructions: wholesalePayment.instructions,
                  requestedDate: wholesalePayment.requestedDate,
                  fee: deliveryFee > 0 ? deliveryFee : 0,
                }
              : null,
        });
        if (result.ok) {
          setWholesaleSale(result.sale);
          clearSale();
        } else {
          setError(result.error);
        }
        router.refresh();
      });
      return;
    }
    startTransition(async () => {
      const result = await completeTillSaleAction({
        lines: basket,
        method,
        amountTendered: method === "cash" ? tenderedNumber : null,
        reference: method === "cash" ? null : reference,
        customerName,
        customerPhone,
        idempotencyKey: saleKey,
        expectedTotal: total,
        priceChanges: adjusted.value?.priceChanges ?? [],
        discount: adjusted.value?.discount ?? 0,
        adjustReason: isAdjusted ? adjustReason : null,
        approvalId: needsApproval && approved ? approval?.id : null,
      });
      if (result.ok) {
        setSale(result.sale);
        clearSale();
      } else {
        setError(result.error);
      }
      router.refresh();
    });
  }

  return (
    <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_25rem] lg:items-start">
      <section aria-label="Products" className="min-w-0">
        <div className="admin-panel flex flex-col gap-3 p-3">
          <div className="relative">
            <Search
              className="pointer-events-none absolute left-3 top-1/2 size-5 -translate-y-1/2 text-muted"
              aria-hidden
            />
            <label htmlFor="till-search" className="sr-only">
              Search or scan a product
            </label>
            <input
              id="till-search"
              ref={searchRef}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                setNotice("");
              }}
              onKeyDown={onSearchKey}
              autoFocus
              autoComplete="off"
              enterKeyHint="search"
              placeholder="Search by name, or scan or type a code"
              className="input h-14 min-h-14 w-full text-base"
              style={{ paddingLeft: "2.75rem", paddingRight: "2.75rem" }}
            />
            {text ? (
              <button
                type="button"
                onClick={() => {
                  setText("");
                  searchRef.current?.focus();
                }}
                className="absolute right-2 top-1/2 inline-flex size-10 -translate-y-1/2 items-center justify-center text-muted hover:text-foreground"
                aria-label="Clear search"
              >
                <X className="size-5" aria-hidden />
              </button>
            ) : (
              <ScanLine
                className="pointer-events-none absolute right-3 top-1/2 size-5 -translate-y-1/2 text-muted"
                aria-hidden
              />
            )}
          </div>
          {categories.length > 1 ? (
            <div className="-mx-1 flex gap-2 overflow-x-auto px-1 pb-1">
              {[null, ...categories].map((name) => (
                <button
                  key={name ?? "all"}
                  type="button"
                  onClick={() => setCategory(name)}
                  className={cn(
                    buttonClass("ghost", "h-10 min-h-10 shrink-0 px-3 text-sm"),
                    category === name && "bg-foreground text-background hover:bg-foreground",
                  )}
                >
                  {name ?? "Everything"}
                </button>
              ))}
            </div>
          ) : null}
          {notice ? (
            <p className="text-sm text-accent" role="status">
              {notice}
            </p>
          ) : null}
        </div>

        {shown.length === 0 ? (
          <p className="admin-panel mt-3 px-4 py-10 text-center text-sm text-muted">
            {products.length === 0
              ? "No products are on sale yet."
              : "Nothing matches. Try another word or clear the search."}
          </p>
        ) : (
          <ul className="mt-3 grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-4">
            {shown.map((product) => {
              const stock =
                product.variants.length > 0
                  ? product.variants.reduce((sum, variant) => sum + variant.available, 0)
                  : (product.available ?? 0);
              const soldOut = stock === 0;
              return (
                <li key={product.productId}>
                  <button
                    type="button"
                    onClick={() => choose(product)}
                    disabled={soldOut}
                    className={cn(
                      "admin-panel flex h-full w-full flex-col p-2 text-left transition-transform active:scale-[0.98]",
                      soldOut ? "cursor-not-allowed opacity-50" : "hover:border-accent/40",
                    )}
                  >
                    <span className="block aspect-[4/3] w-full overflow-hidden bg-surface">
                      {product.imageUrl ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={product.imageUrl} alt="" loading="lazy" className="size-full object-contain p-1" />
                      ) : null}
                    </span>
                    <span className="mt-2 line-clamp-2 min-h-10 text-sm leading-5">{product.name}</span>
                    <span className="mt-1 flex flex-wrap items-baseline justify-between gap-x-2">
                      <span className="font-medium tabular-nums">{formatGhs(priceOf(product))}</span>
                      <span className={cn("text-xs", stock <= 3 ? "text-accent" : "text-muted")}>
                        {soldOut ? "Sold out" : `${stock} left`}
                      </span>
                    </span>
                    {product.variants.length > 0 ? (
                      <span className="mt-0.5 text-xs text-muted">{product.variants.length} colours</span>
                    ) : null}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <aside
        aria-label="Sale"
        className="admin-panel flex flex-col p-0 lg:sticky lg:top-4 lg:max-h-[calc(100dvh-2rem)] lg:overflow-y-auto"
      >
        {customers ? (
          <div
            className="grid grid-cols-2 gap-1 border-b border-border p-2"
            role="radiogroup"
            aria-label="Kind of sale"
          >
            {(["retail", "wholesale"] as const).map((option) => (
              <button
                key={option}
                type="button"
                role="radio"
                aria-checked={mode === option}
                onClick={() => switchMode(option)}
                className={cn(
                  buttonClass("ghost", "h-11 min-h-11 px-2 text-sm"),
                  mode === option && "bg-foreground text-background hover:bg-foreground",
                )}
              >
                {option === "retail" ? "Walk-in" : "Wholesale"}
              </button>
            ))}
          </div>
        ) : null}
        {wholesale && wholesaleSale ? (
          <WholesaleDone
            sale={wholesaleSale}
            onNewSale={startNewSale}
            receipt={
              <TillReceiptActions
                orderId={wholesaleSale.orderId}
                token={wholesaleSale.receiptToken}
                appUrl={appUrl}
                kind="invoice"
                number={wholesaleSale.invoiceNumber}
                total={wholesaleSale.total}
                balance={wholesaleSale.onAccount}
                dueDate={wholesaleSale.dueDate}
                phone={customer?.phone}
              />
            }
          />
        ) : !wholesale && sale ? (
          <div className="flex flex-col gap-4 p-5" role="status">
            <p className="text-[11px] uppercase tracking-[0.16em] text-muted">Sale complete</p>
            {sale.method === "cash" ? (
              <div>
                <p className="text-sm text-muted">Give change</p>
                <p className="font-serif text-5xl tabular-nums">{formatGhs(sale.change)}</p>
                <p className="mt-2 text-sm text-muted">
                  Took {formatGhs(sale.amountTendered ?? sale.total)} for {formatGhs(sale.total)}
                </p>
              </div>
            ) : (
              <div>
                <p className="text-sm text-muted">Paid by {METHOD_LABEL[sale.method].toLowerCase()}</p>
                <p className="font-serif text-5xl tabular-nums">{formatGhs(sale.total)}</p>
              </div>
            )}
            <p className="text-sm">
              {sale.itemCount} {sale.itemCount === 1 ? "item" : "items"} · {sale.publicRef}
              {sale.duplicate ? (
                <span className="block text-muted">This sale was already saved, so it was not added twice.</span>
              ) : null}
            </p>
            <div className="flex flex-col gap-2">
              <button
                type="button"
                onClick={startNewSale}
                className={buttonClass("primary", "h-14 min-h-14 w-full text-base")}
                autoFocus
              >
                New sale
              </button>
              <TillReceiptActions
                orderId={sale.orderId}
                token={sale.receiptToken}
                appUrl={appUrl}
                kind="receipt"
                number={sale.publicRef}
                total={sale.total}
                phone={customerPhone}
              />
              <Link href={`/admin/orders/${sale.orderId}`} className={buttonClass("secondary", "h-12 min-h-12 w-full")}>
                Open the order
              </Link>
            </div>
          </div>
        ) : (
          <>
            {wholesale && customers ? (
              <WholesaleCustomerPicker
                customers={customers}
                selected={customer}
                onSelect={(next) => {
                  setCustomerId(next?.id ?? null);
                  setError("");
                }}
              />
            ) : null}
            <div className="flex items-center justify-between border-b border-border px-4 py-3">
              <h2 className="text-lg">Basket</h2>
              {basket.length > 0 ? (
                <button type="button" onClick={clearSale} className="text-sm text-muted hover:text-accent">
                  Clear
                </button>
              ) : (
                <span className="text-xs text-muted">{cashierName}</span>
              )}
            </div>

            <div>
              {basket.length === 0 ? (
                <p className="px-4 py-10 text-center text-sm text-muted">
                  Tap a product or scan a code to start a sale.
                </p>
              ) : (
                <ul className="divide-y divide-border">
                  {basket.map((line) => {
                    const key = lineKey(line);
                    const product = byId.get(line.productId);
                    const pricedLine = priced.basket?.lines.find((p) => lineKey(p) === key);
                    const shownLine = wholesale ? pricedLine : adjusted.value?.lines.find((p) => lineKey(p) === key);
                    const stock = product ? availableFor(product, line.variantId) : 0;
                    const short = line.quantity > stock;
                    return (
                      <li key={key} className="px-4 py-3">
                        <div className="flex items-start justify-between gap-3">
                          <p className="min-w-0 text-sm leading-5">
                            {pricedLine?.name ?? product?.name ?? "No longer for sale"}
                          </p>
                          <p className="shrink-0 text-sm font-medium tabular-nums">
                            {shownLine ? formatGhs(shownLine.lineTotal) : pricedLine ? formatGhs(pricedLine.lineTotal) : "—"}
                          </p>
                        </div>
                        <div className="mt-2 flex items-center justify-between gap-3">
                          <div className="flex items-center">
                            <button
                              type="button"
                              onClick={() => setQuantity(key, line.quantity - 1)}
                              className="inline-flex size-11 items-center justify-center border border-border"
                              aria-label="One less"
                            >
                              {line.quantity === 1 ? (
                                <Trash2 className="size-4" aria-hidden />
                              ) : (
                                <Minus className="size-4" aria-hidden />
                              )}
                            </button>
                            <label className="sr-only" htmlFor={`qty-${key}`}>
                              Quantity
                            </label>
                            <input
                              id={`qty-${key}`}
                              type="number"
                              inputMode="numeric"
                              min={1}
                              max={9999}
                              value={line.quantity}
                              onChange={(event) => setQuantity(key, Number(event.target.value))}
                              className="h-11 w-14 border-y border-border bg-background text-center tabular-nums"
                            />
                            <button
                              type="button"
                              onClick={() => product && add(product, line.variantId)}
                              className="inline-flex size-11 items-center justify-center border border-border"
                              aria-label="One more"
                            >
                              <Plus className="size-4" aria-hidden />
                            </button>
                          </div>
                          {wholesale ? (
                            <p className="text-xs text-muted tabular-nums">
                              {pricedLine ? `${formatGhs(pricedLine.unitPrice)} each` : ""}
                            </p>
                          ) : (
                            <button
                              type="button"
                              onClick={() => {
                                setEditingPrice(editingPrice === key ? null : key);
                                setPriceDraft(String(shownLine?.unitPrice ?? pricedLine?.unitPrice ?? ""));
                              }}
                              className="inline-flex min-h-11 items-center gap-1 text-xs text-muted tabular-nums hover:text-accent"
                              aria-label="Change the price"
                            >
                              {shownLine ? `${formatGhs(shownLine.unitPrice)} each` : ""}
                              <Pencil className="size-3.5" aria-hidden />
                            </button>
                          )}
                        </div>
                        {!wholesale && priceChanges[key] && pricedLine ? (
                          <p className="mt-1 text-xs text-accent">
                            Price changed from {formatGhs(pricedLine.unitPrice)} each
                          </p>
                        ) : null}
                        {!wholesale && editingPrice === key && pricedLine ? (
                          <div className="mt-2 flex items-end gap-2">
                            <label className="block flex-1 text-xs">
                              New price each (GH₵)
                              <input
                                type="number"
                                inputMode="decimal"
                                step="0.01"
                                min="0"
                                value={priceDraft}
                                onChange={(event) => setPriceDraft(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === "Enter") {
                                    event.preventDefault();
                                    savePrice(key, line);
                                  }
                                }}
                                autoFocus
                                className="input mt-1 h-11 min-h-11 tabular-nums"
                              />
                            </label>
                            <button
                              type="button"
                              onClick={() => savePrice(key, line)}
                              className={buttonClass("secondary", "h-11 min-h-11 px-3 text-sm")}
                            >
                              Set
                            </button>
                            {priceChanges[key] ? (
                              <button
                                type="button"
                                onClick={() => resetPrice(key)}
                                className={buttonClass("ghost", "h-11 min-h-11 px-3 text-sm")}
                              >
                                Undo
                              </button>
                            ) : null}
                          </div>
                        ) : null}
                        {wholesale && pricedLine?.tierLabel ? (
                          <p className="mt-1 text-xs text-muted">
                            Wholesale {pricedLine.tierLabel}
                            {pricedLine.savings > 0 ? ` · saves ${formatGhs(pricedLine.savings)}` : ""}
                          </p>
                        ) : null}
                        {wholesale && pricedLine?.belowWholesaleMinimum && product?.wholesaleMinQty ? (
                          <p className="mt-1 text-xs text-accent">
                            Shelf price. Wholesale price from {product.wholesaleMinQty}{" "}
                            {product.unitLabel === "piece" ? "pieces" : `${product.unitLabel}s`}.
                          </p>
                        ) : null}
                        {short ? (
                          <p className="mt-1 text-xs text-accent">
                            {stock === 0 ? "None left on the shelf." : `Only ${stock} on the shelf.`}
                          </p>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="border-t border-border p-4">
              {priced.problem ? <p className="mb-3 text-sm text-accent">{priced.problem}</p> : null}
              {!wholesale && adjusted.value && adjusted.value.discount > 0 ? (
                <div className="mb-1 flex items-baseline justify-between text-sm text-muted">
                  <span>Discount on {formatGhs(adjusted.value.subtotal)}</span>
                  <span className="tabular-nums">−{formatGhs(adjusted.value.discount)}</span>
                </div>
              ) : null}
              <div className="flex items-baseline justify-between">
                <span className="text-sm text-muted">Total</span>
                <span className="font-serif text-3xl tabular-nums">{formatGhs(total)}</span>
              </div>
              {wholesale && (priced.basket?.savings ?? 0) > 0 ? (
                <p className="mt-1 text-right text-xs text-muted">
                  Wholesale saves {formatGhs(priced.basket?.savings ?? 0)}
                </p>
              ) : null}

              {wholesale ? (
                customer ? (
                  <WholesalePayment
                    customer={customer}
                    total={total}
                    state={wholesalePayment}
                    onChange={setWholesalePayment}
                  />
                ) : (
                  <p className="mt-4 text-sm text-muted">
                    Pick the wholesale customer above to see their prices and credit.
                  </p>
                )
              ) : (
                <>
                  {basket.length > 0 ? (
                    <div className="mt-3 border border-border p-3">
                      {adjustOpen || isAdjusted ? (
                        <div className="space-y-2">
                          <label className="block text-sm">
                            Discount off the basket (GH₵)
                            <input
                              type="number"
                              inputMode="decimal"
                              step="0.01"
                              min="0"
                              value={discountText}
                              onChange={(event) => setDiscountText(event.target.value)}
                              className="input mt-1 h-11 min-h-11 tabular-nums"
                            />
                          </label>
                          {isAdjusted ? (
                            <label className="block text-sm">
                              Why the price changed
                              <input
                                value={adjustReason}
                                onChange={(event) => setAdjustReason(event.target.value)}
                                maxLength={300}
                                placeholder="For example, scratched box"
                                className="input mt-1 h-11 min-h-11"
                              />
                            </label>
                          ) : null}
                          {adjusted.problem ? <p className="text-sm text-accent">{adjusted.problem}</p> : null}
                          {needsApproval ? (
                            approved ? (
                              <p className="flex items-center gap-1.5 text-sm text-emerald-700">
                                <ShieldCheck className="size-4" aria-hidden />
                                Approved by {approval?.name}
                              </p>
                            ) : (
                              <button
                                type="button"
                                disabled={!reasonOk || Boolean(adjusted.problem)}
                                onClick={() => setApprovalOpen(true)}
                                className={buttonClass("secondary", "h-11 min-h-11 w-full disabled:opacity-50")}
                              >
                                {approval ? "Changed since approval. Ask the manager again" : "Get manager approval"}
                              </button>
                            )
                          ) : null}
                          {!isAdjusted ? (
                            <button type="button" onClick={() => setAdjustOpen(false)} className="text-sm text-muted hover:text-accent">
                              No discount
                            </button>
                          ) : null}
                        </div>
                      ) : (
                        <button type="button" onClick={() => setAdjustOpen(true)} className="text-sm text-muted hover:text-accent">
                          Give a discount
                        </button>
                      )}
                    </div>
                  ) : null}
                  <div className="mt-4 grid grid-cols-3 gap-1" role="radiogroup" aria-label="How the customer pays">
                    {TILL_METHODS.map((option) => (
                      <button
                        key={option}
                        type="button"
                        role="radio"
                        aria-checked={method === option}
                        onClick={() => {
                          setMethod(option);
                          setError("");
                        }}
                        className={cn(
                          buttonClass("ghost", "h-12 min-h-12 px-2 text-sm"),
                          "border border-border",
                          method === option && "border-foreground bg-foreground text-background hover:bg-foreground",
                        )}
                      >
                        {METHOD_LABEL[option]}
                      </button>
                    ))}
                  </div>

                  {method === "cash" ? (
                    <div className="mt-3">
                      <label className="block text-sm" htmlFor="till-tendered">
                        Cash taken (GH₵)
                      </label>
                      <input
                        id="till-tendered"
                        type="number"
                        inputMode="decimal"
                        step="0.01"
                        min="0"
                        value={tendered}
                        onChange={(event) => setTendered(event.target.value)}
                        className="input mt-1 h-12 min-h-12 text-lg tabular-nums"
                      />
                      {total > 0 ? (
                        <div className="mt-2 flex flex-wrap gap-1">
                          {quickTenders(total).map((amount) => (
                            <button
                              key={amount}
                              type="button"
                              onClick={() => setTendered(amount.toFixed(2))}
                              className={buttonClass("secondary", "h-10 min-h-10 px-3 text-sm tabular-nums")}
                            >
                              {amount === total ? "Exact" : formatGhs(amount)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      <p className="mt-2 flex items-baseline justify-between text-sm">
                        <span className="text-muted">Change</span>
                        <span className={cn("text-lg tabular-nums", change == null && tendered && "text-accent")}>
                          {change == null ? (tendered ? "Not enough cash" : "—") : formatGhs(change)}
                        </span>
                      </p>
                    </div>
                  ) : (
                    <div className="mt-3">
                      <label className="block text-sm" htmlFor="till-reference">
                        {method === "momo" ? "Transaction ID" : "Approval code"}
                      </label>
                      <span className="mt-0.5 block text-xs text-muted">
                        {method === "momo"
                          ? "Only complete the sale after the money shows on the shop phone."
                          : "Only complete the sale after the card machine says approved."}
                      </span>
                      <input
                        id="till-reference"
                        value={reference}
                        onChange={(event) => setReference(event.target.value)}
                        autoComplete="off"
                        className="input mt-1 h-12 min-h-12"
                      />
                    </div>
                  )}

                  <div className="mt-3">
                    {customerOpen ? (
                      <div className="grid gap-2 sm:grid-cols-2">
                        <label className="block text-xs">
                          Customer name
                          <input
                            value={customerName}
                            onChange={(event) => setCustomerName(event.target.value)}
                            maxLength={120}
                            className="input mt-1 h-11 min-h-11"
                          />
                        </label>
                        <label className="block text-xs">
                          Phone
                          <input
                            value={customerPhone}
                            onChange={(event) => setCustomerPhone(event.target.value)}
                            inputMode="tel"
                            autoComplete="off"
                            className="input mt-1 h-11 min-h-11"
                          />
                        </label>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => setCustomerOpen(true)}
                        className="text-sm text-muted hover:text-accent"
                      >
                        Add customer name or phone (optional)
                      </button>
                    )}
                  </div>
                </>
              )}

              {error ? (
                <p className="mt-3 border border-accent/30 bg-accent/10 px-3 py-2 text-sm text-accent" role="alert">
                  {error}
                </p>
              ) : null}
              <button
                type="button"
                onClick={complete}
                disabled={!canComplete}
                className={buttonClass("primary", "mt-4 h-14 min-h-14 w-full text-base disabled:opacity-50")}
              >
                {pending
                  ? "Saving…"
                  : wholesale
                    ? total > 0
                      ? `Complete wholesale sale · ${formatGhs(total)}`
                      : "Complete wholesale sale"
                    : total > 0
                      ? `Complete sale · ${formatGhs(total)}`
                      : "Complete sale"}
              </button>
            </div>
          </>
        )}
      </aside>

      {approvalOpen && adjusted.value ? (
        <ApprovalDialog
          kind={adjusted.value.priceChanges.length > 0 ? "price_override" : "discount"}
          title={adjusted.value.priceChanges.length > 0 ? "Approve a price change" : "Approve a discount"}
          details={
            <ul className="space-y-1">
              {adjusted.value.lines
                .filter((line) => line.overridden)
                .map((line) => (
                  <li key={lineKey(line)}>
                    {line.name}: {formatGhs(line.listUnitPrice)} → {formatGhs(line.unitPrice)} each
                  </li>
                ))}
              {adjusted.value.discount > 0 ? <li>Discount {formatGhs(adjusted.value.discount)}</li> : null}
              <li className="font-medium">New total {formatGhs(adjusted.value.total)}</li>
            </ul>
          }
          metadata={{
            fingerprint,
            discount: adjusted.value.discount,
            total: adjusted.value.total,
            listTotal: priced.basket?.subtotal ?? 0,
          }}
          initialReason={adjustReason}
          onApproved={(grant) => {
            setApproval({ id: grant.approvalId, name: grant.approverName, fingerprint });
            setAdjustReason(grant.reason);
            setApprovalOpen(false);
          }}
          onClose={() => setApprovalOpen(false)}
        />
      ) : null}

      {picker ? (
        <div
          className="fixed inset-0 z-50 flex items-end justify-center bg-black/40 p-0 sm:items-center sm:p-6"
          role="dialog"
          aria-modal="true"
          aria-labelledby="till-picker-title"
          onClick={() => setPicker(null)}
        >
          <div
            className="admin-panel max-h-[80dvh] w-full max-w-lg overflow-y-auto p-4"
            onClick={(event) => event.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <h2 id="till-picker-title" className="text-lg leading-tight">
                {picker.name}
              </h2>
              <button
                type="button"
                onClick={() => setPicker(null)}
                className="inline-flex size-10 items-center justify-center text-muted hover:text-foreground"
                aria-label="Close"
              >
                <X className="size-5" aria-hidden />
              </button>
            </div>
            <p className="mt-1 text-sm text-muted">Pick a colour.</p>
            <ul className="mt-3 grid grid-cols-2 gap-2">
              {picker.variants.map((variant) => (
                <li key={variant.id}>
                  <button
                    type="button"
                    disabled={variant.available === 0}
                    onClick={() => {
                      add(picker, variant.id);
                      setPicker(null);
                    }}
                    className={cn(
                      "flex min-h-16 w-full flex-col justify-center border border-border px-3 py-2 text-left",
                      variant.available === 0 ? "cursor-not-allowed opacity-50" : "hover:border-accent/50",
                    )}
                  >
                    <span className="text-sm">{variant.name}</span>
                    <span className="text-xs text-muted">
                      {formatGhs(variant.priceOverride ?? priceOf(picker))} ·{" "}
                      {variant.available === 0 ? "sold out" : `${variant.available} left`}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          </div>
        </div>
      ) : null}
    </div>
  );
}
