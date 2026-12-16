import Mathlib.RingTheory.PowerSeries.Basic
import Mathlib.Tactic.LinearCombination
import Mathlib.Tactic.Ring
import Mathlib.Algebra.BigOperators.Fin
import Mathlib.Algebra.BigOperators.NatAntidiagonal

/-! OEIS A052736. Series proof by @bdharris26 in lefttosolve2/open-math-agents#182109.
The definitions of largeSchroeder and royalSeries come from statements/oeis-a052736.lean. -/

namespace RoyalPathIdentity

open Finset PowerSeries

def largeSchroeder : ℕ → ℕ
  | 0 => 1
  | n + 1 => largeSchroeder n + ∑ i : Fin (n + 1), largeSchroeder i * largeSchroeder (n - i)

noncomputable def royalSeries : PowerSeries ℚ :=
  (1 - X) * PowerSeries.mk (fun n => (largeSchroeder n : ℚ))

noncomputable def S : ℚ⟦X⟧ := PowerSeries.mk fun n => (largeSchroeder n : ℚ)

private theorem schroeder_equation : S = 1 + X*S + X*S^2 := by
  ext n
  cases n with
  | zero => simp [S, coeff_zero_eq_constantCoeff_apply, largeSchroeder]
  | succ n =>
    rw [map_add, map_add, coeff_one, if_neg (by omega), zero_add, coeff_succ_X_mul,
      coeff_succ_X_mul, pow_two, coeff_mul, Finset.Nat.sum_antidiagonal_eq_sum_range_succ_mk]
    simp only [S, coeff_mk, largeSchroeder, Nat.cast_add, Nat.cast_sum, Nat.cast_mul]
    rw [← Fin.sum_univ_eq_sum_range (fun k => (largeSchroeder k : ℚ) * (largeSchroeder (n-k) : ℚ))]

noncomputable def root : ℚ⟦X⟧ := 1 - X - 2*X*S

theorem root_constant : constantCoeff root = 1 := by simp [root]

theorem root_square : root^2 = 1 - C 6*X + X^2 := by
  unfold root
  rw [show C (6 : ℚ) = (6 : ℚ⟦X⟧) by exact map_ofNat _ _]
  linear_combination -4*X * schroeder_equation

/-- The full, boundary-corrected series identity. The difference between the two
candidate exponential generating series is exactly the single monomial X. -/
theorem royal_identity : C 2*(X*royalSeries-X) =
    1 - C 3*X - root - X*(1-X-root) := by
  change C 2*(X*((1-X)*S)-X) = _
  unfold root
  rw [show C (2 : ℚ) = (2 : ℚ⟦X⟧) by exact map_ofNat _ _,
      show C (3 : ℚ) = (3 : ℚ⟦X⟧) by exact map_ofNat _ _]
  ring

/-- An ordered pair of Schröder paths also gives the exponential series directly. -/
theorem two_paths : X*royalSeries-X = X^2*S^2 := by
  change X*((1-X)*S)-X = X^2*S^2
  linear_combination X * schroeder_equation

/-- Removing the empty royal path corrects precisely the coefficient of X. -/
theorem corrected : ∃ r : ℚ⟦X⟧,
    constantCoeff r = 1 ∧ r ^ 2 = 1 - C 6 * X + X ^ 2 ∧
      C 2 * (X * royalSeries - X) = 1 - C 3 * X - r - X * (1 - X - r) :=
  ⟨root, root_constant, root_square, royal_identity⟩

/-- In every degree n+2 the correction leaves the shifted royal coefficient unchanged. -/
theorem factorial_scaling (n : ℕ) :
    ((n+2).factorial : ℚ) * coeff (n+2) (X * royalSeries - X) =
      ((n+2).factorial : ℚ) * coeff (n+1) royalSeries := by
  rw [map_sub, coeff_succ_X_mul, coeff_X, if_neg (by omega), sub_zero]

end RoyalPathIdentity

namespace RoyalPathBijection

/-- The component C in the labelled specification C = Z + Z*C + C*C. -/
inductive Component
  | atom
  | prefixAtom (rest : Component)
  | fork (left right : Component)

def Component.weight : Component → ℕ
  | .atom => 1
  | .prefixAtom rest => rest.weight+1
  | .fork left right => left.weight+right.weight

/-- The first-return decomposition of a large Schröder path. An arch
encodes an up step, an inner path, a down step, and the remaining path. -/
inductive Path
  | empty
  | diagonal (rest : Path)
  | arch (inner rest : Path)

def Path.semilength : Path → ℕ
  | .empty => 0
  | .diagonal rest => rest.semilength+1
  | .arch inner rest => inner.semilength+rest.semilength+1

def toPath : Component → Path
  | .atom => .empty
  | .prefixAtom rest => .diagonal (toPath rest)
  | .fork left right => .arch (toPath left) (toPath right)

def fromPath : Path → Component
  | .empty => .atom
  | .diagonal rest => .prefixAtom (fromPath rest)
  | .arch inner rest => .fork (fromPath inner) (fromPath rest)

@[simp] theorem from_to (c : Component) : fromPath (toPath c) = c := by
  induction c <;> simp_all [fromPath, toPath]

@[simp] theorem to_from (p : Path) : toPath (fromPath p) = p := by
  induction p <;> simp_all [fromPath, toPath]

theorem weight (c : Component) : (toPath c).semilength+1 = c.weight := by
  induction c <;> simp_all [toPath, Component.weight, Path.semilength]
  omega

def startsWithRise : Path → Prop
  | .arch _ _ => True
  | _ => False

def royalEquiv : Component × Component ≃ {p : Path // startsWithRise p} where
  toFun c := ⟨.arch (toPath c.1) (toPath c.2), trivial⟩
  invFun
    | ⟨.arch inner rest, _⟩ => (fromPath inner, fromPath rest)
  left_inv := by rintro ⟨a,b⟩; simp
  right_inv := by
    rintro ⟨p,h⟩
    cases p with
    | empty => exact False.elim h
    | diagonal rest => exact False.elim h
    | arch a b => simp

theorem royal_weight (a b : Component) :
    (royalEquiv (a,b)).val.semilength+1 = a.weight+b.weight := by
  change (toPath a).semilength+(toPath b).semilength+1+1 = _
  rw [← weight, ← weight]
  omega

end RoyalPathBijection
