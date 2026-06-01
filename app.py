# app.py
from flask import Flask, request, jsonify, render_template
import sqlite3
import json
import os
from datetime import datetime
import requests

from converter import convert_amount, parse_recipe_text
from data.densities import INGREDIENT_DENSITIES

# ── Path resolution (dev vs. PyInstaller frozen bundle) ───────────────────────
_base_dir = os.environ.get("PANTRY_BASE_DIR", os.path.dirname(os.path.abspath(__file__)))
_db_dir   = os.environ.get("PANTRY_DB_DIR",   os.path.dirname(os.path.abspath(__file__)))

app = Flask(
    __name__,
    template_folder=os.path.join(_base_dir, "templates"),
    static_folder=os.path.join(_base_dir, "static"),
)
DATABASE = os.path.join(_db_dir, "recipe_calc.db")

# ─── DATABASE HELPERS ─────────────────────────────────────────────────────────

def get_db():
    conn = sqlite3.connect(DATABASE)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    conn = get_db()
    conn.executescript("""
        CREATE TABLE IF NOT EXISTS conversion_history (
            id        INTEGER PRIMARY KEY AUTOINCREMENT,
            type      TEXT    NOT NULL,
            timestamp TEXT    NOT NULL,
            data      TEXT    NOT NULL
        );
        CREATE TABLE IF NOT EXISTS custom_ingredients (
            name       TEXT    PRIMARY KEY,
            density    REAL    NOT NULL,
            created_at TEXT    NOT NULL
        );
        CREATE TABLE IF NOT EXISTS saved_recipes (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT    NOT NULL,
            type       TEXT    NOT NULL,
            created_at TEXT    NOT NULL,
            data       TEXT    NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pantry_items (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            name       TEXT    NOT NULL,
            brand      TEXT    NOT NULL DEFAULT '',
            amount     REAL    NOT NULL,
            unit       TEXT    NOT NULL,
            notes      TEXT    NOT NULL DEFAULT '',
            added_at   TEXT    NOT NULL,
            updated_at TEXT    NOT NULL
        );
    """)
    # Migrate: add labels column for recipes saved before this feature was added
    try:
        conn.execute("ALTER TABLE saved_recipes ADD COLUMN labels TEXT DEFAULT '[]'")
        conn.commit()
    except Exception:
        pass  # column already exists
    conn.commit()
    conn.close()


def save_history(type_, data):
    conn = get_db()
    cur = conn.execute(
        "INSERT INTO conversion_history (type, timestamp, data) VALUES (?, ?, ?)",
        (type_, datetime.now().isoformat(timespec="seconds"), json.dumps(data)),
    )
    hist_id = cur.lastrowid
    conn.commit()
    conn.close()
    return hist_id


def get_all_densities():
    """Merge static densities with any user-added custom ones (custom takes priority)."""
    densities = dict(INGREDIENT_DENSITIES)
    conn = get_db()
    for row in conn.execute("SELECT name, density FROM custom_ingredients"):
        densities[row["name"].lower()] = row["density"]
    conn.close()
    return densities


# ─── ROUTES ───────────────────────────────────────────────────────────────────

@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/convert", methods=["POST"])
def api_convert():
    body = request.get_json(silent=True)
    if not body:
        return jsonify({"success": False, "error": "No JSON body"}), 400

    ingredient = str(body.get("ingredient", "")).lower().strip()
    from_unit  = str(body.get("from_unit", "")).strip()
    to_unit    = str(body.get("to_unit",   "")).strip()

    try:
        amount = float(body.get("amount", 0))
    except (TypeError, ValueError):
        return jsonify({"success": False, "error": "Invalid amount"}), 400

    if amount < 0:
        return jsonify({"success": False, "error": "Amount must be non-negative"}), 400

    densities = get_all_densities()
    result, matched, density = convert_amount(ingredient, amount, from_unit, to_unit, densities)

    if result is not None:
        skip = bool(body.get("skip_history", False))
        if not skip:
            save_history("single", {
                "ingredient": ingredient,
                "amount": amount,
                "from_unit": from_unit,
                "to_unit": to_unit,
                "result": result,
                "matched_ingredient": matched,
                "density_used": density,
            })
        return jsonify({
            "success": True,
            "result": result,
            "matched_ingredient": matched,
            "density_used": density,
        })

    # Build a helpful error message
    from converter import is_volume, is_weight
    if is_volume(from_unit) != is_weight(to_unit) or is_weight(from_unit) != is_volume(to_unit):
        err = (
            f"Cross-unit conversion requires a density for '{ingredient}'. "
            "Try adding it to the database first."
        )
    else:
        err = f"Unrecognized unit(s): '{from_unit}' or '{to_unit}'."
    return jsonify({"success": False, "error": err})


@app.route("/api/convert-recipe", methods=["POST"])
def api_convert_recipe():
    body = request.get_json(silent=True)
    if not body:
        return jsonify({"success": False, "error": "No JSON body"}), 400

    recipe_text = str(body.get("text", ""))
    to_unit     = str(body.get("to_unit", "g")).strip()

    densities = get_all_densities()
    lines = parse_recipe_text(recipe_text, to_unit, densities)

    hist_id = None
    if lines:
        hist_id = save_history("recipe", {
            "original": recipe_text[:500],
            "to_unit": to_unit,
            "results": lines,
        })

    return jsonify({"success": True, "lines": lines, "history_id": hist_id})


@app.route("/api/upload", methods=["POST"])
def api_upload():
    if "file" not in request.files:
        return jsonify({"success": False, "error": "No file provided"}), 400

    file = request.files["file"]
    if not file.filename:
        return jsonify({"success": False, "error": "No file selected"}), 400

    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in {".txt", ".text", ".csv"}:
        return jsonify({"success": False, "error": "Only .txt and .csv files are supported"}), 400

    # Read and cap at 1 MB
    content = file.read(1024 * 1024 + 1)
    if len(content) > 1024 * 1024:
        return jsonify({"success": False, "error": "File too large (max 1 MB)"}), 400

    text = content.decode("utf-8", errors="replace")
    return jsonify({"success": True, "content": text, "filename": file.filename})


@app.route("/api/database", methods=["GET"])
def api_database_get():
    search = request.args.get("search", "").lower().strip()

    conn = get_db()
    custom_map = {
        row["name"].lower(): {"density": row["density"], "created_at": row["created_at"]}
        for row in conn.execute("SELECT name, density, created_at FROM custom_ingredients")
    }
    conn.close()

    results = []

    # Static entries (skip if overridden by custom)
    for name, density in INGREDIENT_DENSITIES.items():
        if name.lower() in custom_map:
            continue
        if not search or search in name.lower():
            results.append(_density_row(name, density, custom=False))

    # Custom entries
    for name, info in custom_map.items():
        if not search or search in name.lower():
            results.append(_density_row(name, info["density"], custom=True))

    results.sort(key=lambda x: x["name"])
    return jsonify({"success": True, "ingredients": results, "total": len(results)})


def _density_row(name, density, custom):
    return {
        "name": name,
        "density_g_per_ml": density,
        "g_per_cup":  round(density * 236.588, 1),
        "g_per_tbsp": round(density * 14.787,  1),
        "g_per_tsp":  round(density * 4.929,   1),
        "custom": custom,
    }


@app.route("/api/database", methods=["POST"])
def api_database_add():
    body = request.get_json(silent=True)
    if not body:
        return jsonify({"success": False, "error": "No JSON body"}), 400

    name = str(body.get("name", "")).lower().strip()
    try:
        density = float(body.get("density", 0))
    except (TypeError, ValueError):
        return jsonify({"success": False, "error": "Invalid density value"}), 400

    if not name:
        return jsonify({"success": False, "error": "Ingredient name is required"}), 400
    if density <= 0:
        return jsonify({"success": False, "error": "Density must be greater than zero"}), 400
    if density > 20:
        return jsonify({"success": False, "error": "Density value seems unrealistic (max 20 g/mL)"}), 400

    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO custom_ingredients (name, density, created_at) VALUES (?, ?, ?)",
        (name, density, datetime.now().isoformat(timespec="seconds")),
    )
    conn.commit()
    conn.close()
    return jsonify({"success": True, "message": f"Saved '{name}' ({density} g/mL)"})


@app.route("/api/database/<path:name>", methods=["DELETE"])
def api_database_delete(name):
    name = name.lower().strip()
    conn = get_db()
    cur = conn.execute("DELETE FROM custom_ingredients WHERE name = ?", (name,))
    deleted = cur.rowcount
    conn.commit()
    conn.close()

    if deleted:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Ingredient not found (built-in entries cannot be deleted)"}), 404


@app.route("/api/ingredients", methods=["GET"])
def api_ingredients():
    names = sorted(get_all_densities().keys())
    return jsonify({"ingredients": names})


@app.route("/api/history", methods=["GET"])
def api_history_get():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, type, timestamp, data FROM conversion_history ORDER BY id DESC LIMIT 200"
    ).fetchall()
    conn.close()

    history = [
        {"id": r["id"], "type": r["type"], "timestamp": r["timestamp"], "data": json.loads(r["data"])}
        for r in rows
    ]
    return jsonify({"success": True, "history": history})


@app.route("/api/history/<int:item_id>", methods=["PUT"])
def api_history_update(item_id):
    body = request.get_json(silent=True)
    if not body or "data" not in body:
        return jsonify({"success": False, "error": "data is required"}), 400
    conn = get_db()
    cur = conn.execute(
        "UPDATE conversion_history SET data = ? WHERE id = ?",
        (json.dumps(body["data"]), item_id),
    )
    updated = cur.rowcount
    conn.commit()
    conn.close()
    if updated:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "History entry not found"}), 404


@app.route("/api/history/<int:item_id>", methods=["DELETE"])
def api_history_delete(item_id):
    conn = get_db()
    conn.execute("DELETE FROM conversion_history WHERE id = ?", (item_id,))
    conn.commit()
    conn.close()
    return jsonify({"success": True})


@app.route("/api/history", methods=["DELETE"])
def api_history_clear():
    conn = get_db()
    conn.execute("DELETE FROM conversion_history")
    conn.commit()
    conn.close()
    return jsonify({"success": True})


# ─── SAVED RECIPES ───────────────────────────────────────────────────────────

@app.route("/api/recipes", methods=["GET"])
def api_recipes_get():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, name, type, created_at, data, labels FROM saved_recipes ORDER BY id DESC"
    ).fetchall()
    conn.close()
    recipes = [
        {"id": r["id"], "name": r["name"], "type": r["type"],
         "created_at": r["created_at"], "data": json.loads(r["data"]),
         "labels": json.loads(r["labels"] or "[]")}
        for r in rows
    ]
    return jsonify({"success": True, "recipes": recipes})


@app.route("/api/recipes", methods=["POST"])
def api_recipes_save():
    body = request.get_json(silent=True)
    if not body:
        return jsonify({"success": False, "error": "No JSON body"}), 400

    name  = str(body.get("name",  "")).strip()
    type_ = str(body.get("type",  "")).strip()
    data  = body.get("data", {})

    if not name:
        return jsonify({"success": False, "error": "Name is required"}), 400
    if type_ not in ("single", "recipe"):
        return jsonify({"success": False, "error": "Invalid type"}), 400

    conn = get_db()
    cur  = conn.execute(
        "INSERT INTO saved_recipes (name, type, created_at, data) VALUES (?, ?, ?, ?)",
        (name, type_, datetime.now().isoformat(timespec="seconds"), json.dumps(data)),
    )
    new_id = cur.lastrowid
    conn.commit()
    conn.close()
    return jsonify({"success": True, "id": new_id})


@app.route("/api/recipes/<int:recipe_id>/labels", methods=["PUT"])
def api_recipe_labels(recipe_id):
    body = request.get_json(silent=True)
    if not body or "labels" not in body:
        return jsonify({"success": False, "error": "labels is required"}), 400
    labels = [str(l).strip() for l in body["labels"] if str(l).strip()]
    conn = get_db()
    cur = conn.execute(
        "UPDATE saved_recipes SET labels = ? WHERE id = ?",
        (json.dumps(labels), recipe_id),
    )
    updated = cur.rowcount
    conn.commit()
    conn.close()
    if updated:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Recipe not found"}), 404


@app.route("/api/recipes/<int:recipe_id>", methods=["PUT"])
def api_recipes_rename(recipe_id):
    body = request.get_json(silent=True)
    if not body:
        return jsonify({"success": False, "error": "No JSON body"}), 400

    name = str(body.get("name", "")).strip() or None
    data = body.get("data")   # optional — updates stored conversion results when provided

    if name is None and data is None:
        return jsonify({"success": False, "error": "Nothing to update"}), 400

    conn = get_db()
    if name is not None and data is not None:
        cur = conn.execute(
            "UPDATE saved_recipes SET name = ?, data = ? WHERE id = ?",
            (name, json.dumps(data), recipe_id),
        )
    elif name is not None:
        cur = conn.execute("UPDATE saved_recipes SET name = ? WHERE id = ?", (name, recipe_id))
    else:
        cur = conn.execute("UPDATE saved_recipes SET data = ? WHERE id = ?", (json.dumps(data), recipe_id))
    updated = cur.rowcount
    conn.commit()
    conn.close()

    if updated:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Recipe not found"}), 404


@app.route("/api/recipes/<int:recipe_id>", methods=["DELETE"])
def api_recipes_delete(recipe_id):
    conn = get_db()
    cur  = conn.execute("DELETE FROM saved_recipes WHERE id = ?", (recipe_id,))
    deleted = cur.rowcount
    conn.commit()
    conn.close()

    if deleted:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Recipe not found"}), 404


@app.route("/api/recipes/stocked-status", methods=["GET"])
def api_recipes_stocked_status():
    conn = get_db()
    recipes = conn.execute("SELECT id, data FROM saved_recipes").fetchall()
    pantry  = conn.execute("SELECT name, amount, unit FROM pantry_items").fetchall()
    conn.close()

    # Build pantry map: ingredient_name_lower -> list of {amount, unit}
    pantry_map = {}
    for p in pantry:
        key = p["name"].strip().lower()
        pantry_map.setdefault(key, []).append({"amount": p["amount"], "unit": p["unit"]})

    stocked = {}
    for recipe in recipes:
        try:
            data = json.loads(recipe["data"])
        except Exception:
            stocked[recipe["id"]] = False
            continue

        lines = data if isinstance(data, list) else data.get("results", [])
        has_checkable = False
        all_covered   = True

        for line in lines:
            if line.get("count_only") or not line.get("ingredient"):
                continue
            ing    = line["ingredient"].strip().lower()
            needed = line.get("amount")
            unit   = line.get("from_unit")
            if not needed or not unit:
                continue
            has_checkable = True

            entries = pantry_map.get(ing, [])
            if not entries:
                all_covered = False
                break

            # Sum up all pantry entries for this ingredient, converting to recipe unit
            pantry_total = 0.0
            for e in entries:
                try:
                    if e["unit"] == unit:
                        pantry_total += e["amount"]
                    else:
                        pantry_total += convert_amount(ing, e["amount"], e["unit"], unit)
                except Exception:
                    pass  # incompatible unit — skip this entry

            if pantry_total < needed:
                all_covered = False
                break

        stocked[str(recipe["id"])] = all_covered and has_checkable

    return jsonify({"success": True, "stocked": stocked})

# ── Barcode Lookup ────────────────────────────────────────────────────────────
@app.route("/api/lookup/barcode/<barcode>")
def api_lookup_barcode(barcode):
    _UNIT_MAP = {
        "g": "g", "gram": "g", "grams": "g",
        "kg": "kg", "kilogram": "kg", "kilograms": "kg",
        "oz": "oz", "ounce": "oz", "ounces": "oz",
        "lb": "lb", "lbs": "lb", "pound": "lb", "pounds": "lb",
        "ml": "ml", "milliliter": "ml", "millilitre": "ml", "milliliters": "ml",
        "l": "l", "liter": "l", "litre": "l", "liters": "l",
        "fl oz": "fl oz", "fl. oz": "fl oz", "fluid ounce": "fl oz",
        "fluid ounces": "fl oz",
    }
    try:
        resp = requests.get(
            f"https://world.openfoodfacts.org/api/v2/product/{barcode}.json",
            timeout=5,
            headers={"User-Agent": "PantryPal/1.0"},
        )
        if resp.status_code != 200:
            return jsonify({"found": False})
        data = resp.json()
        if data.get("status") != 1 or "product" not in data:
            return jsonify({"found": False})
        p = data["product"]
        # Name: prefer generic_name if short and present
        generic      = (p.get("generic_name") or "").strip()
        product_name = (p.get("product_name") or "").strip()
        name = generic if (generic and len(generic) <= 30) else product_name
        # Brand (first of comma-separated list)
        brands_raw = (p.get("brands") or "").strip()
        brand = brands_raw.split(",")[0].strip() if brands_raw else ""
        # Amount + unit
        qty      = p.get("product_quantity")
        qty_unit = (p.get("product_quantity_unit") or "").strip().lower()
        amount   = None
        unit     = None
        if qty is not None:
            try:
                amount = float(qty)
            except (TypeError, ValueError):
                amount = None
        if qty_unit:
            unit = _UNIT_MAP.get(qty_unit, "count")
        # Thumbnail
        thumb = (p.get("image_front_small_url") or p.get("image_front_thumb_url") or "").strip()
        return jsonify({"found": True, "name": name, "brand": brand,
                        "amount": amount, "unit": unit, "thumb": thumb})
    except Exception:
        return jsonify({"found": False})


@app.route("/api/pantry", methods=["GET"])
def api_pantry_get():
    search = request.args.get("search", "").strip().lower()
    conn = get_db()
    if search:
        rows = conn.execute(
            "SELECT * FROM pantry_items WHERE lower(name) LIKE ? OR lower(brand) LIKE ? ORDER BY name, brand",
            (f"%{search}%", f"%{search}%")
        ).fetchall()
    else:
        rows = conn.execute("SELECT * FROM pantry_items ORDER BY name, brand").fetchall()
    conn.close()
    return jsonify({"success": True, "items": [dict(r) for r in rows]})


@app.route("/api/pantry", methods=["POST"])
def api_pantry_add():
    data  = request.get_json(force=True)
    name  = (data.get("name") or "").strip()
    brand = (data.get("brand") or "").strip()
    unit  = (data.get("unit") or "").strip()
    notes = (data.get("notes") or "").strip()
    try:
        amount = float(data.get("amount", ""))
        if amount <= 0:
            raise ValueError
    except (TypeError, ValueError):
        return jsonify({"success": False, "error": "Amount must be a positive number"}), 400
    if not name:
        return jsonify({"success": False, "error": "Ingredient name is required"}), 400
    if not unit:
        return jsonify({"success": False, "error": "Unit is required"}), 400

    conn = get_db()
    # Check for same-name + same-brand duplicate
    exact = conn.execute(
        "SELECT id, amount, unit FROM pantry_items WHERE lower(name)=? AND lower(brand)=?",
        (name.lower(), brand.lower())
    ).fetchone()
    if exact:
        conn.close()
        return jsonify({"success": False, "duplicate": True,
                        "existing": {"id": exact["id"], "amount": exact["amount"], "unit": exact["unit"]}}), 200

    # If no brand supplied, check for any entries sharing the name
    if not brand:
        siblings = conn.execute(
            "SELECT id, brand, amount, unit FROM pantry_items WHERE lower(name)=?",
            (name.lower(),)
        ).fetchall()
        if siblings:
            conn.close()
            return jsonify({"success": False, "clarify": True,
                            "matches": [{"id": r["id"], "brand": r["brand"],
                                         "amount": r["amount"], "unit": r["unit"]} for r in siblings]}), 200

    now = datetime.now().isoformat(timespec="seconds")
    cur = conn.execute(
        "INSERT INTO pantry_items (name, brand, amount, unit, notes, added_at, updated_at) VALUES (?,?,?,?,?,?,?)",
        (name, brand, amount, unit, notes, now, now)
    )
    conn.commit()
    conn.close()
    return jsonify({"success": True, "id": cur.lastrowid})


@app.route("/api/pantry/<int:item_id>", methods=["PUT"])
def api_pantry_update(item_id):
    data = request.get_json(force=True)
    conn = get_db()
    row  = conn.execute("SELECT * FROM pantry_items WHERE id=?", (item_id,)).fetchone()
    if not row:
        conn.close()
        return jsonify({"success": False, "error": "Item not found"}), 404
    amount = data.get("amount")
    unit   = data.get("unit",  row["unit"])
    notes  = data.get("notes", row["notes"])
    brand  = data.get("brand", row["brand"])
    if amount is not None:
        try:
            amount = float(amount)
            if amount <= 0:
                raise ValueError
        except (TypeError, ValueError):
            conn.close()
            return jsonify({"success": False, "error": "Amount must be a positive number"}), 400
    else:
        amount = row["amount"]
    conn.execute(
        "UPDATE pantry_items SET amount=?, unit=?, notes=?, brand=?, updated_at=? WHERE id=?",
        (amount, unit, notes, brand, datetime.now().isoformat(timespec="seconds"), item_id)
    )
    conn.commit()
    conn.close()
    return jsonify({"success": True})


@app.route("/api/pantry/<int:item_id>", methods=["DELETE"])
def api_pantry_delete(item_id):
    conn = get_db()
    deleted = conn.execute("DELETE FROM pantry_items WHERE id=?", (item_id,)).rowcount
    conn.commit()
    conn.close()
    if deleted:
        return jsonify({"success": True})
    return jsonify({"success": False, "error": "Item not found"}), 404


@app.route("/api/pantry/import", methods=["POST"])
def api_pantry_import():
    from converter import parse_recipe_line
    if "file" not in request.files:
        return jsonify({"success": False, "error": "No file provided"}), 400
    f = request.files["file"]
    if f.content_length and f.content_length > 1024 * 1024:
        return jsonify({"success": False, "error": "File too large (max 1 MB)"}), 400
    try:
        content = f.read(1024 * 1024 + 1).decode("utf-8", errors="replace")
    except Exception:
        return jsonify({"success": False, "error": "Could not read file"}), 400
    if len(content) > 1024 * 1024:
        return jsonify({"success": False, "error": "File too large (max 1 MB)"}), 400

    conn = get_db()
    now  = datetime.now().isoformat(timespec="seconds")
    added, skipped = 0, 0
    conflicts = []

    for raw_line in content.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        parsed = parse_recipe_line(line)
        if parsed.get("count_only"):
            name   = parsed.get("ingredient", line)
            amount = parsed.get("amount", 1.0)
            unit   = "count"
        elif parsed.get("ingredient") and parsed.get("amount") and parsed.get("from_unit"):
            name   = parsed["ingredient"]
            amount = parsed["amount"]
            unit   = parsed["from_unit"]
        else:
            skipped += 1
            continue

        name  = name.strip()
        brand = ""

        # Check for exact duplicate (name + blank brand)
        exact = conn.execute(
            "SELECT id, amount, unit FROM pantry_items WHERE lower(name)=? AND brand=''",
            (name.lower(),)
        ).fetchone()
        if exact:
            conflicts.append({"line": raw_line, "name": name, "incoming_amount": amount,
                               "incoming_unit": unit,
                               "existing": {"id": exact["id"], "amount": exact["amount"],
                                            "unit": exact["unit"], "brand": ""}})
            continue

        # Check for same-name with any brand
        siblings = conn.execute(
            "SELECT id, brand, amount, unit FROM pantry_items WHERE lower(name)=?",
            (name.lower(),)
        ).fetchall()
        if siblings:
            conflicts.append({"line": raw_line, "name": name, "incoming_amount": amount,
                               "incoming_unit": unit,
                               "matches": [{"id": r["id"], "brand": r["brand"],
                                            "amount": r["amount"], "unit": r["unit"]} for r in siblings]})
            continue

        conn.execute(
            "INSERT INTO pantry_items (name, brand, amount, unit, notes, added_at, updated_at) VALUES (?,?,?,?,?,?,?)",
            (name, brand, amount, unit, "", now, now)
        )
        added += 1

    conn.commit()
    conn.close()
    return jsonify({"success": True, "added": added, "skipped": skipped, "conflicts": conflicts})


# ─── ENTRY POINT ──────────────────────────────────────────────────────────────

if __name__ == "__main__":
    init_db()
    app.run(debug=True, port=5000)
