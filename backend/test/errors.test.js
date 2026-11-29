import assert from 'node:assert/strict'
import test from 'node:test'
import { ContractError } from '../dist/contract.js'
import {
  CONTRACT_CODES,
  isNetworkError,
  isSessionDead,
  toContractError,
} from '../dist/tg/errors.js'
import { migrateDcOf } from '../dist/tg/service.js'

test('login errors map to the contract codes', () => {
  const cases = [
    [{ errorMessage: 'PHONE_CODE_INVALID' }, 'wrongCode'],
    [{ errorMessage: 'PHONE_CODE_EMPTY' }, 'wrongCode'],
    [{ errorMessage: 'PHONE_CODE_EXPIRED' }, 'expiredCode'],
    [{ errorMessage: 'PHONE_CODE_HASH_EMPTY' }, 'expiredCode'],
    [{ errorMessage: 'PASSWORD_HASH_INVALID' }, 'wrongPassword'],
    [{ errorMessage: 'PHONE_NUMBER_FLOOD' }, 'tooMany'],
    [{ errorMessage: 'FLOOD_WAIT_42' }, 'tooMany'],
    [{ errorMessage: 'PHONE_PASSWORD_FLOOD' }, 'tooMany'],
    [{ errorMessage: 'AUTH_TOKEN_INVALID' }, 'linkExpired'],
    [{ errorMessage: 'AUTH_TOKEN_EXPIRED' }, 'linkExpired'],
    [{ errorMessage: 'AUTH_TOKEN_ALREADY_ACCEPTED' }, 'linkExpired'],
    [{ errorMessage: 'PHONE_NUMBER_INVALID' }, 'badPhone'],
    [{ errorMessage: 'PHONE_NUMBER_UNOCCUPIED' }, 'badPhone'],
    [{ errorMessage: 'PHONE_NUMBER_BANNED' }, 'badPhone'],
    [{ errorMessage: 'AUTH_RESTART' }, 'authRestart'],
    [{ errorMessage: 'API_ID_INVALID' }, 'badApiId'],
    [{ errorMessage: 'SOMETHING_NEW' }, 'unknown'],
  ]
  for (const [error, expected] of cases) {
    assert.equal(toContractError(error, 'auth').code, expected, error.errorMessage)
  }
})

test('a refused number is not a network failure', () => {
  // The bug this covers: every unmapped RPC used to answer `unknown`, and the
  // phone printed "No connection. Check your network." for a wrong number.
  for (const code of ['PHONE_NUMBER_INVALID', 'PHONE_NUMBER_UNOCCUPIED', 'PHONE_NUMBER_BANNED']) {
    const mapped = toContractError({ errorMessage: code }, 'auth')
    assert.equal(mapped.code, 'badPhone', code)
    assert.equal(mapped.status, 400, code)
  }
  assert.equal(toContractError({ errorMessage: 'AUTH_RESTART' }, 'auth').code, 'authRestart')
  assert.equal(toContractError({ errorMessage: 'AUTH_RESTART' }, 'auth').status, 400)
  // A wrong api_id is our deployment, not the user's retry: a 5xx, own code.
  const apiId = toContractError({ errorMessage: 'API_ID_INVALID' }, 'auth')
  assert.equal(apiId.code, 'badApiId')
  assert.equal(apiId.status, 500)
})

test('flood is 429, network is 502, auth mistakes are 400', () => {
  assert.equal(toContractError({ errorMessage: 'FLOOD_WAIT_9' }, 'auth').status, 429)
  assert.equal(toContractError({ code: 'ECONNRESET' }, 'auth').status, 502)
  assert.equal(toContractError(new TypeError('fetch failed'), 'auth').status, 502)
  assert.equal(toContractError({ errorMessage: 'PHONE_CODE_INVALID' }, 'auth').status, 400)
})

test('every code this map can produce is in the contract', () => {
  for (const code of ['badPhone', 'authRestart', 'badApiId']) {
    assert.equal(CONTRACT_CODES.includes(code), true, code)
  }
})

test('a ContractError passes through untouched', () => {
  const original = new ContractError('wrongPassword', 400)
  assert.equal(toContractError(original, 'auth'), original)
})

test('dead sessions are recognised by their RPC code', () => {
  for (const code of ['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'AUTH_KEY_INVALID']) {
    assert.equal(isSessionDead({ errorMessage: code }), true, code)
  }
  assert.equal(isSessionDead({ errorMessage: 'PHONE_CODE_INVALID' }), false)
  assert.equal(isSessionDead(new Error('nope')), false)
})

test('network errors are socket failures, not Telegram rejections', () => {
  assert.equal(isNetworkError({ code: 'ETIMEDOUT' }), true)
  assert.equal(isNetworkError({ code: 'ENOTFOUND' }), true)
  assert.equal(isNetworkError(new TypeError('terminated')), true)
  assert.equal(isNetworkError({ errorMessage: 'PHONE_CODE_INVALID' }), false)
})

test('only a DC migration is repeated, and it is recognised', () => {
  assert.equal(migrateDcOf({ errorMessage: 'PHONE_MIGRATE_3' }), 3)
  assert.equal(migrateDcOf({ errorMessage: 'NETWORK_MIGRATE_1' }), 1)
  assert.equal(migrateDcOf({ errorMessage: 'PHONE_MIGRATE_-0' }), null)
  assert.equal(migrateDcOf({ newDc: 2 }), 2)
  assert.equal(migrateDcOf({ errorMessage: 'PHONE_CODE_INVALID' }), null)
  assert.equal(migrateDcOf(new Error('nope')), null)
})
