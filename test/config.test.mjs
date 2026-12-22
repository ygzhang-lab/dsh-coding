/**
 * Configuration contract tests: the third-party policy defaults and cleaning
 * rules in `normalizeConfig`, and the plain JSON Schema's matching shape.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { configJsonSchema, normalizeConfig } from '../lib/config/config.js'

/** The smallest valid raw configuration: the three worker routes. */
const BASE = {
  implementWorkerModel: 'auto',
  verifyWorkerModel: 'auto',
  plannerWorkerModel: 'auto',
}

test('third-party policy defaults to off with an empty whitelist', () => {
  const normalized = normalizeConfig(BASE)
  assert.equal(normalized.allowThirdPartyTools, false)
  assert.deepEqual(normalized.thirdPartyWriteToolWhitelist, [])
})

test('the third-party whitelist is trimmed, filtered, de-duplicated, and keeps first-seen order', () => {
  const normalized = normalizeConfig({
    ...BASE,
    allowThirdPartyTools: true,
    thirdPartyWriteToolWhitelist: [' mcp_write ', 'mcp_write', '', '  ', 'deploy'],
  })
  assert.equal(normalized.allowThirdPartyTools, true)
  assert.deepEqual(normalized.thirdPartyWriteToolWhitelist, ['mcp_write', 'deploy'])

  const filtered = normalizeConfig({
    ...BASE,
    allowThirdPartyTools: true,
    thirdPartyWriteToolWhitelist: [' zeta ', 42, null, { name: 'x' }, ['nested'], true, ' alpha ', 'zeta', '\tbeta\n'],
  })
  assert.deepEqual(filtered.thirdPartyWriteToolWhitelist, ['zeta', 'alpha', 'beta'])
})

test('only a strict boolean true enables third-party tools', () => {
  for (const value of [1, 0, 'true', 'false', 'yes', {}, [], null, undefined]) {
    const normalized = normalizeConfig({ ...BASE, allowThirdPartyTools: value })
    assert.equal(normalized.allowThirdPartyTools, false, `${JSON.stringify(value)} must not enable the switch`)
  }
})

test('a non-array whitelist safely normalizes to an empty list', () => {
  for (const value of ['mcp_write', { 0: 'mcp_write', length: 1 }, 1, true, null, undefined]) {
    const normalized = normalizeConfig({ ...BASE, allowThirdPartyTools: true, thirdPartyWriteToolWhitelist: value })
    assert.deepEqual(normalized.thirdPartyWriteToolWhitelist, [], `${JSON.stringify(value)} is not a whitelist`)
  }
})

test('the JSON Schema states both third-party properties with matching defaults', () => {
  const properties = configJsonSchema.properties
  assert.equal(properties.allowThirdPartyTools.type, 'boolean')
  assert.equal(properties.allowThirdPartyTools.default, false)
  assert.equal(typeof properties.allowThirdPartyTools.description, 'string')
  assert.ok(properties.allowThirdPartyTools.description.length > 0)

  assert.equal(properties.thirdPartyWriteToolWhitelist.type, 'array')
  assert.deepEqual(properties.thirdPartyWriteToolWhitelist.items, { type: 'string' })
  assert.deepEqual(properties.thirdPartyWriteToolWhitelist.default, [])
  assert.equal(typeof properties.thirdPartyWriteToolWhitelist.description, 'string')
  assert.ok(properties.thirdPartyWriteToolWhitelist.description.length > 0)

  assert.deepEqual(configJsonSchema.required, ['implementWorkerModel', 'verifyWorkerModel', 'plannerWorkerModel'])
})
