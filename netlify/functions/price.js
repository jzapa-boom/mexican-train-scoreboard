const { makeHandler, getPrice } = require("../lib/payments");
exports.handler = makeHandler(getPrice);
