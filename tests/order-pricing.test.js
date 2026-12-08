import assert from 'node:assert/strict'
import test from 'node:test'
import { calculateOrderPricing, OrderValidationError, ORDER_PRICES } from '../shared/order-pricing.js'

test('rebuilds prices and display details from the server catalog', () => {
  const result = calculateOrderPricing([
    {
      id: 'rice-chicken',
      name: 'Jollof Rice with Chicken',
      description: 'Big Plate',
      quantity: 2,
      unitPrice: 1,
      image: 'https://invalid.example/image.png',
    },
    {
      id: 'table-water',
      name: 'forged name',
      description: 'forged description',
      quantity: 1,
      unitPrice: 0,
      image: 'forged image',
    },
  ])

  assert.equal(result.subtotal, ORDER_PRICES.plates.Big * 2 + ORDER_PRICES.drinks['table-water'])
  assert.equal(result.items[0].unitPrice, ORDER_PRICES.plates.Big)
  assert.equal(result.items[0].image, '/jollof.jpeg')
  assert.equal(result.items[1].name, 'Table Water')
  assert.equal(result.items[1].description, 'Drink')
  assert.equal(result.items[1].unitPrice, ORDER_PRICES.drinks['table-water'])
})

test('rejects unknown products, forged meal details, duplicate lines, and invalid quantities', () => {
  const invalidOrders = [
    [{ id: 'custom-item', name: 'Free food', quantity: 1 }],
    [{ id: 'rice-chicken', name: 'Mixed Rice with Beef', description: 'Medium Plate', quantity: 1 }],
    [
      { id: 'drink', name: 'Drink', quantity: 1 },
      { id: 'drink', name: 'Drink', quantity: 2 },
    ],
    [{ id: 'drink', name: 'Drink', quantity: 0 }],
    [{ id: 'drink', name: 'Drink', quantity: 1.5 }],
  ]

  for (const items of invalidOrders) {
    assert.throws(() => calculateOrderPricing(items), OrderValidationError)
  }
})
