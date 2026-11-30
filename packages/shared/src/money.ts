import type { Money } from './types.js';

const MONEY_REGEX = /^-?\d+(?:\.\d{1,2})?$/;

export function isValidMoney(value: unknown): value is Money {
  return typeof value === 'string' && MONEY_REGEX.test(value.trim());
}

/**
 * 将十进制定点金额字符串转为整数分（BigInt），严禁使用 JS 浮点运算。
 */
export function parseMoneyToCents(value: Money): bigint {
  const trimmed = value.trim();
  if (!MONEY_REGEX.test(trimmed)) {
    throw new Error(`非法金额格式: ${value}`);
  }
  const negative = trimmed.startsWith('-');
  const unsigned = negative ? trimmed.slice(1) : trimmed;
  const [integerPart = '0', fractionalPart = ''] = unsigned.split('.');
  const paddedFraction = (fractionalPart + '00').slice(0, 2);
  const cents = BigInt(integerPart) * 100n + BigInt(paddedFraction);
  return negative ? -cents : cents;
}

/**
 * 将整数分（BigInt）格式化为标准两位小数定点字符串。
 */
export function centsToMoney(cents: bigint): Money {
  const negative = cents < 0n;
  const abs = negative ? -cents : cents;
  const integerPart = abs / 100n;
  const fractionalPart = (abs % 100n).toString().padStart(2, '0');
  return `${negative ? '-' : ''}${integerPart.toString()}.${fractionalPart}`;
}

export function normalizeMoney(value: string): Money {
  return centsToMoney(parseMoneyToCents(value));
}

export function addMoney(a: Money, b: Money): Money {
  return centsToMoney(parseMoneyToCents(a) + parseMoneyToCents(b));
}

export function sumMoney(values: Array<Money | null | undefined>): Money {
  let total = 0n;
  for (const val of values) {
    if (val !== null && val !== undefined && val !== '') {
      total += parseMoneyToCents(val);
    }
  }
  return centsToMoney(total);
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  const ca = parseMoneyToCents(a);
  const cb = parseMoneyToCents(b);
  if (ca < cb) return -1;
  if (ca > cb) return 1;
  return 0;
}

export function isNegativeMoney(value: Money): boolean {
  return parseMoneyToCents(value) < 0n;
}
