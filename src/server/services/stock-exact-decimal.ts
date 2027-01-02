/** Finite database decimal. Values and quantities do not pass through IEEE-754. */
export class StockDecimal {
  private constructor(
    readonly coefficient: bigint,
    readonly scale: number,
  ) {}

  private static make(c: bigint, s: number): StockDecimal {
    while (s > 0 && c % 10n === 0n) {
      c /= 10n;
      s--;
    }
    return new StockDecimal(c, s);
  }

  static parse(text: string): StockDecimal {
    if (text.length > 96 || !/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(text))
      throw new Error('unsupported stock decimal');
    const [integer, fraction = ''] = text.split('.');
    return StockDecimal.make(BigInt(integer + fraction), fraction.length);
  }

  static readonly zero = new StockDecimal(0n, 0);
  get sign() {
    return this.coefficient === 0n ? 0 : this.coefficient < 0n ? -1 : 1;
  }
  neg() {
    return new StockDecimal(-this.coefficient, this.scale);
  }
  abs() {
    return this.sign < 0 ? this.neg() : this;
  }

  plus(b: StockDecimal) {
    const s = Math.max(this.scale, b.scale);
    return StockDecimal.make(
      this.coefficient * 10n ** BigInt(s - this.scale) + b.coefficient * 10n ** BigInt(s - b.scale),
      s,
    );
  }
  minus(b: StockDecimal) {
    return this.plus(b.neg());
  }
  compare(b: StockDecimal) {
    return this.minus(b).sign;
  }
  times(b: StockDecimal) {
    return StockDecimal.make(this.coefficient * b.coefficient, this.scale + b.scale);
  }

  private static quotient(n: bigint, d: bigint): bigint {
    if (d === 0n) throw new Error('division by zero');
    if (d < 0n) return StockDecimal.quotient(-n, -d);
    const whole = n / d;
    const rem = n % d;
    return (rem < 0n ? -rem : rem) * 2n >= d ? whole + (n < 0n ? -1n : 1n) : whole;
  }

  // Retain every finite digit (through 80 fraction places). Round a nonterminating
  // moving average at 36 places, half away from zero, with exact products thereafter.
  dividedBy(b: StockDecimal) {
    const n = this.coefficient * 10n ** BigInt(b.scale);
    const d = b.coefficient * 10n ** BigInt(this.scale);
    if (d === 0n) throw new Error('division by zero');
    if (n === 0n) return StockDecimal.zero;
    let x = n < 0n ? -n : n,
      y = d < 0n ? -d : d;
    while (y) [x, y] = [y, x % y];
    let reduced = (d < 0n ? -d : d) / x;
    let twos = 0,
      fives = 0;
    while (reduced % 2n === 0n) {
      reduced /= 2n;
      twos++;
    }
    while (reduced % 5n === 0n) {
      reduced /= 5n;
      fives++;
    }
    if (reduced !== 1n) return StockDecimal.make(StockDecimal.quotient(n * 10n ** 36n, d), 36);
    const scale = Math.max(twos, fives);
    if (scale > 80) throw new Error('unsupported finite stock division scale');
    return StockDecimal.make((n * 10n ** BigInt(scale)) / d, scale);
  }

  rounded(s: number) {
    if (this.scale <= s) return this;
    return StockDecimal.make(
      StockDecimal.quotient(this.coefficient, 10n ** BigInt(this.scale - s)),
      s,
    );
  }

  toString() {
    const digits = (this.coefficient < 0n ? -this.coefficient : this.coefficient)
      .toString()
      .padStart(this.scale + 1, '0');
    const signed = this.coefficient < 0n ? '-' : '';
    return this.scale === 0
      ? signed + digits
      : signed + digits.slice(0, -this.scale) + '.' + digits.slice(-this.scale);
  }
}

export const stockDecimal = StockDecimal.parse;

// An old value must be either the exact nominal result or precisely the
// serialized result from the previously deployed float writer. There is no
// general numeric or CAS tolerance, including for stock quantities.
export function legacyDecimal(v: number) {
  const m = String(v).match(/^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/);
  if (!m) return null;
  const [, sign, integer, fraction = '', exponent = '0'] = m;
  const digits = integer + fraction;
  const split = integer.length + Number(exponent);
  if (split <= 0) return stockDecimal(sign + '0.' + '0'.repeat(-split) + digits);
  if (split >= digits.length)
    return stockDecimal(sign + digits + '0'.repeat(split - digits.length));
  return stockDecimal(sign + digits.slice(0, split) + '.' + digits.slice(split));
}
export const asLegacy = (v: StockDecimal) => Number(v.toString());
