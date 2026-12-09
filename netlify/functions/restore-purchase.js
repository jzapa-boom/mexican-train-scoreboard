const { makeHandler, restorePurchase } = require("../lib/payments");
exports.handler = makeHandler(restorePurchase);
