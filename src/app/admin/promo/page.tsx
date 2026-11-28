import Link from "next/link";
import { requirePermission } from "@/server/auth/authorize";
import { listAdminProducts } from "@/server/catalog/queries";
import { setPromoSectionAction } from "@/app/admin/promo/actions";
import { formatGhs } from "@/lib/money";
import { adminButton, AdminGlance, AdminPageHeader, AdminTable, EmptyState, MobileCards, StatusPill, Toolbar } from "@/components/admin/ui";
import { buttonClass } from "@/components/ui/button";
import { cn } from "@/lib/utils";

function listHref(q?: string, view?: string) {
  const params = new URLSearchParams();
  if (q?.trim()) params.set("q", q.trim());
  if (view) params.set("view", view);
  const query = params.toString();
  return query ? `/admin/promo?${query}` : "/admin/promo";
}

function ProductThumb({ name, imageUrl }: { name: string; imageUrl: string | null }) {
  if (imageUrl) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={imageUrl} alt="" className="size-14 shrink-0 bg-surface object-contain p-1" />
    );
  }
  return (
    <span className="flex size-14 shrink-0 items-center justify-center bg-surface text-center text-[10px] leading-tight text-muted">
      No photo
    </span>
  );
}

function PromoToggle({
  productId,
  inPromo,
  next,
}: {
  productId: string;
  inPromo: boolean;
  next: string;
}) {
  return (
    <form action={setPromoSectionAction}>
      <input type="hidden" name="productId" value={productId} />
      <input type="hidden" name="inPromo" value={inPromo ? "0" : "1"} />
      <input type="hidden" name="next" value={next} />
      <button className={adminButton()} type="submit">
        {inPromo ? "Remove from promo" : "Add to promo"}
      </button>
    </form>
  );
}

export default async function PromoDeskPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; view?: string }>;
}) {
  const params = await searchParams;
  const q = params.q;
  const view = params.view === "in" || params.view === "out" || params.view === "all" ? params.view : "";
  const [, items] = await Promise.all([requirePermission("products.write"), listAdminProducts({ q, shop: "on" })]);
  const inSection = items.filter((item) => item.isPromo);
  const showingIn = !view && !q?.trim() && inSection.length > 0;
  const displayed =
    view === "in" || showingIn
      ? items.filter((item) => item.isPromo)
      : view === "out"
        ? items.filter((item) => !item.isPromo)
        : items;

  const next = listHref(q, view);
  const chips = [
    { href: listHref(q, "in"), label: "In the section", active: view === "in" || showingIn },
    { href: listHref(q, "out"), label: "Not in the section", active: view === "out" },
    { href: listHref(q, "all"), label: "On the shop", active: view === "all" || (!view && !showingIn) },
  ];

  return (
    <div>
      <AdminPageHeader
        title="Promo"
        description="Choose which pieces appear in the shop promo section. The price stays the same unless you set a sale on Discounts."
        action={
          <Link href="/promo" className={buttonClass("secondary", "h-12 min-h-12 w-full sm:w-auto")}>
            View the shop promo
          </Link>
        }
      />
      {items.length > 0 ? (
        <AdminGlance
          items={[
            { href: listHref(undefined, "in"), label: "In the section", value: inSection.length },
            { href: listHref(undefined, "all"), label: "On the shop", value: items.length },
          ]}
        />
      ) : null}
      <Toolbar>
        <form method="get" className="flex w-full flex-col gap-2 sm:flex-row sm:items-center">
          {view ? <input type="hidden" name="view" value={view} /> : null}
          <label htmlFor="promo-section-q" className="sr-only">
            Search products
          </label>
          <input id="promo-section-q" name="q" defaultValue={q} placeholder="Search name or code" className="input w-full sm:max-w-sm" />
          <button className={adminButton()} type="submit">
            Search
          </button>
        </form>
      </Toolbar>
      <div className="mt-3 flex flex-wrap gap-2">
        {chips.map((chip) => (
          <Link
            key={chip.label}
            href={chip.href}
            className={cn(
              buttonClass("ghost", "h-10 min-h-10 px-3 text-sm"),
              chip.active && "bg-foreground text-background hover:bg-foreground",
            )}
          >
            {chip.label}
          </Link>
        ))}
      </div>
      {items.length === 0 ? (
        <div className="mt-6">
          <EmptyState
            title="No products on the shop"
            body="Publish a piece first, then add it to the promo section."
            action={
              <Link href="/admin/products/new" className={adminButton()}>
                Add product
              </Link>
            }
          />
        </div>
      ) : displayed.length === 0 ? (
        <div className="mt-6">
          <EmptyState title="Nothing in this list" body="Try another filter, or add a piece from On the shop." />
        </div>
      ) : (
        <>
          <MobileCards className="mt-6">
            {displayed.map((product) => (
              <li key={product.id} className="admin-panel p-4">
                <div className="flex gap-3">
                  <ProductThumb name={product.name} imageUrl={product.imageUrl} />
                  <div className="min-w-0 flex-1">
                    <Link href={`/admin/products/${product.id}`} className="font-medium">
                      {product.name}
                    </Link>
                    <p className="mt-0.5 text-xs text-muted">{product.sku}</p>
                    <p className="mt-2 font-serif tabular-nums">{formatGhs(Number(product.salePrice ?? product.price))}</p>
                    <div className="mt-2">
                      <StatusPill
                        value={product.isPromo ? "In the promo section" : "Not in the section"}
                        tone={product.isPromo ? "ok" : "muted"}
                      />
                    </div>
                  </div>
                </div>
                <div className="mt-4">
                  <PromoToggle productId={product.id} inPromo={product.isPromo} next={next} />
                </div>
              </li>
            ))}
          </MobileCards>
          <AdminTable className="mt-6">
            <thead>
              <tr className="border-b border-border bg-surface text-xs text-muted">
                <th className="px-4 py-3 font-medium">Photo</th>
                <th className="px-4 py-3 font-medium">Name</th>
                <th className="px-4 py-3 font-medium">Price</th>
                <th className="px-4 py-3 font-medium">Promo</th>
              </tr>
            </thead>
            <tbody>
              {displayed.map((product) => (
                <tr key={product.id} className="border-b border-border align-top last:border-0">
                  <td className="px-4 py-3">
                    <ProductThumb name={product.name} imageUrl={product.imageUrl} />
                  </td>
                  <td className="px-4 py-3">
                    <Link href={`/admin/products/${product.id}`} className="font-medium">
                      {product.name}
                    </Link>
                    <p className="mt-0.5 text-xs text-muted">{product.sku}</p>
                  </td>
                  <td className="px-4 py-3 font-serif tabular-nums">{formatGhs(Number(product.salePrice ?? product.price))}</td>
                  <td className="px-4 py-3">
                    <StatusPill
                      value={product.isPromo ? "In the promo section" : "Not in the section"}
                      tone={product.isPromo ? "ok" : "muted"}
                    />
                    <div className="mt-3">
                      <PromoToggle productId={product.id} inPromo={product.isPromo} next={next} />
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </AdminTable>
        </>
      )}
    </div>
  );
}
