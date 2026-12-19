const assert = require("node:assert/strict");
const { PLANS, quoteTerm } = require("./utils/plans");
const { lookupCoupon, priceAfterCoupon } = require("./utils/coupons");

function priced(body) {
  const plan = PLANS[body.plan];
  const quote = plan ? quoteTerm(plan, body.months) : null;
  if (!plan || !quote) return { error: "Select a plan and a billing period" };
  const couponCode = String(body.coupon || "").trim();
  const coupon = couponCode
    ? lookupCoupon(couponCode, { plan: plan.key, months: quote.months })
    : null;
  if (couponCode && !coupon) return { error: "That coupon is not valid" };
  if (coupon?.error) return { error: coupon.error };
  const next = priceAfterCoupon(quote.amount, coupon);
  return { amount: next.amount, discount: next.discount || 0, list: quote.amount };
}

const halfYear = { plan: "business", months: 6, coupon: " suite6m " };
assert.deepEqual(priced(halfYear), { list: 120000, discount: 60000, amount: 60000 });
assert.equal(priced({ ...halfYear, coupon: "" }).amount, 120000);
for (const plan of ["starter", "growth"]) {
  assert.equal(priced({ ...halfYear, plan }).error, "This coupon is only for the Business plan for 6 months.");
}
for (const months of [1, 12, 24, 48]) {
  assert.equal(priced({ ...halfYear, months }).error, "This coupon is only for the Business plan for 6 months.");
}

const businessYear = priced({ plan: "business", months: 12, coupon: "SUITE1Y" });
assert.equal(businessYear.list, 200000);
assert.equal(businessYear.amount, 100000);
assert.equal(businessYear.discount, 100000);

assert.equal(priced({ plan: "business", months: 12, coupon: "suite1y" }).amount, 100000);
assert.equal(priced({ plan: "business", months: 12 }).amount, 200000);

assert.equal(
  priced({ plan: "growth", months: 12, coupon: "SUITE1Y" }).error,
  "This coupon is only for the Business plan for 1 year."
);
assert.equal(
  priced({ plan: "starter", months: 12, coupon: "SUITE1Y" }).error,
  "This coupon is only for the Business plan for 1 year."
);
assert.equal(
  priced({ plan: "business", months: 1, coupon: "SUITE1Y" }).error,
  "This coupon is only for the Business plan for 1 year."
);
assert.equal(
  priced({ plan: "business", months: 24, coupon: "SUITE1Y" }).error,
  "This coupon is only for the Business plan for 1 year."
);
assert.equal(
  priced({ plan: "business", months: 12, coupon: "NOPE" }).error,
  "That coupon is not valid"
);

console.log("coupon tests passed");
