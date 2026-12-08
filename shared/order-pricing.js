export const ORDER_PRICES = Object.freeze({
  deliveryFee: 1500,
  plates: Object.freeze({ Medium: 2300, Big: 3200 }),
  extras: Object.freeze({
    'extra-beef': 800,
    'extra-chicken': 1300,
    'extra-plantain': 150,
    'extra-egg': 500,
  }),
  drinks: Object.freeze({
    drink: 490,
    'table-water': 295,
  }),
})

const riceImages = Object.freeze({
  'Jollof Rice': '/jollof.jpeg',
  'Mixed Rice': '/mixed.jpeg',
})

const extraDetails = Object.freeze({
  'extra-beef': { name: 'Extra Beef', description: 'Extra protein' },
  'extra-chicken': { name: 'Extra Chicken', description: 'Extra protein' },
  'extra-plantain': { name: 'Extra Plantain', description: 'Extra protein' },
  'extra-egg': { name: 'Extra Egg', description: 'Extra protein' },
})

const drinkDetails = Object.freeze({
  drink: { name: 'Drink', description: 'Drink' },
  'table-water': { name: 'Table Water', description: 'Drink' },
})

export class OrderValidationError extends Error {}

function invalidOrder() {
  return new OrderValidationError('The selected order items are invalid. Please review your cart.')
}

function canonicalRiceItem(item, quantity) {
  const plate = item.description === 'Medium Plate'
    ? 'Medium'
    : item.description === 'Big Plate'
      ? 'Big'
      : null
  if (!plate) throw invalidOrder()

  const rice = Object.keys(riceImages).find((candidate) => {
    if (item.id === 'rice-chicken') return item.name === `${candidate} with Chicken`
    if (item.id === 'rice-beef') return item.name === `${candidate} with Beef`
    return item.id === 'rice-plain' && item.name === `${candidate} (Rice Only)`
  })
  if (!rice) throw invalidOrder()

  return {
    id: item.id,
    name: item.name,
    description: `${plate} Plate`,
    quantity,
    unitPrice: ORDER_PRICES.plates[plate],
    image: riceImages[rice],
  }
}

export function calculateOrderPricing(inputItems) {
  if (!Array.isArray(inputItems) || inputItems.length === 0 || inputItems.length > 9) {
    throw invalidOrder()
  }

  const seen = new Set()
  const items = inputItems.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw invalidOrder()
    if (typeof item.id !== 'string' || seen.has(item.id)) throw invalidOrder()
    if (!Number.isSafeInteger(item.quantity) || item.quantity <= 0) throw invalidOrder()
    seen.add(item.id)

    if (item.id === 'rice-chicken' || item.id === 'rice-beef' || item.id === 'rice-plain') {
      return canonicalRiceItem(item, item.quantity)
    }

    if (Object.hasOwn(ORDER_PRICES.extras, item.id)) {
      const details = extraDetails[item.id]
      return {
        id: item.id,
        ...details,
        quantity: item.quantity,
        unitPrice: ORDER_PRICES.extras[item.id],
        image: riceImages['Jollof Rice'],
      }
    }

    if (Object.hasOwn(ORDER_PRICES.drinks, item.id)) {
      const details = drinkDetails[item.id]
      return {
        id: item.id,
        ...details,
        quantity: item.quantity,
        unitPrice: ORDER_PRICES.drinks[item.id],
        image: '',
      }
    }

    throw invalidOrder()
  })

  const subtotal = items.reduce((total, item) => total + item.quantity * item.unitPrice, 0)
  if (!Number.isSafeInteger(subtotal) || subtotal <= 0) throw invalidOrder()
  return { items, subtotal }
}
