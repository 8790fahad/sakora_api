const moment = require("moment");
const db = require("../models");
const { notifyPaymentSuccess } = require("./notify");
const { publishStock } = require("../utils/live");
const { awardReferralCommission } = require("../utils/referrals");
const { BILLING_TERMS, planPeriodMonths } = require("../utils/plans");

const fulfillPaidOrder = async (order, payment, extra = {}) => {
  if (order.paymentStatus === "paid") {
    return order;
  }

  const transaction = await db.sequelize.transaction();
  try {
    const locked = await db.Order.findByPk(order.id, {
      include: [{ model: db.OrderItem, as: "items" }],
      transaction,
    });

    if (locked.paymentStatus === "paid") {
      await transaction.commit();
      return locked;
    }

    await locked.update(
      {
        paymentStatus: "paid",
        status: locked.status === "pending" ? "paid" : locked.status,
        paidAmount: locked.total,
        paidAt: new Date(),
        paymentReference: payment.providerReference,
      },
      { transaction }
    );

    await payment.update(
      {
        status: "success",
        paidAt: new Date(),
        metadata: { ...(payment.metadata || {}), ...extra },
      },
      { transaction }
    );

    for (const item of locked.items || []) {
      const inventory = await db.Inventory.findOne({
        where: {
          productId: item.productId,
          branchId: locked.branchId,
        },
        transaction,
      });
      if (inventory) {
        const qty = parseFloat(inventory.quantity) || 0;
        const next = Math.max(0, qty - parseFloat(item.quantity));
        await inventory.update(
          {
            quantity: next,
            lastStockUpdate: new Date(),
          },
          { transaction }
        );
      }
    }

    await transaction.commit();

    const business = await db.Business.findByPk(locked.businessId);
    const fresh = await db.Order.findByPk(locked.id, {
      include: [{ model: db.OrderItem, as: "items" }],
    });
    await notifyPaymentSuccess(fresh, business);
    const productIds = (fresh.items || []).map((item) => item.productId).filter(Boolean);
    publishStock(locked.businessId, productIds).catch((error) => {
      console.error("Storefront stock publish failed:", error.message);
    });
    return fresh;
  } catch (error) {
    await transaction.rollback();
    throw error;
  }
};

const readMeta = (value) => {
  if (!value) return {};
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch (error) {
      return {};
    }
  }
  return value;
};

const activateSubscription = async (subscription, payment, extra = {}) => {
  const meta = readMeta(subscription.metadata);
  const payMeta = readMeta(payment.metadata);
  const interval = meta.interval || payMeta.interval || "month";
  const term = BILLING_TERMS.find((item) => item.months === Number(meta.months));
  const months = term?.months ?? planPeriodMonths(interval);

  // The browser callback and Squad webhook may confirm the same invoice concurrently.
  const result = await db.sequelize.transaction(async (transaction) => {
    const lock = transaction.LOCK.UPDATE;
    const business = await db.Business.findByPk(subscription.businessId, { transaction, lock });
    await subscription.reload({ transaction, lock });
    if (subscription.status !== "pending") {
      return { subscription, business, alreadyActive: true };
    }
    const existingEnd = moment(business.subscriptionExpiry);
    const samePlan = business.subscriptionPlan === subscription.plan;
    const start =
      samePlan && existingEnd.isValid() && existingEnd.isAfter(moment())
        ? existingEnd.clone()
        : moment();
    const end = start.clone().add(months, "month");
    await payment.update({
      status: "success",
      paidAt: payment.paidAt || new Date(),
      metadata: { ...payMeta, ...extra, months },
    }, { transaction });

    await subscription.update({
      status: "active",
      paymentReference: payment.providerReference,
      currentPeriodStart: start.toDate(),
      currentPeriodEnd: end.toDate(),
    }, { transaction });

    await business.update({
      subscriptionPlan: subscription.plan,
      subscriptionExpiry: end.toDate(),
    }, { transaction });
    return { subscription, business };
  });
  if (result.alreadyActive) return result;

  try {
    await awardReferralCommission({ ...result, payment });
  } catch (error) {
    console.error("Referral commission award failed:", error.message);
  }

  return result;
};

module.exports = { fulfillPaidOrder, activateSubscription, readMeta };
