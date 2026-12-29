import test from "node:test";
import assert from "node:assert/strict";
import { mapOrderEvent, razorpayConfig } from "../api/_lib/razorpay.js";

const prices = { developer: 199, pro: 499 };
const body = (order = {}, notes = {}) => ({
  event: "order.paid",
  created_at: 1_800_000_000,
  payload: {
    order: {
      entity: {
        id: "order_ABC123456",
        currency: "INR",
        amount_paid: 19900,
        notes: { user_id: "11111111-1111-4111-8111-111111111111", plan: "developer", one_time: "1", ...notes },
        ...order,
      },
    },
  },
});

test("a paid one-time order grants 30 days", () => {
  const r = mapOrderEvent(body(), "evt_1", prices);
  assert.equal(r.kind, "event");
  assert.equal(r.event.plan, "developer");
  assert.equal(Date.parse(r.event.currentPeriodEnd), (1_800_000_000 + 30 * 86400) * 1000);
});

test("short payments and foreign orders grant nothing", () => {
  assert.equal(mapOrderEvent(body({ amount_paid: 100 }), "evt_2", prices).kind, "invalid");
  assert.equal(mapOrderEvent(body({}, { plan: "pro" }), "evt_3", prices).kind, "invalid");
  assert.equal(mapOrderEvent(body({}, { one_time: undefined }), "evt_4", prices).kind, "ignore");
});

test("one-time selling is opt-in", () => {
  assert.equal(razorpayConfig({}).oneTime, false);
  assert.equal(razorpayConfig({ RAZORPAY_ONE_TIME: "1" }).oneTime, true);
});
