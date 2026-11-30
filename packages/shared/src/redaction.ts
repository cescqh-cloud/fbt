const SENSITIVE_KEY_PATTERNS = [
  /secret/i,
  /password/i,
  /token/i,
  /apikey/i,
  /api_key/i,
  /appkey/i,
  /app_key/i,
  /authorization/i,
  /cookie/i,
  /privatekey/i,
];

const PARTIAL_MASK_KEY_PATTERNS = [
  /invoicenumber/i,
  /invoice_number/i,
  /invoicecode/i,
  /invoice_code/i,
  /taxnumber/i,
  /tax_number/i,
  /phone/i,
  /mobile/i,
  /idcard/i,
];

export function maskString(value: string, visibleHead = 2, visibleTail = 4): string {
  const trimmed = value.trim();
  if (trimmed.length <= visibleHead + visibleTail) {
    return '*'.repeat(Math.max(trimmed.length, 4));
  }
  const head = trimmed.slice(0, visibleHead);
  const tail = trimmed.slice(-visibleTail);
  return `${head}${'*'.repeat(Math.min(8, trimmed.length - visibleHead - visibleTail))}${tail}`;
}

export function redactSensitiveData<T>(input: T, depth = 0): T {
  if (depth > 8 || input === null || input === undefined) {
    return input;
  }

  if (typeof input === 'string') {
    if (input.startsWith('Bearer ')) {
      return 'Bearer [REDACTED]' as T;
    }
    return input;
  }

  if (Array.isArray(input)) {
    return input.map((item) => redactSensitiveData(item, depth + 1)) as T;
  }

  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(input as Record<string, unknown>)) {
      if (SENSITIVE_KEY_PATTERNS.some((p) => p.test(key))) {
        out[key] = '[REDACTED]';
      } else if (
        typeof val === 'string' &&
        PARTIAL_MASK_KEY_PATTERNS.some((p) => p.test(key))
      ) {
        out[key] = maskString(val);
      } else {
        out[key] = redactSensitiveData(val, depth + 1);
      }
    }
    return out as T;
  }

  return input;
}
