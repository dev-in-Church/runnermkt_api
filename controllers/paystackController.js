const crypto = require("crypto");
const https = require("https");
const { query, getClient } = require("../config/database");

// An order can only be paid while it is in one of these states.
const PAYABLE_STATUSES = ["pending", "pending_payment", "payment_failed"];

// Small promise wrapper around Paystack's HTTPS API.
const paystackRequest = (path, method, payload) =>
  new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: "api.paystack.co",
        port: 443,
        path,
        method,
        headers: {
          Authorization: `Bearer ${process.env.PAYSTACK_SECRET_KEY}`,
          "Content-Type": "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data));
          } catch {
            reject(new Error("Invalid response from Paystack."));
          }
        });
      },
    );
    req.on("error", reject);
    if (payload) req.write(JSON.stringify(payload));
    req.end();
  });

// Loads the order named in the request and checks it can still be paid.
// Sends the error response itself and returns null when it can't.
const loadPayableOrder = async (req, res) => {
  const { orderId } = req.body;
  if (!orderId) {
    res.status(400).json({ error: "Order ID is required." });
    return null;
  }

  const orderRes = await query(
    "SELECT * FROM orders WHERE id = $1 AND user_id = $2",
    [orderId, req.user.id],
  );
  if (orderRes.rows.length === 0) {
    res.status(404).json({ error: "Order not found." });
    return null;
  }

  const order = orderRes.rows[0];
  if (order.payment_status === "paid") {
    res.status(400).json({ error: "Order already paid." });
    return null;
  }
  if (!PAYABLE_STATUSES.includes(order.status)) {
    res.status(400).json({ error: "This order can no longer be paid." });
    return null;
  }
  return order;
};

const makeReference = (order) => `order-${order.id.slice(0, 8)}-${Date.now()}`;

// Starts a Paystack transaction for the order's total (as stored in the DB —
// never an amount sent by the browser).
const createTransaction = (req, order, reference, extra = {}) =>
  paystackRequest("/transaction/initialize", "POST", {
    email: req.user.email,
    amount: Math.round(parseFloat(order.total) * 100), // minor units
    reference,
    metadata: {
      orderId: order.id,
      orderNumber: order.order_number,
      userId: req.user.id,
    },
    ...extra,
  });

// Initialize Paystack payment (redirect flow)
const initializePayment = async (req, res) => {
  try {
    const order = await loadPayableOrder(req, res);
    if (!order) return;

    const reference = makeReference(order);
    const body = await createTransaction(req, order, reference, {
      callback_url: `${process.env.FRONTEND_URL}/paystack-callback?reference=${reference}`,
    });

    if (!body.status) {
      return res.status(400).json({
        error: body.message || "Failed to initialize Paystack payment.",
      });
    }

    const txReference = body.data.reference || reference;

    // Remember the payment so it can be matched on return / webhook.
    await query(
      `INSERT INTO payments (user_id, order_id, payment_type, amount, currency, status, reference, method)
       VALUES ($1, $2, 'order', $3, 'KES', 'pending', $4, 'paystack')`,
      [req.user.id, order.id, parseFloat(order.total), txReference],
    ).catch((err) =>
      console.error("Error storing payment record:", err.message),
    );

    res.json({
      status: true,
      data: {
        reference: txReference,
        authorizationUrl: body.data.authorization_url,
        accessCode: body.data.access_code,
      },
      message: "Authorization URL created",
    });
  } catch (err) {
    console.error("Payment init error:", err.message);
    res.status(500).json({ error: "Payment initialization failed." });
  }
};

// Initialize Paystack payment (inline / popup flow)
const initializeInlinePayment = async (req, res) => {
  try {
    const order = await loadPayableOrder(req, res);
    if (!order) return;

    const body = await createTransaction(req, order, makeReference(order));
    if (!body.status) {
      return res.status(400).json({
        error: body.message || "Failed to initialize Paystack payment.",
      });
    }

    res.json({
      status: true,
      data: {
        reference: body.data.reference,
        accessCode: body.data.access_code,
      },
      message: "Inline payment initialized",
    });
  } catch (err) {
    console.error("Inline payment init error:", err.message);
    res.status(500).json({ error: "Payment initialization failed." });
  }
};

/**
 * Asks Paystack whether `reference` really succeeded, then marks the matching
 * order paid. Used by both the browser return (verifyPayment) and the webhook.
 *
 * The order is taken from the transaction's own metadata, and the amount Paystack
 * actually collected must cover the order total. Without those two checks any
 * small successful payment could be used to "pay" a different, larger order.
 */
const confirmPaystackPayment = async ({ reference, orderId, userId }) => {
  const body = await paystackRequest(
    `/transaction/verify/${encodeURIComponent(reference)}`,
    "GET",
  );

  if (!body.status || body.data?.status !== "success") {
    return {
      ok: false,
      httpStatus: 400,
      error: body.message || "Payment was not successful.",
    };
  }

  const tx = body.data;
  const paidOrderId = tx.metadata?.orderId;
  if (!paidOrderId || (orderId && paidOrderId !== orderId)) {
    return {
      ok: false,
      httpStatus: 400,
      error: "This payment does not belong to this order.",
    };
  }

  const client = await getClient();
  try {
    await client.query("BEGIN");

    const orderRes = userId
      ? await client.query(
          "SELECT * FROM orders WHERE id = $1 AND user_id = $2 FOR UPDATE",
          [paidOrderId, userId],
        )
      : await client.query("SELECT * FROM orders WHERE id = $1 FOR UPDATE", [
          paidOrderId,
        ]);

    if (orderRes.rows.length === 0) {
      await client.query("ROLLBACK");
      return { ok: false, httpStatus: 404, error: "Order not found." };
    }
    const order = orderRes.rows[0];

    const expected = Math.round(parseFloat(order.total) * 100);
    if (!(Number(tx.amount) >= expected)) {
      await client.query("ROLLBACK");
      console.error(
        `Paystack amount mismatch for order ${order.order_number}: paid ${tx.amount}, expected ${expected}`,
      );
      return {
        ok: false,
        httpStatus: 400,
        error: "Payment amount does not match the order total.",
      };
    }

    if (order.payment_status === "paid") {
      await client.query("ROLLBACK");
      return { ok: true, order, alreadyPaid: true };
    }

    if (order.status === "cancelled") {
      await client.query("ROLLBACK");
      console.error(
        `Paystack payment ${reference} received for CANCELLED order ${order.order_number} — needs a manual refund.`,
      );
      return {
        ok: false,
        httpStatus: 409,
        error:
          "This order was cancelled. Please contact support about your payment.",
      };
    }

    await client.query(
      `INSERT INTO payments (user_id, order_id, payment_type, amount, currency, status, method, reference, description, metadata)
       VALUES ($1, $2, 'order', $3, 'KES', 'completed', 'card', $4, 'Paystack card payment', $5)
       ON CONFLICT (reference) DO UPDATE SET status = 'completed', method = 'card'`,
      [
        order.user_id,
        order.id,
        order.total,
        tx.reference,
        JSON.stringify({
          paystackId: tx.id,
          cardType: tx.authorization?.card_type,
        }),
      ],
    );

    await client.query(
      "UPDATE orders SET payment_status = 'paid', payment_method = 'card', status = 'confirmed', updated_at = NOW() WHERE id = $1",
      [order.id],
    );

    await client.query("COMMIT");
    return { ok: true, order };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
};

// Verify Paystack payment (customer returning from Paystack)
const verifyPayment = async (req, res) => {
  try {
    const { reference, orderId } = req.query;

    if (!reference || !orderId) {
      return res.status(400).json({
        status: false,
        error: "Payment reference and orderId are required.",
      });
    }

    const result = await confirmPaystackPayment({
      reference,
      orderId,
      userId: req.user.id,
    });

    if (!result.ok) {
      return res
        .status(result.httpStatus || 400)
        .json({ status: false, error: result.error });
    }

    res.json({
      status: true,
      success: true,
      message: "Payment verified successfully",
      order: {
        id: result.order.id,
        order_number: result.order.order_number,
        total: result.order.total,
        status: "confirmed",
      },
    });
  } catch (err) {
    console.error("Verify payment error:", err.message);
    res
      .status(500)
      .json({ status: false, error: "Payment verification failed." });
  }
};

// Paystack signs every webhook: x-paystack-signature = HMAC-SHA512 of the raw
// request body, keyed with your secret key. (server.js keeps req.rawBody.)
const hasValidSignature = (req) => {
  const signature = req.headers["x-paystack-signature"];
  const secret = process.env.PAYSTACK_SECRET_KEY;
  if (!signature || !secret || !req.rawBody) return false;

  const expected = crypto
    .createHmac("sha512", secret)
    .update(req.rawBody)
    .digest("hex");
  const a = Buffer.from(String(signature));
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Paystack webhook — confirms payments even if the customer closed the tab.
const webhookCallback = async (req, res) => {
  try {
    if (!hasValidSignature(req)) {
      return res.status(401).json({ error: "Invalid signature." });
    }

    // Paystack sends { event: "charge.success", data: { reference, ... } }.
    const event = req.body?.event;
    const reference = req.body?.data?.reference;
    if (event !== "charge.success" || !reference) {
      return res.json({ status: "ignored" });
    }

    const result = await confirmPaystackPayment({ reference });
    if (!result.ok) {
      // Acknowledge anyway (retrying won't fix it) but leave a trace to act on.
      console.error(
        `Paystack webhook could not confirm ${reference}: ${result.error}`,
      );
    }
    res.json({ status: "ok" });
  } catch (err) {
    console.error("Webhook error:", err.message);
    // 500 so Paystack retries transient failures (network, database).
    res.status(500).json({ error: "Webhook processing failed." });
  }
};

module.exports = {
  initializePayment, // For redirect flow
  initializeInlinePayment, // For inline modal flow
  verifyPayment,
  webhookCallback,
};
