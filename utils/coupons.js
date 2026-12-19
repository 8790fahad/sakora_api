const { planLabel } = require("./plans");

const BUILTIN_COUPONS = [
  { code: "SUITE6M", percent: 50, plan: "business", months: 6 },
  { code: "SUITE1Y", percent: 50, plan: "business", months: 12 },
];

// Extra codes live in BILLING_COUPONS.
// CODE:percent or CODE:percent:plan:months. 100 skips Squad.
const loadCoupons = () => {
  const coupons = new Map();
  const add = ({ code, percent, plan, months }) => {
    if (!code || !Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return;
    }
    const term = Number(months);
    coupons.set(String(code).trim().toUpperCase(), {
      percent,
      plan: plan ? String(plan).trim().toLowerCase() : null,
      months: Number.isFinite(term) && term > 0 ? term : null,
    });
  };

  BUILTIN_COUPONS.forEach(add);
  const raw = process.env.BILLING_COUPONS || "";
  for (const part of raw.split(",")) {
    if (!part.trim()) continue;
    const [code, percentText, plan, monthsText] = part
      .split(":")
      .map((value) => value.trim());
    add({
      code,
      percent: Number(percentText),
      plan,
      months: monthsText,
    });
  }
  return coupons;
};

const lookupCoupon = (code, { plan, months } = {}) => {
  const key = String(code || "").trim().toUpperCase();
  if (!key) return null;
  const found = loadCoupons().get(key);
  if (!found) return null;
  const planKey = String(plan || "").trim().toLowerCase();
  const term = Number(months);
  const wrongPlan = found.plan && planKey && found.plan !== planKey;
  const wrongTerm = found.months && term && found.months !== term;
  if (wrongPlan || wrongTerm) {
    const planText = found.plan ? `the ${planLabel(found.plan)} plan` : "";
    const termText = found.months === 12
      ? "1 year"
      : `${found.months} ${found.months === 1 ? "month" : "months"}`;
    const restriction = [planText, found.months && termText].filter(Boolean).join(" for ");
    return {
      error: `This coupon is only for ${restriction}.`,
    };
  }
  return { code: key, ...found };
};

const priceAfterCoupon = (listPrice, coupon) => {
  const price = Math.round(Number(listPrice) || 0);
  if (!coupon) return { amount: price, discount: 0 };
  const discount = Math.round((price * coupon.percent) / 100);
  return {
    amount: Math.max(0, price - discount),
    discount,
    code: coupon.code,
    percent: coupon.percent,
  };
};

module.exports = { lookupCoupon, priceAfterCoupon };
