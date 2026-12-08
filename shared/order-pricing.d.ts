export interface PricedCartItem {
  id: string
  name: string
  description: string
  quantity: number
  unitPrice: number
  image: string
}

export const ORDER_PRICES: {
  readonly deliveryFee: number
  readonly plates: { readonly Medium: number; readonly Big: number }
  readonly extras: Readonly<Record<'extra-beef' | 'extra-chicken' | 'extra-plantain' | 'extra-egg', number>>
  readonly drinks: Readonly<Record<'drink' | 'table-water', number>>
}

export class OrderValidationError extends Error {}

export function calculateOrderPricing(inputItems: unknown): {
  items: PricedCartItem[]
  subtotal: number
}
