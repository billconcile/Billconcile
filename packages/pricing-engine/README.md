# @billconcile/pricing-engine

Exact usage pricing (per unit, graduated and volume tiers, packages, included units, minimums) in decimal arithmetic, used by Billconcile to price findings.

The rules (order of operations, tier ranges, minor units per currency, credit rounding down, the effective unit price
per unit consumed) and the invariants checked on every invoice are documented in
[docs/pricing-engine.md](https://github.com/billconcile/Billconcile/blob/main/docs/pricing-engine.md).

This is a library inside [Billconcile](https://www.npmjs.com/package/billconcile). Most people want the CLI:

```
npx billconcile scan
```

MIT licensed.
