/-! OEIS A259458. Proof by @mariebks in lefttosolve2/open-math-agents#183519.
The progression product gives Fischer's formula and Mathar's series coefficientwise. -/

namespace Progressions

/-- Coefficient of d^k in the product of the first m arithmetic-progression sums,
    after setting the homogeneous variable for the first term equal to 1. -/
def coeff : Nat → Nat → Rat
  | 0, 0 => 1
  | 0, _ + 1 => 0
  | m + 1, 0 => ((m : Rat) + 1) * coeff m 0
  | m + 1, k + 1 => ((m : Rat) + 1) * coeff m (k + 1) +
      (((m : Rat) + 1) * m / 2) * coeff m k

/-- Coefficient of d^k u^j in the original product. Multiplication by the next
    linear factor (m+1)u + m(m+1)d/2 shifts the corresponding exponent. -/
def productCoeff : Nat → Nat → Nat → Rat
  | 0, 0, 0 => 1
  | 0, _+1, _ => 0
  | 0, 0, _+1 => 0
  | _+1, 0, 0 => 0
  | m+1, 0, j+1 => ((m : Rat)+1) * productCoeff m 0 j
  | m+1, k+1, 0 => (((m : Rat)+1)*m/2) * productCoeff m k 0
  | m+1, k+1, j+1 => ((m : Rat)+1) * productCoeff m (k+1) j +
      (((m : Rat)+1)*m/2) * productCoeff m k (j+1)

theorem aboveDegree (m k : Nat) (h : m < k) : coeff m k = 0 := by
  induction m generalizing k with
  | zero => cases k <;> grind [coeff]
  | succ m ih =>
    cases k with
    | zero => omega
    | succ k => simp [coeff, ih (k+1) (by omega), ih k (by omega)] <;> grind

theorem homogeneous (m k j : Nat) :
    productCoeff m k j = if k+j = m then coeff m k else 0 := by
  induction m generalizing k j with
  | zero => cases k <;> cases j <;> simp [productCoeff, coeff]
  | succ m ih =>
    cases k <;> cases j
    · simp [productCoeff]
    · simp [productCoeff, coeff, ih]; split <;> simp_all
    · rename_i k
      by_cases h : k = m
      · subst k
        simp [productCoeff, coeff, ih, aboveDegree m (m+1) (by omega)] <;> grind
      · simp [productCoeff, ih, h]
    · rename_i k j
      simp only [productCoeff, coeff, ih]
      by_cases h : k+1+j = m
      · rw [if_pos h, if_pos (show k+(j+1) = m by omega), if_pos (by omega)]
      · rw [if_neg h, if_neg (show k+(j+1) ≠ m by omega), if_neg (by omega)]
        grind

def factorial : Nat → Rat
  | 0 => 1
  | n+1 => ((n : Rat) + 1) * factorial n

theorem coefficients (m : Nat) :
    coeff m 0 = factorial m ∧
    4 * coeff m 1 = factorial m * m * ((m : Rat) - 1) ∧
    96 * coeff m 2 = factorial m * m * ((m : Rat) - 1) * ((m : Rat) - 2) * (3*m - 1 : Rat) ∧
    384 * coeff m 3 = factorial m * (m : Rat)^2 * ((m : Rat) - 1)^2 * ((m : Rat) - 2) * ((m : Rat) - 3) := by
  induction m with
  | zero => cbv; exact ⟨rfl, rfl, rfl⟩
  | succ m ih =>
    obtain ⟨h0, h1, h2, h3⟩ := ih
    simp only [coeff, factorial, Rat.natCast_add, Rat.natCast_ofNat]
    constructor
    · rw [h0]
    constructor
    · grind
    constructor <;> grind

def term (n : Nat) : Rat := coeff (n+4) 3

theorem closedForm (n : Nat) :
    384 * term n = factorial (n+4) * ((n : Rat)+1) * ((n : Rat)+2) * ((n : Rat)+3)^2 * ((n : Rat)+4)^2 := by
  have h := (coefficients (n+4)).2.2.2
  simp only [term, Rat.natCast_add, Rat.natCast_ofNat] at *
  grind

/-- Fischer's formula for the original coefficient, with its denominator cleared. -/
theorem progressionProductClosedForm (n : Nat) :
    384 * productCoeff (n+4) 3 (n+1) =
      factorial (n+4) * ((n : Rat)+1) * ((n : Rat)+2) * ((n : Rat)+3)^2 * ((n : Rat)+4)^2 := by
  rw [homogeneous, if_pos (by omega)]
  exact closedForm n

-- Hypergeometric coefficients are characterized by their initial term and ratio.
def hyper : Nat → Rat
  | 0 => 18
  | n+1 => hyper n * ((n : Rat)+5)^3 / (((n : Rat)+3) * ((n : Rat)+1))

theorem recurrence (n : Nat) :
    (((n : Rat)+3) * ((n : Rat)+1)) * term (n+1) = ((n : Rat)+5)^3 * term n := by
  have h := closedForm n
  have h' := closedForm (n+1)
  have hf : factorial (n+1+4) = (((n : Rat)+4)+1) * factorial (n+4) := by
    change factorial ((n+4)+1) = _
    rw [factorial]
    simp only [Rat.natCast_add, Rat.natCast_ofNat]
  rw [hf] at h'
  simp only [Rat.natCast_add, Rat.natCast_ofNat] at h'
  grind

theorem generatingFunctionCoefficients (n : Nat) : term n = hyper n := by
  induction n with
  | zero => cbv
  | succ n ih =>
    have hr := recurrence n
    simp only [hyper, ← ih]
    have hpos : (0 : Rat) ≤ n := Rat.natCast_nonneg
    have hfirst : (n : Rat)+3 ≠ 0 := by grind
    have hsecond : (n : Rat)+1 ≠ 0 := by grind
    have hnz : ((n : Rat)+3)*((n : Rat)+1) ≠ 0 := by grind
    grind

/-- Mathar's coefficient identity with the original two-variable progression product. -/
theorem progressionProductHypergeometric (n : Nat) :
    productCoeff (n+4) 3 (n+1) = hyper n := by
  rw [homogeneous, if_pos (by omega)]
  exact generatingFunctionCoefficients n

def rising (a : Rat) : Nat → Rat
  | 0 => 1
  | n+1 => (a+n) * rising a n

theorem pochhammerTerm (n : Nat) :
    rising 3 n * factorial n * term n = 18 * (rising 5 n)^3 := by
  induction n with
  | zero => cbv
  | succ n ih =>
    have h := recurrence n
    simp only [rising, factorial]
    calc
      _ = (rising 3 n * factorial n) * ((((n : Rat)+3) * ((n : Rat)+1)) * term (n+1)) := by grind
      _ = ((n : Rat)+5)^3 * (rising 3 n * factorial n * term n) := by rw [h]; grind
      _ = _ := by rw [ih]; grind

theorem progressionProductPochhammer (n : Nat) :
    rising 3 n * factorial n * productCoeff (n+4) 3 (n+1) = 18 * (rising 5 n)^3 := by
  rw [homogeneous, if_pos (by omega)]
  exact pochhammerTerm n

end Progressions
