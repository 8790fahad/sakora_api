const assert = require("node:assert/strict");
const { test } = require("node:test");
const { once } = require("node:events");
const express = require("express");
const moment = require("moment");
const { PLANS, quoteTerm } = require("./utils/plans");

test("six-month plans charge six standard months", () => {
  for (const [key, total] of Object.entries({ starter: 24000, growth: 72000, business: 120000 })) {
    const quote = quoteTerm(PLANS[key], 6);
    assert.equal(quote.amount, total);
    assert.equal(quote.perMonth, PLANS[key].price);
    assert.equal(quote.label, "6 months");
  }
});

// Opt in with RUN_BILLING_DB_TESTS=1 against the local development database.
test("save, reopen, and settle a subscription invoice exactly once", {
  skip: process.env.RUN_BILLING_DB_TESTS !== "1",
}, async (t) => {
  const db = require("./models");
  assert.equal(process.env.NODE_ENV || "development", "development");
  assert.ok(["localhost", "127.0.0.1", "::1"].includes(db.sequelize.config.host));
  const tx = await db.sequelize.transaction();
  t.after(async () => {
    t.mock.restoreAll();
    await tx.rollback();
    await db.sequelize.close();
  });
  // Route reads and writes share one rollback-only transaction, including verification.
  const query = db.sequelize.query.bind(db.sequelize);
  t.mock.method(db.sequelize, "query", (sql, options) => query(sql, { ...options, transaction: tx }));
  t.mock.method(db.sequelize, "transaction", (callback) => callback(tx));

  const business = await db.Business.create({ name: "Invoice test" });
  const other = await db.Business.create({ name: "Other invoice test" });
  const user = { businessId: business.id, email: "billing@example.com", role: "owner" };
  t.mock.method(require("./middleware/auth"), "authenticate", (req, res, next) => {
    req.user = user;
    next();
  });
  const notify = t.mock.method(require("./services/notify"), "notifySubscription", async () => {});
  const squad = require("./services/squad");
  t.mock.method(squad, "isConfigured", () => true);
  t.mock.method(squad, "verifyWebhookSignature", () => true);
  const initiate = t.mock.method(squad, "initiatePayment", async ({ transactionRef }) => ({
    transaction_ref: transactionRef,
    checkout_url: `https://sandbox-pay.squadco.com/checkout/${transactionRef}`,
  }));
  let amountPaid = 100000;
  t.mock.method(squad, "verifyPayment", async (reference) => ({
    transaction_status: "Success", transaction_amount: amountPaid,
    transaction_ref: reference, currency: "NGN",
  }));
  process.env.BILLING_COUPONS = "HALF:50:business:12,ALL:100";
  const app = express();
  app.use(express.json(), require("./routes/subscriptions"));
  app.use("/payments", require("./routes/payments"));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server.close());
  await once(server, "listening");
  const request = async (path, body, expected = 200) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/${path}`, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const json = await response.json();
    assert.equal(response.status, expected, JSON.stringify(json));
    return json.data;
  };

  const order = { plan: "business", months: 12, coupon: "HALF", amount: 1 };
  await request("invoices", { ...order, coupon: "ALL" }, 400);
  await request("invoices", { ...order, months: 5 }, 400);
  const invoice = await request("invoices", order);
  assert.equal(invoice.amount, 100000);
  assert.equal(invoice.status, "unpaid");
  assert.equal((await request("invoices", order)).id, invoice.id);
  assert.equal((await request("invoices"))[0].number, invoice.number);
  assert.equal((await request("plans")).current.plan, "free");
  assert.equal(initiate.mock.callCount(), 0);
  assert.equal(await db.Payment.count({ where: { businessId: business.id } }), 0);

  const pay = { invoiceId: invoice.id, plan: "starter", months: 1, amount: 1 };
  user.role = "staff";
  await request("invoices", undefined, 403);
  await request("receipts", undefined, 403);
  await request("invoices", order, 403);
  await request("checkout", pay, 403);
  user.role = "owner";
  user.businessId = other.id;
  assert.deepEqual(await request("invoices"), []);
  await request("checkout", pay, 409);
  user.businessId = business.id;

  process.env.BILLING_COUPONS = "ALL:100";
  const { payment } = await request("checkout", {
    ...pay, hosted: true, callbackUrl: "http://localhost:5173/billing",
  });
  assert.equal(payment.amount, 100000);
  assert.equal(payment.checkoutUrl, `https://sandbox-pay.squadco.com/checkout/${payment.reference}`);
  assert.equal((await request("invoices"))[0].paymentReference, payment.reference);
  assert.equal((await request("checkout", pay)).payment.reference, payment.reference);
  assert.equal(initiate.mock.callCount(), 1);
  assert.equal(initiate.mock.calls[0].arguments[0].amount, 100000);
  assert.equal(initiate.mock.calls[0].arguments[0].callbackUrl, undefined);
  assert.equal(initiate.mock.calls[0].arguments[0].metadata.invoiceNumber, invoice.number);
  await request("verify", { reference: payment.reference }, 400);
  const webhook = {
    Body: { transaction_ref: payment.reference, transaction_status: "Success", amount: amountPaid },
  };
  await request("payments/webhook", webhook, 400);
  assert.equal((await request("invoices"))[0].status, "unpaid");
  assert.deepEqual(await request("receipts"), []);
  amountPaid = 10000000;
  const verified = await request("verify", { reference: payment.reference });
  assert.equal(verified.plan, "business");
  const paidExpiry = (await request("plans")).current.expiry;
  assert.ok(paidExpiry);
  assert.equal((await request("invoices"))[0].status, "paid");
  const [receipt] = await request("receipts");
  assert.match(receipt.number, /^RCT-[A-F0-9]{16}$/);
  assert.equal(receipt.paymentReference, payment.reference);
  assert.equal(receipt.invoiceNumber, invoice.number);
  assert.equal(receipt.billedTo, business.name);
  assert.equal(receipt.amount, 100000);
  assert.ok(receipt.paidAt);
  assert.equal(receipt.provider, "Squad");
  user.businessId = other.id;
  assert.deepEqual(await request("receipts"), []);
  user.businessId = business.id;
  await request("checkout", pay, 409);
  webhook.Body.amount = amountPaid;
  await request("payments/webhook", webhook);
  assert.equal((await request("plans")).current.expiry, paidExpiry);
  assert.equal(notify.mock.callCount(), 1);
  assert.deepEqual(await request("receipts"), [receipt]);

  const direct = await request("checkout", { plan: "starter", months: 48 });
  assert.equal(direct.payment.amount, 128000);
  assert.equal((await request("invoices")).length, 1);

  const offer = { plan: "business", months: 6, coupon: "suite6m" };
  await request("invoices", { ...offer, months: 12 }, 400);
  await request("invoices", { ...offer, plan: "growth" }, 400);
  const quote = await request("quote", offer);
  assert.equal(quote.amount, 60000);
  assert.equal(quote.discount, 60000);
  const regular = await request("invoices", { plan: "business", months: 6 });
  assert.equal(regular.amount, 120000);
  const halfYear = await request("invoices", offer);
  assert.notEqual(halfYear.id, regular.id);
  assert.equal(halfYear.coupon, "SUITE6M");
  assert.equal(halfYear.termAmount, 120000);
  assert.equal(halfYear.amount, 60000);
  assert.equal(halfYear.months, 6);
  assert.equal((await request("invoices", offer)).id, halfYear.id);
  const renewal = await request("checkout", { invoiceId: halfYear.id, hosted: true });
  assert.equal(renewal.payment.amount, 60000);
  assert.equal(initiate.mock.calls.at(-1).arguments[0].amount, 60000);
  assert.equal(initiate.mock.calls.at(-1).arguments[0].metadata.months, 6);
  amountPaid = 6000000;
  await request("verify", { reference: renewal.payment.reference });
  assert.equal((await request("plans")).current.expiry, moment.utc(paidExpiry).add(6, "months").toISOString());
  const discounted = (await request("receipts")).find((item) => item.invoiceNumber === halfYear.number);
  assert.equal(discounted.amount, 60000);
  assert.equal(discounted.coupon, "SUITE6M");
  assert.equal(discounted.months, 6);
  assert.ok(new Date(discounted.paidAt) < new Date(paidExpiry));

  await request("payments/webhook", {
    Body: { transaction_ref: direct.payment.reference, transaction_status: "Success", amount: 12800000 },
  });
  const directReceipt = (await request("receipts")).find((item) => item.paymentReference === direct.payment.reference);
  assert.equal(directReceipt.invoiceNumber, null);
  assert.equal(directReceipt.amount, 128000);
  assert.equal(directReceipt.billedTo, business.name);

  const free = await request("checkout", { ...order, coupon: "ALL" });
  assert.equal(free.activated, true);
  assert.equal((await request("receipts")).length, 3);
});
