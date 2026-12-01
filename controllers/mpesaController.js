const axios = require("axios");
const { query } = require("../config/database");

// An order can only be paid while it is in one of these states.
const PAYABLE_STATUSES = ["pending", "pending_payment", "payment_failed"];

const getBaseUrl = () =>
  process.env.MPESA_ENV === "production"
    ? "https://api.safaricom.co.ke"
    : "https://sandbox.safaricom.co.ke";

// M-Pesa Daraja API helpers
const getMpesaToken = async () => {
  const consumerKey = process.env.MPESA_CONSUMER_KEY;
  const consumerSecret = process.env.MPESA_CONSUMER_SECRET;

  if (!consumerKey || !consumerSecret) {
    throw new Error("M-Pesa credentials not configured");
  }

  const auth = Buffer.from(`${consumerKey}:${consumerSecret}`).toString(
    "base64",
  );

  const response = await axios.get(
    `${getBaseUrl()}/oauth/v1/generate?grant_type=client_credentials`,
    { headers: { Authorization: `Basic ${auth}` } },
  );
  return response.data.access_token;
};

const getTimestamp = () => {
  const now = new Date();
  return (
    now.getFullYear().toString() +
    String(now.getMonth() + 1).padStart(2, "0") +
    String(now.getDate()).padStart(2, "0") +
    String(now.getHours()).padStart(2, "0") +
    String(now.getMinutes()).padStart(2, "0") +
    String(now.getSeconds()).padStart(2, "0")
  );
};

// 0712 345 678 / +254712345678 / 254712345678  ->  254712345678
const formatPhoneNumber = (phone) => {
  let formatted = String(phone || "").replace(/[\s\-+]/g, "");
  if (formatted.startsWith("0")) {
    formatted = "254" + formatted.substring(1);
  }
  return formatted;
};

const isValidMpesaPhone = (formatted) => /^254[17]\d{8}$/.test(formatted);

// Initiate STK Push for order payment
const initiateOrderPayment = async (req, res) => {
  const { orderId, phone } = req.body;
  let resetStatusTo = null; // set once we have moved the order to pending_payment

  try {
    if (!orderId || !phone) {
      return res
        .status(400)
        .json({ error: "Order ID and phone number are required." });
    }

    const formattedPhone = formatPhoneNumber(phone);
    if (!isValidMpesaPhone(formattedPhone)) {
      return res
        .status(400)
        .json({ error: "Please enter a valid M-Pesa phone number." });
    }

    // Verify order exists and belongs to user
    const orderRes = await query(
      "SELECT * FROM orders WHERE id = $1 AND user_id = $2",
      [orderId, req.user.id],
    );

    if (orderRes.rows.length === 0) {
      return res.status(404).json({ error: "Order not found." });
    }

    const order = orderRes.rows[0];

    if (order.payment_status === "paid") {
      return res.status(400).json({ error: "Order already paid." });
    }
    if (!PAYABLE_STATUSES.includes(order.status)) {
      return res
        .status(400)
        .json({ error: "This order can no longer be paid." });
    }

    // Update order to pending_payment status
    await query(
      "UPDATE orders SET status = 'pending_payment', updated_at = NOW() WHERE id = $1",
      [orderId],
    );
    resetStatusTo = order.status;

    const token = await getMpesaToken();
    const timestamp = getTimestamp();
    const shortcode = process.env.MPESA_SHORTCODE || "174379";
    const passkey =
      process.env.MPESA_PASSKEY ||
      "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString(
      "base64",
    );

    const amount = Math.ceil(parseFloat(order.total));
    const callbackUrl =
      process.env.MPESA_CALLBACK_URL ||
      `${process.env.BACKEND_URL}/api/mpesa/callback`;

    // Optional shared secret so only requests that know it are accepted by the
    // callback below. Set MPESA_CALLBACK_SECRET (test it in the sandbox first).
    const secret = process.env.MPESA_CALLBACK_SECRET;
    const callbackWithSecret = `${callbackUrl}/order${
      secret ? `?token=${encodeURIComponent(secret)}` : ""
    }`;

    const stkResponse = await axios.post(
      `${getBaseUrl()}/mpesa/stkpush/v1/processrequest`,
      {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        TransactionType: "CustomerPayBillOnline",
        Amount: amount,
        PartyA: formattedPhone,
        PartyB: shortcode,
        PhoneNumber: formattedPhone,
        CallBackURL: callbackWithSecret,
        AccountReference: order.order_number,
        TransactionDesc: `Payment for order ${order.order_number}`,
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );

    if (stkResponse.data.ResponseCode !== "0") {
      const failure = new Error(
        stkResponse.data.ResponseDescription || "STK Push failed",
      );
      failure.userMessage = stkResponse.data.ResponseDescription;
      throw failure;
    }

    // Save payment record
    await query(
      `INSERT INTO payments (user_id, order_id, payment_type, amount, currency, phone_number, mpesa_checkout_id, merchant_request_id, description, status)
       VALUES ($1, $2, 'order', $3, 'KES', $4, $5, $6, $7, 'pending')`,
      [
        req.user.id,
        orderId,
        order.total,
        formattedPhone,
        stkResponse.data.CheckoutRequestID,
        stkResponse.data.MerchantRequestID,
        `Order ${order.order_number}`,
      ],
    );

    res.json({
      success: true,
      message: "STK Push sent to your phone. Please enter your M-Pesa PIN.",
      checkoutRequestId: stkResponse.data.CheckoutRequestID,
      merchantRequestId: stkResponse.data.MerchantRequestID,
    });
  } catch (err) {
    console.error(
      "M-Pesa order payment error:",
      err.response?.data || err.message,
    );

    // Put the order back to how it was (e.g. 'payment_failed' stays
    // retryable) — but only if we had actually moved it.
    if (resetStatusTo) {
      await query(
        "UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2",
        [resetStatusTo, orderId],
      ).catch((e) => console.error("Could not reset order status:", e.message));
    }

    res.status(500).json({
      error:
        err.userMessage ||
        err.response?.data?.errorMessage ||
        "Payment initiation failed. Please try again.",
    });
  }
};

// M-Pesa callback for orders (called by Safaricom, not a logged-in user)
const orderPaymentCallback = async (req, res) => {
  const ack = { ResultCode: 0, ResultDesc: "Success" };

  try {
    const secret = process.env.MPESA_CALLBACK_SECRET;
    if (secret && req.query.token !== secret) {
      console.warn("M-Pesa callback ignored: missing or wrong token.");
      return res.json(ack);
    }

    const { Body } = req.body;
    if (!Body || !Body.stkCallback) {
      return res.json(ack);
    }

    const { CheckoutRequestID, ResultCode, ResultDesc, CallbackMetadata } =
      Body.stkCallback;

    const paymentRes = await query(
      "SELECT order_id FROM payments WHERE mpesa_checkout_id = $1",
      [CheckoutRequestID],
    );
    const orderId = paymentRes.rows[0]?.order_id;

    if (ResultCode === 0) {
      // Payment successful
      const metadata = {};
      if (CallbackMetadata && CallbackMetadata.Item) {
        CallbackMetadata.Item.forEach((item) => {
          metadata[item.Name] = item.Value;
        });
      }

      await query(
        `UPDATE payments SET
          status = 'completed',
          mpesa_receipt = $1,
          metadata = $2,
          updated_at = NOW()
         WHERE mpesa_checkout_id = $3`,
        [
          metadata.MpesaReceiptNumber || null,
          JSON.stringify(metadata),
          CheckoutRequestID,
        ],
      );

      if (orderId) {
        // The amount paid must cover the order total before it counts as paid.
        const orderRes = await query("SELECT total FROM orders WHERE id = $1", [
          orderId,
        ]);
        const expected = orderRes.rows[0]
          ? Math.ceil(parseFloat(orderRes.rows[0].total))
          : null;
        const amountPaid = Number(metadata.Amount);

        if (expected === null || !(amountPaid >= expected)) {
          console.error(
            `M-Pesa amount mismatch for order ${orderId}: paid ${metadata.Amount}, expected ${expected}. Needs manual review.`,
          );
        } else {
          // Not for orders that are already paid or were cancelled meanwhile.
          await query(
            `UPDATE orders SET
              payment_status = 'paid',
              status = 'confirmed',
              updated_at = NOW()
             WHERE id = $1 AND payment_status <> 'paid' AND status <> 'cancelled'`,
            [orderId],
          );
        }
      }
    } else {
      // Payment failed
      await query(
        `UPDATE payments SET
          status = 'failed',
          metadata = $1,
          updated_at = NOW()
         WHERE mpesa_checkout_id = $2`,
        [JSON.stringify({ ResultCode, ResultDesc }), CheckoutRequestID],
      );

      if (orderId) {
        await query(
          `UPDATE orders SET
            status = 'payment_failed',
            updated_at = NOW()
           WHERE id = $1 AND payment_status <> 'paid' AND status IN ('pending', 'pending_payment')`,
          [orderId],
        );
      }
    }

    res.json(ack);
  } catch (err) {
    console.error("Order callback error:", err);
    res.json(ack);
  }
};

// Retry payment for failed order
const retryOrderPayment = async (req, res) => {
  try {
    const { orderId, phone } = req.body;

    if (!orderId || !phone) {
      return res
        .status(400)
        .json({ error: "Order ID and phone number are required." });
    }

    // Get order with payment_failed status
    const orderRes = await query(
      `SELECT * FROM orders WHERE id = $1 AND user_id = $2 AND status = 'payment_failed'`,
      [orderId, req.user.id],
    );

    if (orderRes.rows.length === 0) {
      return res
        .status(404)
        .json({ error: "No failed payment found for this order." });
    }

    // Use the same flow as initial payment
    req.body.orderId = orderId;
    req.body.phone = phone;
    return initiateOrderPayment(req, res);
  } catch (err) {
    console.error("Retry payment error:", err);
    res.status(500).json({ error: "Failed to retry payment." });
  }
};

// Check payment status
const checkPaymentStatus = async (req, res) => {
  try {
    const { checkoutRequestId } = req.params;

    // Only the customer who started this payment can look at it.
    const result = await query(
      `SELECT p.status, p.mpesa_receipt, o.status as order_status, o.payment_status
       FROM payments p
       LEFT JOIN orders o ON p.order_id = o.id
       WHERE p.mpesa_checkout_id = $1 AND p.user_id = $2`,
      [checkoutRequestId, req.user.id],
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Payment not found." });
    }

    const payment = result.rows[0];
    res.json({
      status: payment.status,
      receipt: payment.mpesa_receipt,
      orderStatus: payment.order_status,
      paymentStatus: payment.payment_status,
    });
  } catch (err) {
    res.status(500).json({ error: "Failed to check payment status." });
  }
};

// Query STK Push status (for polling)
const queryPaymentStatus = async (req, res) => {
  try {
    const { checkoutRequestId } = req.params;

    // Only the customer who started this payment can poll it.
    const owned = await query(
      "SELECT 1 FROM payments WHERE mpesa_checkout_id = $1 AND user_id = $2",
      [checkoutRequestId, req.user.id],
    );
    if (owned.rows.length === 0) {
      return res.status(404).json({ error: "Payment not found." });
    }

    const token = await getMpesaToken();
    const timestamp = getTimestamp();
    const shortcode = process.env.MPESA_SHORTCODE || "174379";
    const passkey =
      process.env.MPESA_PASSKEY ||
      "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919";
    const password = Buffer.from(`${shortcode}${passkey}${timestamp}`).toString(
      "base64",
    );

    const response = await axios.post(
      `${getBaseUrl()}/mpesa/stkpushquery/v1/query`,
      {
        BusinessShortCode: shortcode,
        Password: password,
        Timestamp: timestamp,
        CheckoutRequestID: checkoutRequestId,
      },
      { headers: { Authorization: `Bearer ${token}` } },
    );

    // ResultCode 0 = success, 1032 = cancelled, 1 = insufficient funds
    const resultCode = parseInt(response.data.ResultCode);
    let status = "pending";

    if (Number.isNaN(resultCode)) {
      status = "pending"; // no result yet
    } else if (resultCode === 0) {
      status = "completed";
    } else if (resultCode === 1032) {
      status = "cancelled";
    } else if (resultCode === 1) {
      status = "insufficient_funds";
    } else {
      status = "failed";
    }

    res.json({
      status,
      resultCode,
      resultDesc: response.data.ResultDesc,
    });
  } catch (err) {
    console.error("STK Query error:", err.response?.data || err.message);
    // If the query fails (e.g. still processing), fall back to our database
    const result = await query(
      "SELECT status FROM payments WHERE mpesa_checkout_id = $1 AND user_id = $2",
      [req.params.checkoutRequestId, req.user.id],
    );

    if (result.rows.length > 0) {
      res.json({ status: result.rows[0].status });
    } else {
      res.status(500).json({ error: "Failed to query payment status." });
    }
  }
};

module.exports = {
  initiateOrderPayment,
  orderPaymentCallback,
  retryOrderPayment,
  checkPaymentStatus,
  queryPaymentStatus,
};
