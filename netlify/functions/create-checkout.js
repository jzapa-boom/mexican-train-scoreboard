const { makeHandler, createCheckout } = require("../lib/payments");
exports.handler = makeHandler(createCheckout);
