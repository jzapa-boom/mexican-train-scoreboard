const { makeIapHandler, handleRcWebhook } = require("../lib/iap");
exports.handler = makeIapHandler(handleRcWebhook);
