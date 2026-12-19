const express = require("express");
const { randomBytes } = require("node:crypto");
const moment = require("moment");
const db = require("../models");
const { authenticate, requirePermission } = require("../middleware/auth");
const squad = require("../services/squad");
const { activateSubscription, readMeta } = require("../services/orders");
const { notifySubscription } = require("../services/notify");
const { errorResponse, successResponse } = require("../utils/helpers");
const { isOriginAllowed } = require("../utils/origins");
const { PLANS, BILLING_TERMS, quoteTerm, planLabel, planPeriodMonths } = require("../utils/plans");
const { lookupCoupon, priceAfterCoupon } = require("../utils/coupons");

const router = express.Router();

const billingReturnUrl = (requested, reference) => {
  const fallback = `${squad.FRONTEND_URL}/billing?ref=${encodeURIComponent(reference)}`;
  if (!requested) return fallback;
  try {
    const url = new URL(String(requested));
    if (!isOriginAllowed(url.origin) || url.pathname !== "/billing") {
      return fallback;
    }
    url.searchParams.set("ref", reference);
    url.hash = "";
    return url.toString();
  } catch (error) {
    return fallback;
  }
};

router.get("/plans", authenticate, async (req, res) => {
  const business = await db.Business.findByPk(req.user.businessId);
  const latest = await db.Subscription.findOne({
    where: { businessId: business.id, status: { [db.Sequelize.Op.ne]: "pending" } },
    order: [["updatedAt", "DESC"]],
  });

  res.json(
    successResponse("Subscription plans", {
      terms: BILLING_TERMS.map((term) => ({
        months: term.months,
        label: term.label,
        bestValue: Boolean(term.bestValue),
      })),
      plans: Object.values(PLANS).map((plan) => ({
        ...plan,
        quotes: BILLING_TERMS.map((term) => quoteTerm(plan, term.months)),
      })),
      current: {
        plan: business.subscriptionPlan,
        planName: planLabel(business.subscriptionPlan),
        expiry: business.subscriptionExpiry,
        status: latest?.status || "active",
        amount: latest?.status === "active" ? parseFloat(latest.amount) : null,
      },
      provider: {
        name: "Squad",
        configured: squad.isConfigured(),
      },
    })
  );
});

const pricedCheckout = (body) => {
  const plan = Object.hasOwn(PLANS, body.plan) ? PLANS[body.plan] : null;
  const quote = plan ? quoteTerm(plan, body.months) : null;
  if (!plan || !quote) return { error: "Select a plan and a billing period" };
  const couponCode = String(body.coupon || "").trim();
  const coupon = couponCode
    ? lookupCoupon(couponCode, { plan: plan.key, months: quote.months })
    : null;
  if (couponCode && !coupon) return { error: "That coupon is not valid" };
  if (coupon?.error) return { error: coupon.error };
  const priced = priceAfterCoupon(quote.amount, coupon);
  return { plan, quote, coupon, priced };
};

const subscriptionDetails = ({ plan, quote, coupon, priced }) => ({
  plan: plan.key,
  status: "pending",
  amount: priced.amount,
  currency: "NGN",
  metadata: {
    interval: quote.months === 12 ? "year" : "month",
    months: quote.months,
    listPrice: quote.listPrice,
    termAmount: quote.amount,
    ...(coupon ? { coupon: coupon.code, couponPercent: coupon.percent } : {}),
  },
});

// Only explicitly saved invoices belong here, not abandoned pay-now checkouts.
const invoiceFilter = (businessId) => ({
  businessId,
  metadata: { invoiceNumber: { [db.Sequelize.Op.like]: "INV-%" } },
});

const invoiceSummary = (subscription) => {
  const meta = readMeta(subscription.metadata);
  return {
    id: subscription.id,
    number: meta.invoiceNumber,
    billedTo: meta.billedTo,
    createdAt: subscription.createdAt,
    status: subscription.currentPeriodStart ? "paid" : "unpaid",
    paymentReference: subscription.status === "pending" ? subscription.paymentReference : null,
    plan: subscription.plan,
    planName: planLabel(subscription.plan),
    months: meta.months,
    listPrice: meta.listPrice,
    termAmount: meta.termAmount,
    coupon: meta.coupon,
    amount: Number(subscription.amount),
    currency: subscription.currency,
  };
};

router.get("/invoices", authenticate, requirePermission("billing.manage"), async (req, res) => {
  try {
    const invoices = await db.Subscription.findAll({
      where: invoiceFilter(req.user.businessId),
      order: [["createdAt", "DESC"]],
    });
    res.json(successResponse("Subscription invoices", invoices.map(invoiceSummary)));
  } catch (error) {
    res.status(500).json(errorResponse("Could not load invoices", error.message));
  }
});

router.get("/receipts", authenticate, requirePermission("billing.manage"), async (req, res) => {
  try {
    const { businessId } = req.user;
    const { Op } = db.Sequelize;
    const payments = await db.Payment.findAll({
      where: {
        businessId,
        referenceType: "subscription",
        provider: "squad",
        status: "success",
        amount: { [Op.gt]: 0 },
        paidAt: { [Op.ne]: null },
      },
      order: [["paidAt", "DESC"]],
    });
    const subscriptions = await db.Subscription.findAll({
      where: { businessId, id: payments.map((payment) => payment.referenceId) },
    });
    const byId = new Map(subscriptions.map((item) => [item.id, item]));
    const receipts = [];
    for (const payment of payments) {
      const subscription = byId.get(payment.referenceId);
      const paymentMeta = readMeta(payment.metadata);
      if (
        !subscription?.currentPeriodStart || paymentMeta.mock ||
        subscription.paymentReference !== payment.providerReference ||
        subscription.currency !== payment.currency ||
        Number(subscription.amount) !== Number(payment.amount)
      ) continue;

      // A renewal can start in the future. Use settlement time, not the plan start date.
      const meta = readMeta(subscription.metadata);
      const amount = Number(payment.amount);
      receipts.push({
        number: `RCT-${payment.id.replace(/-/g, "").slice(0, 16).toUpperCase()}`,
        invoiceNumber: meta.invoiceNumber || null,
        billedTo: meta.billedTo || req.user.business?.name,
        paidAt: payment.paidAt,
        paymentReference: payment.providerReference,
        provider: "Squad",
        planName: planLabel(subscription.plan),
        months: meta.months || paymentMeta.months || planPeriodMonths(meta.interval),
        listPrice: meta.listPrice ?? amount,
        termAmount: meta.termAmount ?? amount,
        coupon: meta.coupon,
        amount,
        currency: payment.currency,
      });
    }
    res.json(successResponse("Subscription receipts", receipts));
  } catch (error) {
    res.status(500).json(errorResponse("Could not load payment receipts", error.message));
  }
});

router.post("/invoices", authenticate, requirePermission("billing.manage"), async (req, res) => {
  try {
    const result = pricedCheckout(req.body);
    if (result.error) return res.status(400).json(errorResponse(result.error));
    const details = subscriptionDetails(result);
    if (details.amount === 0) {
      return res.status(400).json(errorResponse("No payment is due. Continue to activate your plan."));
    }
    const businessId = req.user.businessId;
    const invoice = await db.sequelize.transaction(async (transaction) => {
      // Serialize saves for this business so retries return the same unpaid invoice.
      const business = await db.Business.findByPk(businessId, {
        transaction,
        lock: transaction.LOCK.UPDATE,
      });
      const pending = await db.Subscription.findAll({
        where: {
          ...invoiceFilter(businessId),
          status: "pending",
          plan: details.plan,
          amount: details.amount,
        },
        transaction,
      });
      const existing = pending.find((item) => {
        const meta = readMeta(item.metadata);
        return meta.months === details.metadata.months && meta.coupon === details.metadata.coupon;
      });
      if (existing) return existing;
      return db.Subscription.create({
        ...details,
        businessId,
        metadata: {
          ...details.metadata,
          invoiceNumber: `INV-${randomBytes(6).toString("hex").toUpperCase()}`,
          billedTo: business.name,
        },
      }, { transaction });
    });
    res.json(successResponse("Invoice saved", invoiceSummary(invoice)));
  } catch (error) {
    res.status(500).json(errorResponse("Could not save invoice", error.message));
  }
});

router.post("/quote", authenticate, (req, res) => {
  const result = pricedCheckout(req.body);
  if (result.error) {
    return res.status(400).json(errorResponse(result.error));
  }
  res.json(
    successResponse("Billing quote", {
      plan: result.plan.key,
      months: result.quote.months,
      label: result.quote.label,
      listPrice: result.quote.listPrice,
      save: result.quote.save,
      percentOff: result.quote.percentOff,
      perMonth: result.quote.perMonth,
      amount: result.priced.amount,
      discount: result.priced.discount || 0,
      coupon: result.coupon?.code || null,
      couponPercent: result.coupon?.percent || null,
    })
  );
});

const startPayment = async (subscription, req, email, transaction) => {
  const { businessId, plan, currency } = subscription;
  const { interval, months, listPrice, coupon, couponPercent, invoiceNumber } = readMeta(subscription.metadata);
  const hosted = invoiceNumber && req.body.hosted === true;
  if (hosted && !squad.isConfigured()) {
    throw Object.assign(new Error("Configure Squad before generating a payment QR code"), { status: 400 });
  }
  const amount = Number(subscription.amount);
  const customerName = `${req.user.firstName} ${req.user.lastName}`;
  const paymentDetails = {
    businessId,
    referenceType: "subscription",
    referenceId: subscription.id,
    provider: "squad",
    status: "pending",
  };
  // An invoice can be reopened after leaving Squad. Resume the same payment.
  let payment = transaction && await db.Payment.findOne({ where: paymentDetails, transaction });
  if (payment && squad.isConfigured() && readMeta(payment.metadata).mock) {
    await payment.update({ status: "failed" }, { transaction });
    payment = null;
  }
  let publicKey = squad.SQUAD_PUBLIC_KEY;
  if (!payment) {
    const reference = invoiceNumber ? `SUB${randomBytes(10).toString("hex")}` : subscription.paymentReference;
    const callback = billingReturnUrl(req.body.callbackUrl, reference);
    // A phone scanning the QR cannot return to the desktop's localhost.
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(new URL(callback).hostname);
    const initiated = await squad.initiatePayment({
      email,
      amount,
      currency,
      customerName,
      transactionRef: reference,
      callbackUrl: hosted && local ? undefined : callback,
      isRecurring: false,
      metadata: {
        type: "subscription", plan, interval, months, businessId, subscriptionId: subscription.id,
        ...(invoiceNumber ? { invoiceNumber } : {}),
      },
    });
    if (hosted && !initiated.checkout_url) {
      throw Object.assign(new Error("Squad did not return a hosted checkout link"), { status: 400 });
    }
    publicKey = initiated.public_key;
    payment = await db.Payment.create({
      ...paymentDetails,
      providerReference: initiated.transaction_ref || reference,
      amount,
      currency,
      checkoutUrl: initiated.checkout_url,
      metadata: {
        mock: Boolean(initiated.mock), plan, interval, months, listPrice,
        ...(coupon ? { coupon, couponPercent } : {}),
      },
    }, { transaction });
  }
  if (invoiceNumber && !readMeta(payment.metadata).mock && !subscription.paymentReference) {
    await subscription.update({ paymentReference: payment.providerReference }, { transaction });
  }
  return successResponse("Complete payment with Squad", {
    subscription,
    payment: {
      reference: payment.providerReference,
      checkoutUrl: payment.checkoutUrl,
      mock: Boolean(readMeta(payment.metadata).mock),
      publicKey,
      amount,
      email,
      customerName,
      currency,
    },
  });
};

router.post(
  "/checkout",
  authenticate,
  requirePermission("billing.manage"),
  async (req, res) => {
    try {
      const business = await db.Business.findByPk(req.user.businessId);
      const email = req.user.email || business.email;
      if (!email) {
        return res
          .status(400)
          .json(errorResponse("Add an email on your profile before paying"));
      }
      if (req.body.invoiceId) {
        const response = await db.sequelize.transaction(async (transaction) => {
          const invoice = await db.Subscription.findOne({
            where: { ...invoiceFilter(business.id), id: String(req.body.invoiceId) },
            transaction,
            lock: transaction.LOCK.UPDATE,
          });
          if (!invoice || invoice.status !== "pending") return null;
          return startPayment(invoice, req, email, transaction);
        });
        if (!response) {
          return res.status(409).json(errorResponse("Invoice is no longer available for payment"));
        }
        return res.json(response);
      }

      const result = pricedCheckout(req.body);
      if (result.error) return res.status(400).json(errorResponse(result.error));
      const { plan, quote, coupon } = result;
      const details = subscriptionDetails(result);
      const { interval, listPrice } = details.metadata;
      const reference = `SUB${business.id.slice(-6).toUpperCase()}${Date.now()}`;
      const subscription = await db.Subscription.create({
        ...details,
        metadata: { ...details.metadata, billedTo: business.name },
        businessId: business.id,
        paymentReference: reference,
      });

      if (details.amount === 0) {
        const payment = await db.Payment.create({
          businessId: business.id,
          referenceType: "subscription",
          referenceId: subscription.id,
          provider: "coupon",
          providerReference: reference,
          amount: 0,
          currency: "NGN",
          status: "pending",
          metadata: {
            plan: plan.key,
            interval,
            months: quote.months,
            coupon: coupon.code,
            couponPercent: coupon.percent,
            listPrice,
          },
        });
        const activated = await activateSubscription(subscription, payment, {
          coupon: coupon.code,
        });
        await notifySubscription({
          business: activated.business,
          user: req.user,
          plan: subscription.plan,
          status: "active",
        });
        return res.json(
          successResponse("Coupon applied", {
            activated: true,
            plan: activated.business.subscriptionPlan,
            expiry: activated.business.subscriptionExpiry,
            payment: {
              reference,
              amount: 0,
              coupon: coupon.code,
            },
          })
        );
      }

      res.json(await startPayment(subscription, req, email));
    } catch (error) {
      console.error("Subscription checkout error:", error);
      const providerFailed = Boolean(error.status);
      res
        .status(providerFailed ? 400 : 500)
        .json(
          errorResponse(
            providerFailed
              ? error.message
              : "Failed to start subscription payment",
            providerFailed ? null : error.message
          )
        );
    }
  }
);

router.post(
  "/verify",
  authenticate,
  requirePermission("billing.manage"),
  async (req, res) => {
    try {
      const reference = req.body.reference;
      const payment = await db.Payment.findOne({
        where: {
          businessId: req.user.businessId,
          providerReference: reference,
          referenceType: "subscription",
        },
      });
      if (!payment) {
        return res.status(404).json(errorResponse("Payment not found"));
      }

      if (payment.status === "success") {
        const business = await db.Business.findByPk(req.user.businessId);
        return res.json(
          successResponse("Subscription already active", {
            plan: business.subscriptionPlan,
            expiry: business.subscriptionExpiry,
            alreadyActive: true,
          })
        );
      }

      const meta = readMeta(payment.metadata);
      const wantMock =
        req.body.mock === true ||
        req.body.mock === "true" ||
        req.body.mock === 1 ||
        req.body.mock === "1";
      const mockComplete = wantMock && Boolean(meta.mock) && !squad.isConfigured();
      const verified = mockComplete
        ? { transaction_status: "Success", mock: true }
        : await squad.verifyPayment(payment.providerReference);

      if (!squad.isSuccessful(verified.transaction_status)) {
        return res.json(
          successResponse("Payment still pending", {
            pending: true,
            transactionStatus: verified.transaction_status || "pending",
          })
        );
      }

      if (!mockComplete && !squad.matchesPayment(payment, verified)) {
        return res
          .status(400)
          .json(errorResponse("Payment does not match this plan"));
      }

      const subscription = await db.Subscription.findByPk(payment.referenceId);
      const { business, alreadyActive } = await activateSubscription(
        subscription,
        payment,
        verified
      );
      if (!alreadyActive) {
        await notifySubscription({
          business,
          user: req.user,
          plan: subscription.plan,
          status: "active",
        });
      }

      res.json(
        successResponse("Subscription activated", {
          plan: business.subscriptionPlan,
          expiry: business.subscriptionExpiry,
        })
      );
    } catch (error) {
      res
        .status(500)
        .json(errorResponse("Failed to verify subscription", error.message));
    }
  }
);

router.post(
  "/cancel",
  authenticate,
  requirePermission("billing.manage"),
  async (req, res) => {
    const business = await db.Business.findByPk(req.user.businessId);
    const latest = await db.Subscription.findOne({
      where: { businessId: business.id, status: "active" },
      order: [["updatedAt", "DESC"]],
    });
    if (latest) {
      await latest.update({
        status: "cancelled",
        cancelledAt: new Date(),
      });
    }
    await business.update({
      subscriptionPlan: "free",
      subscriptionExpiry: moment().toDate(),
    });
    res.json(successResponse("Subscription cancelled. You are on no plan."));
  }
);

module.exports = router;
