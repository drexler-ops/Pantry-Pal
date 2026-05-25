# converter.py
# Unit conversion logic with ingredient-specific density support.

import re
from fractions import Fraction

# ─── UNIT CONVERSION TABLES ───────────────────────────────────────────────────

VOLUME_TO_ML = {
    "tsp": 4.92892,
    "teaspoon": 4.92892,
    "teaspoons": 4.92892,
    "tbsp": 14.7868,
    "tablespoon": 14.7868,
    "tablespoons": 14.7868,
    "fl oz": 29.5735,
    "floz": 29.5735,
    "fluid ounce": 29.5735,
    "fluid ounces": 29.5735,
    "cup": 236.588,
    "cups": 236.588,
    "c": 236.588,       # shorthand: c = cup
    "pint": 473.176,
    "pints": 473.176,
    "pt": 473.176,
    "quart": 946.353,
    "quarts": 946.353,
    "qt": 946.353,
    "gallon": 3785.41,
    "gallons": 3785.41,
    "gal": 3785.41,
    "ml": 1.0,
    "milliliter": 1.0,
    "milliliters": 1.0,
    "millilitre": 1.0,
    "millilitres": 1.0,
    "l": 1000.0,
    "liter": 1000.0,
    "liters": 1000.0,
    "litre": 1000.0,
    "litres": 1000.0,
}

WEIGHT_TO_G = {
    "g": 1.0,
    "gram": 1.0,
    "grams": 1.0,
    "kg": 1000.0,
    "kilogram": 1000.0,
    "kilograms": 1000.0,
    "oz": 28.3495,
    "ounce": 28.3495,
    "ounces": 28.3495,
    "lb": 453.592,
    "lbs": 453.592,
    "pound": 453.592,
    "pounds": 453.592,
}

# Canonical names used in the UI dropdowns
UNIT_DISPLAY_NAMES = {
    "tsp": "tsp",
    "tbsp": "tbsp",
    "fl oz": "fl oz",
    "cup": "cup",
    "pint": "pint",
    "quart": "quart",
    "gallon": "gallon",
    "ml": "mL",
    "l": "L",
    "g": "g",
    "kg": "kg",
    "oz": "oz",
    "lb": "lb",
}

# Aliases used when parsing recipe text
UNIT_ALIASES = {
    "teaspoon": "tsp",
    "teaspoons": "tsp",
    "tablespoon": "tbsp",
    "tablespoons": "tbsp",
    "fluid ounce": "fl oz",
    "fluid ounces": "fl oz",
    "fl. oz": "fl oz",
    "fl.oz": "fl oz",
    "cups": "cup",
    "c": "cup",          # c = cup
    "tbs": "tbsp",      # Tbs/tbs = tablespoon
    "pints": "pint",
    "quarts": "quart",
    "qt": "quart",
    "gallons": "gallon",
    "gal": "gallon",
    "milliliter": "ml",
    "milliliters": "ml",
    "millilitre": "ml",
    "millilitres": "ml",
    "liter": "l",
    "liters": "l",
    "litre": "l",
    "litres": "l",
    "gram": "g",
    "grams": "g",
    "kilogram": "kg",
    "kilograms": "kg",
    "ounce": "oz",
    "ounces": "oz",
    "lbs": "lb",
    "pound": "lb",
    "pounds": "lb",
}

# ─── UNIT HELPERS ─────────────────────────────────────────────────────────────

def normalize_unit(unit):
    """Strip, resolve case-sensitive shorthands, then lowercase and normalize."""
    u = unit.strip().rstrip(".")
    u = re.sub(r"\s+", " ", u)
    # Resolve case-sensitive single-letter/shorthand abbreviations BEFORE lowercasing.
    # T vs t are ambiguous after lowercasing (T = tablespoon, t = teaspoon).
    if u in ("T", "Tbs", "TBS"):  return "tbsp"
    if u == "t":                   return "tsp"
    if u in ("C", "c"):            return "cup"
    u = u.lower()
    u = re.sub(r"fl\.?\s*oz", "fl oz", u)
    return u


def is_volume(unit):
    return normalize_unit(unit) in VOLUME_TO_ML


def is_weight(unit):
    return normalize_unit(unit) in WEIGHT_TO_G


def to_ml(amount, unit):
    factor = VOLUME_TO_ML.get(normalize_unit(unit))
    return amount * factor if factor is not None else None


def to_grams(amount, unit):
    factor = WEIGHT_TO_G.get(normalize_unit(unit))
    return amount * factor if factor is not None else None


def from_ml(ml, unit):
    factor = VOLUME_TO_ML.get(normalize_unit(unit))
    return ml / factor if factor is not None else None


def from_grams(grams, unit):
    factor = WEIGHT_TO_G.get(normalize_unit(unit))
    return grams / factor if factor is not None else None


# ─── DENSITY LOOKUP ───────────────────────────────────────────────────────────

_DESCRIPTOR_PATTERN = re.compile(
    r"\b(large|medium|small|fresh|dried|frozen|packed|lightly\s+packed|"
    r"unpacked|unsalted|salted|melted|softened|cold|room\s+temperature|"
    r"chopped|sliced|diced|minced|grated|shredded|heaping|level|"
    r"sifted|uncooked|cooked|canned)\b",
    re.IGNORECASE,
)

_STOP_WORDS = {"and", "or", "of", "with", "the", "a", "an", "in", "for"}


def find_ingredient_density(ingredient, densities):
    """
    Multi-tier fuzzy lookup for ingredient density.

    Returns:
        (density: float, matched_key: str) or (None, None)
    """
    if not ingredient:
        return None, None

    ing = ingredient.lower().strip()

    # Strip common descriptors for a cleaner lookup key
    ing_clean = _DESCRIPTOR_PATTERN.sub("", ing)
    ing_clean = re.sub(r"\s+", " ", ing_clean).strip()

    # Tier 1 – exact match (raw or cleaned)
    for candidate in (ing, ing_clean):
        if candidate in densities:
            return densities[candidate], candidate

    # Tier 2 – match against key with parenthetical stripped
    # e.g., "brown sugar" → "brown sugar (packed)"
    for key, density in densities.items():
        key_base = re.sub(r"\s*\(.*?\)", "", key).strip()
        if ing_clean == key_base or ing == key_base:
            return density, key

    # Tier 3 – substring containment (prefer longer / more specific keys)
    best_sub_key = None
    best_sub_density = None
    for key, density in densities.items():
        key_clean = _DESCRIPTOR_PATTERN.sub("", key.lower())
        key_clean = re.sub(r"\s*\(.*?\)", "", key_clean).strip()
        if ing_clean and (ing_clean in key_clean or key_clean in ing_clean):
            if best_sub_key is None or len(key) > len(best_sub_key):
                best_sub_key = key
                best_sub_density = density

    if best_sub_key:
        return best_sub_density, best_sub_key

    # Tier 4 – word-overlap Jaccard similarity (≥ 0.5 threshold)
    ing_words = set(ing_clean.split()) - _STOP_WORDS
    if not ing_words:
        return None, None

    best_score = 0.0
    best_match_key = None
    best_match_density = None

    for key, density in densities.items():
        key_clean = re.sub(r"\s*\(.*?\)", "", key.lower()).strip()
        key_words = set(key_clean.split()) - _STOP_WORDS
        if not key_words:
            continue
        common = ing_words & key_words
        if common:
            score = len(common) / max(len(ing_words), len(key_words))
            if score > best_score:
                best_score = score
                best_match_key = key
                best_match_density = density

    if best_score >= 0.5:
        return best_match_density, best_match_key

    return None, None


# ─── MAIN CONVERSION ──────────────────────────────────────────────────────────

def convert_amount(ingredient, amount, from_unit, to_unit, densities):
    """
    Convert *amount* of *ingredient* from *from_unit* to *to_unit*.

    Returns:
        (result: float | None, matched_ingredient: str | None, density_used: float | None)
    """
    from_unit = normalize_unit(from_unit)
    to_unit = normalize_unit(to_unit)

    if amount == 0:
        return 0.0, None, None

    # Identical units
    if from_unit == to_unit:
        return round(amount, 6), None, None

    # Volume → Volume (no density required)
    if is_volume(from_unit) and is_volume(to_unit):
        ml = to_ml(amount, from_unit)
        result = from_ml(ml, to_unit)
        return (round(result, 6), None, None) if result is not None else (None, None, None)

    # Weight → Weight (no density required)
    if is_weight(from_unit) and is_weight(to_unit):
        g = to_grams(amount, from_unit)
        result = from_grams(g, to_unit)
        return (round(result, 6), None, None) if result is not None else (None, None, None)

    # Cross-conversion requires density
    density, matched_name = find_ingredient_density(ingredient, densities)
    if density is None:
        return None, None, None

    # Volume → Weight
    if is_volume(from_unit) and is_weight(to_unit):
        ml = to_ml(amount, from_unit)
        if ml is None:
            return None, None, None
        grams = ml * density
        result = from_grams(grams, to_unit)
        return (round(result, 4), matched_name, density) if result is not None else (None, None, None)

    # Weight → Volume
    if is_weight(from_unit) and is_volume(to_unit):
        g = to_grams(amount, from_unit)
        if g is None:
            return None, None, None
        ml = g / density
        result = from_ml(ml, to_unit)
        return (round(result, 4), matched_name, density) if result is not None else (None, None, None)

    return None, None, None


# ─── RECIPE TEXT PARSER ───────────────────────────────────────────────────────

def parse_fraction(s):
    """Parse '1/2', '1 1/2', '2.5', or '3' into a float."""
    s = s.strip()
    try:
        return float(s)
    except ValueError:
        pass
    parts = s.split()
    if len(parts) == 2:
        try:
            return float(parts[0]) + float(Fraction(parts[1]))
        except (ValueError, ZeroDivisionError):
            pass
    try:
        return float(Fraction(s))
    except (ValueError, ZeroDivisionError):
        pass
    return None


# Build a regex pattern for all recognizable unit tokens
_UNIT_TOKENS = (
    r"tablespoons?", r"teaspoons?", r"tbsps?", r"tsps?",
    r"fl\.?\s*oz", r"fluid\s+ounces?",
    r"cups?", r"pints?", r"quarts?", r"gallons?",
    r"qt", r"pt", r"gal",
    r"milliliters?", r"millilitres?", r"ml",
    r"liters?", r"litres?",
    r"grams?",
    r"kilograms?", r"kg",
    r"ounces?",
    r"pounds?", r"lbs?",
    # Single-letter/shorthand units — word-bounded to avoid false matches.
    # Placed AFTER multi-letter patterns so "cups?" etc. match first.
    r"Tbs",                              # Tbs = tablespoon
    r"(?<![a-zA-Z\d])[Tt](?![a-zA-Z])", # T = tablespoon, t = teaspoon (case-preserved)
    r"(?<![a-zA-Z\d])[Cc](?![a-zA-Z])", # C/c = cup
    r"(?<![a-z])l(?![a-z])",
    r"(?<![a-z])g(?![a-z])",
    r"(?<![a-z])oz(?![a-z])",
    r"(?<![a-z])lb(?![a-z])",
)
_UNIT_PAT = "(" + "|".join(_UNIT_TOKENS) + ")"
# Matches: mixed numbers (1 1/2), fractions (1/2), decimals (1.5 or .5), integers (2)
_AMOUNT_PAT = r"(\d+\s+\d+/\d+|\d+/\d+|\d+\.\d+|\.\d+|\d+)"

# Unicode fraction glyphs that commonly appear in copied recipes
_UNICODE_FRACS = {
    '\u00bd': '1/2',  # ½
    '\u2153': '1/3',  # ⅓
    '\u2154': '2/3',  # ⅔
    '\u00bc': '1/4',  # ¼
    '\u00be': '3/4',  # ¾
    '\u215b': '1/8',  # ⅛
    '\u215c': '3/8',  # ⅜
    '\u215d': '5/8',  # ⅝
    '\u215e': '7/8',  # ⅞
}


def _normalise_unicode_fracs(s):
    """Replace Unicode fraction glyphs with ASCII equivalents.
    Handles '1\u00bd' (1½) → '1 1/2' and standalone '½' → '1/2'.
    """
    for uc, asc in _UNICODE_FRACS.items():
        # Digit immediately before a fraction glyph: insert a space (e.g. 1½ → 1 1/2)
        s = re.sub(rf'(\d){re.escape(uc)}', rf'\1 {asc}', s)
        s = s.replace(uc, asc)
    return s


def _normalize_parsed_unit(raw):
    """Normalize a unit token captured from a recipe line (preserves original case for T/t/C/c)."""
    s = raw.strip().rstrip(".")
    # Resolve case-sensitive shorthands before any lowercasing
    if s in ("T", "Tbs", "TBS"):  return "tbsp"
    if s == "t":                   return "tsp"
    if s in ("C", "c"):            return "cup"
    s = s.lower()
    s = re.sub(r"\s+", " ", s)
    s = re.sub(r"fl\.?\s*oz", "fl oz", s)
    return UNIT_ALIASES.get(s, s)


def parse_recipe_line(line, densities, default_to_unit="g"):
    """
    Parse one ingredient line and attempt conversion.

    Handles:
      - "2 cups all-purpose flour"
      - "1/2 tsp baking soda"
      - "1 1/2 cups buttermilk"
      - "250g sugar"  (no space between amount and unit)
      - "- 3 tbsp honey"  (bullet/dash prefix)
    """
    line = line.strip()
    if not line:
        return None

    # Skip comment / section header lines
    if line.startswith("#"):
        return {"original": line, "parsed": False, "note": "Comment/header line"}

    # Strip leading bullet characters
    line = re.sub(r"^[\-\*\•\·]\s*", "", line)

    # Normalise Unicode fraction glyphs and leading-dot decimals before pattern matching
    line = _normalise_unicode_fracs(line)

    # Pattern A: amount <space> unit <space> ingredient
    pat_a = rf"^{_AMOUNT_PAT}\s+{_UNIT_PAT}\.?\s+(.+?)[\s,;.]*$"
    # Pattern B: amount immediately followed by unit (e.g., "250g")
    pat_b = rf"^{_AMOUNT_PAT}\s*{_UNIT_PAT}\b\.?\s*(.+?)[\s,;.]*$"

    match = re.match(pat_a, line, re.IGNORECASE) or re.match(pat_b, line, re.IGNORECASE)

    if not match:
        # Pattern C: count-only item — a number followed by an ingredient name, no unit.
        # e.g. "2 eggs", "3 large eggs", "1 egg yolk", "12 strawberries"
        pat_c = rf"^{_AMOUNT_PAT}\s+(.+?)[\s,;.]*$"
        count_match = re.match(pat_c, line, re.IGNORECASE)
        if count_match:
            amount_str, ingredient = count_match.groups()
            amount = parse_fraction(amount_str)
            ingredient = ingredient.strip().rstrip(",;").strip()
            if amount is not None and ingredient:
                return {
                    "original": line,
                    "parsed": True,
                    "count_only": True,
                    "ingredient": ingredient,
                    "amount": amount,
                    "from_unit": "count",
                    "to_unit": default_to_unit,
                    "result": None,
                    "matched_ingredient": None,
                    "density_used": None,
                    "note": "Count-based ingredient — no unit conversion",
                }
        return {
            "original": line,
            "parsed": False,
            "note": "No recognizable amount and unit found",
        }

    amount_str, unit_raw, ingredient = match.groups()
    amount = parse_fraction(amount_str)

    if amount is None:
        return {
            "original": line,
            "parsed": False,
            "note": f"Could not parse amount: '{amount_str}'",
        }

    ingredient = ingredient.strip().rstrip(",;").strip()
    unit = _normalize_parsed_unit(unit_raw)

    result, matched_ingredient, density_used = convert_amount(
        ingredient, amount, unit, default_to_unit, densities
    )

    return {
        "original": line,
        "parsed": True,
        "count_only": False,
        "ingredient": ingredient,
        "amount": amount,
        "from_unit": unit,
        "to_unit": default_to_unit,
        "result": result,
        "matched_ingredient": matched_ingredient,
        "density_used": density_used,
        "note": None if result is not None else f"No density data for '{ingredient}'",
    }


def parse_recipe_text(text, to_unit, densities):
    """Parse a multi-line recipe text and return a list of conversion results."""
    results = []
    for raw_line in text.split("\n"):
        line = raw_line.strip()
        if line:
            parsed = parse_recipe_line(line, densities, to_unit)
            if parsed:
                results.append(parsed)
    return results
