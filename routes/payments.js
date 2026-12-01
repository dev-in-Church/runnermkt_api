const express = require("express");
const { authenticate, authorize } = require("../middleware/auth");
const {
  initializePayment,
  verifyPayment,
  webhookCallback,
} = require("../controllers/paystackController");
const router = express.Router();

// Paystack payment routes
router.post(
  "/paystack-init",
  authenticate,
  authorize("customer"),
  initializePayment,
);

router.get(
  "/paystack-verify",
  authenticate,
  authorize("customer"),
  verifyPayment,
);

// Paystack webhook (called by Paystack, not a logged-in user — it is
// authenticated by the x-paystack-signature header instead).
router.post("/paystack-callback", webhookCallback);

// Removed: the old POST /cod route. It marked ANY of the caller's orders as
// confirmed with no payment — including unpaid card/M-Pesa orders. Cash on
// delivery orders are created (and confirmed) by POST /api/orders itself.
// Removed: POST /card, which only ever returned an error.

module.exports = router;
