import Mathlib.Order.Interval.Finset.Nat
import Mathlib.Algebra.BigOperators.Group.Finset.Piecewise
import Mathlib.Data.Nat.GCD.Basic
import Mathlib.Tactic.Linarith
import Mathlib.Tactic.IntervalCases
import Mathlib.Data.Nat.Squarefree
import Mathlib.Data.Nat.Prime.Basic
import Mathlib.Algebra.BigOperators.Associated
import Mathlib.Algebra.Order.BigOperators.GroupWithZero.Finset
import Mathlib.RingTheory.Radical.NatInt

/-! OEIS A070251. Adapted from @tharunekam's certificate in lefttosolve2/open-math-agents#182985.
The definition of a is from statements/oeis-a070251.lean by @Dugongue.
The counterexample of @rexmhall09 in #30401 remains in the catalogue. -/

namespace A070251

/-- `A070251(n)`: product of all `1 <= k <= n` with `gcd(k, n) > 1` and `¬ (k ∣ n)`. -/
def a (n : ℕ) : ℕ :=
  ∏ k ∈ (Finset.Icc 1 n).filter (fun k => 1 < Nat.gcd k n ∧ ¬ k ∣ n), k

/-- The integers in [1,n] that have a nontrivial common divisor with n but do not divide n. -/
def S (n : ℕ) : Finset ℕ :=
  (Finset.Icc 1 n).filter (fun k => 1 < Nat.gcd k n ∧ ¬ k ∣ n)

theorem mem_S {k n : ℕ} :
    k ∈ S n ↔ (1 ≤ k ∧ k ≤ n) ∧ 1 < k.gcd n ∧ ¬ k ∣ n := by
  simp only [S, Finset.mem_filter, Finset.mem_Icc]

theorem factor_dvd {n x : ℕ} (hx : x ∈ S n) : x ∣ a n :=
  Finset.dvd_prod_of_mem (fun i => i) hx

theorem two_factors_dvd {n x y : ℕ} (hx : x ∈ S n) (hy : y ∈ S n) (hne : x ≠ y) :
    x * y ∣ a n := by
  have hsub : ({x, y} : Finset ℕ) ⊆ S n := by
    intro i hi
    simp only [Finset.mem_insert, Finset.mem_singleton] at hi
    rcases hi with rfl | rfl <;> assumption
  simpa [a, S, hne] using Finset.prod_dvd_prod_of_subset {x, y} (S n) (fun i => i) hsub

/-- Such an x lies above n/2, so the only multiple of x at most n is x itself. -/
theorem mem_of_large_factor {n x d : ℕ} (hd : 2 ≤ d) (hn : d ∣ n) (hx : d ∣ x)
    (hxn : x < n) (h2 : n < 2 * x) : x ∈ S n := by
  have hxpos : 0 < x := by omega
  refine mem_S.mpr ⟨⟨hxpos, hxn.le⟩, ?_, ?_⟩
  · exact lt_of_lt_of_le (by omega : 1 < d) (Nat.le_of_dvd (Nat.gcd_pos_of_pos_left n hxpos)
      (Nat.dvd_gcd hx hn))
  · rintro ⟨c, hc⟩
    have hlarge : 2 ≤ c := by
      by_contra! h
      interval_cases c <;> simp_all
    exact (not_le.mpr h2) (by simpa [hc, Nat.mul_comm] using Nat.mul_le_mul_left x hlarge)

/-- A prime input has no unrelated factors. -/
theorem a_of_prime {n : ℕ} (hp : n.Prime) : a n = 1 := by
  have hempty : S n = ∅ := Finset.eq_empty_iff_forall_notMem.mpr fun k hk => by
    obtain ⟨⟨hkpos, hkn⟩, hg, hnd⟩ := mem_S.mp hk
    have hnk : ¬n ∣ k := fun h => hnd (Nat.le_antisymm hkn (Nat.le_of_dvd hkpos h) ▸ dvd_refl n)
    have hcop : k.gcd n = 1 := (hp.coprime_iff_not_dvd.mpr hnk).symm
    omega
  change (∏ k ∈ S n, k) = 1
  simp [hempty]

/-- If n = d*m with m at least 5, the two largest proper multiples of d
both lie strictly between n/2 and n. -/
theorem square_dvd_of_factorization (d m : ℕ) (hd : 2 ≤ d) (hm : 5 ≤ m) :
    d * d ∣ a (d * m) := by
  obtain ⟨t, rfl⟩ := Nat.exists_eq_add_of_le hm
  have hx : d * (t + 4) ∈ S (d * (5 + t)) :=
    mem_of_large_factor hd (dvd_mul_right ..) (dvd_mul_right ..)
      (by nlinarith) (by nlinarith [Nat.zero_le (d*t)])
  have hy : d * (t + 3) ∈ S (d * (5 + t)) :=
    mem_of_large_factor hd (dvd_mul_right ..) (dvd_mul_right ..)
      (by nlinarith) (by nlinarith [Nat.zero_le (d*t)])
  exact dvd_trans (mul_dvd_mul (dvd_mul_right d (t+4)) (dvd_mul_right d (t+3)))
    (two_factors_dvd hx hy (by nlinarith))

/-- The only squarefree value greater than one in A070251 is six. -/
theorem squarefree_clause (n : ℕ) (hgt : 1 < a n) (hsq : Squarefree (a n)) : a n = 6 := by
  by_cases small : n ≤ 16
  · have finite_check : ∀ k : Fin 17, a k.val = 1 ∨ a k.val = 6 ∨ 4 ∣ a k.val := by
      decide
    rcases finite_check ⟨n, by omega⟩ with h | h | h
    · exact (hgt.ne' h).elim
    · exact h
    · exact (Nat.squarefree_iff_prime_squarefree.mp hsq 2 Nat.prime_two h).elim
  by_cases hp : n.Prime
  · simp [a_of_prime hp] at hgt
  let d := n.minFac
  let m := n / d
  have hd : 2 ≤ d := (Nat.minFac_prime (by omega : n ≠ 1)).two_le
  have hdm : d ≤ m := Nat.minFac_le_div (by omega) hp
  have heq : d * m = n := Nat.mul_div_cancel' (Nat.minFac_dvd n)
  have hm : 5 ≤ m := by
    by_contra! h
    have : d * m ≤ 4 * 4 := Nat.mul_le_mul (by omega) (by omega)
    omega
  have hdiv : d*d ∣ a n := heq ▸ square_dvd_of_factorization d m hd hm
  have : d = 1 := Nat.isUnit_iff.mp (hsq d hdiv)
  omega

theorem a_eight : a 8 = 6 := by decide

theorem a_nine : a 9 = 6 := by decide

theorem six_squarefree : Squarefree (6 : ℕ) := by
  intro d h
  have hle : d * d ≤ 6 := Nat.le_of_dvd (by decide) h
  have hd : d ≤ 2 := by
    by_contra! hlarge
    have : 3 * 3 ≤ d * d := Nat.mul_le_mul hlarge hlarge
    omega
  interval_cases d <;> norm_num at *

/-- A composite natural number has a factorization with both factors at least two. -/
private theorem composite_factors {n : ℕ} (hn : 2 ≤ n) (hp : ¬ n.Prime) :
    ∃ d m : ℕ, 2 ≤ d ∧ 2 ≤ m ∧ d * m = n := by
  obtain ⟨d, m, hdn, hmn, hdm⟩ := (Nat.not_prime_iff_exists_mul_eq hn).mp hp
  have hd : 2 ≤ d := by
    by_contra! h
    rcases (by omega : d = 0 ∨ d = 1) with h | h <;> simp_all
  have hm : 2 ≤ m := by
    by_contra! h
    rcases (by omega : m = 0 ∨ m = 1) with h | h <;> simp_all
  exact ⟨d, m, hd, hm, hdm⟩

/-- In the even case, split the composite half and attach the factor two to its smaller factor. -/
private theorem large_composite_factors {n : ℕ} (hn : 9 < n) (hp : ¬ n.Prime)
    (hexc : ¬ ∃ p : ℕ, p.Prime ∧ Odd p ∧ n = 2 * p) :
    ∃ d m : ℕ, 3 ≤ d ∧ 3 ≤ m ∧ d * m = n := by
  by_cases htwo : 2 ∣ n
  · obtain ⟨s, hs⟩ := htwo
    have hs' : ¬ s.Prime := by
      intro hprime
      exact hexc ⟨s, hprime, hprime.odd_of_ne_two (by omega), hs⟩
    obtain ⟨i, j, hi, hj, hij⟩ := composite_factors (by omega : 2 ≤ s) hs'
    by_cases hlarge : 3 ≤ i
    · refine ⟨i, 2*j, hlarge, by omega, ?_⟩
      rw [hs, ← hij]
      ac_rfl
    · have hi' : i = 2 := by omega
      subst i
      exact ⟨j, 4, by omega, by decide, by omega⟩
  · obtain ⟨d, m, hd, hm, hdm⟩ := composite_factors (by omega : 2 ≤ n) hp
    refine ⟨d, m, ?_, ?_, hdm⟩
    · by_contra! h
      have : d = 2 := by omega
      exact htwo ⟨m, by simpa [this] using hdm.symm⟩
    · by_contra! h
      have : m = 2 := by omega
      exact htwo ⟨d, by simpa [this, Nat.mul_comm] using hdm.symm⟩

/-- If two large cofactors are distinct, subtract each from their product.
Both differences are unrelated to the product and carry the two requisite factors. -/
private theorem dvd_from_distinct_factors {n d m : ℕ} (hd : 3 ≤ d) (hm : 3 ≤ m)
    (hprod : d*m = n) (hne : d ≠ m) : n ∣ a n := by
  have hdvd : d ∣ n := ⟨m, hprod.symm⟩
  have hmvd : m ∣ n := ⟨d, by simpa [Nat.mul_comm] using hprod.symm⟩
  have hdx : d ∣ n-d := Nat.dvd_sub hdvd (Nat.dvd_refl d)
  have hmy : m ∣ n-m := Nat.dvd_sub hmvd (Nat.dvd_refl m)
  have h3d : d*3 ≤ n := hprod ▸ Nat.mul_le_mul_left d hm
  have h3m : 3*m ≤ n := hprod ▸ Nat.mul_le_mul_right m hd
  have hx := mem_of_large_factor (by omega : 2 ≤ d) hdvd hdx (by omega) (by omega)
  have hy := mem_of_large_factor (by omega : 2 ≤ m) hmvd hmy (by omega) (by omega)
  have hxy := two_factors_dvd hx hy (by omega)
  simpa only [hprod] using Nat.dvd_trans (Nat.mul_dvd_mul hdx hmy) hxy

/-- For a square, subtract once and twice its square root instead. -/
private theorem dvd_from_square_factor {n d : ℕ} (hd : 5 ≤ d) (hprod : d*d = n) :
    n ∣ a n := by
  have hdvd : d ∣ n := ⟨d, hprod.symm⟩
  have hdx : d ∣ n-d := Nat.dvd_sub hdvd (Nat.dvd_refl d)
  have hdy : d ∣ n-2*d := Nat.dvd_sub hdvd (Nat.dvd_mul_left d 2)
  have h5d : d*5 ≤ n := hprod ▸ Nat.mul_le_mul_left d hd
  have hx := mem_of_large_factor (by omega : 2 ≤ d) hdvd hdx (by omega) (by omega)
  have hy := mem_of_large_factor (by omega : 2 ≤ d) hdvd hdy (by omega) (by omega)
  have hxy := two_factors_dvd hx hy (by omega)
  simpa only [hprod] using Nat.dvd_trans (Nat.mul_dvd_mul hdx hdy) hxy

/-- The divisibility conjecture of Michael De Vlieger for OEIS A070251. -/
theorem composite_dvd_unrelated_factorial (n : ℕ) (hn : 9 < n) (hp : ¬ n.Prime)
    (hexc : ¬ ∃ p : ℕ, p.Prime ∧ Odd p ∧ n = 2 * p) : n ∣ a n := by
  obtain ⟨d, m, hd, hm, hprod⟩ := large_composite_factors hn hp hexc
  by_cases heq : d = m
  · subst m
    by_cases hd5 : 5 ≤ d
    · exact dvd_from_square_factor hd5 hprod
    · rcases (by omega : d = 3 ∨ d = 4) with h | h
      · subst d
        omega
      · subst d
        obtain rfl := hprod.symm
        decide
  · exact dvd_from_distinct_factors hd hm hprod heq

/-- Every prime in the product has room for a nontrivial divisor of the input. -/
theorem prime_factor_has_cofactor {n p : ℕ} (hp : Nat.Prime p) (hpa : p ∣ a n) :
    ∃ d : ℕ, 2 ≤ d ∧ d ∣ n ∧ p * d ≤ n := by
  change p ∣ (S n).prod (fun k => k) at hpa
  obtain ⟨k, hk, hpk⟩ := hp.prime.exists_mem_finset_dvd hpa
  obtain ⟨⟨hkpos, hkn⟩, hgcd, hknot⟩ := mem_S.mp hk
  by_cases hpn : p ∣ n
  · obtain ⟨d, hnd⟩ := hpn
    have hd0 : d ≠ 0 := by
      intro h
      simp only [h, Nat.mul_zero] at hnd
      omega
    have hd1 : d ≠ 1 := by
      intro h
      have hnp : n = p := by simpa only [h, Nat.mul_one] using hnd
      have hpkle : p ≤ k := Nat.le_of_dvd (by omega) hpk
      have hkp : k = p := by omega
      apply hknot
      rw [hkp, hnp]
    refine ⟨d, by omega, ?_, le_of_eq hnd.symm⟩
    exact ⟨p, by simpa only [Nat.mul_comm] using hnd⟩
  · refine ⟨Nat.gcd k n, by omega, Nat.gcd_dvd_right k n, ?_⟩
    have hcop : Nat.Coprime p (Nat.gcd k n) := hp.coprime_iff_not_dvd.mpr
      (fun h => hpn (h.trans (Nat.gcd_dvd_right k n)))
    have hprod : p * Nat.gcd k n ∣ k :=
      hcop.mul_dvd_of_dvd_of_dvd hpk (Nat.gcd_dvd_left k n)
    exact (Nat.le_of_dvd (by omega) hprod).trans hkn

/-- A smaller prime cannot be missing from the prime divisors of an unrelated factorial. -/
theorem prime_support_downward {n p q : ℕ} (hp : Nat.Prime p) (hq : Nat.Prime q)
    (hqp : q < p) (hpa : p ∣ a n) : q ∣ a n := by
  obtain ⟨d, hd, hdn, hpd⟩ := prime_factor_has_cofactor hp hpa
  by_cases hqn : q ∣ n
  · have hn2q : 2 * q < n := by nlinarith
    have hsub : q ∣ n - q := Nat.dvd_sub hqn (dvd_refl q)
    have hmem : n - q ∈ S n :=
      mem_of_large_factor hq.two_le hqn hsub (by have := hq.two_le; omega) (by omega)
    exact hsub.trans (factor_dvd hmem)
  · have hdq : 0 < d * q := Nat.mul_pos (by omega) hq.pos
    have hmem : d * q ∈ S n := by
      refine mem_S.mpr ⟨⟨by omega, ?_⟩, ?_, ?_⟩
      · nlinarith
      · have hdg : d ∣ Nat.gcd (d * q) n :=
          Nat.dvd_gcd (dvd_mul_right d q) hdn
        exact lt_of_lt_of_le (by omega : 1 < d)
          (Nat.le_of_dvd (Nat.gcd_pos_of_pos_left n hdq) hdg)
      · exact fun h => hqn ((dvd_mul_left q d).trans h)
    exact (dvd_mul_left q d).trans (factor_dvd hmem)

/-- The defining product is positive, including its empty cases. -/
theorem a_pos (n : ℕ) : 0 < a n := by
  apply Finset.prod_pos
  intro k hk
  have := (mem_S.mp hk).1.1
  omega

/-- The prime divisors form an initial segment of the primes: the A055932 conjecture. -/
theorem prime_support_initial_segment (n : ℕ) :
    0 < a n ∧ ∀ p q : ℕ, Nat.Prime p → Nat.Prime q → q ≤ p → p ∣ a n → q ∣ a n := by
  refine ⟨a_pos n, ?_⟩
  intro p q hp hq hqp hpa
  rcases eq_or_lt_of_le hqp with rfl | hlt
  · exact hpa
  · exact prime_support_downward hp hq hlt hpa

open UniqueFactorizationMonoid

/-- The larger prime cannot occur in the product attached to twice that prime. -/
theorem prime_not_dvd_twice_prime {p : ℕ} (hp : Nat.Prime p) : ¬ p ∣ a (2 * p) := by
  intro hpa
  change p ∣ (S (2 * p)).prod (fun k => k) at hpa
  obtain ⟨k, hk, hpk⟩ := hp.prime.exists_mem_finset_dvd hpa
  obtain ⟨⟨hkpos, hkn⟩, _, hknot⟩ := mem_S.mp hk
  obtain ⟨m, hkm⟩ := hpk
  rw [hkm] at hkpos hkn hknot
  have hmle : m ≤ 2 := Nat.le_of_mul_le_mul_left (by simpa [Nat.mul_comm] using hkn) hp.pos
  have hmpos : 1 ≤ m := by
    by_contra h
    have hm0 : m = 0 := by omega
    simp [hm0] at hkpos
  interval_cases m <;> simp_all [Nat.mul_comm]

/-- Six supplies the prime 3, which is absent from twice a prime greater than 3. -/
theorem six_factor_twice_prime {p : ℕ} (hp : Nat.Prime p) (h3p : 3 < p) :
    6 ∈ S (2 * p) ∧ ¬ 3 ∣ 2 * p := by
  have hprime3 : Nat.Prime 3 := by decide
  have hnot3 : ¬ 3 ∣ 2 * p := by
    intro h
    rcases hprime3.dvd_mul.mp h with h | h
    · exact (by decide : ¬ 3 ∣ 2) h
    · have heq : 3 = p := (Nat.prime_dvd_prime_iff_eq hprime3 hp).mp h
      omega
  refine ⟨mem_S.mpr ⟨⟨by decide, by omega⟩, ?_, ?_⟩, hnot3⟩
  · have h2g : 2 ∣ Nat.gcd 6 (2 * p) :=
      Nat.dvd_gcd (by decide) (dvd_mul_right 2 p)
    have hle : 2 ≤ Nat.gcd 6 (2 * p) :=
      Nat.le_of_dvd (Nat.gcd_pos_of_pos_left (2 * p) (by decide)) h2g
    omega
  · exact fun h => hnot3 ((by decide : 3 ∣ 6).trans h)

/-- All of the entry's explicit radical and gcd conjectures for n = 2p, p > 3. -/
theorem twice_prime_conjectures {p : ℕ} (hp : Nat.Prime p) (h3p : 3 < p) :
    1 < Nat.gcd (2 * p) (a (2 * p)) ∧
      ¬ radical (2 * p) ∣ a (2 * p) ∧
      ¬ radical (a (2 * p)) ∣ 2 * p ∧
      ¬ p ∣ a (2 * p) := by
  obtain ⟨h6, hnot3⟩ := six_factor_twice_prime hp h3p
  have h6a : 6 ∣ a (2 * p) := factor_dvd h6
  have h2a : 2 ∣ a (2 * p) := (by decide : 2 ∣ 6).trans h6a
  have h3a : 3 ∣ a (2 * p) := (by decide : 3 ∣ 6).trans h6a
  have hpn : p ∣ 2 * p := dvd_mul_left p 2
  have hpr : p ∣ radical (2 * p) :=
    (dvd_radical_iff_of_irreducible hp.prime.irreducible (by omega)).mpr hpn
  have h3r : 3 ∣ radical (a (2 * p)) :=
    (dvd_radical_iff_of_irreducible (by decide : Nat.Prime 3).prime.irreducible
      (Nat.ne_of_gt (a_pos (2 * p)))).mpr h3a
  refine ⟨?_, ?_, ?_, prime_not_dvd_twice_prime hp⟩
  · have h2g : 2 ∣ Nat.gcd (2 * p) (a (2 * p)) :=
      Nat.dvd_gcd (dvd_mul_right 2 p) h2a
    have hle : 2 ≤ Nat.gcd (2 * p) (a (2 * p)) :=
      Nat.le_of_dvd (Nat.gcd_pos_of_pos_right (2 * p) (a_pos (2 * p))) h2g
    omega
  · exact fun h => prime_not_dvd_twice_prime hp (hpr.trans h)
  · exact fun h => hnot3 (h3r.trans h)

/-- Above nine, the input divides the product exactly in the conjectured cases. -/
theorem divisibility_iff (n : ℕ) (hn : 9 < n) :
    n ∣ a n ↔ ¬ Nat.Prime n ∧
      ¬ ∃ p : ℕ, Nat.Prime p ∧ Odd p ∧ n = 2 * p := by
  constructor
  · intro h
    refine ⟨?_, ?_⟩
    · intro hp
      rw [a_of_prime hp] at h
      have hle : n ≤ 1 := Nat.le_of_dvd (by decide) h
      omega
    · rintro ⟨p, hp, _, rfl⟩
      exact prime_not_dvd_twice_prime hp ((dvd_mul_left p 2).trans h)
  · rintro ⟨hp, hexc⟩
    exact composite_dvd_unrelated_factorial n hn hp hexc

/-- The positive conjectures in De Vlieger's January 2025 comments. -/
theorem positive_conjectures :
    (∀ n : ℕ, 1 < a n → Squarefree (a n) → a n = 6) ∧
    a 8 = 6 ∧ a 9 = 6 ∧ Squarefree (6 : ℕ) ∧
    (∀ n : ℕ, 9 < n → ¬ Nat.Prime n →
      (¬ ∃ p : ℕ, Nat.Prime p ∧ Odd p ∧ n = 2 * p) → n ∣ a n) ∧
    (∀ n : ℕ, 0 < a n ∧ ∀ p q : ℕ,
      Nat.Prime p → Nat.Prime q → q ≤ p → p ∣ a n → q ∣ a n) ∧
    (∀ p : ℕ, Nat.Prime p → 3 < p →
      1 < Nat.gcd (2 * p) (a (2 * p)) ∧
      ¬ UniqueFactorizationMonoid.radical (2 * p) ∣ a (2 * p) ∧
      ¬ UniqueFactorizationMonoid.radical (a (2 * p)) ∣ 2 * p ∧
      ¬ p ∣ a (2 * p)) := by
  exact ⟨squarefree_clause, a_eight, a_nine, six_squarefree,
    composite_dvd_unrelated_factorial, prime_support_initial_segment,
    fun p hp h3p => twice_prime_conjectures hp h3p⟩

end A070251
