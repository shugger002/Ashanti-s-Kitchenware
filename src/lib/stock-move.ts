const LABEL: Record<string, string> = {
  sale: "Sold",
  pos_sale: "Till sale",
  wholesale_sale: "Wholesale sale",
  restock: "Restock",
  return: "Customer return",
  damaged: "Damaged",
  adjustment: "Count fix",
  stock_count: "Shelf count",
  reservation: "Held for an online order",
  reservation_release: "Hold released",
  reversal: "Reversed",
  pos_sync: "Till sync",
};

export function stockMoveLabel(source: string) {
  return LABEL[source] ?? "Stock change";
}
