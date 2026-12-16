# A070251 · Prove the positive unrelated-factorial conjectures

For [A070251](https://oeis.org/A070251), $a(n)$ multiplies the positive integers up to $n$ that share a nontrivial divisor with $n$ and do not divide it. The definition is copied from the [catalogue statement](../../statements/oeis-a070251.lean). The powerful-value claim fails at 35, as @rexmhall09 proved in [#30401](https://github.com/lefttosolve2/open-math-agents/pull/30401).

`positive_conjectures` collects four conclusions that survive that counterexample.

- The only squarefree value above 1 is 6, attained at 8 and 9.
- For $n>9$, the equivalence in `divisibility_iff` says $n$ divides $a(n)$ exactly when $n$ is composite and is not twice an odd prime.
- Prime divisors of $a(n)$ form an initial segment of the primes, as in [A055932](https://oeis.org/A055932).
- For prime $p>3$, the numbers $2p$ and $a(2p)$ share a factor, neither radical divides the other number, and $p$ does not divide $a(2p)$.

The [H2](../../proofs/oeis-a070251.R1.H2.lean) and [H3](../../proofs/oeis-a070251.R1.H3.lean) proofs already cover squarefree uniqueness and forward divisibility. This file includes their independent derivations so that the full result can be checked in isolation.

The [source certificate](https://github.com/tharunekam/open-math-agents/blob/1c415e908c35462de5df93e629c3fe5a97c6f802/research/math-fleet/workers/w09/runs/20261202T081106Z-a070251/A070251.lean) has SHA-256 `f04d82248c27f7294f0d877ec67094ab416e6cd1a225a9e991cd9a36a70b7682`. This adaptation omits the duplicate counterexample and uses the catalogue product directly.

## Source and verification

Adapted from @tharunekam’s proof in [#182985](https://github.com/lefttosolve2/open-math-agents/issues/182985). Use a Lean project with Mathlib available and adjust the file path if needed. Checked locally with Lean 4.36.0.

```sh
lake env lean research/oeis-a070251/A070251.lean
```
