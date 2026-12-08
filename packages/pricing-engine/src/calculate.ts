import { Decimal as DecimalBase } from 'decimal.js';
import type {
  CalculationInput,
  DecimalInput,
  Invoice,
  InvoiceLine,
  LineKind,
  PricingModel,
  RoundingMode,
  Tier,
} from './types.js';

/**
 * Isolated Decimal constructor so global Decimal configuration elsewhere in a host
 * application can never change our results (determinism requirement).
 */
const D = DecimalBase.clone({ precision: 50, rounding: DecimalBase.ROUND_HALF_UP, toExpNeg: -30, toExpPos: 40 });
type Dec = InstanceType<typeof D>;

export class PricingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PricingError';
  }
}

function dec(value: DecimalInput, field: string): Dec {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new PricingError(`${field} must be a finite number, got ${value}`);
  }
  // A whole number past 2^53 - 1 has already lost digits by the time it is a JavaScript number (9007199254740993
  // arrives as ...992): it cannot be told from its neighbours, so it is refused. A decimal string is exact at any size.
  if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
    throw new PricingError(`${field} is ${value}, a whole number too large to be exact as a number (above ${Number.MAX_SAFE_INTEGER}): pass the exact value as a decimal string`);
  }
  if (typeof value === 'string' && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    throw new PricingError(`${field} must be a plain decimal string like "0.001", got "${value}"`);
  }
  return new D(typeof value === 'number' ? String(value) : value.trim());
}

function nonNegative(value: DecimalInput | undefined, field: string): Dec {
  if (value === undefined) return new D(0);
  const d = dec(value, field);
  if (d.isNegative()) throw new PricingError(`${field} must not be negative, got ${d.toString()}`);
  return d;
}

interface ParsedTier {
  upTo: Dec | null; // null = infinity
  unitPrice: Dec;
  flatFee: Dec;
}

function parseTiers(tiers: Tier[], field: string): ParsedTier[] {
  if (tiers.length === 0) throw new PricingError(`${field} must contain at least one tier`);
  const parsed: ParsedTier[] = [];
  let prev: Dec | null = null;
  tiers.forEach((t, i) => {
    const name = `${field}[${i}]`;
    const isLast = i === tiers.length - 1;
    if (t.upTo === 'inf') {
      if (!isLast) throw new PricingError(`${name}.upTo is 'inf' but it is not the last tier`);
    } else {
      if (isLast) throw new PricingError(`${name}: the last tier must have upTo: 'inf'`);
      const upTo = nonNegative(t.upTo, `${name}.upTo`);
      if (prev !== null && !upTo.greaterThan(prev)) {
        throw new PricingError(`${name}.upTo (${upTo.toString()}) must be greater than the previous tier's (${prev.toString()})`);
      }
      prev = upTo;
    }
    if (t.unitPrice === undefined && t.flatFee === undefined) {
      throw new PricingError(`${name} needs a unitPrice, a flatFee, or both`);
    }
    parsed.push({
      upTo: t.upTo === 'inf' ? null : dec(t.upTo, `${name}.upTo`),
      unitPrice: nonNegative(t.unitPrice, `${name}.unitPrice`),
      flatFee: nonNegative(t.flatFee, `${name}.flatFee`),
    });
  });
  return parsed;
}

/**
 * amountMinor/totalMinor are JS numbers; beyond 2^53 they silently lose cents.
 * Fail loudly instead (about $90 trillion in a 2-decimal currency).
 */
function assertSafeMinor(minor: Dec, what: string): void {
  if (minor.abs().greaterThan(Number.MAX_SAFE_INTEGER)) {
    throw new PricingError(`${what}: amount ${minor.toString()} minor units exceeds the exactly representable range (${Number.MAX_SAFE_INTEGER})`);
  }
}

function roundingConst(mode: RoundingMode): DecimalBase.Rounding {
  return mode === 'half_even' ? D.ROUND_HALF_EVEN : D.ROUND_HALF_UP;
}

function fmtRange(lowerExclusive: Dec, upTo: Dec | null): string {
  const from = lowerExclusive.plus(1).toString();
  return upTo === null ? `${from}+` : `${from}–${upTo.toString()}`;
}

/**
 * Calculate the expected invoice for one billing period.
 *
 * Order of operations (documented so results are explainable):
 *  1. Cap usage at maxBillableUnits.
 *  2. Subtract includedUnits (free allowance) → billableUnits. Tiers are measured on billableUnits.
 *  3. Price billableUnits with the usage price; tier flat fees are charged only when billableUnits > 0.
 *  4. Add baseFee.
 *  5. Each line is rounded to minor units individually (per-line rounding).
 *  6. If subtotal < minimumCharge, add a minimum_adjustment line.
 *  7. Apply credits (never below zero).
 */
export function calculateInvoice(model: PricingModel, input: CalculationInput): Invoice {
  const digits = model.minorUnitDigits ?? 2;
  if (!Number.isInteger(digits) || digits < 0 || digits > 6) {
    throw new PricingError(`minorUnitDigits must be an integer 0–6, got ${digits}`);
  }
  if (!/^[a-z]{3}$/.test(model.currency)) {
    throw new PricingError(`currency must be a lowercase ISO code like "usd", got "${model.currency}"`);
  }
  const rounding = roundingConst(model.rounding ?? 'half_up');
  const minorFactor = new D(10).pow(digits);

  const totalUsage = nonNegative(input.usage, 'usage');
  const included = nonNegative(model.includedUnits, 'includedUnits');
  const credits = nonNegative(input.credits, 'credits');
  const baseFee = nonNegative(model.baseFee, 'baseFee');
  const minimum = nonNegative(model.minimumCharge, 'minimumCharge');

  // 1. Cap
  let capped = totalUsage;
  if (model.maxBillableUnits !== undefined) {
    const cap = nonNegative(model.maxBillableUnits, 'maxBillableUnits');
    capped = D.min(totalUsage, cap);
  }
  const overLimit = totalUsage.minus(capped);

  // 2. Allowance
  const includedUsed = D.min(capped, included);
  const billable = capped.minus(includedUsed);

  const lines: InvoiceLine[] = [];
  const addLine = (
    kind: LineKind,
    description: string,
    exact: Dec,
    extra: { quantity?: Dec; unitPrice?: Dec; tier?: number } = {},
  ): void => {
    const minor = exact.times(minorFactor).toDecimalPlaces(0, rounding);
    assertSafeMinor(minor, description);
    const line: InvoiceLine = {
      kind,
      description,
      amount: minor.dividedBy(minorFactor).toFixed(digits),
      amountMinor: minor.toNumber(),
      exactAmount: exact.toString(),
    };
    if (extra.quantity !== undefined) line.quantity = extra.quantity.toString();
    if (extra.unitPrice !== undefined) line.unitPrice = extra.unitPrice.toString();
    if (extra.tier !== undefined) line.tier = extra.tier;
    lines.push(line);
  };

  // 4 (listed first on the invoice). Base fee
  if (!baseFee.isZero()) addLine('base_fee', 'Subscription base fee', baseFee);

  // 3. Usage price
  const usage = model.usage;
  switch (usage.type) {
    case 'per_unit': {
      const price = nonNegative(usage.unitPrice, 'usage.unitPrice');
      addLine('usage', `${billable.toString()} units × ${price.toString()}`, billable.times(price), {
        quantity: billable,
        unitPrice: price,
      });
      break;
    }
    case 'package': {
      const size = nonNegative(usage.packageSize, 'usage.packageSize');
      if (size.isZero()) throw new PricingError('usage.packageSize must be greater than 0');
      const price = nonNegative(usage.packagePrice, 'usage.packagePrice');
      const raw = billable.dividedBy(size);
      const packages = usage.round === 'up' ? raw.ceil() : raw.floor();
      addLine(
        'usage',
        `${packages.toString()} package(s) of ${size.toString()} units (${billable.toString()} units, rounded ${usage.round}) × ${price.toString()}`,
        packages.times(price),
        { quantity: packages, unitPrice: price },
      );
      break;
    }
    case 'graduated': {
      const tiers = parseTiers(usage.tiers, 'usage.tiers');
      let lower = new D(0);
      tiers.forEach((t, i) => {
        const top = t.upTo === null ? billable : D.min(billable, t.upTo);
        const units = D.max(top.minus(lower), 0);
        if (units.greaterThan(0)) {
          addLine(
            'usage',
            `Tier ${i + 1} (${fmtRange(lower, t.upTo)}): ${units.toString()} units × ${t.unitPrice.toString()}`,
            units.times(t.unitPrice),
            { quantity: units, unitPrice: t.unitPrice, tier: i + 1 },
          );
          if (!t.flatFee.isZero()) addLine('tier_flat_fee', `Tier ${i + 1} flat fee`, t.flatFee, { tier: i + 1 });
        }
        if (t.upTo !== null) lower = t.upTo;
      });
      break;
    }
    case 'volume': {
      const tiers = parseTiers(usage.tiers, 'usage.tiers');
      const idx = tiers.findIndex((t) => t.upTo === null || billable.lessThanOrEqualTo(t.upTo));
      const t = tiers[idx]!; // last tier is always 'inf', so idx >= 0
      const lowerBound = idx === 0 ? new D(0) : tiers[idx - 1]!.upTo!;
      addLine(
        'usage',
        `Volume tier ${idx + 1} (${fmtRange(lowerBound, t.upTo)}) applied to all ${billable.toString()} units × ${t.unitPrice.toString()}`,
        billable.times(t.unitPrice),
        { quantity: billable, unitPrice: t.unitPrice, tier: idx + 1 },
      );
      if (billable.greaterThan(0) && !t.flatFee.isZero()) {
        addLine('tier_flat_fee', `Volume tier ${idx + 1} flat fee`, t.flatFee, { tier: idx + 1 });
      }
      break;
    }
    default: {
      const never: never = usage;
      throw new PricingError(`Unknown usage price type: ${(never as { type: string }).type}`);
    }
  }

  const sumMinor = (ls: InvoiceLine[]): Dec => ls.reduce((acc, l) => acc.plus(l.amountMinor), new D(0));
  const usageMinor = sumMinor(lines.filter((l) => l.kind === 'usage' || l.kind === 'tier_flat_fee'));

  // 6. Minimum
  const minimumMinor = minimum.times(minorFactor).toDecimalPlaces(0, rounding);
  const preMinimum = sumMinor(lines);
  if (preMinimum.lessThan(minimumMinor)) {
    addLine('minimum_adjustment', `Minimum charge of ${minimum.toFixed(digits)}`, minimumMinor.minus(preMinimum).dividedBy(minorFactor));
  }
  const subtotalMinor = sumMinor(lines);

  // 7. Credits
  const creditsMinor = credits.times(minorFactor).toDecimalPlaces(0, D.ROUND_DOWN);
  const appliedMinor = D.min(creditsMinor, subtotalMinor);
  if (appliedMinor.greaterThan(0)) {
    addLine('credit', 'Credit applied', appliedMinor.negated().dividedBy(minorFactor));
  }
  const totalMinor = subtotalMinor.minus(appliedMinor);
  assertSafeMinor(subtotalMinor, 'Invoice subtotal');

  const toMajor = (minor: Dec): string => minor.dividedBy(minorFactor).toFixed(digits);

  return {
    currency: model.currency,
    totalUsage: totalUsage.toString(),
    cappedUsage: capped.toString(),
    unitsOverLimit: overLimit.toString(),
    includedUnitsUsed: includedUsed.toString(),
    billableUnits: billable.toString(),
    lines,
    subtotal: toMajor(subtotalMinor),
    creditsApplied: toMajor(appliedMinor),
    creditsRemaining: credits.minus(appliedMinor.dividedBy(minorFactor)).toString(),
    total: toMajor(totalMinor),
    totalMinor: totalMinor.toNumber(),
    effectiveUnitPrice: totalUsage.isZero()
      ? null
      : usageMinor.dividedBy(minorFactor).dividedBy(totalUsage).toDecimalPlaces(10).toString(),
  };
}
