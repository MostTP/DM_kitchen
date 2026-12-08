import crypto from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import nodemailer from "nodemailer";
import { createClient } from "@supabase/supabase-js";
import {
  calculateOrderPricing,
  OrderValidationError,
  ORDER_PRICES,
} from "../../../shared/order-pricing.js";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(
        process.env.SUPABASE_URL,
        process.env.SUPABASE_SERVICE_ROLE_KEY,
      )
    : null;

const orderStatuses = new Set([
  "new",
  "preparing",
  "ready",
  "out_for_delivery",
  "completed",
  "cancelled",
]);

function json(request: NextRequest, status: number, body: unknown) {
  return NextResponse.json(body, {
    status,
    headers: { "Cache-Control": "no-store" },
  });
}

function isEmailConfigured() {
  const { SMTP_HOST, SMTP_USER, SMTP_PASS, EMAIL_FROM } = process.env;
  if (!SMTP_HOST || !SMTP_USER || !SMTP_PASS || !EMAIL_FROM) return false;
  return !/(example|placeholder|your[_ -]?)/i.test(
    `${SMTP_HOST} ${EMAIL_FROM}`,
  );
}

interface StoredOrder {
  order_id: string;
  customer: { fullName?: string; email?: string } & Record<string, unknown>;
  items: unknown;
  subtotal: number;
  delivery_fee: number;
  total: number;
  payment_status: string;
  paystack_reference?: string | null;
  status?: string;
  created_at?: string;
}

interface PaystackPayment {
  amount: number;
  currency: string;
  status?: string;
  reference?: string;
}

async function sendConfirmation(order: {
  orderId: string;
  customer: { fullName?: string; email?: string };
  total: number;
}) {
  if (!isEmailConfigured() || !order.customer?.email) return;
  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: process.env.SMTP_SECURE === "true",
    auth: process.env.SMTP_USER
      ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
      : undefined,
  });
  await transporter.sendMail({
    from: process.env.EMAIL_FROM,
    to: order.customer.email,
    subject: `DMK order confirmed — ${order.orderId}`,
    text: `Thank you, ${order.customer.fullName}. Your order ${order.orderId} is confirmed. Total paid: ₦${order.total.toLocaleString()}.`,
  });
}

async function ordersTableReady() {
  if (!supabase) return false;
  const { error } = await supabase
    .from("orders")
    .select("order_id, idempotency_key, authorization_url, request_fingerprint")
    .limit(1);
  if (error?.code === "PGRST205" || error?.code === "42P01") return false;
  if (error) throw error;
  return true;
}

async function requireUser(request: NextRequest) {
  const authorization = request.headers.get("authorization") || "";
  const token = authorization.startsWith("Bearer ")
    ? authorization.slice(7)
    : "";
  if (!supabase || !token)
    return {
      error: json(request, supabase ? 401 : 503, {
        error: supabase ? "Sign in to continue" : "Supabase is not configured",
      }),
    };
  const { data, error } = await supabase.auth.getUser(token);
  if (error || !data.user)
    return {
      error: json(request, 401, {
        error: "Your session has expired. Sign in again.",
      }),
    };
  return { user: data.user };
}

function isAdmin(user: { email?: string }) {
  const approved = (process.env.ADMIN_EMAILS || "")
    .split(",")
    .map((email) => email.trim().toLowerCase())
    .filter(Boolean);
  return Boolean(user.email && approved.includes(user.email.toLowerCase()));
}

function mapOrder(data: StoredOrder) {
  return {
    orderId: data.order_id,
    customer: data.customer,
    items: data.items,
    subtotal: data.subtotal,
    deliveryFee: data.delivery_fee,
    total: data.total,
    paymentStatus: data.payment_status,
    status: data.status,
    createdAt: data.created_at,
  };
}

function normalizeOrderId(value: string) {
  const trimmed = value.trim();
  const generatedId = /^DMK-(\d+)-([a-f\d]{6})$/i.exec(trimmed);
  return generatedId
    ? `DMK-${generatedId[1]}-${generatedId[2].toLowerCase()}`
    : trimmed;
}

function orderResponse(data: StoredOrder) {
  return {
    orderId: data.order_id,
    customer: data.customer,
    items: data.items,
    subtotal: data.subtotal,
    deliveryFee: data.delivery_fee,
    total: data.total,
    paymentStatus: data.payment_status,
  };
}

function createDeliveryToken(orderId: string, userId: string) {
  const expiresAt = Date.now() + 10 * 60 * 1000;
  const payload = Buffer.from(
    JSON.stringify({ orderId, userId, expiresAt }),
  ).toString("base64url");
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const signature = crypto
    .createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  return `${payload}.${signature}`;
}

function validDeliveryToken(token: string, orderId: string, userId: string) {
  if (!token || !process.env.SUPABASE_SERVICE_ROLE_KEY) return false;
  const [payload, signature, ...rest] = token.split(".");
  if (!payload || !signature || rest.length) return false;
  const expected = crypto
    .createHmac("sha256", process.env.SUPABASE_SERVICE_ROLE_KEY)
    .update(payload)
    .digest();
  const received = Buffer.from(signature, "base64url");
  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  )
    return false;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return (
      data.orderId === orderId &&
      data.userId === userId &&
      data.expiresAt > Date.now()
    );
  } catch {
    return false;
  }
}

async function paystack(path: string, options: RequestInit = {}) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const response = await fetch(`https://api.paystack.co${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${secret}`,
      "Content-Type": "application/json",
      ...options.headers,
    },
    signal: AbortSignal.timeout(15000),
  });
  return { response, result: await response.json() };
}

async function markOrderPaid(reference: string, payment: PaystackPayment) {
  if (!supabase) return null;
  const { data: order, error } = await supabase
    .from("orders")
    .select("*")
    .eq("paystack_reference", reference)
    .maybeSingle();
  if (error) throw error;
  if (!order) return null;
  if (
    Number(payment.amount) !== order.total * 100 ||
    payment.currency !== "NGN"
  )
    throw new Error("Payment amount or currency does not match the order");
  if (order.payment_status !== "paid") {
    const { data: updated, error: updateError } = await supabase
      .from("orders")
      .update({ payment_status: "paid", paid_at: new Date().toISOString() })
      .eq("order_id", order.order_id)
      .eq("payment_status", "pending")
      .select("order_id")
      .maybeSingle();
    if (updateError) throw updateError;
    if (updated) {
      try {
        await sendConfirmation(
          orderResponse({ ...order, payment_status: "paid" }),
        );
      } catch (emailError) {
        console.error("Unable to send order confirmation email:", emailError);
      }
    }
  }
  return orderResponse({ ...order, payment_status: "paid" });
}

async function handleWebhook(request: NextRequest) {
  const secret = process.env.PAYSTACK_SECRET_KEY;
  const signature = request.headers.get("x-paystack-signature");
  if (!secret || !signature)
    return json(request, 401, { error: "Unauthorized" });
  const raw = await request.arrayBuffer();
  const expected = crypto
    .createHmac("sha512", secret)
    .update(Buffer.from(raw))
    .digest();
  const received = Buffer.from(signature, "hex");
  if (
    received.length !== expected.length ||
    !crypto.timingSafeEqual(received, expected)
  )
    return json(request, 401, { error: "Unauthorized" });
  let event: { event?: string; data?: PaystackPayment };
  try {
    event = JSON.parse(Buffer.from(raw).toString("utf8"));
  } catch {
    return json(request, 400, { error: "Invalid webhook payload" });
  }
  if (event.event !== "charge.success") return json(request, 200, { ok: true });
  try {
    if (!(await ordersTableReady()))
      return json(request, 503, {
        error: "Supabase orders table is not ready",
      });
    if (
      !event.data ||
      typeof event.data.reference !== "string" ||
      typeof event.data.amount !== "number" ||
      typeof event.data.currency !== "string"
    ) {
      return json(request, 400, { error: "Invalid payment event" });
    }
    const order = await markOrderPaid(event.data.reference, event.data);
    return order
      ? json(request, 200, { ok: true })
      : json(request, 503, { error: "Order is not available yet" });
  } catch (error) {
    console.error("Unable to process Paystack webhook:", error);
    return json(request, 500, { error: "Unable to process payment event" });
  }
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  const route = path.join("/");

  if (route === "health") {
    let ready = false;
    if (supabase) {
      try {
        ready = await ordersTableReady();
      } catch (error) {
        console.error(error);
      }
    }
    return json(request, 200, {
      ok: true,
      supabase: ready,
      supabaseConfigured: Boolean(supabase),
      paystack: Boolean(process.env.PAYSTACK_SECRET_KEY),
      email: isEmailConfigured(),
    });
  }

  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const user = auth.user!;

  if (route === "account/orders") {
    if (!supabase)
      return json(request, 503, { error: "Supabase is not configured" });
    try {
      if (!(await ordersTableReady()))
        return json(request, 503, {
          error: "Supabase orders table is not ready",
        });
      const { data, error } = await supabase
        .from("orders")
        .select(
          "order_id, customer, items, subtotal, delivery_fee, total, status, payment_status, created_at, paystack_reference, authorization_url",
        )
        .eq("user_id", user.id)
        .order("created_at", { ascending: false });
      if (error) throw error;
      return json(request, 200, {
        orders: data.map((order) => ({
          ...mapOrder(order),
          paystackReference: order.paystack_reference,
          authorizationUrl: order.authorization_url,
        })),
      });
    } catch (error) {
      console.error(error);
      return json(request, 500, { error: "Unable to retrieve your orders" });
    }
  }

  if (route === "admin/orders") {
    if (!isAdmin(user)) return json(request, 403, { error: "Forbidden" });
    try {
      if (!(await ordersTableReady()))
        return json(request, 503, {
          error: "Supabase orders table is not ready",
        });
      const { data, error } = await supabase!
        .from("orders")
        .select(
          "order_id, customer, items, subtotal, delivery_fee, total, status, payment_status, created_at",
        )
        .eq("payment_status", "paid")
        .order("created_at", { ascending: false })
        .limit(200);
      if (error) throw error;
      return json(request, 200, { orders: data.map(mapOrder) });
    } catch (error) {
      console.error(error);
      return json(request, 500, { error: "Unable to retrieve orders" });
    }
  }

  if (route.startsWith("payments/attempt/")) {
    const idempotencyKey = decodeURIComponent(route.slice("payments/attempt/".length));
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(idempotencyKey))
      return json(request, 400, { error: "Invalid payment attempt key" });
    try {
      const { data: attempt, error } = await supabase!
        .from("orders")
        .select("order_id, payment_status, paystack_reference, authorization_url")
        .eq("user_id", user.id)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (error) throw error;
      if (!attempt) return json(request, 404, { error: "Payment attempt not found" });
      if (attempt.payment_status === "paid")
        return json(request, 200, { orderId: attempt.order_id, paymentStatus: "paid" });
      if (!attempt.paystack_reference)
        return json(request, 502, { error: "Payment attempt is still being prepared. Check again shortly." });

      const { response, result } = await paystack(
        `/transaction/verify/${encodeURIComponent(attempt.paystack_reference)}`,
      );
      if (response.status === 404) {
        return json(request, 200, {
          orderId: attempt.order_id,
          paymentStatus: "pending",
          reference: attempt.paystack_reference,
          providerStatus: "not_initialized",
          authorizationUrl: attempt.authorization_url || undefined,
        });
      }
      if (!response.ok || !result.status || !result.data)
        return json(request, 502, { error: "Unable to check payment status with Paystack" });
      if (result.data.status === "success") {
        const order = await markOrderPaid(attempt.paystack_reference, result.data);
        if (!order) return json(request, 404, { error: "Order not found" });
        return json(request, 200, { orderId: order.orderId, paymentStatus: "paid" });
      }
      return json(request, 200, {
        orderId: attempt.order_id,
        paymentStatus: "pending",
        reference: attempt.paystack_reference,
        providerStatus: typeof result.data.status === "string" ? result.data.status : "pending",
        authorizationUrl: attempt.authorization_url || undefined,
      });
    } catch (error) {
      console.error(error);
      return json(request, 500, { error: "Unable to recover payment attempt" });
    }
  }

  if (route.startsWith("payments/verify/")) {
    const reference = decodeURIComponent(
      route.slice("payments/verify/".length),
    );
    if (!process.env.PAYSTACK_SECRET_KEY)
      return json(request, 503, { error: "Paystack is not configured" });
    try {
      if (!(await ordersTableReady()))
        return json(request, 503, {
          error: "Supabase orders table is not ready",
        });
      const { data: owned, error: ownerError } = await supabase!
        .from("orders")
        .select("order_id, authorization_url")
        .eq("paystack_reference", reference)
        .eq("user_id", user.id)
        .maybeSingle();
      if (ownerError) throw ownerError;
      if (!owned) return json(request, 404, { error: "Order not found" });
      const { response, result } = await paystack(
        `/transaction/verify/${encodeURIComponent(reference)}`,
      );
      if (!response.ok || !result.status || !result.data)
        return json(request, 502, { error: "Unable to check payment status with Paystack" });
      if (result.data.status !== "success") {
        return json(request, 200, {
          orderId: owned.order_id,
          paymentStatus: "pending",
          reference,
          providerStatus: typeof result.data.status === "string" ? result.data.status : "pending",
          authorizationUrl: owned.authorization_url || undefined,
        });
      }
      const order = await markOrderPaid(reference, result.data);
      return order
        ? json(request, 200, order)
        : json(request, 404, { error: "Order not found" });
    } catch (error) {
      console.error(error);
      return json(request, 500, { error: "Unable to verify payment" });
    }
  }

  return json(request, 404, { error: "Not found" });
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  const route = path.join("/");

  if (route === "paystack/webhook") return handleWebhook(request);

  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const user = auth.user!;
  const body = await request.json().catch(() => null);

  if (route === "payments/initialize") {
    if (!process.env.PAYSTACK_SECRET_KEY)
      return json(request, 503, { error: "Paystack is not configured" });
    if (!supabase)
      return json(request, 503, { error: "Supabase is not configured" });
    const idempotencyKey = request.headers.get("idempotency-key") || "";
    if (!/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(idempotencyKey))
      return json(request, 400, { error: "A valid payment attempt key is required" });
    try {
      if (!(await ordersTableReady()))
        return json(request, 503, {
          error: "Supabase orders table is not ready",
        });
      const method = body?.customer?.fulfillmentMethod;
      const customerName =
        typeof body?.customer?.fullName === "string"
          ? body.customer.fullName.trim()
          : "";
      const customerPhone =
        typeof body?.customer?.phone === "string"
          ? body.customer.phone.trim()
          : "";
      const customerAddress =
        typeof body?.customer?.address === "string"
          ? body.customer.address.trim()
          : "";
      const deliveryDate =
        typeof body?.customer?.deliveryDate === "string"
          ? body.customer.deliveryDate
          : "";
      const deliveryTime =
        typeof body?.customer?.deliveryTime === "string"
          ? body.customer.deliveryTime
          : "";
      const specialInstructions =
        typeof body?.customer?.specialInstructions === "string"
          ? body.customer.specialInstructions.trim()
          : "";
      const dateParts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(deliveryDate);
      const parsedDate = dateParts
        ? new Date(Date.UTC(Number(dateParts[1]), Number(dateParts[2]) - 1, Number(dateParts[3])))
        : null;
      const validDeliveryDate = Boolean(
        dateParts
        && parsedDate
        && parsedDate.getUTCFullYear() === Number(dateParts[1])
        && parsedDate.getUTCMonth() === Number(dateParts[2]) - 1
        && parsedDate.getUTCDate() === Number(dateParts[3]),
      );
      const phoneDigits = customerPhone.replace(/\D/g, "");

      if (!user.email || !customerName || !customerPhone)
        return json(request, 400, { error: "Customer name and phone number are required" });
      if (!/^\+?[\d\s()-]+$/.test(customerPhone) || phoneDigits.length < 7 || phoneDigits.length > 15)
        return json(request, 400, { error: "Enter a valid phone number" });
      if (method !== "delivery" && method !== "collection")
        return json(request, 400, { error: "Select delivery or collection for your order" });
      if (method === "delivery" && !customerAddress)
        return json(request, 400, { error: "A delivery address is required" });
      if (
        body?.customer?.specialInstructions !== undefined &&
        typeof body.customer.specialInstructions !== "string"
      )
        return json(request, 400, { error: "Special instructions must be text" });
      if (specialInstructions.length > 500)
        return json(request, 400, { error: "Special instructions are too long" });
      if (!validDeliveryDate || !/^([01]\d|2[0-3]):[0-5]\d$/.test(deliveryTime))
        return json(request, 400, { error: "Select a valid preferred date and time" });

      const { items, subtotal } = calculateOrderPricing(body?.items);
      const deliveryFee =
        method === "delivery" ? ORDER_PRICES.deliveryFee : 0;
      const total = subtotal + deliveryFee;
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(total * 100))
        return json(request, 400, { error: "The order total is invalid" });
      const customer = {
        fullName: customerName,
        phone: customerPhone,
        email: user.email,
        address: customerAddress,
        fulfillmentMethod: method,
        deliveryDate,
        deliveryTime,
        specialInstructions,
      };
      const requestFingerprint = crypto
        .createHash("sha256")
        .update(JSON.stringify({ customer, items, subtotal, deliveryFee, total }))
        .digest("hex");
      const { data: existingOrder, error: existingOrderError } = await supabase
        .from("orders")
        .select("order_id, payment_status, paystack_reference, authorization_url, request_fingerprint")
        .eq("user_id", user.id)
        .eq("idempotency_key", idempotencyKey)
        .maybeSingle();
      if (existingOrderError) throw existingOrderError;
      if (existingOrder) {
        if (existingOrder.request_fingerprint !== requestFingerprint)
          return json(request, 409, { error: "Order details changed. Return to checkout and try again." });
        if (existingOrder.payment_status === "paid")
          return json(request, 200, { orderId: existingOrder.order_id, paymentStatus: "paid" });
        if (existingOrder.authorization_url) {
          return json(request, 200, {
            authorizationUrl: existingOrder.authorization_url,
            reference: existingOrder.paystack_reference,
            orderId: existingOrder.order_id,
          });
        }
      }

      const orderId = existingOrder?.order_id
        ?? `DMK-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      const reference = existingOrder?.paystack_reference || orderId;
      if (!existingOrder) {
        const { error: insertError } = await supabase.from("orders").insert({
          order_id: orderId,
          user_id: user.id,
          customer,
          items,
          subtotal,
          delivery_fee: deliveryFee,
          total,
          payment_status: "pending",
          paystack_reference: reference,
          idempotency_key: idempotencyKey,
          request_fingerprint: requestFingerprint,
        });
        if (insertError?.code === "23505") {
          return json(request, 409, {
            error: "This payment attempt is already being prepared. Check its status before trying again.",
          });
        }
        if (insertError) throw insertError;
      }

      if (existingOrder && !existingOrder.authorization_url) {
        const { response: verifyResponse, result: verifyResult } = await paystack(
          `/transaction/verify/${encodeURIComponent(reference)}`,
        );
        if (verifyResponse.ok && verifyResult.status && verifyResult.data) {
          if (verifyResult.data.status === "success") {
            const paidOrder = await markOrderPaid(reference, verifyResult.data);
            if (paidOrder)
              return json(request, 200, { orderId: paidOrder.orderId, paymentStatus: "paid" });
          }
          return json(request, 409, {
            error: "A payment attempt already exists. Check its status again before trying to pay.",
          });
        }
        if (verifyResponse.status !== 404) {
          return json(request, 502, {
            error: "Unable to safely resume this payment attempt. Check its status again.",
          });
        }
      }

      const { response, result } = await paystack("/transaction/initialize", {
        method: "POST",
        body: JSON.stringify({
          email: user.email,
          amount: Math.round(total * 100),
          reference,
          currency: "NGN",
          callback_url: process.env.PAYSTACK_CALLBACK_URL,
          metadata: {
            order_id: orderId,
            customer_name: customer.fullName,
          },
        }),
      });
      if (!response.ok || !result.status)
        return json(request, 502, {
          error: "Payment setup could not be confirmed. Retry this same attempt before starting another payment.",
        });
      const { data: savedOrder, error: saveError } = await supabase
        .from("orders")
        .update({
          paystack_reference: result.data.reference,
          authorization_url: result.data.authorization_url,
        })
        .eq("order_id", orderId)
        .eq("user_id", user.id)
        .select("order_id")
        .maybeSingle();
      if (saveError) throw saveError;
      if (!savedOrder) throw new Error("Unable to save payment authorization details");
      return json(request, 200, {
        authorizationUrl: result.data.authorization_url,
        reference: result.data.reference,
        orderId,
      });
    } catch (error) {
      if (error instanceof OrderValidationError)
        return json(request, 400, { error: error.message });
      console.error(error);
      return json(request, 500, { error: "Unable to initialize payment" });
    }
  }

  if (route === "admin/orders/verify") {
    if (!isAdmin(user)) return json(request, 403, { error: "Forbidden" });
    const orderId =
      typeof body?.orderId === "string"
        ? normalizeOrderId(body.orderId)
        : "";
    if (!orderId || orderId.length > 100)
      return json(request, 400, {
        error: "Enter the order code provided by the customer",
      });
    try {
      if (!(await ordersTableReady()))
        return json(request, 503, {
          error: "Supabase orders table is not ready",
        });
      const { data, error } = await supabase!
        .from("orders")
        .select(
          "order_id, customer, items, subtotal, delivery_fee, total, status, payment_status, created_at, paystack_reference",
        )
        .eq("order_id", orderId)
        .maybeSingle();
      if (error) throw error;
      if (!data)
        return json(request, 404, { error: "No order matches that code" });
      let order: StoredOrder = data;
      if (
        order.payment_status !== "paid" &&
        order.paystack_reference &&
        process.env.PAYSTACK_SECRET_KEY
      ) {
        const { response: paymentResponse, result: payment } = await paystack(
          `/transaction/verify/${encodeURIComponent(order.paystack_reference)}`,
        );
        if (!paymentResponse.ok || !payment.status)
          return json(request, 502, {
            error: "Unable to verify payment with Paystack",
          });
        if (payment.data?.status === "success") {
          await markOrderPaid(order.paystack_reference, payment.data);
          order = { ...order, payment_status: "paid" };
        }
      }
      const canDeliver = order.payment_status === "paid";
      return json(request, 200, {
        order: mapOrder(order),
        canDeliver,
        verificationToken: canDeliver
          ? createDeliveryToken(order.order_id, user.id)
          : null,
      });
    } catch (error) {
      console.error(error);
      return json(request, 500, { error: "Unable to verify this order" });
    }
  }

  return json(request, 404, { error: "Not found" });
}

export async function PATCH(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
) {
  const { path } = await context.params;
  const route = path.join("/");
  const auth = await requireUser(request);
  if (auth.error) return auth.error;
  const user = auth.user!;
  if (!isAdmin(user)) return json(request, 403, { error: "Forbidden" });

  const match = route.match(/^admin\/orders\/([^/]+)\/status$/);
  if (!match) return json(request, 404, { error: "Not found" });
  const orderId = normalizeOrderId(decodeURIComponent(match[1]));
  const body = await request.json().catch(() => null);
  const status = body?.status;
  if (!orderStatuses.has(status))
    return json(request, 400, { error: "Choose a valid order status" });

  try {
    if (
      status === "out_for_delivery" &&
      !validDeliveryToken(body?.verificationToken, orderId, user.id)
    )
      return json(request, 403, {
        error:
          "Verify the customer order code before sending it out for delivery",
      });
    const { data: current, error: currentError } = await supabase!
      .from("orders")
      .select("order_id, payment_status, status")
      .eq("order_id", orderId)
      .maybeSingle();
    if (currentError) throw currentError;
    if (!current) return json(request, 404, { error: "Order not found" });
    if (
      ["preparing", "ready", "out_for_delivery", "completed"].includes(
        status,
      ) &&
      current.payment_status !== "paid"
    )
      return json(request, 409, {
        error: "Payment must be confirmed before fulfilling this order",
      });
    if (status === "completed" && current.status !== "out_for_delivery")
      return json(request, 409, {
        error: "An order must be out for delivery before it can be completed",
      });
    const { data, error } = await supabase!
      .from("orders")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("order_id", orderId)
      .eq("payment_status", current.payment_status)
      .eq("status", current.status)
      .select(
        "order_id, customer, items, subtotal, delivery_fee, total, status, payment_status, created_at",
      )
      .maybeSingle();
    if (error) throw error;
    if (!data) return json(request, 404, { error: "Order not found" });
    return json(request, 200, { order: mapOrder(data) });
  } catch (error) {
    console.error(error);
    return json(request, 500, { error: "Unable to update order status" });
  }
}
