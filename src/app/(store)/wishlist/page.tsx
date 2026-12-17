"use client";

import Link from "next/link";
import { useEffect, useSyncExternalStore } from "react";
import { useAfterHydrate, useCart } from "@/components/store/cart-provider";
import {
  getServerWishlist,
  getWishlist,
  hydrateWishlist,
  removeWishlist,
  subscribeWishlist,
} from "@/components/store/wishlist-store";
import { formatGhs } from "@/lib/money";
import { buttonClass } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";

export default function WishlistPage() {
  const items = useSyncExternalStore(subscribeWishlist, getWishlist, getServerWishlist);
  const { add } = useCart();
  const live = useAfterHydrate();
  useEffect(() => {
    hydrateWishlist();
  }, []);

  return (
    <div className="mx-auto max-w-4xl px-4 py-6 pb-24 lg:px-8 lg:py-12 lg:pb-12">
      <h1 className="text-3xl md:text-4xl">Wishlist</h1>
      <p className="mt-2 text-sm text-muted">Saved on this device. Sign in is not required.</p>
      {!live ? (
        <ul className="mt-10 divide-y divide-border" aria-busy="true" aria-label="Loading saved items">
          {Array.from({ length: 3 }, (_, index) => (
            <li key={index} className="flex gap-4 py-5">
              <Skeleton className="h-20 w-20 shrink-0 rounded-2xl" />
              <div className="min-w-0 flex-1">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="mt-3 h-4 w-24" />
              </div>
            </li>
          ))}
        </ul>
      ) : items.length === 0 ? (
        <p className="mt-10 text-muted">
          Nothing saved yet.{" "}
          <Link href="/shop" className="text-accent">
            Browse the shop
          </Link>
        </p>
      ) : (
        <ul className="mt-10 divide-y divide-border">
          {items.map((item) => (
            <li key={item.productId} className="flex flex-col gap-3 py-5 sm:flex-row sm:flex-wrap sm:items-center sm:gap-4">
              <div className="flex min-w-0 flex-1 items-center gap-4">
                {item.imageUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={item.imageUrl} alt="" className="aspect-[4/3] h-20 w-auto shrink-0 rounded-2xl object-cover" />
                ) : null}
                <div className="min-w-0 flex-1">
                  <Link href={`/products/${item.slug}`} className="font-medium">
                    {item.name}
                  </Link>
                  <p className="price">{formatGhs(item.unitPrice)}</p>
                </div>
              </div>
              <div className="flex w-full gap-2 sm:w-auto">
                <button
                  type="button"
                  className={buttonClass("primary", "h-11 min-h-11 flex-1 sm:flex-none")}
                  onClick={() =>
                    add(
                      {
                        productId: item.productId,
                        variantId: null,
                        slug: item.slug,
                        name: item.name,
                        sku: item.productId,
                        unitPrice: item.unitPrice,
                        imageUrl: item.imageUrl,
                      },
                      1,
                    )
                  }
                >
                  Add to cart
                </button>
                <button type="button" className="min-h-11 px-3 text-sm text-muted" onClick={() => removeWishlist(item.productId)}>
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
