import { describe, expect, it } from 'vitest'
import { evaluateConcordCheck, sanitizeConcordMessage } from './concord'

function ok(warnings: unknown[] = []) {
  return JSON.stringify({ warnings })
}

function warning(over: Record<string, unknown> = {}) {
  return {
    level: 'warning',
    code: 'proxy_quarantined',
    path: 'proxies[0]',
    message: 'node was set aside',
    ...over,
  }
}

describe('evaluateConcordCheck', () => {
  it('accepts empty and info-only warnings on exit 0', () => {
    expect(evaluateConcordCheck(ok(), 0)).toEqual({
      valid: true,
      message: '',
    })
    expect(
      evaluateConcordCheck(
        ok([
          {
            level: 'info',
            code: 'unsupported_key',
            path: 'iptables',
            message: 'ignored',
          },
        ]),
        0,
      ),
    ).toEqual({ valid: true, message: '' })
  })

  it('rejects a quarantined node on exit 0 without echoing warning text', () => {
    const result = evaluateConcordCheck(
      ok([
        warning({
          message: 'password=hunter2 token=abc123',
        }),
      ]),
      0,
    )
    expect(result.valid).toBe(false)
    expect(result.message).toContain('proxy_quarantined')
    expect(result.message).not.toContain('proxies[0]')
    expect(result.message).not.toContain('hunter2')
    expect(result.message).not.toContain('abc123')
  })

  it('rejects any warning-level entry even with a harmless code', () => {
    const result = evaluateConcordCheck(
      ok([warning({ code: 'out_of_range', path: 'port' })]),
      0,
    )
    expect(result.valid).toBe(false)
    expect(result.message).toContain('out_of_range')
  })

  it('rejects dangerous policy-loss codes even if reported as info', () => {
    for (const code of [
      'proxy_quarantined',
      'group_members_dropped',
      'group_refused',
      'group_default_ignored',
      'provider_emptied',
      'rule_unknown_script',
      'not_applied',
      'listener_skipped',
    ]) {
      const result = evaluateConcordCheck(
        ok([
          {
            level: 'info',
            code,
            path: 'x',
            message: 'dropped',
          },
        ]),
        0,
      )
      expect(result.valid, code).toBe(false)
      expect(result.message).toContain(code)
    }
  })

  it('uses a fixed category instead of echoing the Concord error field', () => {
    const result = evaluateConcordCheck(
      JSON.stringify({
        error: 'unsupported scheme at https://user:hunter2@a.test/x password=secret',
      }),
      1,
    )
    expect(result).toEqual({
      valid: false,
      message: 'concord validation rejected the profile',
    })
  })

  it('rejects non-zero exit even with empty or malformed stdout', () => {
    expect(evaluateConcordCheck('', 1).valid).toBe(false)
    expect(evaluateConcordCheck('not json secret=hunter2', 2)).toEqual({
      valid: false,
      message: 'concord validation failed (exit 2)',
    })
    expect(evaluateConcordCheck('', null).valid).toBe(false)
  })

  it('rejects malformed or abnormal exit-0 results', () => {
    for (const output of [
      '',
      'not json',
      '[]',
      '{}',
      '{"warnings":null}',
      '{"warnings":[{"level":"warning","code":"x","path":"p"}]}',
      JSON.stringify({
        warnings: [
          { level: 'bogus', code: 'x', path: 'p', message: 'm' },
        ],
      }),
      JSON.stringify({ error: '' }),
    ]) {
      expect(evaluateConcordCheck(output, 0).valid, output).toBe(false)
    }
  })

  it('rejects an error field on exit 0 with a fixed category', () => {
    const result = evaluateConcordCheck(
      JSON.stringify({ error: 'bad yaml token=abc' }),
      0,
    )
    expect(result).toEqual({
      valid: false,
      message: 'concord validation returned an error',
    })
  })
})

describe('sanitizeConcordMessage', () => {
  it('collapses control characters and bounds length', () => {
    const result = sanitizeConcordMessage(`a\n\tb${'x'.repeat(1000)}`, 20)
    expect(result.startsWith('a b')).toBe(true)
    expect(result.length).toBeLessThanOrEqual(21)
  })

  it('redacts headers, JSON keys, prefixed secret keys, URLs and basic auth', () => {
    const samples = [
      'Authorization: Bearer hunter2',
      'authorization=Basic dXNlcjpwYXNz',
      '{"password":"hunter2","secret_key":"s3cr3t","access_token":"tok123","client_secret":"cs456"}',
      'secret_key: hunter2 access_token=tok123 client_secret="cs456"',
      'https://user:hunter2@example.test/path?token=tok123',
      'Basic dXNlcjpwYXNz',
    ]
    for (const sample of samples) {
      const sanitized = sanitizeConcordMessage(sample)
      for (const secret of [
        'hunter2',
        's3cr3t',
        'tok123',
        'cs456',
        'dXNlcjpwYXNz',
      ]) {
        expect(sanitized, `${sample} -> ${sanitized}`).not.toContain(secret)
      }
    }
  })
})
