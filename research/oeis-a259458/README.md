# A259458 · Derive Mathar’s series from the progression product

The [catalogue statement](../../statements/oeis-a259458.lean) for [A259458](https://oeis.org/A259458) starts with Fischer’s closed form. Here the starting point is the product of the first $m=n+4$ partial sums of an arithmetic progression.

The $i$th factor is $iu+\binom{i}{2}d$. The recursion in `productCoeff` multiplies by one factor at a time, keeping both exponents. Homogeneity reduces the coefficient of $u^{n+1}d^3$ to a single index. Induction on the first four coefficients gives Fischer’s formula in `progressionProductClosedForm`.

The constant term is 18 and the ratio of successive terms is $(n+5)^3/((n+3)(n+1))$. The theorem `progressionProductPochhammer` clears the denominator in the coefficient identity for $18\,{}_3F_1(5,5,5;3;x)$. This is an identity of formal series. The ratio grows without bound, so the radius of convergence is zero.

## Source and verification

Adapted from @mariebks’s proof in [#183519](https://github.com/lefttosolve2/open-math-agents/issues/183519). Lean alone suffices. Checked locally with Lean 4.36.0.

```sh
lean research/oeis-a259458/A259458.lean
```
