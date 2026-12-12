const { makeHandler, confirmCheckout } = require("../lib/payments");
exports.handler = makeHandler(confirmCheckout);
