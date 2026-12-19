"use strict";

// Existing installations may already have these tables from development sync.
// Keep saved prices, coupon details and Squad references intact on upgrades.
module.exports = {
  async up(queryInterface, Sequelize) {
    const tables = await queryInterface.showAllTables();
    const names = new Set(tables.map((table) =>
      typeof table === "string" ? table : table.tableName || table.TABLE_NAME
    ));
    const addMissing = async (table, fields) => {
      const columns = await queryInterface.describeTable(table);
      for (const [name, definition] of Object.entries(fields)) {
        if (!columns[name]) await queryInterface.addColumn(table, name, definition);
      }
    };
    const ensureBillingTable = async (table, required, optional) => {
      if (names.has(table)) {
        await addMissing(table, optional);
        return;
      }
      await queryInterface.createTable(table, {
        id: { type: Sequelize.UUID, primaryKey: true, allowNull: false },
        business_id: {
          type: Sequelize.UUID, allowNull: false,
          references: { model: "businesses", key: "id" },
          onUpdate: "CASCADE", onDelete: "RESTRICT",
        },
        ...required,
        ...optional,
        created_at: { type: Sequelize.DATE, allowNull: false },
        updated_at: { type: Sequelize.DATE, allowNull: false },
      });
    };

    await addMissing("businesses", {
      subscription_plan: { type: Sequelize.STRING(32), allowNull: false, defaultValue: "free" },
      subscription_expiry: { type: Sequelize.DATE, allowNull: true },
    });
    const common = {
      currency: { type: Sequelize.STRING, defaultValue: "NGN" },
      metadata: { type: Sequelize.JSON, allowNull: true },
      deleted_at: { type: Sequelize.DATE, allowNull: true },
    };
    await ensureBillingTable("subscriptions", {
      plan: { type: Sequelize.STRING(32), allowNull: false, defaultValue: "free" },
      status: { type: Sequelize.ENUM("active", "past_due", "cancelled", "pending"), defaultValue: "pending" },
      amount: { type: Sequelize.DECIMAL(15, 2), defaultValue: 0 },
    }, {
      ...common,
      payment_reference: { type: Sequelize.STRING, allowNull: true },
      current_period_start: { type: Sequelize.DATE, allowNull: true },
      current_period_end: { type: Sequelize.DATE, allowNull: true },
      cancelled_at: { type: Sequelize.DATE, allowNull: true },
    });
    await ensureBillingTable("payments", {
      reference_type: { type: Sequelize.ENUM("order", "subscription"), allowNull: false },
      reference_id: { type: Sequelize.UUID, allowNull: false },
      provider_reference: { type: Sequelize.STRING, allowNull: false },
      amount: { type: Sequelize.DECIMAL(15, 2), allowNull: false },
      status: { type: Sequelize.ENUM("pending", "success", "failed", "refunded"), defaultValue: "pending" },
    }, {
      ...common,
      provider: { type: Sequelize.STRING, defaultValue: "squad" },
      checkout_url: { type: Sequelize.STRING, allowNull: true },
      paid_at: { type: Sequelize.DATE, allowNull: true },
    });
  },

  async down() {
    // These fields can predate this migration and contain payment history.
    // Older application versions can safely ignore the additional columns.
  },
};
