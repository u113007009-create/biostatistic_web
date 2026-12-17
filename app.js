/* BioStat Magic Park — Frontend Controller */

const PYODIDE_INDEX = "https://cdn.jsdelivr.net/pyodide/v0.27.6/full/";
const FONT_URLS = {
  "Noto Sans TC": [
    "https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notosanstc/NotoSansTC%5Bwght%5D.ttf",
    "https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Sans/OTF/TraditionalChinese/NotoSansCJKtc-Regular.otf",
  ],
  "Noto Serif TC": [
    "https://cdn.jsdelivr.net/gh/google/fonts@main/ofl/notoseriftc/NotoSerifTC%5Bwght%5D.ttf",
    "https://cdn.jsdelivr.net/gh/notofonts/noto-cjk@main/Serif/OTF/TraditionalChinese/NotoSerifCJKtc-Regular.otf",
  ],
};

const appState = {
  pyodide: null,
  ready: false,
  loadedFonts: new Set(),
  workbook: null,
  rawHeaders: [],
  rawRows: [],
  typeOverrides: {},
  rangeRules: {},
  cleanReport: null,
  lastPlotPngB64: null,
  lastPlotSvg: null,
  lastPlotMeta: {},
};

const $ = (id) => document.getElementById(id);

function setEngineStatus(text, pct, state = "loading") {
  const pill = $("enginePill");
  const statusText = $("engineStatusText");
  const fill = $("engineProgressFill");
  const wrap = $("engineProgressWrap");
  statusText.textContent = text;
  fill.style.width = `${pct}%`;
  pill.classList.remove("ready", "error");
  if (state === "ready") {
    pill.classList.add("ready");
    setTimeout(() => wrap.classList.add("hidden"), 700);
  } else if (state === "error") {
    pill.classList.add("error");
  }
}

async function fetchFontIntoPyodide(alias) {
  if (!appState.pyodide || appState.loadedFonts.has(alias)) return true;
  const urls = FONT_URLS[alias];
  if (!urls) return false;
  for (const url of urls) {
    try {
      const resp = await fetch(url);
      if (!resp.ok) continue;
      const buf = await resp.arrayBuffer();
      const ext = url.endsWith(".otf") ? "otf" : "ttf";
      const vpath = `/tmp/${alias.replace(/\s+/g, "_")}.${ext}`;
      appState.pyodide.FS.writeFile(vpath, new Uint8Array(buf));
      await appState.pyodide.runPythonAsync(
        `biostat_engine.register_font(${JSON.stringify(vpath)}, ${JSON.stringify(alias)})`
      );
      appState.loadedFonts.add(alias);
      return true;
    } catch (err) {
      console.warn(`Font fetch failed for ${url}:`, err);
    }
  }
  return false;
}

async function initPyodideEngine() {
  try {
    setEngineStatus("正在載入 Python WebAssembly 核心...", 18);
    const fontPromise = fetch(FONT_URLS["Noto Sans TC"][0]).catch(() => null);
    const pyodide = await loadPyodide({ indexURL: PYODIDE_INDEX });
    appState.pyodide = pyodide;

    setEngineStatus("正在載入 Pandas / SciPy / Matplotlib 科學套件...", 42);
    await pyodide.loadPackage(["numpy", "pandas", "scipy", "matplotlib", "micropip"]);

    setEngineStatus("正在透過 micropip 安裝 Seaborn 繪圖套件...", 62);
    await pyodide.runPythonAsync("import micropip; await micropip.install('seaborn')");

    setEngineStatus("正在載入統計分析與繪圖模組...", 76);
    const engineResp = await fetch("./biostat_engine.py");
    if (!engineResp.ok) throw new Error("無法讀取 biostat_engine.py");
    const engineCode = await engineResp.text();
    pyodide.FS.writeFile("biostat_engine.py", engineCode);
    await pyodide.runPythonAsync("import biostat_engine");

    setEngineStatus("正在註冊繁體中文字型 (思源黑體)...", 90);
    let fontLoaded = false;
    try {
      const preResp = await fontPromise;
      if (preResp && preResp.ok) {
        const buf = await preResp.arrayBuffer();
        pyodide.FS.writeFile("/tmp/Noto_Sans_TC.ttf", new Uint8Array(buf));
        await pyodide.runPythonAsync(`biostat_engine.register_font("/tmp/Noto_Sans_TC.ttf", "Noto Sans TC")`);
        appState.loadedFonts.add("Noto Sans TC");
        fontLoaded = true;
      }
    } catch (e) {
      console.warn("Preloaded font error:", e);
    }
    if (!fontLoaded) {
      await fetchFontIntoPyodide("Noto Sans TC");
    }

    appState.ready = true;
    $("btnLoadDemo").disabled = false;
    $("btnLoadDemo2").disabled = false;
    setEngineStatus("✨ Python + SciPy + Seaborn 就緒", 100, "ready");
  } catch (err) {
    console.error(err);
    setEngineStatus(`引擎載入失敗：${err.message}`, 100, "error");
  }
}

async function callPython(fnName, payloadObj) {
  if (!appState.ready) throw new Error("Python 引擎尚未準備完成，請稍候幾秒。");
  appState.pyodide.globals.set("__js_payload", JSON.stringify(payloadObj));
  try {
    const resJson = await appState.pyodide.runPythonAsync(`biostat_engine.${fnName}(__js_payload)`);
    return JSON.parse(resJson);
  } finally {
    appState.pyodide.globals.delete("__js_payload");
  }
}

/* ==================== FORMATTING HELPERS ==================== */
function fmtNum(v, digits = 3) {
  if (v === null || v === undefined || Number.isNaN(v)) return "-";
  const n = Number(v);
  if (Math.abs(n) >= 10000 || (Math.abs(n) > 0 && Math.abs(n) < 0.001)) {
    return n.toExponential(3);
  }
  return n.toFixed(digits);
}

function fmtP(p) {
  if (p === null || p === undefined || Number.isNaN(p)) return "-";
  const n = Number(p);
  if (n < 0.001) return `<span class="cell-sig">&lt; 0.001 ***</span>`;
  if (n < 0.01) return `<span class="cell-sig">${n.toFixed(4)} **</span>`;
  if (n < 0.05) return `<span class="cell-sig">${n.toFixed(4)} *</span>`;
  return `${n.toFixed(4)}`;
}

function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/* ==================== TAB NAVIGATION ==================== */
document.querySelectorAll(".park-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    switchMainTab(btn.dataset.tab);
  });
});

function switchMainTab(tabName) {
  document.querySelectorAll(".park-tab").forEach((b) => b.classList.toggle("active", b.dataset.tab === tabName));
  document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${tabName}`));
}

document.querySelectorAll(".sub-tab").forEach((btn) => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".sub-tab").forEach((b) => b.classList.toggle("active", b === btn));
    document.querySelectorAll(".stat-subpanel").forEach((p) => p.classList.toggle("hidden", p.id !== `stat-panel-${btn.dataset.stat}`));
  });
});

/* ==================== FILE UPLOAD & DEMO DATA ==================== */
function handleSheetSelect(sheetName) {
  if (!appState.workbook) return;
  const ws = appState.workbook.Sheets[sheetName];
  const matrix = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "", raw: false });
  ingestMatrix(matrix);
}

function ingestMatrix(matrix) {
  const nonEmpty = matrix.filter((row) => row.some((cell) => String(cell ?? "").trim() !== ""));
  if (nonEmpty.length < 2) {
    alert("檔案至少需要包含 1 列欄位標題與 1 筆資料列！");
    return;
  }
  const width = Math.max(...nonEmpty.map((r) => r.length));
  const headers = Array.from({ length: width }, (_, i) => String(nonEmpty[0][i] ?? "").trim() || `欄位_${i + 1}`);
  const rows = nonEmpty.slice(1).map((r) => Array.from({ length: width }, (_, i) => (r[i] === undefined ? "" : r[i])));

  appState.rawHeaders = headers;
  appState.rawRows = rows;
  appState.typeOverrides = {};
  appState.rangeRules = {};
  runCleaningPipeline();
}

async function handleFileUpload(file) {
  if (!file) return;
  if (!appState.ready) {
    alert("Python 引擎還在暖身中，請稍候幾秒變為綠燈後再上傳！");
    return;
  }
  const buf = await file.arrayBuffer();
  const lower = file.name.toLowerCase();
  let wb;
  if (lower.endsWith(".csv")) {
    let text;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array(buf));
    } catch {
      text = new TextDecoder("big5").decode(new Uint8Array(buf));
    }
    wb = XLSX.read(text, { type: "string", raw: true });
  } else {
    wb = XLSX.read(new Uint8Array(buf), { type: "array", raw: true });
  }

  appState.workbook = wb;
  const sheetRow = $("sheetSelectorRow");
  const sheetSel = $("sheetSelect");
  if (wb.SheetNames.length > 1) {
    sheetSel.innerHTML = wb.SheetNames.map((n) => `<option value="${escHtml(n)}">${escHtml(n)}</option>`).join("");
    sheetRow.classList.remove("hidden");
  } else {
    sheetRow.classList.add("hidden");
  }
  handleSheetSelect(wb.SheetNames[0]);
}

function loadDemoDataset() {
  const headers = ["受試者ID", "治療組別", "性別", "療效反應", "年齡", "治療前收縮壓", "治療後收縮壓", "發炎指數CRP", "BMI"];
  const rows = [
    ["P01", "對照組", "男", "未改善", "52", "146", "144", "6.2", "24.5"],
    ["P02", "對照組", "女", "未改善", "48", "142", "141", "5.8", "23.1"],
    ["P03", "對照組", "男", "改善", "55", "150", "145", "N/A", "26.0"],
    ["P04", "對照組", "女", "未改善", "error", "148", "147", "6.5", "25.4"],
    ["P05", "對照組", "男", "未改善", "50", "144", "143", "5.9", "24.8"],
    ["P06", "對照組", "女", "改善", "46", "139", "136", "5.1", "22.6"],
    ["P07", "對照組", "男", "未改善", "58", "152", "150", "7.0", "27.2"],
    ["P08", "對照組", "女", "未改善", "49", "145", "144", "false", "23.9"],
    ["P09", "對照組", "男", "未改善", "53", "147", "148", "6.4", "25.1"],
    ["P10", "對照組", "女", "改善", "47", "141", "138", "5.3", "22.9"],

    ["P11", "低劑量組", "男", "改善", "51", "148", "134", "4.8", "25.0"],
    ["P12", "低劑量組", "女", "改善", "45", "143", "130", "4.2", "22.4"],
    ["P13", "低劑量組", "男", "未改善", "54", "151", "141", "5.5", "26.3"],
    ["P14", "低劑量組", "女", "改善", "49", "146", "133", "-", "23.7"],
    ["P15", "低劑量組", "男", "改善", "56", "153", "138", "5.1", "26.8"],
    ["P16", "低劑量組", "女", "改善", "44", "140", "129", "3.9", "21.8"],
    ["P17", "低劑量組", "男", "未改善", "57", "149", "142", "5.7", "25.9"],
    ["P18", "低劑量組", "女", "改善", "48", "144", "131", "4.4", "23.3"],
    ["P19", "低劑量組", "男", "改善", "52", "147", "135", "4.6", "24.7"],
    ["P20", "低劑量組", "女", "未改善", "50", "145", "139", "5.0", "24.1"],

    ["P21", "高劑量組", "男", "改善", "53", "150", "124", "3.1", "25.5"],
    ["P22", "高劑量組", "女", "改善", "47", "144", "119", "2.6", "22.2"],
    ["P23", "高劑量組", "男", "改善", "55", "152", "126", "3.4", "26.1"],
    ["P24", "高劑量組", "女", "改善", "46", "141", "118", "2.4", "21.9"],
    ["P25", "高劑量組", "男", "改善", "58", "155", "128", "3.8", "27.0"],
    ["P26", "高劑量組", "女", "改善", "43", "138", "116", "2.2", "21.5"],
    ["P27", "高劑量組", "男", "未改善", "59", "154", "135", "4.5", "27.4"],
    ["P28", "高劑量組", "女", "改善", "49", "146", "121", "2.9", "23.6"],
    ["P29", "高劑量組", "男", "改善", "51", "148", "123", "3.0", "24.9"],
    ["P30", "高劑量組", "女", "改善", "48", "143", "120", "2.7", "23.0"],
  ];

  appState.workbook = null;
  $("sheetSelectorRow").classList.add("hidden");
  appState.rawHeaders = headers;
  appState.rawRows = rows;
  appState.typeOverrides = {};
  appState.rangeRules = {};
  runCleaningPipeline();
}

async function runCleaningPipeline() {
  if (!appState.rawRows.length) return;
  try {
    const report = await callPython("inspect_and_clean", {
      headers: appState.rawHeaders,
      rows: appState.rawRows,
      options: {
        type_overrides: appState.typeOverrides,
        range_rules: appState.rangeRules,
        outlier_method: $("outlierSelect").value,
        impute_method: $("imputeSelect").value,
      },
    });
    appState.cleanReport = report;
    renderDataPlaza(report);
    populateAnalysisSelectors(report);

    $("cleaningConfigCard").classList.remove("hidden");
    $("dataSummarySection").classList.remove("hidden");
    $("noDataAlertStats").classList.add("hidden");
    $("statsWorkspace").classList.remove("hidden");
    $("noDataAlertPlot").classList.add("hidden");
    $("plotWorkspace").classList.remove("hidden");
  } catch (err) {
    alert(`資料清理發生錯誤：${err.message}`);
  }
}

function renderDataPlaza(report) {
  const numCols = report.columns.filter((c) => c.type === "numeric").length;
  const catCols = report.columns.filter((c) => c.type === "categorical").length;
  const totalMissing = report.columns.reduce((s, c) => s + c.missing_n, 0);
  const totalFalse = report.columns.reduce((s, c) => s + c.false_n + c.out_of_range_n + c.outlier_n, 0);

  $("dataKpiStrip").innerHTML = `
    <div class="kpi-box"><div class="kpi-num">${report.n_rows}</div><div class="kpi-label">總資料列數 (Rows)</div></div>
    <div class="kpi-box"><div class="kpi-num">${report.n_cols}</div><div class="kpi-label">欄位數 (${numCols} 數值 / ${catCols} 類別)</div></div>
    <div class="kpi-box"><div class="kpi-num" style="color:#d97706;">${totalMissing}</div><div class="kpi-label">缺失值儲存格</div></div>
    <div class="kpi-box"><div class="kpi-num" style="color:#e11d48;">${totalFalse}</div><div class="kpi-label">False Data / 異常值</div></div>
  `;

  // Column Metadata Table
  const metaBody = $("colMetaTable").querySelector("tbody");
  metaBody.innerHTML = report.columns
    .map((c) => {
      const typeBadge = c.is_id
        ? `<span class="badge badge-id">識別碼 ID</span>`
        : c.type === "numeric"
        ? `<span class="badge badge-num">連續數值</span>`
        : `<span class="badge badge-cat">類別變數</span>`;

      const falseTag =
        c.false_n > 0
          ? `<span class="badge badge-danger">${c.false_n} 筆</span> <small style="color:#9f1239;">(${escHtml(c.false_samples.join(", "))})</small>`
          : `<span class="badge badge-ok">0</span>`;

      const oorTotal = c.out_of_range_n + c.outlier_n;
      const summary =
        c.type === "numeric"
          ? `Mean=${fmtNum(c.mean, 2)}，Min=${fmtNum(c.min, 2)}，Max=${fmtNum(c.max, 2)}`
          : `${c.unique_n} 個類別 (${escHtml((c.categories || []).slice(0, 4).join("、"))}${c.unique_n > 4 ? "…" : ""})`;

      const rRule = appState.rangeRules[c.name] || {};
      const rangeInputs =
        c.type === "numeric"
          ? `<div style="display:flex; gap:4px; align-items:center;">
               <input type="number" step="any" placeholder="Min" class="range-min" data-col="${escHtml(c.name)}" value="${rRule.min ?? ""}" style="width:70px; padding:4px 6px; border-radius:8px; border:1.5px solid #d5e2fb;" />
               <span>~</span>
               <input type="number" step="any" placeholder="Max" class="range-max" data-col="${escHtml(c.name)}" value="${rRule.max ?? ""}" style="width:70px; padding:4px 6px; border-radius:8px; border:1.5px solid #d5e2fb;" />
             </div>`
          : `<span style="color:var(--text-muted); font-size:0.8rem;">類別不適用</span>`;

      const curOverride = appState.typeOverrides[c.name] || "auto";
      return `
        <tr>
          <td><strong>${escHtml(c.name)}</strong><div style="margin-top:3px;">${typeBadge}</div></td>
          <td>
            <select class="col-type-select" data-col="${escHtml(c.name)}" style="padding:5px 8px; border-radius:8px; border:1.5px solid #d5e2fb;">
              <option value="auto" ${curOverride === "auto" ? "selected" : ""}>自動偵測</option>
              <option value="numeric" ${curOverride === "numeric" ? "selected" : ""}>強制數值</option>
              <option value="categorical" ${curOverride === "categorical" ? "selected" : ""}>強制類別</option>
            </select>
          </td>
          <td><strong>${c.valid_n}</strong></td>
          <td>${c.missing_n > 0 ? `<span class="badge badge-warn">${c.missing_n}</span>` : "0"}</td>
          <td>${falseTag}</td>
          <td>${oorTotal > 0 ? `<span class="badge badge-danger">${oorTotal}</span>` : "0"}</td>
          <td style="font-size:0.84rem;">${summary}</td>
          <td>${rangeInputs}</td>
        </tr>
      `;
    })
    .join("");

  metaBody.querySelectorAll(".col-type-select").forEach((sel) => {
    sel.addEventListener("change", () => {
      if (sel.value === "auto") delete appState.typeOverrides[sel.dataset.col];
      else appState.typeOverrides[sel.dataset.col] = sel.value;
      runCleaningPipeline();
    });
  });

  const syncRanges = () => {
    metaBody.querySelectorAll(".range-min, .range-max").forEach((inp) => {
      const col = inp.dataset.col;
      if (!appState.rangeRules[col]) appState.rangeRules[col] = {};
      const val = inp.value === "" ? null : Number(inp.value);
      if (inp.classList.contains("range-min")) appState.rangeRules[col].min = val;
      else appState.rangeRules[col].max = val;
    });
  };
  metaBody.querySelectorAll(".range-min, .range-max").forEach((inp) => {
    inp.addEventListener("change", syncRanges);
  });

  // Preview Table
  const flagMap = new Map();
  report.false_cells.forEach((fc) => {
    flagMap.set(`${fc.row}::${fc.col}`, fc);
  });

  const cols = report.columns.map((c) => c.name);
  const thead = $("dataPreviewTable").querySelector("thead");
  const tbody = $("dataPreviewTable").querySelector("tbody");
  thead.innerHTML = `<tr><th>#</th>${cols.map((c) => `<th>${escHtml(c)}</th>`).join("")}</tr>`;
  tbody.innerHTML = report.preview_rows
    .map((rowObj, rIdx) => {
      const cells = cols
        .map((c) => {
          const fc = flagMap.get(`${rIdx}::${c}`);
          const val = rowObj[c];
          if (fc) {
            if (fc.reason === "missing") {
              return `<td class="cell-missing">缺失 (${escHtml(fc.raw || "空白")})</td>`;
            }
            const label = fc.reason === "false_type" ? "False" : fc.reason === "out_of_range" ? "越界" : "離群";
            return `<td class="cell-false"><s>${escHtml(fc.raw)}</s> <small>[${label}]</small></td>`;
          }
          return `<td>${val === null ? "<span style='color:#aaa;'>NA</span>" : escHtml(val)}</td>`;
        })
        .join("");
      return `<tr><td><strong>${rIdx + 1}</strong></td>${cells}</tr>`;
    })
    .join("");
}

/* ==================== POPULATE SELECTORS ==================== */
function makeChipGroup(containerId, items, defaultCheckedCount = 3) {
  const box = $(containerId);
  box.innerHTML = items
    .map((name, idx) => {
      const checked = idx < defaultCheckedCount ? "checked" : "";
      return `
        <label class="chip-check ${checked}">
          <input type="checkbox" value="${escHtml(name)}" ${checked} />
          <span>${escHtml(name)}</span>
        </label>
      `;
    })
    .join("");
  box.querySelectorAll("input").forEach((cb) => {
    cb.addEventListener("change", () => cb.closest(".chip-check").classList.toggle("checked", cb.checked));
  });
}

function getCheckedValues(containerId) {
  return Array.from($(containerId).querySelectorAll("input:checked")).map((el) => el.value);
}

function fillSelect(selId, options, includeEmptyLabel = null, defaultIndex = 0) {
  const sel = $(selId);
  let html = includeEmptyLabel !== null ? `<option value="">${escHtml(includeEmptyLabel)}</option>` : "";
  html += options.map((o) => `<option value="${escHtml(o)}">${escHtml(o)}</option>`).join("");
  sel.innerHTML = html;
  if (includeEmptyLabel === null && options.length > 0) {
    sel.selectedIndex = Math.min(defaultIndex, options.length - 1);
  }
}

function populateAnalysisSelectors(report) {
  const allCols = report.columns.filter((c) => !c.is_id);
  const numCols = allCols.filter((c) => c.type === "numeric").map((c) => c.name);
  const catCols = allCols.filter((c) => c.type === "categorical" || c.low_card_numeric).map((c) => c.name);
  const strictCatCols = allCols.filter((c) => c.type === "categorical").map((c) => c.name);

  // Descriptive
  makeChipGroup("descNumChips", numCols, numCols.length);
  makeChipGroup("descCatChips", strictCatCols, Math.min(2, strictCatCols.length));
  fillSelect("descGroupVar", catCols, "不分組（全體樣本）");

  // t-test
  fillSelect("ttestDepVar", numCols, null, 0);
  fillSelect("ttestVar2", numCols, null, Math.min(1, Math.max(0, numCols.length - 1)));
  fillSelect("ttestGroupVar", catCols, null, 0);
  updateTtestGroupLevels();

  // ANOVA
  fillSelect("anovaDepVar", numCols, null, 0);
  fillSelect("anovaFactorVar", catCols, null, 0);

  // Chi-square
  fillSelect("chisqRowVar", catCols, null, 0);
  fillSelect("chisqColVar", catCols, null, Math.min(1, Math.max(0, catCols.length - 1)));

  // Correlation
  makeChipGroup("corrNumChips", numCols, numCols.length);

  // Plot studio
  const allNames = allCols.map((c) => c.name);
  fillSelect("plotXVar", allNames, null, allNames.indexOf(catCols[0] || allNames[0]));
  fillSelect("plotYVar", numCols, null, 0);
  fillSelect("plotHueVar", catCols, "無分層", 0);
  makeChipGroup("plotMultiChips", numCols, Math.min(4, numCols.length));
  syncPlotFieldVisibility();
}

function updateTtestGroupLevels() {
  if (!appState.cleanReport) return;
  const gVar = $("ttestGroupVar").value;
  const meta = appState.cleanReport.columns.find((c) => c.name === gVar);
  const levels = meta && meta.categories ? meta.categories : [];
  fillSelect("ttestGroupA", levels, null, 0);
  fillSelect("ttestGroupB", levels, null, Math.min(1, Math.max(0, levels.length - 1)));
}

function syncTtestModeUI() {
  const mode = $("ttestMode").value;
  $("ttestGroupWrap").classList.toggle("hidden", mode !== "independent");
  $("ttestGroupAWrap").classList.toggle("hidden", mode !== "independent");
  $("ttestGroupBWrap").classList.toggle("hidden", mode !== "independent");
  $("ttestVar2Wrap").classList.toggle("hidden", mode !== "paired");
  $("ttestValWrap").classList.toggle("hidden", mode !== "one_sample");
}

/* ==================== RUN 5 STATISTICAL ANALYSES ==================== */
async function handleRunDescriptive() {
  const area = $("descResultArea");
  try {
    const numVars = getCheckedValues("descNumChips");
    const catVars = getCheckedValues("descCatChips");
    if (!numVars.length && !catVars.length) throw new Error("請至少勾選一個數值或類別變數。");
    const groupVar = $("descGroupVar").value;
    const missingMode = $("missingModeSelect").value;
    const res = await callPython("run_descriptive", {
      num_vars: numVars,
      cat_vars: catVars,
      group_var: groupVar || null,
      missing_mode: missingMode,
    });

    let html = "";
    if (res.numeric.length) {
      html += `
        <div class="card card-accent-blue">
          <h3 class="card-title">📊 連續變數描述統計表（缺失處理：${missingMode === "listwise" ? "整列刪除 Listwise" : "成對刪除 Pairwise"}）</h3>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr>
                  <th>變數</th><th>組別</th><th>N</th><th>缺失</th>
                  <th>Mean ± SD</th><th>SE</th><th>Mean 95% CI</th>
                  <th>Median (IQR)</th><th>Min ~ Max</th><th>Shapiro-Wilk p</th>
                </tr>
              </thead>
              <tbody>
                ${res.numeric
                  .map(
                    (r) => `
                  <tr>
                    <td><strong>${escHtml(r.variable)}</strong></td>
                    <td>${escHtml(r.group)}</td>
                    <td>${r.n}</td>
                    <td>${r.missing}</td>
                    <td><strong>${fmtNum(r.mean, 3)} ± ${fmtNum(r.sd, 3)}</strong></td>
                    <td>${fmtNum(r.se, 3)}</td>
                    <td>[${fmtNum(r.ci_low, 3)}, ${fmtNum(r.ci_high, 3)}]</td>
                    <td>${fmtNum(r.median, 3)} (${fmtNum(r.iqr, 3)})</td>
                    <td>${fmtNum(r.min, 2)} ~ ${fmtNum(r.max, 2)}</td>
                    <td>${r.shapiro_p !== null ? fmtP(r.shapiro_p) : "-"}</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
          <div class="magic-helper">
            <strong>💡 統計魔法小精靈：</strong>
            95% 信賴區間採用精確 Student <em>t</em> 分配計算（同 SPSS Explore / Prism）；若 <strong>Shapiro-Wilk p &lt; 0.05</strong>，代表資料顯著偏離常態分布，後續比較建議參考中位數 (IQR) 與無母數檢定（Mann-Whitney / Kruskal-Wallis / Spearman）。
          </div>
        </div>`;
    }

    if (res.categorical.length) {
      html += res.categorical
        .map(
          (cat) => `
        <div class="card card-accent-mint">
          <h3 class="card-title">🏷️ 類別次數分配表：${escHtml(cat.variable)}（有效 N = ${cat.valid_n}，缺失 = ${cat.missing_n}）</h3>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>類別</th><th>次數 (n)</th><th>總百分比 (%)</th><th>有效百分比 (%)</th><th>累積百分比 (%)</th></tr></thead>
              <tbody>
                ${cat.rows
                  .map(
                    (rw) => `
                  <tr>
                    <td><strong>${escHtml(rw.level)}</strong></td>
                    <td>${rw.count}</td>
                    <td>${fmtNum(rw.pct_total, 1)}%</td>
                    <td>${fmtNum(rw.pct_valid, 1)}%</td>
                    <td>${fmtNum(rw.cum_pct, 1)}%</td>
                  </tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
        </div>`
        )
        .join("");
    }

    area.innerHTML = html;
    $("btnPlotDesc").classList.remove("hidden");
  } catch (err) {
    area.innerHTML = `<div class="alert-box alert-error">⚠️ ${escHtml(err.message)}</div>`;
  }
}

async function handleRunTtest() {
  const area = $("ttestResultArea");
  try {
    const mode = $("ttestMode").value;
    const missingMode = $("missingModeSelect").value;
    const payload = {
      mode,
      missing_mode: missingMode,
      dep_var: $("ttestDepVar").value,
      var1: $("ttestDepVar").value,
      var2: $("ttestVar2").value,
      group_var: $("ttestGroupVar").value,
      group_a: $("ttestGroupA").value,
      group_b: $("ttestGroupB").value,
      test_value: Number($("ttestVal").value || 0),
    };
    const res = await callPython("run_ttest", payload);

    let html = "";
    if (res.mode === "independent") {
      const lev = res.levene;
      const chosen = lev.equal_var_suggested ? res.student : res.welch;
      html = `
        <div class="card card-accent-pink">
          <h3 class="card-title">⚖️ 獨立樣本 t 檢定結果：${escHtml(res.dep_var)}（依 ${escHtml(res.group_var)}）</h3>
          <div class="table-scroll" style="margin-bottom:14px;">
            <table class="data-table">
              <thead><tr><th>組別</th><th>N</th><th>Mean ± SD</th><th>SE</th><th>Mean 95% CI</th></tr></thead>
              <tbody>
                ${res.groups
                  .map(
                    (g) => `<tr><td><strong>${escHtml(g.name)}</strong></td><td>${g.n}</td><td>${fmtNum(g.mean, 3)} ± ${fmtNum(g.sd, 3)}</td><td>${fmtNum(g.se, 3)}</td><td>[${fmtNum(g.ci_low, 3)}, ${fmtNum(g.ci_high, 3)}]</td></tr>`
                  )
                  .join("")}
              </tbody>
            </table>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead>
                <tr><th>檢定假設（對齊 SPSS 格式）</th><th>Levene F (p)</th><th>t 值</th><th>df</th><th>雙尾 p 值</th><th>均數差 ± SE</th><th>差值 95% CI</th></tr>
              </thead>
              <tbody>
                <tr>
                  <td><strong>假設變異數相等 (Student's t)</strong> ${lev.equal_var_suggested ? '<span class="badge badge-ok">建議採用</span>' : ""}</td>
                  <td rowspan="2">${fmtNum(lev.f, 3)} (${fmtNum(lev.p, 4)})</td>
                  <td><strong>${fmtNum(res.student.t, 4)}</strong></td>
                  <td>${fmtNum(res.student.df, 1)}</td>
                  <td>${fmtP(res.student.p)}</td>
                  <td>${fmtNum(res.student.mean_diff, 3)} ± ${fmtNum(res.student.se_diff, 3)}</td>
                  <td>[${fmtNum(res.student.ci_low, 3)}, ${fmtNum(res.student.ci_high, 3)}]</td>
                </tr>
                <tr>
                  <td><strong>不假設變異數相等 (Welch's t)</strong> ${!lev.equal_var_suggested ? '<span class="badge badge-warn">建議採用</span>' : ""}</td>
                  <td><strong>${fmtNum(res.welch.t, 4)}</strong></td>
                  <td>${fmtNum(res.welch.df, 2)}</td>
                  <td>${fmtP(res.welch.p)}</td>
                  <td>${fmtNum(res.welch.mean_diff, 3)} ± ${fmtNum(res.welch.se_diff, 3)}</td>
                  <td>[${fmtNum(res.welch.ci_low, 3)}, ${fmtNum(res.welch.ci_high, 3)}]</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="magic-helper">
            <strong>💡 統計魔法小精靈：</strong>
            Levene 變異數齊性檢定 p = ${fmtNum(lev.p, 4)}（${lev.equal_var_suggested ? "變異數齊性成立，採 Student's t" : "變異數不齊性，建議採 Welch's t"}），檢定結果 <strong>t = ${fmtNum(chosen.t, 3)}，p = ${chosen.p < 0.001 ? "< 0.001" : fmtNum(chosen.p, 4)}</strong>（${chosen.p < 0.05 ? "兩組達顯著差異" : "兩組未達顯著差異"}）。效果量 Cohen's d = ${fmtNum(res.effect_size.cohens_d, 3)}、Hedges' g = ${fmtNum(res.effect_size.hedges_g, 3)}；無母數 Mann-Whitney U = ${fmtNum(res.mann_whitney.u, 1)}（p = ${res.mann_whitney.p < 0.001 ? "< 0.001" : fmtNum(res.mann_whitney.p, 4)}）。
          </div>
        </div>`;
    } else if (res.mode === "paired") {
      const pt = res.paired_t;
      html = `
        <div class="card card-accent-pink">
          <h3 class="card-title">⚖️ 成對樣本 t 檢定結果：${escHtml(res.var1)} vs ${escHtml(res.var2)}</h3>
          <div class="table-scroll" style="margin-bottom:14px;">
            <table class="data-table">
              <thead><tr><th>項目</th><th>N</th><th>Mean ± SD</th><th>SE</th><th>95% CI</th></tr></thead>
              <tbody>
                ${res.summary.map((s) => `<tr><td><strong>${escHtml(s.name)}</strong></td><td>${s.n}</td><td>${fmtNum(s.mean, 3)} ± ${fmtNum(s.sd, 3)}</td><td>${fmtNum(s.se, 3)}</td><td>[${fmtNum(s.ci_low, 3)}, ${fmtNum(s.ci_high, 3)}]</td></tr>`).join("")}
              </tbody>
            </table>
          </div>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>成對檢定</th><th>t 值</th><th>df</th><th>雙尾 p 值</th><th>平均差 ± SE</th><th>差值 95% CI</th><th>Cohen's d_z</th></tr></thead>
              <tbody>
                <tr>
                  <td><strong>${escHtml(res.var1)} − ${escHtml(res.var2)}</strong></td>
                  <td><strong>${fmtNum(pt.t, 4)}</strong></td>
                  <td>${fmtNum(pt.df, 0)}</td>
                  <td>${fmtP(pt.p)}</td>
                  <td>${fmtNum(pt.mean_diff, 3)} ± ${fmtNum(pt.se_diff, 3)}</td>
                  <td>[${fmtNum(pt.ci_low, 3)}, ${fmtNum(pt.ci_high, 3)}]</td>
                  <td>${fmtNum(res.effect_size.cohens_dz, 3)}</td>
                </tr>
              </tbody>
            </table>
          </div>
          <div class="magic-helper">
            <strong>💡 統計魔法小精靈：</strong>
            成對前後差異為 ${fmtNum(pt.mean_diff, 3)}，<strong>t = ${fmtNum(pt.t, 3)}，p = ${pt.p < 0.001 ? "< 0.001" : fmtNum(pt.p, 4)}</strong>（${pt.p < 0.05 ? "前後測達顯著變化" : "前後測未達顯著變化"}）。無母數 Wilcoxon 符號等級檢定 p = ${res.wilcoxon.p !== null ? (res.wilcoxon.p < 0.001 ? "< 0.001" : fmtNum(res.wilcoxon.p, 4)) : "-"}。
          </div>
        </div>`;
    } else {
      const os = res.one_sample_t;
      html = `
        <div class="card card-accent-pink">
          <h3 class="card-title">⚖️ 單一樣本 t 檢定結果：${escHtml(res.var1)}（基準值 μ₀ = ${res.test_value}）</h3>
          <div class="table-scroll">
            <table class="data-table">
              <thead><tr><th>N</th><th>Mean ± SD</th><th>t 值</th><th>df</th><th>雙尾 p 值</th><th>與 μ₀ 差值</th><th>差值 95% CI</th><th>Cohen's d</th></tr></thead>
              <tbody>
                <tr>
                  <td>${res.summary.n}</td>
                  <td>${fmtNum(res.summary.mean, 3)} ± ${fmtNum(res.summary.sd, 3)}</td>
                  <td><strong>${fmtNum(os.t, 4)}</strong></td>
                  <td>${fmtNum(os.df, 0)}</td>
                  <td>${fmtP(os.p)}</td>
                  <td>${fmtNum(os.mean_diff, 3)}</td>
                  <td>[${fmtNum(os.ci_low, 3)}, ${fmtNum(os.ci_high, 3)}]</td>
                  <td>${fmtNum(res.effect_size.cohens_d, 3)}</td>
                </tr>
              </tbody>
            </table>
          </div>
        </div>`;
    }

    area.innerHTML = html;
    $("btnPlotTtest").classList.remove("hidden");
  } catch (err) {
    area.innerHTML = `<div class="alert-box alert-error">⚠️ ${escHtml(err.message)}</div>`;
  }
}

async function handleRunAnova() {
  const area = $("anovaResultArea");
  try {
    const res = await callPython("run_anova", {
      dep_var: $("anovaDepVar").value,
      factor_var: $("anovaFactorVar").value,
      missing_mode: $("missingModeSelect").value,
    });
    const bt = res.anova_table.between;
    const wt = res.anova_table.within;
    const tt = res.anova_table.total;

    area.innerHTML = `
      <div class="card card-accent-gold">
        <h3 class="card-title">🎯 單因子 ANOVA 結果：${escHtml(res.dep_var)} 依 ${escHtml(res.factor_var)}</h3>
        <div class="table-scroll" style="margin-bottom:14px;">
          <table class="data-table">
            <thead><tr><th>組別</th><th>N</th><th>Mean ± SD</th><th>SE</th><th>Mean 95% CI</th><th>Min ~ Max</th></tr></thead>
            <tbody>
              ${res.groups.map((g) => `<tr><td><strong>${escHtml(g.name)}</strong></td><td>${g.n}</td><td>${fmtNum(g.mean, 3)} ± ${fmtNum(g.sd, 3)}</td><td>${fmtNum(g.se, 3)}</td><td>[${fmtNum(g.ci_low, 3)}, ${fmtNum(g.ci_high, 3)}]</td><td>${fmtNum(g.min, 2)} ~ ${fmtNum(g.max, 2)}</td></tr>`).join("")}
            </tbody>
          </table>
        </div>

        <div class="table-scroll" style="margin-bottom:14px;">
          <table class="data-table">
            <thead><tr><th>變異來源</th><th>平方和 (SS)</th><th>自由度 (df)</th><th>均方 (MS)</th><th>F 值</th><th>p 值</th></tr></thead>
            <tbody>
              <tr><td><strong>組間 (Between)</strong></td><td>${fmtNum(bt.ss, 3)}</td><td>${bt.df}</td><td>${fmtNum(bt.ms, 3)}</td><td><strong>${fmtNum(bt.f, 4)}</strong></td><td>${fmtP(bt.p)}</td></tr>
              <tr><td><strong>組內 (Within)</strong></td><td>${fmtNum(wt.ss, 3)}</td><td>${wt.df}</td><td>${fmtNum(wt.ms, 3)}</td><td>-</td><td>-</td></tr>
              <tr><td><strong>總和 (Total)</strong></td><td>${fmtNum(tt.ss, 3)}</td><td>${tt.df}</td><td>-</td><td>-</td><td>-</td></tr>
            </tbody>
          </table>
        </div>

        ${
          res.tukey_hsd.length
            ? `<h4 style="margin:12px 0 8px;">📌 Tukey HSD 事後多重比較 (Post-hoc)</h4>
               <div class="table-scroll">
                 <table class="data-table">
                   <thead><tr><th>比較組別</th><th>均數差 (A − B)</th><th>95% CI</th><th>校正 p 值</th><th>結論</th></tr></thead>
                   <tbody>
                     ${res.tukey_hsd
                       .map(
                         (tk) => `<tr>
                           <td><strong>${escHtml(tk.group_a)} vs ${escHtml(tk.group_b)}</strong></td>
                           <td>${fmtNum(tk.mean_diff, 3)}</td>
                           <td>[${fmtNum(tk.ci_low, 3)}, ${fmtNum(tk.ci_high, 3)}]</td>
                           <td>${fmtP(tk.p_adj)}</td>
                           <td>${tk.significant ? '<span class="badge badge-danger">顯著差異</span>' : '<span class="badge badge-ok">無顯著差異</span>'}</td>
                         </tr>`
                       )
                       .join("")}
                   </tbody>
                 </table>
               </div>`
            : ""
        }

        <div class="magic-helper">
          <strong>💡 統計魔法小精靈：</strong>
          Levene 變異數齊性 p = ${fmtNum(res.levene.p, 4)}（${res.levene.equal_var_suggested ? "符合齊性假設" : "變異數不齊，可參考 Welch ANOVA"}）；經典 ANOVA <strong>F(${bt.df}, ${wt.df}) = ${fmtNum(bt.f, 3)}，p = ${bt.p < 0.001 ? "< 0.001" : fmtNum(bt.p, 4)}</strong>，效果量 η² = ${fmtNum(res.effect_size.eta_sq, 3)}（ω² = ${fmtNum(res.effect_size.omega_sq, 3)}）。Welch ANOVA F = ${fmtNum(res.welch_anova.f, 3)}（p = ${res.welch_anova.p < 0.001 ? "< 0.001" : fmtNum(res.welch_anova.p, 4)}）；無母數 Kruskal-Wallis H = ${fmtNum(res.kruskal_wallis.h, 3)}（p = ${res.kruskal_wallis.p < 0.001 ? "< 0.001" : fmtNum(res.kruskal_wallis.p, 4)}）。
        </div>
      </div>`;
    $("btnPlotAnova").classList.remove("hidden");
  } catch (err) {
    area.innerHTML = `<div class="alert-box alert-error">⚠️ ${escHtml(err.message)}</div>`;
  }
}

async function handleRunChisq() {
  const area = $("chisqResultArea");
  try {
    const res = await callPython("run_chisq", {
      row_var: $("chisqRowVar").value,
      col_var: $("chisqColVar").value,
      missing_mode: $("missingModeSelect").value,
    });
    const t = res.tests;
    area.innerHTML = `
      <div class="card card-accent-mint">
        <h3 class="card-title">🧩 列聯表與卡方檢定：${escHtml(res.row_var)} × ${escHtml(res.col_var)}（總 N = ${res.n_total}）</h3>
        <div class="table-scroll" style="margin-bottom:14px;">
          <table class="data-table">
            <thead>
              <tr><th>${escHtml(res.row_var)} \\ ${escHtml(res.col_var)}</th>${res.col_labels.map((c) => `<th>${escHtml(c)}</th>`).join("")}<th>列總計</th></tr>
            </thead>
            <tbody>
              ${res.rows
                .map(
                  (r) => `<tr>
                    <td><strong>${escHtml(r.row_name)}</strong></td>
                    ${r.cells
                      .map(
                        (c) => `<td><strong>${c.observed}</strong> <small style="color:var(--text-muted);">(期望 ${fmtNum(c.expected, 1)} / 列 ${fmtNum(c.row_pct, 1)}%)</small></td>`
                      )
                      .join("")}
                    <td><strong>${r.row_total}</strong></td>
                  </tr>`
                )
                .join("")}
              <tr style="background:#f3f7ff;">
                <td><strong>欄總計</strong></td>
                ${res.col_totals.map((ct) => `<td><strong>${ct}</strong></td>`).join("")}
                <td><strong>${res.n_total}</strong></td>
              </tr>
            </tbody>
          </table>
        </div>

        <div class="table-scroll">
          <table class="data-table">
            <thead><tr><th>檢定項目</th><th>統計量</th><th>df</th><th>雙尾 p 值</th><th>備註</th></tr></thead>
            <tbody>
              <tr><td><strong>Pearson 卡方 (Chi-Square)</strong></td><td>${fmtNum(t.pearson.chi2, 4)}</td><td>${t.pearson.df}</td><td>${fmtP(t.pearson.p)}</td><td>同 SPSS 預設 Pearson Chi-Square</td></tr>
              ${t.yates ? `<tr><td><strong>連續性校正 (Yates' Correction)</strong></td><td>${fmtNum(t.yates.chi2, 4)}</td><td>1</td><td>${fmtP(t.yates.p)}</td><td>2×2 列聯表專用保守校正</td></tr>` : ""}
              <tr><td><strong>概似比 (Likelihood Ratio)</strong></td><td>${fmtNum(t.likelihood_ratio.g2, 4)}</td><td>${t.likelihood_ratio.df}</td><td>${fmtP(t.likelihood_ratio.p)}</td><td>G² 檢定</td></tr>
              ${t.fisher ? `<tr><td><strong>Fisher 精確檢定 (Fisher's Exact)</strong></td><td>OR = ${fmtNum(t.fisher.odds_ratio, 3)}</td><td>-</td><td>${fmtP(t.fisher.p)}</td><td>小樣本 / 期望次數 &lt; 5 時建議採用</td></tr>` : ""}
            </tbody>
          </table>
        </div>

        <div class="magic-helper">
          <strong>💡 統計魔法小精靈：</strong>
          共有 <strong>${res.assumption.cells_lt_5} 格 (${fmtNum(res.assumption.pct_lt_5, 1)}%)</strong> 的期望次數小於 5（最小期望次數 = ${fmtNum(res.assumption.min_expected, 2)}）。
          ${res.assumption.warning ? "⚠️ 超過 20% 儲存格期望次數 &lt; 5，建議改採 <strong>Fisher 精確檢定</strong>！" : "✅ 期望次數符合卡方檢定假設。"}
          關聯強度效果量：Cramér's V = <strong>${fmtNum(res.effect_size.cramers_v, 3)}</strong>${res.effect_size.phi !== null ? `、Phi (φ) = <strong>${fmtNum(res.effect_size.phi, 3)}</strong>` : ""}。
        </div>
      </div>`;
    $("btnPlotChisq").classList.remove("hidden");
  } catch (err) {
    area.innerHTML = `<div class="alert-box alert-error">⚠️ ${escHtml(err.message)}</div>`;
  }
}

async function handleRunCorr() {
  const area = $("corrResultArea");
  try {
    const vars = getCheckedValues("corrNumChips");
    if (vars.length < 2) throw new Error("相關分析請至少勾選 2 個數值變數。");
    const method = $("corrMethod").value;
    const res = await callPython("run_correlation", {
      vars,
      method,
      missing_mode: $("missingModeSelect").value,
    });

    const buildMatrix = (title, mat, pMat, symbol) => `
      <h4 style="margin:14px 0 8px;">${title}</h4>
      <div class="table-scroll">
        <table class="data-table">
          <thead><tr><th>變數</th>${res.vars.map((v) => `<th>${escHtml(v)}</th>`).join("")}</tr></thead>
          <tbody>
            ${res.vars
              .map(
                (v, i) => `<tr>
                  <td><strong>${escHtml(v)}</strong></td>
                  ${res.vars
                    .map((_, j) => {
                      if (i === j) return `<td style="background:#f3f7ff;"><strong>1.000</strong></td>`;
                      const val = mat[i][j];
                      const pv = pMat[i][j];
                      return `<td><strong>${symbol}=${fmtNum(val, 3)}</strong><br><small>p=${pv !== null && pv < 0.001 ? "&lt;0.001" : fmtNum(pv, 4)}</small></td>`;
                    })
                    .join("")}
                </tr>`
              )
              .join("")}
          </tbody>
        </table>
      </div>`;

    area.innerHTML = `
      <div class="card card-accent-violet">
        <h3 class="card-title">🔗 相關分析結果（兩兩配對明細與相關矩陣）</h3>
        <div class="table-scroll">
          <table class="data-table">
            <thead>
              <tr><th>變數配對</th><th>N</th><th>Pearson r (95% CI)</th><th>Pearson p</th><th>Spearman ρ</th><th>Spearman p</th></tr>
            </thead>
            <tbody>
              ${res.pairs
                .map(
                  (p) => `<tr>
                    <td><strong>${escHtml(p.var1)} × ${escHtml(p.var2)}</strong></td>
                    <td>${p.n}</td>
                    <td><strong>${fmtNum(p.pearson_r, 3)}</strong> <small>[${fmtNum(p.pearson_ci_low, 3)}, ${fmtNum(p.pearson_ci_high, 3)}]</small></td>
                    <td>${fmtP(p.pearson_p)}</td>
                    <td><strong>${fmtNum(p.spearman_rho, 3)}</strong></td>
                    <td>${fmtP(p.spearman_p)}</td>
                  </tr>`
                )
                .join("")}
            </tbody>
          </table>
        </div>
        ${method !== "spearman" ? buildMatrix("📌 Pearson 相關係數矩陣", res.pearson_matrix, res.pearson_p_matrix, "r") : ""}
        ${method !== "pearson" ? buildMatrix("📌 Spearman 等級相關矩陣", res.spearman_matrix, res.spearman_p_matrix, "ρ") : ""}
      </div>`;
    $("btnPlotCorr").classList.remove("hidden");
  } catch (err) {
    area.innerHTML = `<div class="alert-box alert-error">⚠️ ${escHtml(err.message)}</div>`;
  }
}

/* ==================== SEABORN PLOT STUDIO ==================== */
function syncPlotFieldVisibility() {
  const pt = $("plotType").value;
  const isMulti = pt === "corr_heatmap";
  const isHist = pt === "hist_kde";
  const isBar = pt === "bar_ci";
  const isCat = pt === "cat_grouped" || pt === "cat_stacked" || pt === "crosstab_heatmap";
  const isScatter = pt === "scatter_reg";
  const isPaired = pt === "paired_lines";

  $("plotMultiVarsWrap").classList.toggle("hidden", !isMulti);
  $("plotXWrap").classList.toggle("hidden", isMulti || isHist);
  $("plotYWrap").classList.toggle("hidden", isMulti || isCat);
  $("plotHueWrap").classList.toggle("hidden", !(isHist || isCat));
  $("plotErrWrap").classList.toggle("hidden", !isBar);

  // Friendly labels
  $("plotXWrap").querySelector("label").textContent = isPaired
    ? "前測變數 (X)"
    : isScatter
    ? "X 軸數值變數"
    : isCat
    ? "列變數 (X 軸類別)"
    : "分組變數 (X 軸)";
  $("plotYWrap").querySelector("label").textContent = isPaired
    ? "後測變數 (Y)"
    : isHist
    ? "分析數值變數"
    : "Y 軸數值變數";
  $("plotHueWrap").querySelector("label").textContent = isCat ? "分層變數 (Hue 類別)" : "分組色彩 (Hue，選填)";

  $("plotShowPoints").closest("label").classList.toggle("hidden", !(pt === "box_strip" || pt === "violin_box" || pt === "bar_ci"));
  $("plotShowSig").closest("label").classList.toggle("hidden", isMulti || isHist || isCat);
}

async function renderPlot() {
  const stage = $("plotStage");
  const errArea = $("plotErrorArea");
  errArea.innerHTML = "";
  const pt = $("plotType").value;
  const fontFamily = $("plotFontFamily").value;

  try {
    if ((fontFamily === "Noto Sans TC" || fontFamily === "Noto Serif TC") && !appState.loadedFonts.has(fontFamily)) {
      stage.innerHTML = `<p style="color:var(--royal-violet); font-weight:700;">⏳ 正在下載並載入「${escHtml(fontFamily)}」字型，請稍候...</p>`;
      await fetchFontIntoPyodide(fontFamily);
    }

    const numVal = (id) => {
      const s = $(id).value.trim();
      return s === "" ? null : Number(s);
    };

    const cfg = {
      plot_type: pt,
      x_var: $("plotXVar").value,
      y_var: $("plotYVar").value,
      hue_var: $("plotHueVar").value || null,
      vars_list: getCheckedValues("plotMultiChips"),
      corr_method: $("corrMethod") ? $("corrMethod").value : "pearson",
      missing_mode: $("missingModeSelect").value,
      sns_style: $("plotSnsStyle").value,
      font_family: fontFamily,
      title_size: Number($("plotTitleSize").value || 15),
      label_size: Number($("plotLabelSize").value || 12),
      tick_size: Number($("plotTickSize").value || 10),
      legend_size: Number($("plotLegendSize").value || 10),
      title: $("plotTitleText").value,
      xlabel: $("plotXLabel").value,
      ylabel: $("plotYLabel").value,
      xmin: numVal("plotXMin"),
      xmax: numVal("plotXMax"),
      ymin: numVal("plotYMin"),
      ymax: numVal("plotYMax"),
      x_step: numVal("plotXStep"),
      y_step: numVal("plotYStep"),
      x_tick_rot: Number($("plotXRot").value || 0),
      show_grid: $("plotShowGrid").checked,
      show_legend: $("plotShowLegend").checked,
      show_points: $("plotShowPoints").checked,
      show_sig: $("plotShowSig").checked,
      error_mode: $("plotErrMode").value,
      palette: $("plotPalette").value,
      cmap: $("plotCmap").value,
      single_color: $("plotUseSingleColor").checked ? $("plotSingleColor").value : null,
      alpha: Number($("plotAlpha").value || 0.85),
      fig_width: Number($("plotWidth").value || 7.5),
      fig_height: Number($("plotHeight").value || 5.2),
      dpi: Number($("plotDpi").value || 300),
      transparent_bg: $("plotTransparent").checked,
    };

    stage.innerHTML = `<p style="color:var(--sky-blue); font-weight:700;">🎨 Seaborn 正在繪製高畫質向量圖...</p>`;
    const res = await callPython("render_seaborn_plot", cfg);
    stage.innerHTML = res.svg;
    appState.lastPlotSvg = res.svg;
    appState.lastPlotPngB64 = res.png_base64;
    appState.lastPlotMeta = { pt, dpi: res.dpi };
    $("btnDownloadPng").disabled = false;
    $("btnDownloadSvg").disabled = false;
  } catch (err) {
    errArea.innerHTML = `<div class="alert-box alert-error">⚠️ 繪圖失敗：${escHtml(err.message)}</div>`;
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function sendToPlotStudio(opts) {
  switchMainTab("plot");
  $("plotType").value = opts.plotType;
  syncPlotFieldVisibility();
  if (opts.xVar) $("plotXVar").value = opts.xVar;
  if (opts.yVar) $("plotYVar").value = opts.yVar;
  if (opts.hueVar !== undefined) $("plotHueVar").value = opts.hueVar || "";
  if (opts.varsList) {
    $("plotMultiChips").querySelectorAll("input").forEach((cb) => {
      cb.checked = opts.varsList.includes(cb.value);
      cb.closest(".chip-check").classList.toggle("checked", cb.checked);
    });
  }
  renderPlot();
}

/* ==================== EVENT WIRING ==================== */
function initCursorTamagotchi() {
  const pet = $("cursorTama");
  const sprite = $("cursorTamaSprite");
  if (!pet || !sprite) return;
  if (window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  let targetX = window.innerWidth * 0.14;
  let targetY = window.innerHeight * 0.55;
  let curX = targetX;
  let curY = targetY;
  let facingRight = true;
  let lastStepAt = 0;
  let stepToggle = false;

  window.addEventListener(
    "mousemove",
    (e) => {
      targetX = e.clientX - 26;
      targetY = e.clientY - 26;
    },
    { passive: true }
  );

  function tick(now) {
    const dx = targetX - curX;
    const dy = targetY - curY;
    const dist = Math.hypot(dx, dy);

    if (dist > 4) {
      curX += dx * 0.085;
      curY += dy * 0.085;
      if (Math.abs(dx) > 1.2) facingRight = dx >= 0;
      if (now - lastStepAt > 130) {
        stepToggle = !stepToggle;
        pet.classList.toggle("step-b", stepToggle);
        lastStepAt = now;
      }
    } else {
      pet.classList.remove("step-b");
    }

    const bobY = dist > 4 ? (stepToggle ? -4 : 0) : Math.sin(now / 320) * 3;
    pet.style.transform = `translate3d(${curX.toFixed(1)}px, ${(curY + bobY).toFixed(1)}px, 0)`;
    sprite.style.transform = facingRight ? "scaleX(1)" : "scaleX(-1)";
    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
}

window.addEventListener("DOMContentLoaded", () => {
  initPyodideEngine();
  initCursorTamagotchi();

  $("btnLoadDemo").addEventListener("click", loadDemoDataset);
  $("btnLoadDemo2").addEventListener("click", loadDemoDataset);
  $("btnPickFile").addEventListener("click", () => $("fileInput").click());
  $("fileInput").addEventListener("change", (e) => handleFileUpload(e.target.files[0]));
  $("sheetSelect").addEventListener("change", (e) => handleSheetSelect(e.target.value));
  $("btnReapplyClean").addEventListener("click", runCleaningPipeline);

  const dz = $("dropzone");
  dz.addEventListener("dragover", (e) => {
    e.preventDefault();
    dz.classList.add("dragover");
  });
  dz.addEventListener("dragleave", () => dz.classList.remove("dragover"));
  dz.addEventListener("drop", (e) => {
    e.preventDefault();
    dz.classList.remove("dragover");
    if (e.dataTransfer.files.length) handleFileUpload(e.dataTransfer.files[0]);
  });

  $("ttestMode").addEventListener("change", syncTtestModeUI);
  $("ttestGroupVar").addEventListener("change", updateTtestGroupLevels);

  $("btnRunDesc").addEventListener("click", handleRunDescriptive);
  $("btnRunTtest").addEventListener("click", handleRunTtest);
  $("btnRunAnova").addEventListener("click", handleRunAnova);
  $("btnRunChisq").addEventListener("click", handleRunChisq);
  $("btnRunCorr").addEventListener("click", handleRunCorr);

  $("btnPlotDesc").addEventListener("click", () => {
    const nums = getCheckedValues("descNumChips");
    const grp = $("descGroupVar").value;
    sendToPlotStudio({ plotType: grp ? "box_strip" : "hist_kde", xVar: grp, yVar: nums[0], hueVar: grp });
  });
  $("btnPlotTtest").addEventListener("click", () => {
    const mode = $("ttestMode").value;
    if (mode === "paired") {
      sendToPlotStudio({ plotType: "paired_lines", xVar: $("ttestDepVar").value, yVar: $("ttestVar2").value });
    } else if (mode === "independent") {
      sendToPlotStudio({ plotType: "box_strip", xVar: $("ttestGroupVar").value, yVar: $("ttestDepVar").value });
    } else {
      sendToPlotStudio({ plotType: "hist_kde", yVar: $("ttestDepVar").value });
    }
  });
  $("btnPlotAnova").addEventListener("click", () => {
    sendToPlotStudio({ plotType: "bar_ci", xVar: $("anovaFactorVar").value, yVar: $("anovaDepVar").value });
  });
  $("btnPlotChisq").addEventListener("click", () => {
    sendToPlotStudio({ plotType: "cat_grouped", xVar: $("chisqRowVar").value, hueVar: $("chisqColVar").value });
  });
  $("btnPlotCorr").addEventListener("click", () => {
    const vars = getCheckedValues("corrNumChips");
    sendToPlotStudio({
      plotType: vars.length === 2 ? "scatter_reg" : "corr_heatmap",
      xVar: vars[0],
      yVar: vars[1],
      varsList: vars,
    });
  });

  $("plotType").addEventListener("change", () => {
    syncPlotFieldVisibility();
    renderPlot();
  });
  $("plotAlpha").addEventListener("input", () => {
    $("alphaValLbl").textContent = $("plotAlpha").value;
  });
  $("btnRenderPlot").addEventListener("click", renderPlot);

  $("btnDownloadSvg").addEventListener("click", () => {
    if (!appState.lastPlotSvg) return;
    const blob = new Blob([appState.lastPlotSvg], { type: "image/svg+xml;charset=utf-8" });
    downloadBlob(blob, `biostat_${appState.lastPlotMeta.pt || "plot"}.svg`);
  });

  $("btnDownloadPng").addEventListener("click", () => {
    if (!appState.lastPlotPngB64) return;
    const bin = atob(appState.lastPlotPngB64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: "image/png" });
    downloadBlob(blob, `biostat_${appState.lastPlotMeta.pt || "plot"}_${appState.lastPlotMeta.dpi || 300}dpi.png`);
  });
});
