import type { CartItem, CustomerDetails, Order, OrderStatus } from '../types'
import { PublicError } from '../lib/errors'

export type AccountOrder = Pick<
  Order,
  'orderId' | 'customer' | 'items' | 'subtotal' | 'deliveryFee' | 'total' | 'paymentStatus' | 'status' | 'createdAt'
> & {
  paystackReference?: string | null
  authorizationUrl?: string | null
}

async function getError(response: Response, fallback: string) {
  const body = await response.json().catch(() => null)
  const safeMessage = typeof body?.error === 'string' ? body.error : ''
  return new PublicError(safeMessage || fallback)
}

async function fetchApi(
  input: RequestInfo | URL,
  init?: RequestInit,
  timeoutMessage = 'The request timed out. Please try again.',
  networkMessage = "We couldn't connect just now. Please try again in a moment.",
): Promise<Response> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 20000)
  try {
    return await fetch(input, { ...init, signal: controller.signal })
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new PublicError(timeoutMessage, { cause: error })
    }
    if (error instanceof TypeError) {
      throw new PublicError(networkMessage, { cause: error })
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

export interface PaymentInitialization {
  authorizationUrl?: string
  reference?: string
  orderId: string
  paymentStatus?: 'paid'
}

export async function initializeOrder(
  order: Order,
  accessToken: string,
  idempotencyKey: string,
): Promise<PaymentInitialization> {
  const response = await fetchApi('/api/payments/initialize', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'Idempotency-Key': idempotencyKey,
    },
    body: JSON.stringify(order),
  },
  'We could not confirm whether payment setup completed. Check payment status before retrying.',
  'We could not confirm whether payment setup completed. Check payment status before retrying.')

  if (!response.ok) throw await getError(response, 'Unable to start payment')

  const result: unknown = await response.json()
  if (
    !result ||
    typeof result !== 'object' ||
    !('orderId' in result) ||
    typeof result.orderId !== 'string'
  ) {
    throw new PublicError('Payment setup returned an invalid response.')
  }
  const orderId = result.orderId
  const payload = result
  const paymentStatus = 'paymentStatus' in payload && payload.paymentStatus === 'paid'
    ? 'paid'
    : undefined
  return {
    orderId,
    authorizationUrl: 'authorizationUrl' in payload && typeof payload.authorizationUrl === 'string'
      ? payload.authorizationUrl
      : undefined,
    reference: 'reference' in payload && typeof payload.reference === 'string'
      ? payload.reference
      : undefined,
    paymentStatus,
  }
}

export type PaymentVerification =
  | { orderId: string; paymentStatus: 'paid' }
  | {
      orderId: string
      paymentStatus: 'pending'
      reference: string
      providerStatus: string
      authorizationUrl?: string
    }

function parsePaymentVerification(result: unknown, fallbackReference?: string): PaymentVerification {
  if (!result || typeof result !== 'object' || !('orderId' in result) || typeof result.orderId !== 'string') {
    throw new PublicError('Payment verification returned an invalid response.')
  }
  if ('paymentStatus' in result && result.paymentStatus === 'paid') {
    return { orderId: result.orderId, paymentStatus: 'paid' }
  }
  if (
    'paymentStatus' in result &&
    result.paymentStatus === 'pending' &&
    'providerStatus' in result &&
    typeof result.providerStatus === 'string'
  ) {
    const reference = 'reference' in result && typeof result.reference === 'string'
      ? result.reference
      : fallbackReference
    if (!reference) throw new PublicError('Payment verification returned an invalid response.')
    return {
      orderId: result.orderId,
      paymentStatus: 'pending',
      reference,
      providerStatus: result.providerStatus,
      authorizationUrl: 'authorizationUrl' in result && typeof result.authorizationUrl === 'string'
        ? result.authorizationUrl
        : undefined,
    }
  }
  throw new PublicError('Payment verification returned an invalid status.')
}

export async function verifyOrder(reference: string, accessToken: string): Promise<PaymentVerification> {
  const response = await fetchApi(`/api/payments/verify/${encodeURIComponent(reference)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  },
  'We could not confirm the payment status. You can safely check again.',
  'We could not confirm the payment status. You can safely check again.')

  if (!response.ok) throw await getError(response, 'Unable to verify payment')

  return parsePaymentVerification(await response.json(), reference)
}

export async function getPaymentAttempt(
  idempotencyKey: string,
  accessToken: string,
): Promise<PaymentVerification> {
  const response = await fetchApi(`/api/payments/attempt/${encodeURIComponent(idempotencyKey)}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  },
  'We could not recover the payment attempt. Check again in a moment.',
  'We could not recover the payment attempt. Check again in a moment.')

  if (!response.ok) throw await getError(response, 'Unable to recover payment attempt')

  return parsePaymentVerification(await response.json())
}

export async function getAccountOrders(accessToken: string): Promise<{ orders: AccountOrder[] }> {
  const response = await fetchApi('/api/account/orders', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })

  if (!response.ok) throw await getError(response, 'Unable to load your orders')

  return response.json()
}

export async function getAdminOrders(accessToken: string): Promise<AccountOrder[]> {
  const response = await fetchApi('/api/admin/orders', {
    headers: { Authorization: `Bearer ${accessToken}` },
  })
  if (response.status === 403) {
    throw new PublicError('This account is not authorized for admin access.')
  }
  if (!response.ok) throw await getError(response, 'Unable to load admin orders')
  const result: { orders: AccountOrder[] } = await response.json()
  return result.orders
}

export async function verifyAdminOrder(
  orderId: string,
  accessToken: string,
): Promise<{ order: AccountOrder; canDeliver: boolean; verificationToken: string | null }> {
  const response = await fetchApi('/api/admin/orders/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ orderId }),
  })
  if (!response.ok) throw await getError(response, 'Unable to verify this order')
  return response.json()
}

export async function updateOrderStatus(
  orderId: string,
  status: OrderStatus,
  accessToken: string,
  verificationToken?: string,
): Promise<AccountOrder> {
  const response = await fetchApi(`/api/admin/orders/${encodeURIComponent(orderId)}/status`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
    body: JSON.stringify({ status, verificationToken }),
  })
  if (!response.ok) throw await getError(response, 'Unable to update order status')
  const result: { order: AccountOrder } = await response.json()
  return result.order
}

export async function createLocalDemoOrder(
  customer: CustomerDetails,
  items: CartItem[],
  deliveryFee: number,
): Promise<Order> {
  const subtotal = items.reduce((total, item) => total + item.quantity * item.unitPrice, 0)
  return {
    orderId: `DMK-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-0042`,
    customer,
    items,
    subtotal,
    deliveryFee,
    total: subtotal + deliveryFee,
    paymentStatus: 'pending',
  }
}
