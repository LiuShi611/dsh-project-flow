import { test } from 'node:test'
import assert from 'node:assert/strict'
import { add, multiply } from './calc.mjs'

test('add 做加法', () => {
  assert.equal(add(2, 3), 5)
})

test('multiply 做乘法', () => {
  assert.equal(multiply(2, 3), 6)
})