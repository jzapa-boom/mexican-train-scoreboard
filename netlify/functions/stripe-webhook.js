const { makeHandler, handleWebhook } = require("../lib/payments");
exports.handler = makeHandler(handleWebhook);
