/**
 * Decimal amounts are given in MAJOR currency units (e.g. "0.001" = one tenth of a cent in USD).
 * Pass strings for exactness; numbers are accepted but are converted via their shortest
 * round-trip string, so prefer strings in config files.
 */
export type DecimalInput = string | number;

export type RoundingMode = 'half_up' | 'half_even';

export interface Tier {
  /** Inclusive upper bound of this tier in units, or 'inf' for the final tier. */
  upTo: DecimalInput | 'inf';
  /** Price per unit within this tier. */
  unitPrice?: DecimalInput;
  /** Flat fee charged once if any units fall in this tier (graduated) or if this tier is selected (volume). */
  flatFee?: DecimalInput;
}

export type UsagePrice =
  | {
      /** Every unit costs the same. */
      type: 'per_unit';
      unitPrice: DecimalInput;
    }
  | {
      /** Units are bundled into packages; each started (round 'up') or completed (round 'down') package is billed. */
      type: 'package';
      packageSize: DecimalInput;
      packagePrice: DecimalInput;
      round: 'up' | 'down';
    }
  | {
      /** Each tier prices only the units that fall within it (Stripe: tiers_mode=graduated). */
      type: 'graduated';
      tiers: Tier[];
    }
  | {
      /** The tier containing the TOTAL quantity prices ALL units (Stripe: tiers_mode=volume). */
      type: 'volume';
      tiers: Tier[];
    };

export interface PricingModel {
  /** ISO currency code, lowercase (e.g. "usd"). */
  currency: string;
  /** Digits in the currency's minor unit. Default 2. Use 0 for JPY etc. */
  minorUnitDigits?: number;
  /** Rounding applied when each line is converted to minor units. Default 'half_up'. */
  rounding?: RoundingMode;
  /** Recurring subscription fee charged every period regardless of usage. */
  baseFee?: DecimalInput;
  /** Free units subtracted from usage before the usage price is applied. */
  includedUnits?: DecimalInput;
  /** Hard cap: units above this are not billed (reported as unitsOverLimit). */
  maxBillableUnits?: DecimalInput;
  /** If the period subtotal is below this amount, an adjustment line brings it up to the minimum. */
  minimumCharge?: DecimalInput;
  usage: UsagePrice;
}

export interface CalculationInput {
  /** Aggregated usage for the billing period. */
  usage: DecimalInput;
  /** Prepaid/promotional credit balance (major units) applied against the subtotal. Never produces a negative total. */
  credits?: DecimalInput;
}

export type LineKind = 'base_fee' | 'usage' | 'tier_flat_fee' | 'minimum_adjustment' | 'credit';

export interface InvoiceLine {
  kind: LineKind;
  description: string;
  /** Units priced on this line (usage lines only). */
  quantity?: string;
  /** Exact unit price (usage lines only). */
  unitPrice?: string;
  /** 1-based tier index, when the line comes from a tier. */
  tier?: number;
  /** Amount rounded to minor units, as a major-unit decimal string (e.g. "12.35"). */
  amount: string;
  /** Same amount as an integer count of minor units (e.g. 1235). */
  amountMinor: number;
  /** Unrounded amount, for explaining rounding discrepancies. */
  exactAmount: string;
}

export interface Invoice {
  currency: string;
  totalUsage: string;
  /** Usage after maxBillableUnits cap. */
  cappedUsage: string;
  unitsOverLimit: string;
  /** Free allowance actually consumed (≤ includedUnits). */
  includedUnitsUsed: string;
  billableUnits: string;
  lines: InvoiceLine[];
  /** Sum of all lines before credits. */
  subtotal: string;
  creditsApplied: string;
  /** Unused credit balance remaining after this invoice. */
  creditsRemaining: string;
  total: string;
  totalMinor: number;
  /** Usage charges (incl. tier flat fees) divided by total usage; null when usage is 0. */
  effectiveUnitPrice: string | null;
}
