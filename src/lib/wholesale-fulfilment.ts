export const WHOLESALE_FULFILMENTS = ["take_now", "pickup", "delivery"] as const;
export type WholesaleFulfilment = (typeof WHOLESALE_FULFILMENTS)[number];

export const FULFILMENT_LABEL: Record<WholesaleFulfilment, string> = {
  take_now: "Taken now",
  pickup: "Shop pickup",
  delivery: "Bulk delivery",
};

export type WholesaleDeliveryInput = {
  recipientName?: string | null;
  recipientPhone?: string | null;
  addressLine1?: string | null;
  addressLine2?: string | null;
  city?: string | null;
  region?: string | null;
  instructions?: string | null;
  requestedDate?: string | null;
  fee?: number | null;
};

export type CleanFulfilment = {
  fulfilment: WholesaleFulfilment;
  fee: number;
  pickupNote: string | null;
  delivery: {
    recipientName: string;
    recipientPhone: string;
    addressLine1: string;
    addressLine2: string | null;
    city: string;
    region: string | null;
    instructions: string | null;
    requestedDate: string | null;
  } | null;
};

function clip(value: string | null | undefined, max: number) {
  const text = String(value ?? "").trim().replace(/\s+/g, " ");
  return text ? text.slice(0, max) : "";
}

/** Checks a wholesale fulfilment choice. The fee is in cedis and is zero unless this is a delivery. */
export function cleanFulfilment(input: {
  fulfilment?: string | null;
  pickupNote?: string | null;
  delivery?: WholesaleDeliveryInput | null;
}): CleanFulfilment {
  const fulfilment = (WHOLESALE_FULFILMENTS as readonly string[]).includes(String(input.fulfilment))
    ? (input.fulfilment as WholesaleFulfilment)
    : input.fulfilment
      ? null
      : "take_now";
  if (!fulfilment) throw new Error("Choose taken now, shop pickup, or bulk delivery.");

  if (fulfilment !== "delivery") {
    const note = clip(input.pickupNote, 300);
    return { fulfilment, fee: 0, pickupNote: fulfilment === "pickup" && note ? note : null, delivery: null };
  }

  const delivery = input.delivery ?? {};
  const recipientName = clip(delivery.recipientName, 120);
  const recipientPhone = clip(delivery.recipientPhone, 30);
  const addressLine1 = clip(delivery.addressLine1, 200);
  const city = clip(delivery.city, 80);
  const digits = recipientPhone.replace(/\D/g, "");
  const fee = Number(delivery.fee ?? 0);
  if (!recipientName) throw new Error("Enter who receives the delivery.");
  if (digits.length < 9) throw new Error("Enter a phone number for the delivery.");
  if (!addressLine1 || !city) throw new Error("Enter the delivery street and city.");
  if (!Number.isFinite(fee) || fee < 0) throw new Error("Enter the delivery fee, or 0.");
  if (fee > 10_000) throw new Error("Check the delivery fee. It looks too large.");
  const requested = clip(delivery.requestedDate, 10);
  if (requested && !/^\d{4}-\d{2}-\d{2}$/.test(requested)) throw new Error("Enter the delivery date as a day.");
  return {
    fulfilment,
    fee: Math.round(fee * 100) / 100,
    pickupNote: null,
    delivery: {
      recipientName,
      recipientPhone,
      addressLine1,
      addressLine2: clip(delivery.addressLine2, 200) || null,
      city,
      region: clip(delivery.region, 80) || null,
      instructions: clip(delivery.instructions, 300) || null,
      requestedDate: requested || null,
    },
  };
}
