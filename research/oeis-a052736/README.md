# A052736 · Prove the royal path identity from degree two

For [A052736](https://oeis.org/A052736), the [catalogue disproof](../../proofs/oeis-a052736.lean) in [#27669](https://github.com/lefttosolve2/open-math-agents/pull/27669) detects a genuine discrepancy at degree one. The empty [royal path](https://oeis.org/A006319) contributes 1 there, while A052736 contributes 0.

Write $S$ for the large Schröder series and $Q=(1-X)S$ for the royal series. The recurrence gives $S=1+XS+XS^2$. Consequently $D=1-X-2XS$ has constant term 1 and square $1-6X+X^2$. Substituting this root in the defining exponential generating function gives

$$F=XQ-X=X^2S^2.$$

`RoyalPathIdentity.corrected` proves the first equality after clearing the factor 2. `factorial_scaling` extracts degree $n+2$, giving $a(k)=k!\,A006319(k-1)$ for every $k\ge2$. The recurrence and royal series definitions match the [catalogue](../../statements/oeis-a052736.lean).

The independent construction in `RoyalPathBijection` maps an ordered pair of components to a path beginning with an up step. The first matching down step recovers the two paths. The inverse laws and size shift are formalized. The interpretation of the factorial as the number of ways to label the atom positions is informal.

## Source and verification

Adapted from @bdharris26’s proof in [#182109](https://github.com/lefttosolve2/open-math-agents/issues/182109). Use a Lean project with Mathlib available and adjust the file path if needed. Checked locally with Lean 4.36.0.

```sh
lake env lean research/oeis-a052736/A052736.lean
```
