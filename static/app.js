/* app.js – Pantry Pal frontend */
"use strict";

// Item data stores (keyed by id) to avoid embedding JSON in data-* attributes
let _histItems = {};
let _recipeItems = {};
let _rcChanges = {};    // { recipeId: { lineIdx: {result, to_unit} } } — unsaved per-line unit changes
let _currentRecipeHistId = null;  // history entry ID for the most recently converted recipe
let _currentRecipeData   = null;  // live snapshot of that history entry's data object
let _activeLabel = "__all__";     // currently active label filter in My Recipes
let _pantrySearchTimer = null;
let _pantryPending = null;        // holds form state while clarify/merge prompt is open
let _importConflicts = [];        // unresolved conflicts from bulk import

// ─── UTILITIES ────────────────────────────────────────────────────────────────

/**
 * Format a number for display: keep meaningful precision, drop trailing zeros.
 */
function fmt(n) {
  if (n === null || n === undefined) return "—";
  if (n === 0) return "0";
  const abs = Math.abs(n);
  let decimals;
  if (abs >= 1000) decimals = 0;
  else if (abs >= 100) decimals = 1;
  else if (abs >= 10)  decimals = 2;
  else if (abs >= 1)   decimals = 3;
  else                 decimals = 4;
  return parseFloat(n.toFixed(decimals)).toString();
}

/**
 * Format an ISO timestamp for human display.
 */
function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: "short", day: "numeric",
      hour: "2-digit", minute: "2-digit",
    });
  } catch { return iso; }
}

/**
 * Show a transient toast notification.
 */
function toast(msg, type = "info") {
  const container = document.getElementById("toast-container");
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  container.appendChild(el);
  setTimeout(() => el.remove(), 2900);
}

/**
 * Capitalise first letter of a string.
 */
function cap(s) {
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// ─── TAB MANAGEMENT ───────────────────────────────────────────────────────────

function initTabs() {
  const buttons = document.querySelectorAll(".tab-btn");
  const panels  = document.querySelectorAll(".tab-content");

  // Restore active tab from URL hash
  const hash = location.hash.replace("#", "");
  if (hash) activateTab(hash);

  buttons.forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      activateTab(tab);
      history.replaceState(null, "", `#${tab}`);
      if (tab === "database")   loadDatabase();
      if (tab === "history")     loadHistory();
      if (tab === "my-recipes")  loadRecipes();
    });
  });

  function activateTab(tab) {
    buttons.forEach(b => {
      b.classList.toggle("active", b.dataset.tab === tab);
      b.setAttribute("aria-selected", b.dataset.tab === tab);
    });
    panels.forEach(p => p.classList.toggle("hidden", p.id !== `tab-${tab}`));
  }
}

// ─── INGREDIENT AUTOCOMPLETE ──────────────────────────────────────────────────

async function loadIngredients() {
  try {
    const res  = await fetch("/api/ingredients");
    const data = await res.json();
    const list = document.getElementById("ingredient-list");
    list.innerHTML = data.ingredients
      .map(name => `<option value="${cap(name)}">`)
      .join("");
  } catch { /* non-critical */ }
}

// ─── CONVERT TAB ──────────────────────────────────────────────────────────────

function initConvertTab() {
  document.getElementById("convert-form").addEventListener("submit", async e => {
    e.preventDefault();

    const ingredient = document.getElementById("ingredient").value.trim();
    const amount     = parseFloat(document.getElementById("amount").value);
    const fromUnit   = document.getElementById("from-unit").value;
    const toUnit     = document.getElementById("to-unit").value;

    if (!ingredient) { toast("Please enter an ingredient name.", "error"); return; }
    if (isNaN(amount) || amount < 0) { toast("Please enter a valid amount.", "error"); return; }

    const btn = e.target.querySelector("button[type=submit]");
    btn.textContent = "Converting…";
    btn.disabled = true;

    try {
      const res  = await fetch("/api/convert", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ingredient, amount, from_unit: fromUnit, to_unit: toUnit }),
      });
      const data = await res.json();
      renderConvertResult(data, ingredient, amount, fromUnit, toUnit);
    } catch {
      toast("Network error – is the server running?", "error");
    } finally {
      btn.textContent = "Convert";
      btn.disabled = false;
    }
  });
}

function renderConvertResult(data, ingredient, amount, fromUnit, toUnit) {
  const box = document.getElementById("convert-result");
  box.classList.remove("hidden", "success", "error");

  if (data.success) {
    box.classList.add("success");
    let meta = "";
    if (data.density_used !== null && data.density_used !== undefined) {
      const matched = data.matched_ingredient ? `"${data.matched_ingredient}"` : `"${ingredient}"`;
      meta = `Density: ${data.density_used} g/mL (matched ${matched})`;
    } else {
      meta = `Pure unit conversion — no density needed.`;
    }
    box.innerHTML = `
      <div class="result-value">${fmt(amount)} ${fromUnit} of ${cap(ingredient)} = <strong>${fmt(data.result)} ${toUnit}</strong></div>
      <div class="result-meta">${meta}</div>`;
  } else {
    box.classList.add("error");
    box.innerHTML = `<div class="result-value" style="font-size:1rem">Conversion failed</div>
      <div class="result-meta">${data.error}</div>`;
  }
}

// ─── RECIPE TAB ───────────────────────────────────────────────────────────────

function initRecipeTab() {
  document.getElementById("convert-recipe-btn").addEventListener("click", handleConvertRecipe);
  document.getElementById("copy-recipe-btn").addEventListener("click", copyRecipeResults);
  initFileUpload();
}

async function handleConvertRecipe() {
  const text   = document.getElementById("recipe-text").value.trim();
  const toUnit = document.getElementById("recipe-to-unit").value;

  if (!text) { toast("Paste a recipe or upload a file first.", "error"); return; }

  // Reset history tracking so a new conversion gets a fresh entry
  _currentRecipeHistId = null;
  _currentRecipeData   = null;

  const btn = document.getElementById("convert-recipe-btn");
  btn.textContent = "Converting…";
  btn.disabled = true;

  try {
    const res  = await fetch("/api/convert-recipe", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text, to_unit: toUnit }),
    });
    const data = await res.json();
    if (data.success) {
      _currentRecipeHistId = data.history_id ?? null;
      _currentRecipeData   = {
        original: text.substring(0, 500),
        to_unit:  toUnit,
        results:  JSON.parse(JSON.stringify(data.lines)),
      };
      renderRecipeResults(data.lines, toUnit);
    } else toast(data.error || "Conversion failed.", "error");
  } catch {
    toast("Network error – is the server running?", "error");
  } finally {
    btn.textContent = "Convert Recipe";
    btn.disabled = false;
  }
}

function renderRecipeResults(lines, toUnit) {
  const section = document.getElementById("recipe-results");
  const tbody   = document.querySelector("#recipe-table tbody");
  const title   = document.getElementById("recipe-results-title");

  const success = lines.filter(l => l.parsed && l.result !== null).length;
  title.textContent = `Results — ${success} / ${lines.length} lines converted`;

  tbody.innerHTML = lines.map((line, idx) => {
    if (!line.parsed) {
      return `<tr class="row-warn">
        <td colspan="4">${esc(line.original)}</td>
        <td class="note-cell">${esc(line.note || "Skipped")}</td>
      </tr>`;
    }
    // Count-only items (e.g. "2 eggs") — pass through as-is
    if (line.count_only) {
      const count = line.amount === 1 ? "1" : fmt(line.amount);
      return `<tr class="row-count">
        <td>${esc(line.original)}</td>
        <td>${esc(cap(line.ingredient))}</td>
        <td>${count}</td>
        <td><span class="count-val">${count} × ${esc(cap(line.ingredient))}</span></td>
        <td class="note-cell">Count — no unit conversion</td>
      </tr>`;
    }
    const converted = line.result !== null
      ? `<div class="conv-cell">
          <span class="conv-val converted-val">${fmt(line.result)}</span>
          ${buildUnitDropdownHtml(toUnit, line.ingredient, line.amount, line.from_unit, idx)}
        </div>`
      : `<span style="color:var(--clr-error)">—</span>`;
    const rowClass = line.result !== null ? "row-success" : "row-error";
    const note = line.result !== null
      ? (line.density_used ? `Density: ${line.density_used} g/mL` : "Pure unit conversion")
      : (line.note || "");
    return `<tr class="${rowClass}">
      <td>${esc(line.original)}</td>
      <td>${esc(cap(line.ingredient))}</td>
      <td>${fmt(line.amount)} ${esc(line.from_unit)}</td>
      <td>${converted}</td>
      <td class="note-cell">${esc(note)}</td>
    </tr>`;
  }).join("");

  section.classList.remove("hidden");
  section.scrollIntoView({ behavior: "smooth", block: "nearest" });
  bindUnitDropdowns(tbody, { type: "recipe-tab" });
}

function copyRecipeResults() {
  const rows = document.querySelectorAll("#recipe-table tbody tr");
  const lines = Array.from(rows).map(row => {
    const cells = row.querySelectorAll("td");
    if (cells.length === 2) return cells[0].textContent + " — " + cells[1].textContent;  // skipped
    if (row.classList.contains("row-count")) return cells[0].textContent + " (count)";
    const c3   = cells[3];
    const val  = c3 ? (c3.querySelector(".conv-val")?.textContent.trim() || "") : "";
    const unit = c3 ? (c3.querySelector(".inline-unit-sel")?.value || "") : "";
    return `${cells[0].textContent} → ${val} ${unit}`.trim();
  });
  navigator.clipboard.writeText(lines.join("\n"))
    .then(() => toast("Copied to clipboard!", "success"))
    .catch(() => toast("Copy failed — try selecting manually.", "error"));
}

// ─── FILE UPLOAD ──────────────────────────────────────────────────────────────

function initFileUpload() {
  const area    = document.getElementById("file-upload-area");
  const input   = document.getElementById("file-input");
  const display = document.getElementById("file-name-display");
  const textarea = document.getElementById("recipe-text");

  area.addEventListener("click", () => input.click());
  area.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") input.click(); });

  input.addEventListener("change", () => {
    if (input.files.length) uploadFile(input.files[0]);
  });

  area.addEventListener("dragover", e => { e.preventDefault(); area.classList.add("drag-over"); });
  area.addEventListener("dragleave", () => area.classList.remove("drag-over"));
  area.addEventListener("drop", e => {
    e.preventDefault();
    area.classList.remove("drag-over");
    const file = e.dataTransfer.files[0];
    if (file) uploadFile(file);
  });

  async function uploadFile(file) {
    if (file.size > 1024 * 1024) {
      toast("File too large (max 1 MB).", "error"); return;
    }
    const formData = new FormData();
    formData.append("file", file);
    try {
      const res  = await fetch("/api/upload", { method: "POST", body: formData });
      const data = await res.json();
      if (data.success) {
        textarea.value = data.content;
        display.textContent = `Loaded: ${data.filename}`;
        display.classList.remove("hidden");
        toast(`Loaded ${data.filename}`, "success");
      } else {
        toast(data.error, "error");
      }
    } catch {
      toast("Upload failed.", "error");
    }
  }
}

// ─── DATABASE TAB ─────────────────────────────────────────────────────────────

let _dbSearchTimer = null;

function initDatabaseTab() {
  const searchEl = document.getElementById("db-search");
  searchEl.addEventListener("input", () => {
    clearTimeout(_dbSearchTimer);
    _dbSearchTimer = setTimeout(() => loadDatabase(searchEl.value), 250);
  });

  document.getElementById("add-ingredient-btn").addEventListener("click", () => {
    document.getElementById("add-ingredient-form").classList.toggle("hidden");
  });
  document.getElementById("cancel-ingredient-btn").addEventListener("click", () => {
    document.getElementById("add-ingredient-form").classList.add("hidden");
    document.getElementById("new-ing-name").value = "";
    document.getElementById("new-ing-density").value = "";
  });
  document.getElementById("save-ingredient-btn").addEventListener("click", handleAddIngredient);
}

async function loadDatabase(search = "") {
  try {
    const url = `/api/database${search ? "?search=" + encodeURIComponent(search) : ""}`;
    const res  = await fetch(url);
    const data = await res.json();
    if (data.success) renderDatabaseTable(data.ingredients, data.total);
  } catch {
    toast("Could not load database.", "error");
  }
}

function renderDatabaseTable(ingredients, total) {
  const tbody     = document.querySelector("#db-table tbody");
  const countEl   = document.getElementById("db-count");
  const noResults = document.getElementById("db-no-results");

  countEl.textContent = `${total} ingredient${total !== 1 ? "s" : ""} in database`;

  if (!ingredients.length) {
    tbody.innerHTML = "";
    noResults.classList.remove("hidden");
    return;
  }
  noResults.classList.add("hidden");

  tbody.innerHTML = ingredients.map(ing => {
    const badge  = ing.custom ? `<span class="badge-custom">Custom</span>` : "";
    const delBtn = ing.custom
      ? `<button class="btn-icon" data-del="${esc(ing.name)}" title="Delete custom ingredient">✕</button>`
      : "";
    return `<tr>
      <td>${esc(cap(ing.name))}${badge}</td>
      <td>${ing.density_g_per_ml}</td>
      <td>${ing.g_per_cup}</td>
      <td>${ing.g_per_tbsp}</td>
      <td>${ing.g_per_tsp}</td>
      <td>${delBtn}</td>
    </tr>`;
  }).join("");

  tbody.querySelectorAll("[data-del]").forEach(btn => {
    btn.addEventListener("click", () => handleDeleteIngredient(btn.dataset.del));
  });
}

async function handleAddIngredient() {
  const name    = document.getElementById("new-ing-name").value.trim();
  const density = parseFloat(document.getElementById("new-ing-density").value);

  if (!name)         { toast("Enter an ingredient name.", "error"); return; }
  if (isNaN(density))  { toast("Enter a valid density.", "error"); return; }

  try {
    const res  = await fetch("/api/database", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, density }),
    });
    const data = await res.json();
    if (data.success) {
      toast(data.message, "success");
      document.getElementById("new-ing-name").value = "";
      document.getElementById("new-ing-density").value = "";
      document.getElementById("add-ingredient-form").classList.add("hidden");
      loadDatabase(document.getElementById("db-search").value);
      loadIngredients(); // refresh autocomplete
    } else {
      toast(data.error, "error");
    }
  } catch {
    toast("Could not save ingredient.", "error");
  }
}

async function handleDeleteIngredient(name) {
  if (!confirm(`Delete custom ingredient "${name}"?`)) return;
  try {
    const res  = await fetch(`/api/database/${encodeURIComponent(name)}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      toast(`Deleted "${name}"`, "success");
      loadDatabase(document.getElementById("db-search").value);
      loadIngredients();
    } else {
      toast(data.error, "error");
    }
  } catch {
    toast("Could not delete ingredient.", "error");
  }
}

// ─── UNIT DROPDOWN HELPERS ────────────────────────────────────────────────────────
const _ALL_UNITS = [
  { group: "Weight", options: [["g","g"],["kg","kg"],["oz","oz"],["lb","lb"]] },
  { group: "Volume", options: [
    ["tsp","tsp"],["tbsp","tbsp"],["fl oz","fl oz"],["cup","cup"],
    ["pint","pint"],["quart","quart"],["gallon","gallon"],["ml","mL"],["l","L"],
  ]},
];

function buildUnitDropdownHtml(currentUnit, ingredient, amount, fromUnit, lineIdx) {
  const groups = _ALL_UNITS.map(g => {
    const opts = g.options.map(([val, label]) =>
      `<option value="${val}"${val === currentUnit ? " selected" : ""}>${label}</option>`
    ).join("");
    return `<optgroup label="${g.group}">${opts}</optgroup>`;
  }).join("");
  return `<select class="inline-unit-sel" ` +
    `data-ingredient="${esc(ingredient)}" ` +
    `data-amount="${amount}" ` +
    `data-from-unit="${esc(fromUnit)}" ` +
    `data-line-idx="${lineIdx}">${groups}</select>`;
}

async function handleUnitChange(select, context) {
  const newUnit    = select.value;
  const ingredient = select.dataset.ingredient;
  const amount     = parseFloat(select.dataset.amount);
  const fromUnit   = select.dataset.fromUnit;
  const lineIdx    = parseInt(select.dataset.lineIdx);
  const valSpan    = select.closest("td").querySelector(".conv-val");
  const prevText   = valSpan.textContent;
  valSpan.textContent = "…";

  try {
    const res  = await fetch("/api/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      // skip_history: unit-change calls should never create new history entries
      body: JSON.stringify({ ingredient, amount, from_unit: fromUnit, to_unit: newUnit, skip_history: true }),
    });
    const data = await res.json();
    if (data.success) {
      valSpan.textContent = fmt(data.result);

      if (context && context.type === "recipe-tab") {
        // Update live snapshot and patch the existing history entry in-place
        if (_currentRecipeData && _currentRecipeData.results[lineIdx]) {
          _currentRecipeData.results[lineIdx].result  = data.result;
          _currentRecipeData.results[lineIdx].to_unit = newUnit;
        }
        if (_currentRecipeHistId && _currentRecipeData) {
          fetch(`/api/history/${_currentRecipeHistId}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ data: _currentRecipeData }),
          }).catch(() => {});
        }
      } else if (context && context.type === "saved") {
        if (!_rcChanges[context.recipeId]) _rcChanges[context.recipeId] = {};
        _rcChanges[context.recipeId][lineIdx] = { result: data.result, to_unit: newUnit };
        const saveBar = document.querySelector(`.rc-item[data-id="${context.recipeId}"] .rc-save-bar`);
        if (saveBar) saveBar.classList.remove("hidden");
      }
    } else {
      valSpan.textContent = prevText;
      toast(`Cannot convert to ${newUnit}: ${data.error}`, "error");
    }
  } catch {
    valSpan.textContent = prevText;
    toast("Network error.", "error");
  }
}

function bindUnitDropdowns(container, context) {
  container.querySelectorAll(".inline-unit-sel").forEach(sel => {
    sel.addEventListener("change", () => handleUnitChange(sel, context));
  });
}

function bindAmountInputs(container, context) {
  container.querySelectorAll(".orig-amt-input").forEach(input => {
    input.addEventListener("blur", () => handleAmountChange(input, context));
    input.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); input.blur(); } });
  });
}

async function handleAmountChange(input, context) {
  const newAmount  = parseFloat(input.value);
  const ingredient = input.dataset.ingredient;
  const fromUnit   = input.dataset.fromUnit;
  const lineIdx    = parseInt(input.dataset.lineIdx);

  if (isNaN(newAmount) || newAmount <= 0) {
    toast("Amount must be a positive number.", "error");
    const stored = _recipeItems[context.recipeId]?.data?.results?.[lineIdx];
    const change = _rcChanges[context.recipeId]?.[lineIdx];
    input.value = change?.amount ?? stored?.amount ?? "";
    return;
  }

  // No-op if value hasn't changed from what's stored
  const storedAmount = _rcChanges[context.recipeId]?.[lineIdx]?.amount
    ?? _recipeItems[context.recipeId]?.data?.results?.[lineIdx]?.amount;
  if (storedAmount !== undefined && newAmount === storedAmount) return;

  // Count-only: no API call, just update the display cell
  if (input.dataset.count === "true") {
    const row         = input.closest("tr");
    const displayCell = row?.querySelector("[data-count-display]");
    const ingredient  = input.dataset.ingredient;
    if (displayCell) displayCell.textContent = `${fmt(newAmount)} \u00d7 ${cap(ingredient)}`;
    if (context?.type === "saved") {
      if (!_rcChanges[context.recipeId]) _rcChanges[context.recipeId] = {};
      _rcChanges[context.recipeId][lineIdx] = {
        ...(_rcChanges[context.recipeId][lineIdx] || {}),
        amount: newAmount,
      };
      const saveBar = document.querySelector(`.rc-item[data-id="${context.recipeId}"] .rc-save-bar`);
      if (saveBar) saveBar.classList.remove("hidden");
    }
    return;
  }

  const row    = input.closest("tr");
  const sel    = row?.querySelector(".inline-unit-sel");
  const toUnit = sel?.value
    ?? _rcChanges[context.recipeId]?.[lineIdx]?.to_unit
    ?? _recipeItems[context.recipeId]?.data?.results?.[lineIdx]?.to_unit;
  const valSpan  = row?.querySelector(".conv-val");
  const prevText = valSpan?.textContent;
  if (valSpan) valSpan.textContent = "…";

  try {
    const res  = await fetch("/api/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ingredient, amount: newAmount, from_unit: fromUnit, to_unit: toUnit, skip_history: true }),
    });
    const data = await res.json();
    if (data.success) {
      if (valSpan) valSpan.textContent = fmt(data.result);
      if (sel) sel.dataset.amount = newAmount; // keep unit dropdown in sync
      if (context?.type === "saved") {
        if (!_rcChanges[context.recipeId]) _rcChanges[context.recipeId] = {};
        _rcChanges[context.recipeId][lineIdx] = {
          ...(_rcChanges[context.recipeId][lineIdx] || {}),
          amount: newAmount,
          result: data.result,
          to_unit: toUnit,
        };
        const saveBar = document.querySelector(`.rc-item[data-id="${context.recipeId}"] .rc-save-bar`);
        if (saveBar) saveBar.classList.remove("hidden");
      }
    } else {
      if (valSpan) valSpan.textContent = prevText;
      input.value = _rcChanges[context.recipeId]?.[lineIdx]?.amount
        ?? _recipeItems[context.recipeId]?.data?.results?.[lineIdx]?.amount
        ?? input.value;
      toast(`Cannot convert: ${data.error}`, "error");
    }
  } catch {
    if (valSpan) valSpan.textContent = prevText;
    toast("Network error.", "error");
  }
}

// ─── HISTORY HELPERS ──────────────────────────────────────────────────────────

function histItemTitle(type, data) {
  if (type === "single") {
    return `${fmt(data.amount)} ${data.from_unit} ${cap(data.ingredient)} → ${fmt(data.result)} ${data.to_unit}`;
  }
  const results = data.results || [];
  const done    = results.filter(r => r.parsed && r.result !== null).length;
  const total   = results.length;
  const preview = (data.original || "").split("\n")[0].trim().substring(0, 48);
  return `Recipe (${done}/${total} converted) — "${preview}${preview.length >= 48 ? "…" : ""}"`;
}

function histDefaultName(type, data) {
  if (type === "single") return cap(data.ingredient || "Ingredient") + " Conversion";
  const first = (data.results || []).find(r => r.parsed && r.ingredient);
  return first ? cap(first.ingredient) + " Recipe" : "My Recipe";
}

function renderDetailContent(type, data, options = {}) {
  if (type === "single") {
    const crossUnit   = data.density_used !== null && data.density_used !== undefined;
    const matchedNote = data.matched_ingredient
      ? `<span class="dp-sub">(matched: "${esc(data.matched_ingredient)}")</span>` : "";
    return `<div class="detail-grid">
      <div class="detail-pair">
        <span class="dp-label">Ingredient</span>
        <span class="dp-value">${esc(cap(data.ingredient))}</span>
      </div>
      <div class="detail-pair">
        <span class="dp-label">Original Amount</span>
        <span class="dp-value">${fmt(data.amount)} ${esc(data.from_unit)}</span>
      </div>
      <div class="detail-pair">
        <span class="dp-label">Converted</span>
        <span class="dp-value dp-converted">${fmt(data.result)} ${esc(data.to_unit)}</span>
      </div>
      <div class="detail-pair">
        <span class="dp-label">${crossUnit ? "Density used" : "Conversion type"}</span>
        <span class="dp-value">${crossUnit
          ? `${data.density_used} g/mL ${matchedNote}`
          : "Same-category (no density needed)"}</span>
      </div>
    </div>`;
  }

  // Recipe type
  const results = data.results || [];
  if (!results.length) return `<p class="empty-state" style="padding:.25rem 0">No data.</p>`;

  const rows = results.map((r, idx) => {
    if (!r.parsed) {
      return `<tr class="detail-row-skip"><td colspan="3">${esc(r.original)}</td></tr>`;
    }
    if (r.count_only) {
      if (options.editable) {
        return `<tr data-line-idx="${idx}">
          <td>${esc(cap(r.ingredient))}</td>
          <td class="orig-amt-cell">
            <input class="orig-amt-input" type="number" min="1" step="1"
                   value="${r.amount}"
                   data-ingredient="${esc(r.ingredient)}"
                   data-from-unit="count"
                   data-line-idx="${idx}"
                   data-count="true"
                   aria-label="Amount for ${esc(r.ingredient)}" />
            <span class="orig-unit-lbl">count</span>
          </td>
          <td class="detail-count" data-count-display="${idx}">${fmt(r.amount)} \u00d7 ${esc(cap(r.ingredient))}</td>
        </tr>`;
      }
      return `<tr>
        <td>${esc(cap(r.ingredient))}</td>
        <td>${fmt(r.amount)}</td>
        <td class="detail-count">${fmt(r.amount)} \u00d7 ${esc(cap(r.ingredient))}</td>
      </tr>`;
    }
    const origCell = options.editable
      ? `<td class="orig-amt-cell">
          <input class="orig-amt-input" type="number" min="0.001" step="any"
                 value="${r.amount}"
                 data-ingredient="${esc(r.ingredient)}"
                 data-from-unit="${esc(r.from_unit)}"
                 data-line-idx="${idx}"
                 aria-label="Amount for ${esc(r.ingredient)}" />
          <span class="orig-unit-lbl">${esc(r.from_unit)}</span>
        </td>`
      : `<td>${fmt(r.amount)} ${esc(r.from_unit)}</td>`;
    let convCell;
    if (options.editable && r.result !== null) {
      convCell = `<div class="conv-cell">
        <span class="conv-val dp-converted">${fmt(r.result)}</span>
        ${buildUnitDropdownHtml(r.to_unit, r.ingredient, r.amount, r.from_unit, idx)}
      </div>`;
    } else {
      convCell = r.result !== null
        ? `<span class="dp-converted">${fmt(r.result)} ${esc(r.to_unit)}</span>`
        : `<span class="detail-na">—</span>`;
    }
    return `<tr data-line-idx="${idx}">
      <td>${esc(cap(r.ingredient))}</td>
      ${origCell}
      <td>${convCell}</td>
    </tr>`;
  }).join("");

  return `<div class="table-scroll">
    <table class="mini-table">
      <thead><tr><th>Ingredient</th><th>Original</th><th>Converted</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

// ─── HISTORY TAB ──────────────────────────────────────────────────────────────

function initHistoryTab() {
  document.getElementById("clear-history-btn").addEventListener("click", async () => {
    if (!confirm("Clear all conversion history?")) return;
    try {
      await fetch("/api/history", { method: "DELETE" });
      _histItems = {};
      renderHistoryList([]);
      toast("History cleared.", "info");
    } catch {
      toast("Could not clear history.", "error");
    }
  });
}

async function loadHistory() {
  try {
    const res  = await fetch("/api/history");
    const data = await res.json();
    if (data.success) renderHistoryList(data.history);
  } catch {
    toast("Could not load history.", "error");
  }
}

function renderHistoryList(history) {
  const list = document.getElementById("history-list");
  _histItems = {};

  if (!history.length) {
    list.innerHTML = `<p class="empty-state">No conversions yet.</p>`;
    return;
  }

  history.forEach(item => { _histItems[item.id] = item; });

  list.innerHTML = history.map(item => {
    const icon        = item.type === "recipe" ? "📋" : "🔄";
    const title       = histItemTitle(item.type, item.data);
    const defaultName = histDefaultName(item.type, item.data);
    const detailHtml  = renderDetailContent(item.type, item.data);

    return `<div class="hist-item" data-id="${item.id}">
      <div class="hist-header">
        <span class="hist-chevron" aria-hidden="true">›</span>
        <span class="hist-icon">${icon}</span>
        <div class="hist-body">
          <div class="hist-title" title="${esc(title)}">${esc(title)}</div>
          <div class="hist-meta">${fmtTime(item.timestamp)}</div>
        </div>
        <div class="hist-actions">
          <button class="btn-sm btn-secondary btn-save-hist" data-id="${item.id}">Save</button>
          <button class="btn-icon btn-del-hist" data-id="${item.id}" title="Delete">✕</button>
        </div>
      </div>
      <div class="hist-save-form hidden">
        <input class="hist-name-input" type="text" value="${esc(defaultName)}" placeholder="Name this conversion…" />
        <button class="btn-sm btn-primary btn-confirm-save">Save to My Recipes</button>
        <button class="btn-sm btn-ghost btn-cancel-save">Cancel</button>
      </div>
      <div class="hist-detail hidden">${detailHtml}</div>
    </div>`;
  }).join("");

  // Expand / collapse on header click
  list.querySelectorAll(".hist-header").forEach(header => {
    header.addEventListener("click", e => {
      if (e.target.closest("button")) return;
      const item = header.closest(".hist-item");
      item.classList.toggle("expanded");
      item.querySelector(".hist-detail").classList.toggle("hidden");
    });
  });

  // Show / hide inline save form
  list.querySelectorAll(".btn-save-hist").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const item     = btn.closest(".hist-item");
      const form     = item.querySelector(".hist-save-form");
      const isHidden = form.classList.toggle("hidden");
      if (!isHidden) {
        const inp = form.querySelector(".hist-name-input");
        inp.focus(); inp.select();
      }
    });
  });

  // Confirm save to My Recipes
  list.querySelectorAll(".btn-confirm-save").forEach(btn => {
    btn.addEventListener("click", async () => {
      const item = btn.closest(".hist-item");
      const name = item.querySelector(".hist-name-input").value.trim();
      if (!name) { toast("Enter a name first.", "error"); return; }

      const id   = parseInt(item.dataset.id);
      const hist = _histItems[id];
      if (!hist) { toast("Item not found.", "error"); return; }

      const ok = await saveToRecipes(name, hist.type, hist.data);
      if (ok) item.querySelector(".hist-save-form").classList.add("hidden");
    });
  });

  list.querySelectorAll(".btn-cancel-save").forEach(btn => {
    btn.addEventListener("click", () => btn.closest(".hist-save-form").classList.add("hidden"));
  });

  // Delete history entry
  list.querySelectorAll(".btn-del-hist").forEach(btn => {
    btn.addEventListener("click", async () => {
      try {
        await fetch(`/api/history/${btn.dataset.id}`, { method: "DELETE" });
        delete _histItems[parseInt(btn.dataset.id)];
        const el = btn.closest(".hist-item");
        el.remove();
        if (!list.querySelector(".hist-item")) {
          list.innerHTML = `<p class="empty-state">No conversions yet.</p>`;
        }
      } catch {
        toast("Could not delete entry.", "error");
      }
    });
  });
}

// ─── MY RECIPES TAB ───────────────────────────────────────────────────────────

async function saveToRecipes(name, type, data) {
  try {
    const res  = await fetch("/api/recipes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, type, data }),
    });
    const resp = await res.json();
    if (resp.success) {
      toast(`Saved "${name}" to My Recipes!`, "success");
      return true;
    }
    toast(resp.error || "Could not save.", "error");
    return false;
  } catch {
    toast("Network error.", "error");
    return false;
  }
}

function initMyRecipesTab() {
  // Dynamic buttons bound in renderRecipesList — nothing static to bind here.
}

async function loadRecipes() {
  try {
    const res  = await fetch("/api/recipes");
    const data = await res.json();
    if (data.success) {
      renderRecipesList(data.recipes);
      checkStockedStatus();
    }
  } catch {
    toast("Could not load recipes.", "error");
  }
}

function renderRecipesList(recipes) {
  const list = document.getElementById("recipes-list");
  _recipeItems = {};

  if (!recipes.length) {
    list.innerHTML = `<p class="empty-state">No saved recipes yet. Use the <strong>Save</strong> button on any History entry.</p>`;
    return;
  }

  recipes.forEach(r => { _recipeItems[r.id] = r; _rcChanges[r.id] = {}; });

  list.innerHTML = recipes.map(recipe => {
    const icon       = recipe.type === "recipe" ? "📌" : "🔖";
    const typeBadge  = recipe.type === "recipe" ? "Recipe" : "Single";
    const detailHtml = renderDetailContent(recipe.type, recipe.data,
      { editable: recipe.type === "recipe", recipeId: recipe.id });

    const saveBar = recipe.type === "recipe"
      ? `<div class="rc-save-bar hidden">
          <span class="rc-save-msg">⚠️ You have unsaved changes.</span>
          <button class="btn-primary btn-sm btn-save-rc">✓ Update Saved Recipe</button>
          <button class="btn-ghost btn-sm btn-discard-rc">Discard</button>
        </div>` : "";

    return `<div class="rc-item" data-id="${recipe.id}">
      <div class="rc-header">
        <span class="rc-chevron" aria-hidden="true">›</span>
        <span class="rc-icon">${icon}</span>
        <div class="rc-body">
          <div class="rc-title">
            <span class="rc-name">${esc(recipe.name)}</span>${recipe.type === "single" ? `<span class="badge-type">Single</span>` : ""}
            <span class="badge-stocked hidden" data-stocked-id="${recipe.id}">Stocked</span>
            <span class="rc-label-chips">${(recipe.labels || []).map(l =>
              `<span class="rc-label-chip">${esc(l)}<button class="btn-remove-label" data-label="${esc(l)}" title="Remove label">\u00d7</button></span>`
            ).join("")}</span>
            <button class="btn-add-label" title="Add label">+ Label</button>
            <span class="rc-label-form hidden">
              <input class="rc-label-input" type="text" placeholder="Label\u2026" maxlength="30" list="all-labels-list" />
              <button class="btn-confirm-label">\u2713</button>
              <button class="btn-cancel-label">\u00d7</button>
            </span>
          </div>
          <div class="rc-meta">Saved ${fmtTime(recipe.created_at)}</div>
        </div>
        <div class="rc-actions">
          <button class="btn-sm btn-secondary btn-rename-rc" data-id="${recipe.id}">✏ Rename</button>
          <button class="btn-icon btn-del-rc" data-id="${recipe.id}" title="Delete">✕</button>
        </div>
      </div>
      <div class="rc-rename-form hidden">
        <input class="rc-name-input" type="text" value="${esc(recipe.name)}" placeholder="Recipe name…" />
        <button class="btn-sm btn-primary btn-confirm-rename">Save Name</button>
        <button class="btn-sm btn-ghost btn-cancel-rename">Cancel</button>
      </div>
      <div class="rc-detail hidden">
        <div class="rc-detail-content">${detailHtml}</div>
        ${saveBar}
      </div>
    </div>`;
  }).join("");

  // Expand / collapse
  list.querySelectorAll(".rc-header").forEach(header => {
    header.addEventListener("click", e => {
      if (e.target.closest("button")) return;
      const item = header.closest(".rc-item");
      item.classList.toggle("expanded");
      item.querySelector(".rc-detail").classList.toggle("hidden");
    });
  });

  // Show / hide rename form
  list.querySelectorAll(".btn-rename-rc").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      const item     = btn.closest(".rc-item");
      const form     = item.querySelector(".rc-rename-form");
      const isHidden = form.classList.toggle("hidden");
      if (!isHidden) {
        const inp = form.querySelector(".rc-name-input");
        inp.focus(); inp.select();
      }
    });
  });

  // Confirm rename
  list.querySelectorAll(".btn-confirm-rename").forEach(btn => {
    btn.addEventListener("click", async () => {
      const item = btn.closest(".rc-item");
      const name = item.querySelector(".rc-name-input").value.trim();
      const id   = parseInt(item.dataset.id);
      if (!name) { toast("Enter a name.", "error"); return; }

      try {
        const res  = await fetch(`/api/recipes/${id}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
        });
        const data = await res.json();
        if (data.success) {
          item.querySelector(".rc-name").textContent = name;
          item.querySelector(".rc-rename-form").classList.add("hidden");
          toast("Renamed successfully.", "success");
        } else {
          toast(data.error, "error");
        }
      } catch {
        toast("Network error.", "error");
      }
    });
  });

  list.querySelectorAll(".btn-cancel-rename").forEach(btn => {
    btn.addEventListener("click", () => btn.closest(".rc-rename-form").classList.add("hidden"));
  });

  // Bind per-line unit dropdowns for editable recipe detail panels
  list.querySelectorAll(".rc-item").forEach(item => {
    const id = parseInt(item.dataset.id);
    bindUnitDropdowns(item, { type: "saved", recipeId: id });
    bindAmountInputs(item, { type: "saved", recipeId: id });
  });

  // Save changes (update stored conversion data)
  list.querySelectorAll(".btn-save-rc").forEach(btn => {
    btn.addEventListener("click", () => {
      const item = btn.closest(".rc-item");
      saveRecipeChanges(parseInt(item.dataset.id), item);
    });
  });

  // Discard changes
  list.querySelectorAll(".btn-discard-rc").forEach(btn => {
    btn.addEventListener("click", () => {
      const item = btn.closest(".rc-item");
      discardRecipeChanges(parseInt(item.dataset.id), item);
    });
  });

  // Delete saved recipe
  list.querySelectorAll(".btn-del-rc").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = parseInt(btn.dataset.id);
      if (!confirm("Delete this saved recipe?")) return;
      try {
        const res  = await fetch(`/api/recipes/${id}`, { method: "DELETE" });
        const data = await res.json();
        if (data.success) {
          btn.closest(".rc-item").remove();
          delete _recipeItems[id];
          if (!list.querySelector(".rc-item")) {
            list.innerHTML = `<p class="empty-state">No saved recipes yet. Use the <strong>Save</strong> button on any History entry.</p>`;
          }
          toast("Recipe deleted.", "info");
        } else {
          toast(data.error, "error");
        }
      } catch {
        toast("Network error.", "error");
      }
    });
  });

  // Bind label interactions for every item
  list.querySelectorAll(".rc-item").forEach(item => {
    bindItemLabelEvents(item, parseInt(item.dataset.id));
  });

  // Render filter bar and re-apply the current label filter
  renderFilterBar();
}
// ─── RECIPE CHANGES (SAVE / DISCARD) ─────────────────────────────────────────────────────

async function saveRecipeChanges(recipeId, item) {
  const recipe  = _recipeItems[recipeId];
  const changes = _rcChanges[recipeId] || {};
  if (!recipe || !Object.keys(changes).length) return;

  // Deep-clone the stored data and apply each per-line change
  const updatedData = JSON.parse(JSON.stringify(recipe.data));
  for (const [lineIdx, change] of Object.entries(changes)) {
    const idx = parseInt(lineIdx);
    if (updatedData.results && updatedData.results[idx]) {
      updatedData.results[idx].result  = change.result;
      updatedData.results[idx].to_unit = change.to_unit;
      if (change.amount !== undefined) updatedData.results[idx].amount = change.amount;
    }
  }

  try {
    const res  = await fetch(`/api/recipes/${recipeId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: recipe.name, data: updatedData }),
    });
    const resp = await res.json();
    if (resp.success) {
      _recipeItems[recipeId].data = updatedData;
      _rcChanges[recipeId] = {};
      item.querySelector(".rc-save-bar").classList.add("hidden");
      toast("Recipe updated.", "success");
    } else {
      toast(resp.error || "Could not save.", "error");
    }
  } catch {
    toast("Network error.", "error");
  }
}

function discardRecipeChanges(recipeId, item) {
  _rcChanges[recipeId] = {};
  item.querySelector(".rc-save-bar").classList.add("hidden");

  // Re-render the detail content from the original stored data
  const recipe  = _recipeItems[recipeId];
  if (!recipe || recipe.type !== "recipe") return;

  const content = item.querySelector(".rc-detail-content");
  content.innerHTML = renderDetailContent(recipe.type, recipe.data,
    { editable: true, recipeId });
  bindUnitDropdowns(content, { type: "saved", recipeId });
  bindAmountInputs(content, { type: "saved", recipeId });
  toast("Changes discarded.", "info");
}

// ─── RECIPE LABELS ────────────────────────────────────────────────────────────

function renderFilterBar() {
  const bar = document.getElementById("recipes-filter");
  if (!bar) return;

  const allLabels = [...new Set(Object.values(_recipeItems).flatMap(r => r.labels || []))].sort();

  if (!allLabels.length) {
    bar.classList.add("hidden");
    bar.innerHTML = "";
    // Update datalist even when bar is hidden (clears stale suggestions)
    const dl = document.getElementById("all-labels-list");
    if (dl) dl.innerHTML = "";
    return;
  }

  bar.classList.remove("hidden");
  bar.innerHTML =
    `<span class="rc-filter-label">Filter:</span>` +
    `<button class="rc-filter-chip${_activeLabel === "__all__" ? " active" : ""}" data-label="__all__">All</button>` +
    allLabels.map(l =>
      `<button class="rc-filter-chip${_activeLabel === l ? " active" : ""}" data-label="${esc(l)}">${esc(l)}</button>`
    ).join("");

  bar.querySelectorAll(".rc-filter-chip").forEach(chip => {
    chip.addEventListener("click", () => {
      bar.querySelectorAll(".rc-filter-chip").forEach(c => c.classList.remove("active"));
      chip.classList.add("active");
      applyLabelFilter(chip.dataset.label);
    });
  });

  // Update autocomplete datalist
  const dl = document.getElementById("all-labels-list");
  if (dl) dl.innerHTML = allLabels.map(l => `<option value="${esc(l)}">`).join("");

  // Re-apply whichever filter is currently active
  applyLabelFilter(_activeLabel);
}

function applyLabelFilter(label) {
  _activeLabel = label;
  document.querySelectorAll("#recipes-list .rc-item").forEach(item => {
    if (label === "__all__") { item.classList.remove("hidden"); return; }
    const recipe   = _recipeItems[parseInt(item.dataset.id)];
    const hasLabel = (recipe?.labels || []).includes(label);
    item.classList.toggle("hidden", !hasLabel);
  });
}

async function addLabelToRecipe(recipeId, label, item) {
  const recipe = _recipeItems[recipeId];
  if (!recipe) return;
  const labels = [...new Set([...(recipe.labels || []), label])];
  try {
    const res  = await fetch(`/api/recipes/${recipeId}/labels`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels }),
    });
    const data = await res.json();
    if (data.success) {
      _recipeItems[recipeId].labels = labels;
      refreshItemLabels(recipeId, item);
      renderFilterBar();
    } else {
      toast(data.error || "Could not add label.", "error");
    }
  } catch {
    toast("Network error.", "error");
  }
}

async function removeLabelFromRecipe(recipeId, label, item) {
  const recipe = _recipeItems[recipeId];
  if (!recipe) return;
  const labels = (recipe.labels || []).filter(l => l !== label);
  try {
    const res  = await fetch(`/api/recipes/${recipeId}/labels`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ labels }),
    });
    const data = await res.json();
    if (data.success) {
      _recipeItems[recipeId].labels = labels;
      refreshItemLabels(recipeId, item);
      renderFilterBar();
    } else {
      toast(data.error || "Could not remove label.", "error");
    }
  } catch {
    toast("Network error.", "error");
  }
}

function refreshItemLabels(recipeId, item) {
  const recipe   = _recipeItems[recipeId];
  const chipsEl  = item.querySelector(".rc-label-chips");
  if (!chipsEl) return;
  chipsEl.innerHTML = (recipe.labels || []).map(l =>
    `<span class="rc-label-chip">${esc(l)}<button class="btn-remove-label" data-label="${esc(l)}" title="Remove label">\u00d7</button></span>`
  ).join("");
  chipsEl.querySelectorAll(".btn-remove-label").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      removeLabelFromRecipe(recipeId, btn.dataset.label, item);
    });
  });
}

function bindItemLabelEvents(item, id) {
  // Remove-label buttons (chips already in DOM at render time)
  item.querySelectorAll(".btn-remove-label").forEach(btn => {
    btn.addEventListener("click", e => {
      e.stopPropagation();
      removeLabelFromRecipe(id, btn.dataset.label, item);
    });
  });

  const addBtn = item.querySelector(".btn-add-label");
  const form   = item.querySelector(".rc-label-form");
  const input  = item.querySelector(".rc-label-input");

  // Toggle inline form
  addBtn.addEventListener("click", e => {
    e.stopPropagation();
    const opening = form.classList.toggle("hidden");
    if (!form.classList.contains("hidden")) { input.value = ""; input.focus(); }
  });

  const confirmLabel = () => {
    const label = input.value.trim();
    if (!label) { toast("Enter a label name.", "error"); return; }
    form.classList.add("hidden");
    input.value = "";
    addLabelToRecipe(id, label, item);
  };

  item.querySelector(".btn-confirm-label").addEventListener("click", e => {
    e.stopPropagation();
    confirmLabel();
  });

  input.addEventListener("keydown", e => {
    if (e.key === "Enter")  { e.preventDefault(); confirmLabel(); }
    if (e.key === "Escape") { form.classList.add("hidden"); input.value = ""; }
  });

  item.querySelector(".btn-cancel-label").addEventListener("click", e => {
    e.stopPropagation();
    form.classList.add("hidden");
    input.value = "";
  });
}

// ─── ESCAPE HELPER ────────────────────────────────────────────────────────────

function esc(str) {
  if (str === null || str === undefined) return "";
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// ─── STOCKED STATUS ───────────────────────────────────────────────────────────

async function checkStockedStatus() {
  try {
    const res  = await fetch("/api/recipes/stocked-status");
    const data = await res.json();
    if (!data.success) return;
    document.querySelectorAll("[data-stocked-id]").forEach(badge => {
      const isStocked = data.stocked[badge.dataset.stockedId] === true;
      badge.classList.toggle("hidden", !isStocked);
    });
  } catch { /* non-critical */ }
}

// ─── MY PANTRY TAB ────────────────────────────────────────────────────────────

async function _convertForMerge(name, amount, fromUnit, toUnit) {
  try {
    const res  = await fetch("/api/convert", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ingredient: name, amount, from_unit: fromUnit, to_unit: toUnit, skip_history: true }),
    });
    const data = await res.json();
    if (data.result !== undefined) return data.result;
    toast(`Could not convert ${fromUnit} → ${toUnit}: ${data.error || "unknown error"}`, "error");
    return null;
  } catch {
    toast(`Conversion failed (${fromUnit} → ${toUnit}).`, "error");
    return null;
  }
}

function initPantryTab() {
  // Toggle add form
  document.getElementById("pantry-add-btn").addEventListener("click", () => {
    document.getElementById("pantry-add-form").classList.toggle("hidden");
    document.getElementById("pantry-import-area").classList.add("hidden");
    document.getElementById("pantry-clarify").classList.add("hidden");
  });

  // Toggle import area
  document.getElementById("pantry-import-btn").addEventListener("click", () => {
    document.getElementById("pantry-import-area").classList.toggle("hidden");
    document.getElementById("pantry-add-form").classList.add("hidden");
    document.getElementById("pantry-clarify").classList.add("hidden");
  });
  document.getElementById("pantry-cancel-btn").addEventListener("click", () => {
    _clearPantryForm();
    document.getElementById("pantry-add-form").classList.add("hidden");
    document.getElementById("pantry-clarify").classList.add("hidden");
    _pantryPending = null;
  });

  document.getElementById("pantry-save-btn").addEventListener("click", handleAddPantryItem);

  // Clarify prompt actions
  document.getElementById("pantry-clarify-new").addEventListener("click", () => {
    if (!_pantryPending) return;
    _pantryPending.force = true;
    _submitPantryItem(_pantryPending);
  });
  document.getElementById("pantry-clarify-cancel").addEventListener("click", () => {
    document.getElementById("pantry-clarify").classList.add("hidden");
    _pantryPending = null;
  });

  // Search
  const searchEl = document.getElementById("pantry-search");
  searchEl.addEventListener("input", () => {
    clearTimeout(_pantrySearchTimer);
    _pantrySearchTimer = setTimeout(() => loadPantry(searchEl.value), 250);
  });

  // Import conflict batch actions
  document.getElementById("pantry-merge-all-btn").addEventListener("click", () => _resolveAllConflicts("merge"));
  document.getElementById("pantry-skip-all-btn").addEventListener("click",  () => _resolveAllConflicts("skip"));

  initPantryUpload();
  loadPantry();
}

function _clearPantryForm() {
  ["pantry-name","pantry-brand","pantry-amount","pantry-notes"].forEach(id => {
    document.getElementById(id).value = "";
  });
  document.getElementById("pantry-unit").value = "cup";
}

async function handleAddPantryItem() {
  const name   = document.getElementById("pantry-name").value.trim();
  const brand  = document.getElementById("pantry-brand").value.trim();
  const amount = document.getElementById("pantry-amount").value.trim();
  const unit   = document.getElementById("pantry-unit").value;
  const notes  = document.getElementById("pantry-notes").value.trim();

  if (!name)   { toast("Enter an ingredient name.", "error"); return; }
  if (!amount) { toast("Enter an amount.", "error"); return; }

  _pantryPending = { name, brand, amount: parseFloat(amount), unit, notes, force: false };
  await _submitPantryItem(_pantryPending);
}

async function _submitPantryItem(payload) {
  try {
    const res  = await fetch("/api/pantry", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const data = await res.json();

    if (data.duplicate) {
      // Exact duplicate — merge prompt
      const ex = data.existing;
      const sameUnit = ex.unit === payload.unit;
      const mergeLabel = sameUnit
        ? `Merge → ${(ex.amount + payload.amount).toFixed(3).replace(/\.?0+$/, "")} ${ex.unit}`
        : `Convert & Merge (${payload.unit} → ${ex.unit})`;
      _showClarify(
        `<strong>${esc(payload.brand ? payload.brand + " " + payload.name : payload.name)}</strong> is already in your pantry ` +
        `(${ex.amount} ${ex.unit}). Add ${payload.amount} ${payload.unit} more?`,
        [{id: ex.id, brand: payload.brand, amount: ex.amount, unit: ex.unit, label: mergeLabel, sameUnit}],
        true
      );
      return;
    }

    if (data.clarify) {
      // No-brand add with existing named entries
      _showClarify(
        `Found <strong>${esc(payload.name)}</strong> already in your pantry. Merge with one of these, or add as a new separate entry?`,
        data.matches.map(m => ({
          id: m.id, brand: m.brand, amount: m.amount, unit: m.unit,
          label: `${m.brand || "(no brand)"} — ${m.amount} ${m.unit}`,
          sameUnit: m.unit === payload.unit,
        })),
        false
      );
      return;
    }

    if (data.success) {
      toast("Added to pantry.", "success");
      _clearPantryForm();
      document.getElementById("pantry-add-form").classList.add("hidden");
      document.getElementById("pantry-clarify").classList.add("hidden");
      _pantryPending = null;
      loadPantry(document.getElementById("pantry-search").value);
    } else {
      toast(data.error || "Could not add item.", "error");
    }
  } catch {
    toast("Could not add item.", "error");
  }
}

function _showClarify(msg, options, isMergePrompt) {
  document.getElementById("pantry-clarify-msg").innerHTML = msg;
  const wrap = document.getElementById("pantry-clarify-options");
  wrap.innerHTML = options.map((opt, i) =>
    `<button class="btn-secondary btn-sm pantry-clarify-opt" data-idx="${i}"
       style="margin:.25rem .25rem 0 0">${esc(opt.label)}</button>`
  ).join("");
  wrap.querySelectorAll(".pantry-clarify-opt").forEach(btn => {
    btn.addEventListener("click", () => {
      const opt = options[parseInt(btn.dataset.idx)];
      _mergePantryItem(opt.id, _pantryPending.amount, _pantryPending.unit, opt.unit);
    });
  });
  document.getElementById("pantry-clarify-new").classList.toggle("hidden", isMergePrompt);
  document.getElementById("pantry-clarify").classList.remove("hidden");
}

async function _mergePantryItem(existingId, incomingAmount, incomingUnit, existingUnit) {
  try {
    let addAmount = incomingAmount;
    if (incomingUnit !== existingUnit) {
      addAmount = await _convertForMerge(
        _pantryPending ? _pantryPending.name : "",
        incomingAmount, incomingUnit, existingUnit
      );
      if (addAmount === null) return; // conversion failed, toast already shown
    }
    const listRes  = await fetch("/api/pantry");
    const listData = await listRes.json();
    const row = listData.items.find(i => i.id === existingId);
    const newAmt = (row ? row.amount : 0) + addAmount;
    const body = { amount: newAmt };
    const res = await fetch(`/api/pantry/${existingId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (data.success) {
      toast("Amounts merged.", "success");
      document.getElementById("pantry-clarify").classList.add("hidden");
      _clearPantryForm();
      document.getElementById("pantry-add-form").classList.add("hidden");
      _pantryPending = null;
      loadPantry(document.getElementById("pantry-search").value);
    } else {
      toast(data.error || "Merge failed.", "error");
    }
  } catch {
    toast("Merge failed.", "error");
  }
}

async function loadPantry(search = "") {
  try {
    const url  = `/api/pantry${search ? "?search=" + encodeURIComponent(search) : ""}`;
    const res  = await fetch(url);
    const data = await res.json();
    if (data.success) renderPantryList(data.items);
  } catch {
    toast("Could not load pantry.", "error");
  }
}

function renderPantryList(items) {
  const tbody   = document.querySelector("#pantry-table tbody");
  const emptyEl = document.getElementById("pantry-empty");
  const table   = document.getElementById("pantry-table");

  if (!items.length) {
    tbody.innerHTML = "";
    emptyEl.classList.remove("hidden");
    table.classList.add("hidden");
    return;
  }
  emptyEl.classList.add("hidden");
  table.classList.remove("hidden");

  tbody.innerHTML = items.map(item => {
    const updated = item.updated_at ? item.updated_at.split("T")[0] : "";
    return `<tr data-pid="${item.id}">
      <td>${esc(cap(item.name))}</td>
      <td class="pantry-brand-cell">${item.brand ? esc(item.brand) : '<span class="pantry-muted">\u2014</span>'}</td>
      <td>
        <input class="pantry-inline-input" type="number" min="0.001" step="any"
               value="${item.amount}" data-pid="${item.id}" data-field="amount"
               aria-label="Amount for ${esc(item.name)}" />
      </td>
      <td>
        <select class="inline-unit-sel pantry-inline-sel" data-pid="${item.id}" data-field="unit"
                aria-label="Unit for ${esc(item.name)}">
          <optgroup label="Volume">
            ${["tsp","tbsp","fl oz","cup","pint","quart","gallon","ml","l"].map(u =>
              `<option value="${u}"${u === item.unit ? " selected" : ""}>${u}</option>`).join("")}
          </optgroup>
          <optgroup label="Weight">
            ${["g","kg","oz","lb"].map(u =>
              `<option value="${u}"${u === item.unit ? " selected" : ""}>${u}</option>`).join("")}
          </optgroup>
          <optgroup label="Other">
            <option value="count"${item.unit === "count" ? " selected" : ""}>count</option>
          </optgroup>
        </select>
      </td>
      <td class="pantry-notes-cell">
        <input class="pantry-inline-input pantry-notes-input" type="text"
               value="${esc(item.notes)}" placeholder="\u2014"
               data-pid="${item.id}" data-field="notes"
               aria-label="Notes for ${esc(item.name)}" />
      </td>
      <td class="pantry-muted" style="font-size:.78rem;white-space:nowrap">${updated}</td>
      <td>
        <button class="btn-icon" data-pdel="${item.id}" title="Remove from pantry">\u2715</button>
      </td>
    </tr>`;
  }).join("");

  // Inline edit: save on blur / Enter
  tbody.querySelectorAll(".pantry-inline-input, .pantry-inline-sel").forEach(el => {
    const save = () => _savePantryField(parseInt(el.dataset.pid), el.dataset.field, el.value);
    el.addEventListener("change", save);
    if (el.tagName === "INPUT") {
      el.addEventListener("keydown", e => { if (e.key === "Enter") { e.preventDefault(); el.blur(); } });
    }
  });

  tbody.querySelectorAll("[data-pdel]").forEach(btn => {
    btn.addEventListener("click", () => handleDeletePantryItem(parseInt(btn.dataset.pdel),
      btn.closest("tr").querySelector("td").textContent));
  });
}

async function _savePantryField(id, field, value) {
  try {
    const body = {};
    if (field === "amount") {
      const n = parseFloat(value);
      if (isNaN(n) || n <= 0) { toast("Amount must be a positive number.", "error"); loadPantry(); return; }
      body.amount = n;
    } else {
      body[field] = value;
    }
    const res  = await fetch(`/api/pantry/${id}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!data.success) toast(data.error || "Update failed.", "error");
  } catch {
    toast("Update failed.", "error");
  }
}

async function handleDeletePantryItem(id, name) {
  if (!confirm(`Remove "${name}" from your pantry?`)) return;
  try {
    const res  = await fetch(`/api/pantry/${id}`, { method: "DELETE" });
    const data = await res.json();
    if (data.success) {
      toast(`Removed "${name}"`, "success");
      loadPantry(document.getElementById("pantry-search").value);
    } else {
      toast(data.error || "Could not remove item.", "error");
    }
  } catch {
    toast("Could not remove item.", "error");
  }
}

// ── Pantry file import ────────────────────────────────────────────────────────

function initPantryUpload() {
  const area    = document.getElementById("pantry-upload-area");
  const input   = document.getElementById("pantry-file-input");
  const display = document.getElementById("pantry-file-name");

  area.addEventListener("click", () => input.click());
  area.addEventListener("keydown", e => { if (e.key === "Enter" || e.key === " ") input.click(); });
  input.addEventListener("change", () => { if (input.files.length) _uploadPantryFile(input.files[0]); });
  area.addEventListener("dragover", e => { e.preventDefault(); area.classList.add("drag-over"); });
  area.addEventListener("dragleave", () => area.classList.remove("drag-over"));
  area.addEventListener("drop", e => {
    e.preventDefault();
    area.classList.remove("drag-over");
    const file = e.dataTransfer.files[0];
    if (file) _uploadPantryFile(file);
  });

  async function _uploadPantryFile(file) {
    if (file.size > 1024 * 1024) { toast("File too large (max 1 MB).", "error"); return; }
    const fd = new FormData();
    fd.append("file", file);
    try {
      const res  = await fetch("/api/pantry/import", { method: "POST", body: fd });
      const data = await res.json();
      if (!data.success) { toast(data.error, "error"); return; }

      display.textContent = `Loaded: ${file.name}`;
      display.classList.remove("hidden");
      document.getElementById("pantry-import-area").classList.add("hidden");

      let msg = `${data.added} item${data.added !== 1 ? "s" : ""} added`;
      if (data.skipped) msg += `, ${data.skipped} skipped`;
      toast(msg, "success");

      loadPantry(document.getElementById("pantry-search").value);

      if (data.conflicts && data.conflicts.length) {
        _showImportConflicts(data.conflicts);
      } else {
        document.getElementById("pantry-conflicts").classList.add("hidden");
      }
    } catch {
      toast("Import failed.", "error");
    }
  }
}

function _showImportConflicts(conflicts) {
  _importConflicts = conflicts.map(c => ({ ...c, resolved: false, action: null }));
  const panel = document.getElementById("pantry-conflicts");
  const list  = document.getElementById("pantry-conflicts-list");

  list.innerHTML = _importConflicts.map((c, i) => {
    const matchOpts = (c.matches || (c.existing ? [c.existing] : []));
    const sameUnit  = matchOpts.length === 1 && matchOpts[0].unit === c.incoming_unit;
    return `<div class="pantry-conflict-row" id="pcr-${i}">
      <span class="pantry-conflict-name">${esc(c.name)}</span>
      <span class="pantry-muted"> — incoming: ${c.incoming_amount} ${c.incoming_unit}</span>
      <div class="pantry-conflict-opts">
        ${matchOpts.map((m, mi) => {
          const label = m.unit === c.incoming_unit
            ? `Merge with ${m.brand || "(no brand)"} ${m.amount} ${m.unit}`
            : `Convert & Merge with ${m.brand || "(no brand)"} (${c.incoming_unit} → ${m.unit})`;
          return `<button class="btn-secondary btn-sm pantry-cfbtn" data-ci="${i}" data-mi="${mi}"
             data-mid="${m.id}" data-existingunit="${m.unit}"
             style="margin:.2rem .2rem 0 0">${label}</button>`;
        }).join("")}
        <button class="btn-ghost btn-sm pantry-cfbtn-skip" data-ci="${i}"
          style="margin:.2rem 0 0 0">Skip</button>
      </div>
    </div>`;
  }).join("");

  list.querySelectorAll(".pantry-cfbtn").forEach(btn => {
    btn.addEventListener("click", async () => {
      const ci  = parseInt(btn.dataset.ci);
      const mid = parseInt(btn.dataset.mid);
      const c   = _importConflicts[ci];
      const existingUnit = btn.dataset.existingunit;
      await _mergeImportConflict(ci, mid, c.name, c.incoming_amount, c.incoming_unit, existingUnit);
    });
  });

  list.querySelectorAll(".pantry-cfbtn-skip").forEach(btn => {
    btn.addEventListener("click", () => _markConflictResolved(parseInt(btn.dataset.ci), "skip"));
  });

  panel.classList.remove("hidden");
}

async function _mergeImportConflict(ci, existingId, name, incomingAmount, incomingUnit, existingUnit) {
  try {
    let addAmount = incomingAmount;
    if (incomingUnit !== existingUnit) {
      addAmount = await _convertForMerge(name, incomingAmount, incomingUnit, existingUnit);
      if (addAmount === null) return;
    }
    const listRes  = await fetch("/api/pantry");
    const listData = await listRes.json();
    const row = listData.items.find(i => i.id === existingId);
    const newAmt = (row ? row.amount : 0) + addAmount;
    const res = await fetch(`/api/pantry/${existingId}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ amount: newAmt }),
    });
    const data = await res.json();
    if (data.success) {
      _markConflictResolved(ci, "merged");
      loadPantry(document.getElementById("pantry-search").value);
    } else {
      toast(data.error || "Merge failed.", "error");
    }
  } catch {
    toast("Merge failed.", "error");
  }
}

function _markConflictResolved(ci, action) {
  _importConflicts[ci].resolved = true;
  _importConflicts[ci].action   = action;
  const row = document.getElementById(`pcr-${ci}`);
  if (row) {
    row.classList.add("pantry-conflict-done");
    row.querySelector(".pantry-conflict-opts").innerHTML =
      `<span class="pantry-muted">${action === "merged" ? "✓ Merged" : "— Skipped"}</span>`;
  }
  if (_importConflicts.every(c => c.resolved)) {
    document.getElementById("pantry-conflicts").classList.add("hidden");
  }
}

async function _resolveAllConflicts(action) {
  if (action === "skip") {
    _importConflicts.forEach((_, i) => {
      if (!_importConflicts[i].resolved) _markConflictResolved(i, "skip");
    });
    return;
  }
  // merge all, converting units where needed
  for (let i = 0; i < _importConflicts.length; i++) {
    const c = _importConflicts[i];
    if (c.resolved) continue;
    const matches = c.matches || (c.existing ? [c.existing] : []);
    // prefer same-unit match, fall back to first match (will auto-convert)
    const target = matches.find(m => m.unit === c.incoming_unit) || matches[0];
    if (target) {
      await _mergeImportConflict(i, target.id, c.name, c.incoming_amount, c.incoming_unit, target.unit);
    }
  }
}

// ─── BOOT ─────────────────────────────────────────────────────────────────────

document.addEventListener("DOMContentLoaded", () => {
  initTabs();
  initConvertTab();
  initRecipeTab();
  initDatabaseTab();
  initHistoryTab();
  initMyRecipesTab();
  initPantryTab();
  loadIngredients();

  // Pre-load whichever tab is active via URL hash
  const hash = location.hash.replace("#", "");
  if (hash === "database")   loadDatabase();
  if (hash === "history")    loadHistory();
  if (hash === "my-recipes") loadRecipes();
  if (hash === "pantry")     loadPantry();
});
