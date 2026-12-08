"use client";

import { useCallback, useEffect, useState } from "react";
import type { Session } from "@supabase/supabase-js";
import { AccountPage } from "./components/pages/AccountPage";
import { AdminPage } from "./components/pages/AdminPage";
import { AdminLoginPage } from "./components/pages/AdminLoginPage";
import { CartPage, CheckoutPage } from "./components/pages/CartCheckoutPages";
import { CustomizePage } from "./components/pages/CustomizePage";
import { HomePage } from "./components/pages/HomePage";
import { MenuPage } from "./components/pages/MenuPage";
import {
  PaymentPage,
  SuccessPage,
} from "./components/pages/PaymentSuccessPages";
import type { PaymentRecoveryState } from "./components/pages/PaymentSuccessPages";
import { buildCartItems, drinkItems, extraItems } from "./data/menu";
import { supabase } from "./lib/supabase";
import { getScreenFromPath, screenPaths } from "./lib/routes";
import { ORDER_PRICES } from "../shared/order-pricing.js";
import {
  getAccountOrders,
  initializeOrder,
  getPaymentAttempt,
  createLocalDemoOrder,
  verifyOrder,
} from "./services/orders";
import type { AccountOrder, PaymentVerification } from "./services/orders";
import { PublicError, publicErrorMessage } from "./lib/errors";
import type {
  CustomerDetails,
  DrinkId,
  ExtraId,
  PlateSize,
  Protein,
  RiceType,
  Screen,
  CartItem,
} from "./types";

const DELIVERY_FEE = ORDER_PRICES.deliveryFee;
const PAYMENT_ATTEMPT_STORAGE_KEY = "dmk-payment-attempt-key";
const PAYMENT_REFERENCE_STORAGE_KEY = "dmk-payment-reference";
const PAYMENT_AUTH_URL_STORAGE_KEY = "dmk-payment-authorization-url";

function getScreenForCurrentLocation(): Screen {
  if (typeof window === "undefined") return "home";
  const params = new URLSearchParams(window.location.search);
  if (params.has("reference") || params.has("trxref")) return "payment";
  return getScreenFromPath(window.location.pathname);
}

function App() {
  const [screen, setScreen] = useState<Screen>(getScreenForCurrentLocation);
  const [session, setSession] = useState<Session | null>(null);
  const [authReady, setAuthReady] = useState(!supabase);
  const [accountResult, setAccountResult] = useState<{
    accessToken: string;
    refreshKey: number;
    orders: AccountOrder[];
    error: string;
  } | null>(null);
  const [refreshAccount, setRefreshAccount] = useState(0);
  const [rice, setRice] = useState<RiceType>("Jollof Rice");
  const [plate, setPlate] = useState<PlateSize>("Medium");
  const [proteinQuantities, setProteinQuantities] = useState<Record<Protein, number>>({
    Chicken: 10,
    Beef: 0,
  });
  const [extraQuantities, setExtraQuantities] = useState<Record<ExtraId, number>>({
    "extra-beef": 0,
    "extra-chicken": 0,
    "extra-plantain": 0,
    "extra-egg": 0,
  });
  const [drinkQuantities, setDrinkQuantities] = useState<Record<DrinkId, number>>({
    drink: 0,
    "table-water": 0,
  });
  const [plainRiceQuantity, setPlainRiceQuantity] = useState(0);
  const [orderId, setOrderId] = useState("");
  const [paymentRecovery, setPaymentRecovery] = useState<PaymentRecoveryState | null>(null);
  const [customer, setCustomer] = useState<CustomerDetails>({
    fullName: "",
    phone: "",
    email: "",
    address: "",
    deliveryDate: "",
    deliveryTime: "",
    specialInstructions: "",
    fulfillmentMethod: undefined,
  });
  const activeScreen =
    !session && (screen === "checkout" || screen === "payment") ? "track" : screen;

  const verifyPayment = useCallback(async (reference: string, accessToken: string) => {
    setScreen("payment");
    setPaymentRecovery({
      reference,
      status: "checking",
      message: "Checking your payment with Paystack…",
    });
    try {
      const result = await verifyOrder(reference, accessToken);
      if (result.paymentStatus === "paid") {
        setOrderId(result.orderId);
        setRefreshAccount((current) => current + 1);
        setPaymentRecovery(null);
        sessionStorage.removeItem(PAYMENT_ATTEMPT_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_REFERENCE_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_AUTH_URL_STORAGE_KEY);
        setScreen("success");
        return;
      }

      sessionStorage.setItem(PAYMENT_REFERENCE_STORAGE_KEY, reference);
      if (result.authorizationUrl) {
        sessionStorage.setItem(PAYMENT_AUTH_URL_STORAGE_KEY, result.authorizationUrl);
      }
      setPaymentRecovery({
        reference,
        status: "pending",
        message: result.providerStatus === "failed" || result.providerStatus === "abandoned"
          ? "Paystack did not complete this payment. You can resume the same attempt or check its status again."
          : "Paystack has not confirmed this payment yet. Resume the same attempt or check again before trying to pay.",
        authorizationUrl: result.authorizationUrl,
        canReturnToCheckout: ["failed", "abandoned", "not_initialized"].includes(result.providerStatus),
      });
      setScreen("payment");
    } catch (verificationError) {
      const savedReference = sessionStorage.getItem(PAYMENT_REFERENCE_STORAGE_KEY);
      const savedAuthorizationUrl = sessionStorage.getItem(PAYMENT_AUTH_URL_STORAGE_KEY);
      setPaymentRecovery({
        reference,
        status: "error",
        message: publicErrorMessage(
          verificationError,
          "We could not confirm your payment. Check its status again before trying to pay.",
        ),
        authorizationUrl: savedReference === reference ? savedAuthorizationUrl ?? undefined : undefined,
      });
      setScreen("payment");
    }
  }, []);

  const recoverPaymentAttempt = useCallback(async (idempotencyKey: string, accessToken: string) => {
    setScreen("payment");
    setPaymentRecovery({
      reference: sessionStorage.getItem(PAYMENT_REFERENCE_STORAGE_KEY) || undefined,
      status: "checking",
      message: "Recovering your payment attempt…",
    });
    try {
      const result = await getPaymentAttempt(idempotencyKey, accessToken);
      if (result.paymentStatus === "paid") {
        setOrderId(result.orderId);
        setRefreshAccount((current) => current + 1);
        setPaymentRecovery(null);
        sessionStorage.removeItem(PAYMENT_ATTEMPT_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_REFERENCE_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_AUTH_URL_STORAGE_KEY);
        setScreen("success");
        return;
      }

      sessionStorage.setItem(PAYMENT_REFERENCE_STORAGE_KEY, result.reference);
      if (result.authorizationUrl) {
        sessionStorage.setItem(PAYMENT_AUTH_URL_STORAGE_KEY, result.authorizationUrl);
      }
      setPaymentRecovery({
        reference: result.reference,
        status: "pending",
        message: result.providerStatus === "failed" || result.providerStatus === "abandoned"
          ? "Paystack did not complete this payment. You can resume the same attempt or check its status again."
          : "Paystack has not confirmed this payment yet. Resume the same attempt or check again before trying to pay.",
        authorizationUrl: result.authorizationUrl,
        canReturnToCheckout: ["failed", "abandoned", "not_initialized"].includes(result.providerStatus),
      });
    } catch (recoveryError) {
      const savedReference = sessionStorage.getItem(PAYMENT_REFERENCE_STORAGE_KEY);
      const savedAuthorizationUrl = sessionStorage.getItem(PAYMENT_AUTH_URL_STORAGE_KEY);
      setPaymentRecovery({
        reference: savedReference || undefined,
        status: "error",
        message: publicErrorMessage(
          recoveryError,
          "We could not recover your payment attempt. Check again before trying to pay.",
        ),
        authorizationUrl: savedAuthorizationUrl ?? undefined,
        canReturnToCheckout: recoveryError instanceof PublicError && recoveryError.message === "Payment attempt not found",
      });
    }
  }, []);

  useEffect(() => {
    const initialFrame = window.requestAnimationFrame(() => setScreen(getScreenForCurrentLocation()));
    const handlePopState = () => setScreen(getScreenForCurrentLocation());
    window.addEventListener("popstate", handlePopState);
    return () => {
      window.cancelAnimationFrame(initialFrame);
      window.removeEventListener("popstate", handlePopState);
    };
  }, []);

  useEffect(() => {
    if (!supabase) return;
    let active = true;
    const { data: { subscription } } = supabase.auth.onAuthStateChange((event, nextSession) => {
      setSession(nextSession);
      setAuthReady(true);
      if (event === "SIGNED_IN") {
        const destination = sessionStorage.getItem("dmk-after-sign-in");
        sessionStorage.removeItem("dmk-after-sign-in");
        if (destination === "checkout" || destination === "track") {
          if (window.location.pathname !== screenPaths[destination]) {
            window.history.pushState({}, "", screenPaths[destination]);
          }
          setScreen(destination);
        }
      }
    });
    supabase.auth.getSession().then(({ data }) => {
      if (active) {
        setSession(data.session);
        setAuthReady(true);
      }
    });
    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (!authReady || session || (screen !== "checkout" && screen !== "payment")) return;
    sessionStorage.setItem("dmk-after-sign-in", "checkout");
    if (window.location.pathname !== screenPaths.track) {
      window.history.replaceState({}, "", screenPaths.track);
    }
  }, [authReady, screen, session]);

  useEffect(() => {
    if (!session) return;
    let active = true;
    const refreshKey = refreshAccount;
    getAccountOrders(session.access_token)
      .then((result) => {
        if (active) setAccountResult({ ...result, accessToken: session.access_token, refreshKey, error: "" });
      })
      .catch((error: unknown) => {
        if (active) {
          setAccountResult({
            accessToken: session.access_token,
            refreshKey,
            orders: [],
            error: publicErrorMessage(error, "Unable to load your orders."),
          });
        }
      });
    return () => { active = false; };
  }, [session, refreshAccount]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const reference = params.get("reference") || params.get("trxref");
    if (!session) return;
    const idempotencyKey = sessionStorage.getItem(PAYMENT_ATTEMPT_STORAGE_KEY);
    if (!reference && !idempotencyKey) return;

    const frame = window.requestAnimationFrame(() => {
      if (reference) {
        void verifyPayment(reference, session.access_token);
      } else if (idempotencyKey) {
        void recoverPaymentAttempt(idempotencyKey, session.access_token);
      }
    });
    return () => window.cancelAnimationFrame(frame);
  }, [session, verifyPayment, recoverPaymentAttempt]);

  const cartItems = buildCartItems(rice, plate, proteinQuantities, extraQuantities, drinkQuantities, plainRiceQuantity);
  const subtotal = cartItems.reduce((total, item) => total + item.quantity * item.unitPrice, 0);
  const cartCount = cartItems.reduce((total, item) => total + item.quantity, 0);
  const deliveryFee = customer.fulfillmentMethod === "delivery" ? DELIVERY_FEE : 0;
  const orderTotal = subtotal + deliveryFee;

  const navigate = (nextScreen: Screen) => {
    if (nextScreen === "checkout") {
      sessionStorage.removeItem(PAYMENT_ATTEMPT_STORAGE_KEY);
      sessionStorage.removeItem(PAYMENT_REFERENCE_STORAGE_KEY);
      sessionStorage.removeItem(PAYMENT_AUTH_URL_STORAGE_KEY);
      setPaymentRecovery(null);
    }
    if ((nextScreen === "checkout" || nextScreen === "payment") && !session) {
      sessionStorage.setItem("dmk-after-sign-in", "checkout");
      if (window.location.pathname !== screenPaths.track) {
        window.history.pushState({}, "", screenPaths.track);
      }
      setScreen("track");
      return;
    }
    if (nextScreen === "checkout" && session) {
      setCustomer((current) => ({
        ...current,
        fullName: current.fullName || String(session.user.user_metadata.full_name ?? ""),
      }));
    }
    if (window.location.pathname !== screenPaths[nextScreen]) {
      window.history.pushState({}, "", screenPaths[nextScreen]);
    }
    setScreen(nextScreen);
  };

  const handlePay = async () => {
    if (!session) throw new PublicError("Sign in to your account before placing an order.");
    const orderCustomer = { ...customer, email: session.user.email ?? customer.email };
    if (!customer.fulfillmentMethod) throw new PublicError("Select delivery or collection before placing your order.");
    if (!customer.fullName.trim()) throw new PublicError("Enter your full name before placing your order.");
    const phoneDigits = customer.phone.replace(/\D/g, "");
    if (!/^\+?[\d\s()-]+$/.test(customer.phone.trim()) || phoneDigits.length < 7 || phoneDigits.length > 15) {
      throw new PublicError("Enter a valid phone number before placing your order.");
    }
    if (customer.fulfillmentMethod === "delivery" && !customer.address.trim()) {
      throw new PublicError("Enter a delivery address before placing your order.");
    }
    if (!customer.deliveryDate || !customer.deliveryTime) {
      throw new PublicError("Choose a preferred date and time before placing your order.");
    }
    const demoOrder = await createLocalDemoOrder(orderCustomer, cartItems, deliveryFee);
    const idempotencyKey = sessionStorage.getItem(PAYMENT_ATTEMPT_STORAGE_KEY) || window.crypto.randomUUID();
    sessionStorage.setItem(PAYMENT_ATTEMPT_STORAGE_KEY, idempotencyKey);
    const result = await initializeOrder(demoOrder, session.access_token, idempotencyKey);
    setOrderId(result.orderId);
    if (result.paymentStatus === "paid") {
      setRefreshAccount((current) => current + 1);
      setPaymentRecovery(null);
      sessionStorage.removeItem(PAYMENT_ATTEMPT_STORAGE_KEY);
      sessionStorage.removeItem(PAYMENT_REFERENCE_STORAGE_KEY);
      sessionStorage.removeItem(PAYMENT_AUTH_URL_STORAGE_KEY);
      setScreen("success");
      return;
    }
    if (!result.authorizationUrl) throw new PublicError("Payment setup is still being confirmed. Check payment status before trying again.");
    if (result.reference) {
      sessionStorage.setItem(PAYMENT_REFERENCE_STORAGE_KEY, result.reference);
      sessionStorage.setItem(PAYMENT_AUTH_URL_STORAGE_KEY, result.authorizationUrl);
    }
    window.location.assign(result.authorizationUrl);
  };

  const checkAccountPayment = async (order: AccountOrder): Promise<PaymentVerification> => {
    if (!session) throw new PublicError("Sign in to check this payment.");
    if (!order.paystackReference) throw new PublicError("This order has no payment reference to check.");

    const result = await verifyOrder(order.paystackReference, session.access_token);
    if (result.paymentStatus === "paid") {
      setOrderId(result.orderId);
      setRefreshAccount((current) => current + 1);
      setPaymentRecovery(null);
      if (sessionStorage.getItem(PAYMENT_REFERENCE_STORAGE_KEY) === order.paystackReference) {
        sessionStorage.removeItem(PAYMENT_ATTEMPT_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_REFERENCE_STORAGE_KEY);
        sessionStorage.removeItem(PAYMENT_AUTH_URL_STORAGE_KEY);
      }
      navigate("success");
    }
    return result;
  };

  const resumePaystackPayment = (authorizationUrl: string): boolean => {
    try {
      const url = new URL(authorizationUrl);
      if (url.protocol !== "https:" || url.hostname !== "checkout.paystack.com") {
        return false;
      }
      window.location.assign(url.href);
      return true;
    } catch (error) {
      console.error("Unable to resume Paystack payment:", error);
      return false;
    }
  };

  return (
    <main
      className="min-h-screen bg-[#fff6ec] font-sans text-[#2a201b] min-[700px]:bg-[#fffdfa]"
    >
      {activeScreen === "home" && (
        <HomePage
          screen={activeScreen}
          onNavigate={navigate}
          onSelectRice={setRice}
          cartCount={cartCount}
        />
      )}
      {activeScreen === "menu" && (
        <MenuPage
          onNavigate={navigate}
          onSelectRice={setRice}
          cartCount={cartCount}
        />
      )}
      {activeScreen === "customize" && (
        <CustomizePage
          rice={rice}
          plate={plate}
          proteinQuantities={proteinQuantities}
          extraQuantities={extraQuantities}
          drinkQuantities={drinkQuantities}
          onNavigate={navigate}
          onPlateChange={setPlate}
          onProteinQuantityChange={(protein, quantity) =>
            setProteinQuantities((current) => ({ ...current, [protein]: quantity }))
          }
          onExtraQuantityChange={(id, quantity) =>
            setExtraQuantities((current) => ({ ...current, [id]: quantity }))
          }
          onDrinkQuantityChange={(id, quantity) =>
            setDrinkQuantities((current) => ({ ...current, [id]: quantity }))
          }
          plainRiceQuantity={plainRiceQuantity}
          onPlainRiceQuantityChange={setPlainRiceQuantity}
          cartCount={cartCount}
        />
      )}
      {activeScreen === "cart" && (
        <CartPage
          items={cartItems}
          deliveryFee={deliveryFee}
          onNavigate={navigate}
          onItemQuantityChange={(item: CartItem, quantity: number) => {
            if (item.id === "rice-plain") {
              setPlainRiceQuantity(quantity);
              return;
            }
            if (item.id === "rice-chicken" || item.id === "rice-beef") {
              const protein = item.id === "rice-chicken" ? "Chicken" : "Beef";
              setProteinQuantities((current) => ({ ...current, [protein]: quantity }));
              return;
            }
            const extra = extraItems.find((candidate) => candidate.id === item.id);
            if (extra) {
              setExtraQuantities((current) => ({ ...current, [extra.id]: quantity }));
              return;
            }
            const drink = drinkItems.find((candidate) => candidate.id === item.id);
            if (drink) setDrinkQuantities((current) => ({ ...current, [drink.id]: quantity }));
          }}
        />
      )}
      {activeScreen === "checkout" && (
        <CheckoutPage
          customer={customer}
          receiptEmail={session?.user.email ?? ""}
          onCustomerChange={setCustomer}
          onFulfillmentChange={(method) => setCustomer((current) => ({ ...current, fulfillmentMethod: method }))}
          onNavigate={navigate}
        />
      )}
      {activeScreen === "payment" && (
        <PaymentPage
          total={orderTotal}
          onNavigate={navigate}
          onPay={handlePay}
          paymentRecovery={paymentRecovery}
          onRetryPaymentVerification={() => {
            if (!session || !paymentRecovery) return;
            const attemptKey = sessionStorage.getItem(PAYMENT_ATTEMPT_STORAGE_KEY);
            if (attemptKey) {
              void recoverPaymentAttempt(attemptKey, session.access_token);
            } else if (paymentRecovery.reference) {
              void verifyPayment(paymentRecovery.reference, session.access_token);
            }
          }}
          onResumePayment={() => {
            if (
              paymentRecovery?.authorizationUrl &&
              !resumePaystackPayment(paymentRecovery.authorizationUrl)
            ) {
              setPaymentRecovery({
                ...paymentRecovery,
                status: "error",
                message: "This payment link is invalid. Check its status again.",
                authorizationUrl: undefined,
              });
            }
          }}
          onReturnToCheckout={() => navigate("checkout")}
        />
      )}
      {activeScreen === "success" && (
        <SuccessPage orderId={orderId} onNavigate={navigate} />
      )}
      {activeScreen === "track" && (
        <AccountPage
          session={session}
          orders={accountResult?.accessToken === session?.access_token ? accountResult?.orders ?? [] : []}
          loadingOrders={Boolean(
            session &&
            (accountResult?.accessToken !== session.access_token ||
              accountResult.refreshKey !== refreshAccount),
          )}
          accountError={accountResult?.accessToken === session?.access_token ? accountResult?.error ?? "" : ""}
          onNavigate={navigate}
          onRefresh={() => setRefreshAccount((current) => current + 1)}
          onCheckPayment={checkAccountPayment}
          onResumePayment={resumePaystackPayment}
          cartCount={cartCount}
        />
      )}
      {activeScreen === "admin" && (
        <AdminPage session={session} onNavigate={navigate} />
      )}
      {activeScreen === "admin-login" && (
        <AdminLoginPage onNavigate={navigate} />
      )}
    </main>
  );
}

export default App;
