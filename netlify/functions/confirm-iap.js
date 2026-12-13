const { makeIapHandler, confirmIap } = require("../lib/iap");
exports.handler = makeIapHandler(confirmIap);
