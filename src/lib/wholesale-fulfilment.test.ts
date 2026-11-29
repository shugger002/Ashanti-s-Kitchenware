import assert from "node:assert/strict";
import test from "node:test";
import { cleanFulfilment } from "./wholesale-fulfilment";

test("a walk-out and a pickup carry no delivery fee", () => {
  assert.deepEqual(cleanFulfilment({}), { fulfilment: "take_now", fee: 0, pickupNote: null, delivery: null });
  const pickup = cleanFulfilment({ fulfilment: "pickup", pickupNote: "  Yaw  from  the yard " });
  assert.equal(pickup.fulfilment, "pickup");
  assert.equal(pickup.fee, 0);
  assert.equal(pickup.pickupNote, "Yaw from the yard");
  assert.equal(pickup.delivery, null);
});

test("a delivery needs a person, a phone, a street and a city", () => {
  assert.throws(() => cleanFulfilment({ fulfilment: "delivery", delivery: { recipientName: "Ama" } }), /phone number/);
  assert.throws(
    () =>
      cleanFulfilment({
        fulfilment: "delivery",
        delivery: { recipientName: "Ama", recipientPhone: "0244000000" },
      }),
    /street and city/,
  );
  const delivery = cleanFulfilment({
    fulfilment: "delivery",
    delivery: {
      recipientName: "Ama",
      recipientPhone: "024 400 0000",
      addressLine1: "12 Ring Road",
      city: "Accra",
      fee: 15,
      requestedDate: "2026-12-01",
    },
  });
  assert.equal(delivery.fee, 15);
  assert.equal(delivery.delivery?.city, "Accra");
  assert.equal(delivery.delivery?.requestedDate, "2026-12-01");
});

test("an unknown way of sending the goods is refused", () => {
  assert.throws(() => cleanFulfilment({ fulfilment: "courier" }), /taken now, shop pickup, or bulk delivery/);
});
