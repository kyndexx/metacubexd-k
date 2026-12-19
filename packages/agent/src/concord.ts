// Concord `-t -c FILE` contract: exits 0 with
//   {"warnings": [{"level": "info" | "warning", "code", "path", "message"}]}
// when the profile loads, or exits 1 with {"error": "..."} when it does not.
// Exit 0 is not sufficient: warning-level entries change behavior, and entries
// such as proxy_quarantined drop nodes or policy silently. The server must not
// activate a profile with those warnings.

export interface ConcordCheckResult {
  valid: boolean
  message: string
}

// Behavior/policy losses that must never be auto-activated, even if a future
// core reports them at info level.
const DANGEROUS_WARNING_CODES = new Set([
  'proxy_quarantined',
  'group_members_dropped',
  'group_refused',
  'group_default_ignored',
  'provider_emptied',
  'rule_unknown_script',
  'invalid_host',
  'not_applied',
  'dhcp_as_system',
  'listener_skipped',
  'mitm_section',
  'mitm_line',
  'out_of_range',
])

const SENSITIVE_KEY =
  /(["']?)([A-Za-z0-9_-]*(?:pass(?:word|wd)?|secret|token|credential|api[_-]?key|private[_-]?key|authorization|auth[_-]?key)[A-Za-z0-9_-]*)\1\s*[:=]\s*("[^"]*"|'[^']*'|[^\s,;}]+)/gi

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Keep diagnostics single-line, bounded, and free of credential forms. */
export function sanitizeConcordMessage(text: string, maxLength = 500): string {
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(
      /\b(authorization)\s*[:=]\s*(?:bearer|basic|digest|token)?\s*[^\s,;]+/gi,
      '$1=[redacted]',
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s"'<>]+/gi, '$1[redacted]')
    .replace(SENSITIVE_KEY, '$1$2$1=[redacted]')
  return cleaned.length > maxLength
    ? `${cleaned.slice(0, maxLength)}…`
    : cleaned
}

export function evaluateConcordCheck(
  stdout: string,
  exitCode: number | null,
): ConcordCheckResult {
  const trimmed = stdout.trim()
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    parsed = undefined
  }

  if (exitCode !== 0) {
    // Fixed category: never echo Concord's raw error text, which can quote
    // values from the profile (credentials, URLs, node options).
    if (isRecord(parsed) && typeof parsed.error === 'string') {
      return {
        valid: false,
        message: 'concord validation rejected the profile',
      }
    }
    return {
      valid: false,
      message: `concord validation failed (${exitCode === null ? 'terminated by signal' : `exit ${exitCode}`})`,
    }
  }

  if (!isRecord(parsed))
    return { valid: false, message: 'concord validation returned invalid JSON' }
  if (Object.hasOwn(parsed, 'error')) {
    return {
      valid: false,
      message: 'concord validation returned an error',
    }
  }
  if (!Array.isArray(parsed.warnings)) {
    return {
      valid: false,
      message: 'concord validation returned malformed warnings',
    }
  }

  const dangerous: string[] = []
  for (const warning of parsed.warnings) {
    if (
      !isRecord(warning) ||
      typeof warning.level !== 'string' ||
      typeof warning.code !== 'string' ||
      typeof warning.path !== 'string' ||
      typeof warning.message !== 'string'
    ) {
      return {
        valid: false,
        message: 'concord validation returned malformed warning',
      }
    }
    if (warning.level !== 'info' && warning.level !== 'warning') {
      return {
        valid: false,
        message: 'concord validation returned unknown warning level',
      }
    }
    if (
      warning.level === 'warning' ||
      DANGEROUS_WARNING_CODES.has(warning.code)
    ) {
      dangerous.push(
        /^[a-z][a-z0-9_]{0,63}$/i.test(warning.code)
          ? warning.code
          : 'warning',
      )
    }
  }

  if (dangerous.length > 0) {
    const unique = [...new Set(dangerous)]
    const shown = unique.slice(0, 5).join(', ')
    const more = unique.length > 5 ? ` (+${unique.length - 5} more)` : ''
    return {
      valid: false,
      message: `concord validation rejected dangerous warnings: ${shown}${more}`,
    }
  }
  return { valid: true, message: '' }
}
