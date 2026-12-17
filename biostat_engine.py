"""
BioStat Magic Park — Python Statistical & Seaborn Plotting Engine
Runs identically in Pyodide (browser WebAssembly) and standard CPython (local testing).
Statistical conventions align with SPSS / GraphPad Prism / R / SciPy.
"""

from __future__ import annotations

import base64
import io
import json
import math
import os
import re
from typing import Any, Dict, List, Optional, Tuple

import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
import matplotlib.font_manager as fm
import matplotlib.ticker as ticker
import numpy as np
import pandas as pd
import seaborn as sns
from scipy import stats

# Global in-memory dataset state
STATE: Dict[str, Any] = {
    "raw_df": None,
    "clean_df": None,
    "col_meta": [],
    "false_cells": [],
    "registered_fonts": {},
}

MISSING_TOKENS = {
    "",
    "na",
    "n/a",
    "nan",
    "null",
    "none",
    "nil",
    "-",
    "--",
    ".",
    "?",
    "#n/a",
    "#value!",
    "#div/0!",
    "#ref!",
    "#name?",
    "missing",
    "unknown",
    "unk",
    "不詳",
    "無",
    "缺",
    "缺失",
    "遺漏",
}

DISNEY_MAGIC_PALETTE = [
    "#1e6bff",  # Royal Castle Blue
    "#ff4d8d",  # Parade Coral Pink
    "#ffb703",  # Magic Star Gold
    "#06d6a0",  # Mint Emerald
    "#7b2cbf",  # Enchanted Violet
    "#00b4d8",  # Sky Lagoon Cyan
    "#fb5607",  # Tangerine Spark
    "#e63946",  # Ruby Ribbon
]


def _safe_float(v: Any) -> Optional[float]:
    if v is None:
        return None
    if isinstance(v, (int, float, np.number)):
        f = float(v)
        return None if (math.isnan(f) or math.isinf(f)) else f
    s = str(v).strip()
    if s.lower() in MISSING_TOKENS:
        return None
    s_clean = s.replace(",", "")
    try:
        f = float(s_clean)
        return None if (math.isnan(f) or math.isinf(f)) else f
    except ValueError:
        return None


def _is_missing_token(v: Any) -> bool:
    if v is None:
        return True
    if isinstance(v, float) and math.isnan(v):
        return True
    s = str(v).strip().lower()
    return s in MISSING_TOKENS


def _clean_json_val(v: Any) -> Any:
    if v is None:
        return None
    if isinstance(v, (bool, np.bool_)):
        return bool(v)
    if isinstance(v, (int, np.integer)):
        return int(v)
    if isinstance(v, (float, np.floating)):
        f = float(v)
        if math.isnan(f) or math.isinf(f):
            return None
        return f
    if isinstance(v, dict):
        return {str(k): _clean_json_val(val) for k, val in v.items()}
    if isinstance(v, (list, tuple)):
        return [_clean_json_val(x) for x in v]
    return v


def register_font(font_path: str, alias: str = "Noto Sans TC") -> str:
    """Register a .ttf/.otf font file in Matplotlib and return its internal family name."""
    if not os.path.exists(font_path):
        raise FileNotFoundError(f"Font file not found: {font_path}")
    fm.fontManager.addfont(font_path)
    prop = fm.FontProperties(fname=font_path)
    name = prop.get_name()
    STATE["registered_fonts"][alias] = name
    return name


def _resolve_font_family(requested: str) -> List[str]:
    reg = STATE["registered_fonts"]
    if requested in reg:
        return [reg[requested], "DejaVu Sans"]
    if requested == "Noto Sans TC":
        for k, v in reg.items():
            if "Sans" in k:
                return [v, "DejaVu Sans"]
    if requested == "Noto Serif TC":
        for k, v in reg.items():
            if "Serif" in k:
                return [v, "DejaVu Serif"]
    fallback_cjk = [v for v in reg.values()]
    return [requested] + fallback_cjk + ["DejaVu Sans"]


def inspect_and_clean(payload_json: str) -> str:
    """
    Ingest raw headers + rows, auto-detect column types, flag missing & false data,
    apply optional range filters & outlier rules, and return cleaning report.
    """
    payload = json.loads(payload_json)
    headers: List[str] = [str(h).strip() or f"欄位_{i+1}" for i, h in enumerate(payload["headers"])]
    # Deduplicate headers cleanly
    seen: Dict[str, int] = {}
    unique_headers: List[str] = []
    for h in headers:
        if h in seen:
            seen[h] += 1
            unique_headers.append(f"{h}_{seen[h]}")
        else:
            seen[h] = 1
            unique_headers.append(h)

    rows: List[List[Any]] = payload["rows"]
    options: Dict[str, Any] = payload.get("options", {})
    type_overrides: Dict[str, str] = options.get("type_overrides", {})
    range_rules: Dict[str, Dict[str, Optional[float]]] = options.get("range_rules", {})
    outlier_method: str = options.get("outlier_method", "none")  # 'none', 'iqr', 'zscore'
    impute_method: str = options.get("impute_method", "none")  # 'none', 'mean', 'median', 'mode'

    raw_df = pd.DataFrame(rows, columns=unique_headers)
    STATE["raw_df"] = raw_df

    clean_data: Dict[str, List[Any]] = {}
    col_meta: List[Dict[str, Any]] = []
    false_cells: List[Dict[str, Any]] = []  # {row, col, raw, reason}

    n_rows = len(raw_df)
    for col in unique_headers:
        series = raw_df[col].tolist()
        non_missing_indices = [i for i, v in enumerate(series) if not _is_missing_token(v)]
        numeric_parsed = {i: _safe_float(series[i]) for i in non_missing_indices}
        valid_num_count = sum(1 for v in numeric_parsed.values() if v is not None)
        non_miss_count = len(non_missing_indices)

        # Auto-detect type
        if col in type_overrides and type_overrides[col] in ("numeric", "categorical"):
            inferred_type = type_overrides[col]
        else:
            if non_miss_count > 0 and (valid_num_count / non_miss_count) >= 0.70 and valid_num_count >= 2:
                inferred_type = "numeric"
            else:
                inferred_type = "categorical"

        missing_count = n_rows - non_miss_count
        false_count = 0
        out_of_range_count = 0
        outlier_count = 0
        false_samples: List[str] = []

        if inferred_type == "numeric":
            cleaned_col: List[Optional[float]] = [None] * n_rows
            rule = range_rules.get(col, {})
            rmin = rule.get("min")
            rmax = rule.get("max")

            for i in range(n_rows):
                raw_v = series[i]
                if _is_missing_token(raw_v):
                    cleaned_col[i] = np.nan
                    false_cells.append({"row": i, "col": col, "raw": "" if raw_v is None else str(raw_v), "reason": "missing"})
                    continue
                parsed = numeric_parsed.get(i)
                if parsed is None:
                    cleaned_col[i] = np.nan
                    false_count += 1
                    s_raw = str(raw_v).strip()
                    if len(false_samples) < 5 and s_raw not in false_samples:
                        false_samples.append(s_raw)
                    false_cells.append({"row": i, "col": col, "raw": s_raw, "reason": "false_type"})
                    continue
                if (rmin is not None and parsed < rmin) or (rmax is not None and parsed > rmax):
                    cleaned_col[i] = np.nan
                    out_of_range_count += 1
                    false_cells.append({"row": i, "col": col, "raw": str(raw_v), "reason": "out_of_range"})
                    continue
                cleaned_col[i] = parsed

            arr = pd.Series(cleaned_col, dtype="float64")

            # Optional outlier filtering
            if outlier_method in ("iqr", "zscore") and arr.dropna().shape[0] >= 4:
                valid_vals = arr.dropna()
                if outlier_method == "iqr":
                    q1 = valid_vals.quantile(0.25)
                    q3 = valid_vals.quantile(0.75)
                    iqr = q3 - q1
                    lo, hi = q1 - 1.5 * iqr, q3 + 1.5 * iqr
                    mask = (arr < lo) | (arr > hi)
                else:
                    sd = valid_vals.std(ddof=1)
                    if sd > 0:
                        z = (arr - valid_vals.mean()).abs() / sd
                        mask = z > 3.0
                    else:
                        mask = pd.Series(False, index=arr.index)
                for idx in arr[mask].index:
                    outlier_count += 1
                    false_cells.append({"row": int(idx), "col": col, "raw": str(arr.iloc[idx]), "reason": "outlier"})
                    arr.iloc[idx] = np.nan

            # Optional imputation
            if impute_method == "mean" and arr.dropna().shape[0] > 0:
                arr = arr.fillna(arr.mean())
            elif impute_method == "median" and arr.dropna().shape[0] > 0:
                arr = arr.fillna(arr.median())
            elif impute_method == "mode" and arr.dropna().shape[0] > 0:
                arr = arr.fillna(arr.mode().iloc[0])

            clean_data[col] = arr
            valid_series = arr.dropna()
            n_unique = int(valid_series.nunique())
            is_low_card = bool(n_unique <= 8 and np.all(np.mod(valid_series, 1) == 0)) if len(valid_series) > 0 else False
            is_id = bool(
                n_rows >= 5
                and len(valid_series) == n_rows
                and n_unique == n_rows
                and re.search(r"(^id$|_id$|^no\.?$|^編號|^序號|patient)", col, re.I)
            )
            col_meta.append({
                "name": col,
                "type": "numeric",
                "valid_n": int(len(valid_series)),
                "missing_n": int(missing_count),
                "false_n": int(false_count),
                "out_of_range_n": int(out_of_range_count),
                "outlier_n": int(outlier_count),
                "false_samples": false_samples,
                "unique_n": n_unique,
                "low_card_numeric": is_low_card,
                "is_id": is_id,
                "mean": float(valid_series.mean()) if len(valid_series) > 0 else None,
                "sd": float(valid_series.std(ddof=1)) if len(valid_series) > 1 else None,
                "min": float(valid_series.min()) if len(valid_series) > 0 else None,
                "max": float(valid_series.max()) if len(valid_series) > 0 else None,
            })
        else:
            cleaned_cat: List[Optional[str]] = [None] * n_rows
            for i in range(n_rows):
                raw_v = series[i]
                if _is_missing_token(raw_v):
                    cleaned_cat[i] = None
                    false_cells.append({"row": i, "col": col, "raw": "" if raw_v is None else str(raw_v), "reason": "missing"})
                else:
                    s_val = str(raw_v).strip()
                    cleaned_cat[i] = s_val
            s_cat = pd.Series(cleaned_cat, dtype="object")
            if impute_method == "mode" and s_cat.dropna().shape[0] > 0:
                s_cat = s_cat.fillna(s_cat.mode().iloc[0])
            clean_data[col] = s_cat
            valid_cat = s_cat.dropna()
            n_unique = int(valid_cat.nunique())
            is_id = bool(
                n_rows >= 5
                and len(valid_cat) == n_rows
                and n_unique == n_rows
                and re.search(r"(^id$|_id$|^no\.?$|^編號|^序號|patient)", col, re.I)
            )
            top_cats = [str(k) for k in valid_cat.value_counts().head(8).index.tolist()]
            col_meta.append({
                "name": col,
                "type": "categorical",
                "valid_n": int(len(valid_cat)),
                "missing_n": int(missing_count),
                "false_n": 0,
                "out_of_range_n": 0,
                "outlier_n": 0,
                "false_samples": [],
                "unique_n": n_unique,
                "low_card_numeric": False,
                "is_id": is_id,
                "categories": top_cats,
            })

    clean_df = pd.DataFrame(clean_data)
    STATE["clean_df"] = clean_df
    STATE["col_meta"] = col_meta
    STATE["false_cells"] = false_cells

    # Preview up to 100 rows
    preview_limit = min(100, n_rows)
    preview_rows = []
    for r in range(preview_limit):
        row_obj = {}
        for col in unique_headers:
            val = clean_df[col].iloc[r]
            if pd.isna(val):
                row_obj[col] = None
            elif isinstance(val, (float, np.floating)):
                row_obj[col] = round(float(val), 6) if not float(val).is_integer() else int(val)
            else:
                row_obj[col] = str(val)
        preview_rows.append(row_obj)

    return json.dumps(_clean_json_val({
        "n_rows": n_rows,
        "n_cols": len(unique_headers),
        "columns": col_meta,
        "false_cells": [fc for fc in false_cells if fc["row"] < preview_limit],
        "total_flagged": len(false_cells),
        "preview_rows": preview_rows,
    }))


def _get_clean_df() -> pd.DataFrame:
    df = STATE.get("clean_df")
    if df is None:
        raise ValueError("尚未載入任何資料，請先上傳 CSV / Excel 或載入範例資料。")
    return df


def _to_numeric_series(df: pd.DataFrame, col: str) -> pd.Series:
    return pd.to_numeric(df[col], errors="coerce")


def _to_cat_series(df: pd.DataFrame, col: str) -> pd.Series:
    s = df[col].copy()
    return s.where(~pd.isna(s), None).map(lambda x: None if x is None else (str(int(x)) if isinstance(x, float) and x.is_integer() else str(x)))


def _sig_stars(p: Optional[float]) -> str:
    if p is None or math.isnan(p):
        return "-"
    if p < 0.001:
        return "***"
    if p < 0.01:
        return "**"
    if p < 0.05:
        return "*"
    return "ns"


def _numeric_summary(arr: np.ndarray, total_rows: int) -> Dict[str, Any]:
    n = len(arr)
    missing = total_rows - n
    if n == 0:
        return {"n": 0, "missing": missing}
    mean = float(np.mean(arr))
    sd = float(np.std(arr, ddof=1)) if n > 1 else 0.0
    se = sd / math.sqrt(n) if n > 0 else 0.0
    if n > 1 and se > 0:
        t_crit = float(stats.t.ppf(0.975, df=n - 1))
        ci_low = mean - t_crit * se
        ci_high = mean + t_crit * se
    else:
        ci_low = mean if n == 1 else None
        ci_high = mean if n == 1 else None
    q1, median, q3 = [float(x) for x in np.percentile(arr, [25, 50, 75])]
    iqr = q3 - q1
    vmin = float(np.min(arr))
    vmax = float(np.max(arr))
    skew = float(stats.skew(arr, bias=False)) if n >= 3 and sd > 0 else None
    kurt = float(stats.kurtosis(arr, bias=False)) if n >= 4 and sd > 0 else None
    shapiro_w, shapiro_p = (None, None)
    if 3 <= n <= 5000 and sd > 0:
        sw = stats.shapiro(arr)
        shapiro_w = float(sw.statistic)
        shapiro_p = float(sw.pvalue)
    return {
        "n": n,
        "missing": int(missing),
        "mean": mean,
        "sd": sd,
        "se": se,
        "ci_low": ci_low,
        "ci_high": ci_high,
        "median": median,
        "q1": q1,
        "q3": q3,
        "iqr": iqr,
        "min": vmin,
        "max": vmax,
        "skewness": skew,
        "kurtosis": kurt,
        "shapiro_w": shapiro_w,
        "shapiro_p": shapiro_p,
    }


def run_descriptive(payload_json: str) -> str:
    payload = json.loads(payload_json)
    df = _get_clean_df()
    num_vars: List[str] = payload.get("num_vars", [])
    cat_vars: List[str] = payload.get("cat_vars", [])
    group_var: Optional[str] = payload.get("group_var") or None
    missing_mode: str = payload.get("missing_mode", "pairwise")

    work_df = df.copy()
    relevant_cols = list(dict.fromkeys(num_vars + cat_vars + ([group_var] if group_var else [])))
    if missing_mode == "listwise" and relevant_cols:
        work_df = work_df.dropna(subset=relevant_cols)

    numeric_results = []
    if num_vars:
        if group_var:
            g_series = _to_cat_series(work_df, group_var)
            groups = [g for g in pd.Series(g_series).dropna().unique().tolist()]
            for var in num_vars:
                num_s = _to_numeric_series(work_df, var)
                for grp in groups:
                    mask = g_series == grp
                    sub = num_s[mask]
                    valid = sub.dropna().to_numpy(dtype=float)
                    row = _numeric_summary(valid, int(mask.sum()))
                    row["variable"] = var
                    row["group"] = grp
                    numeric_results.append(row)
        else:
            for var in num_vars:
                sub = _to_numeric_series(work_df, var)
                valid = sub.dropna().to_numpy(dtype=float)
                row = _numeric_summary(valid, len(work_df))
                row["variable"] = var
                row["group"] = "全部樣本"
                numeric_results.append(row)

    cat_results = []
    for var in cat_vars:
        s = _to_cat_series(work_df, var)
        total_n = len(s)
        valid_s = s.dropna()
        valid_n = len(valid_s)
        counts = valid_s.value_counts()
        cum = 0.0
        rows = []
        for level, cnt in counts.items():
            cnt_i = int(cnt)
            pct_total = (cnt_i / total_n * 100.0) if total_n > 0 else 0.0
            pct_valid = (cnt_i / valid_n * 100.0) if valid_n > 0 else 0.0
            cum += pct_valid
            rows.append({
                "level": str(level),
                "count": cnt_i,
                "pct_total": pct_total,
                "pct_valid": pct_valid,
                "cum_pct": cum,
            })
        cat_results.append({
            "variable": var,
            "total_n": total_n,
            "valid_n": valid_n,
            "missing_n": total_n - valid_n,
            "rows": rows,
        })

    return json.dumps(_clean_json_val({
        "numeric": numeric_results,
        "categorical": cat_results,
        "missing_mode": missing_mode,
        "effective_rows": len(work_df),
    }))


def run_ttest(payload_json: str) -> str:
    payload = json.loads(payload_json)
    df = _get_clean_df()
    mode: str = payload["mode"]  # 'independent', 'paired', 'one_sample'
    missing_mode: str = payload.get("missing_mode", "pairwise")
    alpha: float = float(payload.get("alpha", 0.05))

    if mode == "independent":
        dep_var = payload["dep_var"]
        group_var = payload["group_var"]
        group_a = str(payload["group_a"])
        group_b = str(payload["group_b"])
        if group_a == group_b:
            raise ValueError("獨立樣本 t 檢定必須選擇兩個不同的組別。")

        work_df = df.dropna() if missing_mode == "listwise" else df
        num_s = _to_numeric_series(work_df, dep_var)
        cat_s = _to_cat_series(work_df, group_var)

        a_vals = num_s[cat_s == group_a].dropna().to_numpy(dtype=float)
        b_vals = num_s[cat_s == group_b].dropna().to_numpy(dtype=float)
        if len(a_vals) < 2 or len(b_vals) < 2:
            raise ValueError("每組至少需要 2 筆有效數值才能進行獨立樣本 t 檢定。")

        na, nb = len(a_vals), len(b_vals)
        ma, mb = float(np.mean(a_vals)), float(np.mean(b_vals))
        sda, sdb = float(np.std(a_vals, ddof=1)), float(np.std(b_vals, ddof=1))
        sea, seb = sda / math.sqrt(na), sdb / math.sqrt(nb)

        # Levene's test with center='mean' matches SPSS
        lev_f, lev_p = stats.levene(a_vals, b_vals, center="mean")

        # Student's t-test (equal variances assumed)
        t_stud, p_stud = stats.ttest_ind(a_vals, b_vals, equal_var=True)
        df_stud = na + nb - 2
        mean_diff = ma - mb
        sp2 = (((na - 1) * (sda ** 2)) + ((nb - 1) * (sdb ** 2))) / df_stud
        sp = math.sqrt(sp2)
        se_stud = sp * math.sqrt(1.0 / na + 1.0 / nb)
        t_crit_stud = float(stats.t.ppf(1.0 - alpha / 2.0, df=df_stud))
        ci_stud = (mean_diff - t_crit_stud * se_stud, mean_diff + t_crit_stud * se_stud)

        # Welch's t-test (equal variances not assumed)
        t_welch, p_welch = stats.ttest_ind(a_vals, b_vals, equal_var=False)
        va, vb = (sda ** 2) / na, (sdb ** 2) / nb
        se_welch = math.sqrt(va + vb)
        df_welch = ((va + vb) ** 2) / (((va ** 2) / (na - 1)) + ((vb ** 2) / (nb - 1)))
        t_crit_welch = float(stats.t.ppf(1.0 - alpha / 2.0, df=df_welch))
        ci_welch = (mean_diff - t_crit_welch * se_welch, mean_diff + t_crit_welch * se_welch)

        cohens_d = mean_diff / sp if sp > 0 else 0.0
        # Hedges' g correction factor J
        j_corr = 1.0 - (3.0 / (4.0 * (na + nb) - 9.0))
        hedges_g = cohens_d * j_corr

        u_stat, u_p = stats.mannwhitneyu(a_vals, b_vals, alternative="two-sided")

        return json.dumps(_clean_json_val({
            "mode": "independent",
            "dep_var": dep_var,
            "group_var": group_var,
            "groups": [
                {"name": group_a, **_numeric_summary(a_vals, int((cat_s == group_a).sum()))},
                {"name": group_b, **_numeric_summary(b_vals, int((cat_s == group_b).sum()))},
            ],
            "levene": {"f": float(lev_f), "p": float(lev_p), "equal_var_suggested": bool(lev_p >= alpha)},
            "student": {
                "t": float(t_stud), "df": float(df_stud), "p": float(p_stud),
                "sig": _sig_stars(float(p_stud)),
                "mean_diff": mean_diff, "se_diff": se_stud,
                "ci_low": ci_stud[0], "ci_high": ci_stud[1],
            },
            "welch": {
                "t": float(t_welch), "df": float(df_welch), "p": float(p_welch),
                "sig": _sig_stars(float(p_welch)),
                "mean_diff": mean_diff, "se_diff": se_welch,
                "ci_low": ci_welch[0], "ci_high": ci_welch[1],
            },
            "effect_size": {"cohens_d": cohens_d, "hedges_g": hedges_g},
            "mann_whitney": {"u": float(u_stat), "p": float(u_p), "sig": _sig_stars(float(u_p))},
        }))

    elif mode == "paired":
        var1 = payload["var1"]
        var2 = payload["var2"]
        if var1 == var2:
            raise ValueError("成對樣本 t 檢定必須選擇兩個不同的變數（例如前測與後測）。")

        work_df = df.dropna() if missing_mode == "listwise" else df
        s1 = _to_numeric_series(work_df, var1)
        s2 = _to_numeric_series(work_df, var2)
        pair_df = pd.DataFrame({"v1": s1, "v2": s2}).dropna()
        if len(pair_df) < 2:
            raise ValueError("至少需要 2 對完整數值才能進行成對樣本 t 檢定。")

        x1 = pair_df["v1"].to_numpy(dtype=float)
        x2 = pair_df["v2"].to_numpy(dtype=float)
        diff = x1 - x2
        n = len(diff)
        df_p = n - 1
        mean_diff = float(np.mean(diff))
        sd_diff = float(np.std(diff, ddof=1))
        se_diff = sd_diff / math.sqrt(n)
        t_stat, p_val = stats.ttest_rel(x1, x2)
        t_crit = float(stats.t.ppf(1.0 - alpha / 2.0, df=df_p))
        ci_low = mean_diff - t_crit * se_diff
        ci_high = mean_diff + t_crit * se_diff
        cohens_dz = mean_diff / sd_diff if sd_diff > 0 else 0.0
        r_pair, p_pair = stats.pearsonr(x1, x2) if (np.std(x1) > 0 and np.std(x2) > 0) else (None, None)

        try:
            w_stat, w_p = stats.wilcoxon(x1, x2)
        except Exception:
            w_stat, w_p = None, None

        return json.dumps(_clean_json_val({
            "mode": "paired",
            "var1": var1,
            "var2": var2,
            "summary": [
                {"name": var1, **_numeric_summary(x1, len(work_df))},
                {"name": var2, **_numeric_summary(x2, len(work_df))},
                {"name": f"差值 ({var1} - {var2})", **_numeric_summary(diff, len(work_df))},
            ],
            "paired_corr": {"r": float(r_pair) if r_pair is not None else None, "p": float(p_pair) if p_pair is not None else None},
            "paired_t": {
                "t": float(t_stat), "df": float(df_p), "p": float(p_val),
                "sig": _sig_stars(float(p_val)),
                "mean_diff": mean_diff, "sd_diff": sd_diff, "se_diff": se_diff,
                "ci_low": ci_low, "ci_high": ci_high,
            },
            "effect_size": {"cohens_dz": cohens_dz},
            "wilcoxon": {
                "w": float(w_stat) if w_stat is not None else None,
                "p": float(w_p) if w_p is not None else None,
                "sig": _sig_stars(float(w_p)) if w_p is not None else "-",
            },
        }))

    elif mode == "one_sample":
        var1 = payload["var1"]
        test_value = float(payload.get("test_value", 0.0))
        work_df = df.dropna() if missing_mode == "listwise" else df
        x = _to_numeric_series(work_df, var1).dropna().to_numpy(dtype=float)
        if len(x) < 2:
            raise ValueError("至少需要 2 筆有效數值才能進行單一樣本 t 檢定。")
        n = len(x)
        df_1 = n - 1
        mean = float(np.mean(x))
        sd = float(np.std(x, ddof=1))
        se = sd / math.sqrt(n)
        mean_diff = mean - test_value
        t_stat, p_val = stats.ttest_1samp(x, popmean=test_value)
        t_crit = float(stats.t.ppf(1.0 - alpha / 2.0, df=df_1))
        ci_low = mean_diff - t_crit * se
        ci_high = mean_diff + t_crit * se
        cohens_d = mean_diff / sd if sd > 0 else 0.0

        return json.dumps(_clean_json_val({
            "mode": "one_sample",
            "var1": var1,
            "test_value": test_value,
            "summary": _numeric_summary(x, len(work_df)),
            "one_sample_t": {
                "t": float(t_stat), "df": float(df_1), "p": float(p_val),
                "sig": _sig_stars(float(p_val)),
                "mean_diff": mean_diff, "se": se,
                "ci_low": ci_low, "ci_high": ci_high,
            },
            "effect_size": {"cohens_d": cohens_d},
        }))

    raise ValueError(f"不支援的 t 檢定模式: {mode}")


def _welch_anova(arrays: List[np.ndarray]) -> Tuple[float, float, float, float]:
    """Welch's one-way ANOVA matching SPSS Welch / R oneway.test(var.equal=FALSE)."""
    k = len(arrays)
    ns = np.array([len(a) for a in arrays], dtype=float)
    means = np.array([np.mean(a) for a in arrays], dtype=float)
    vars_ = np.array([np.var(a, ddof=1) for a in arrays], dtype=float)
    if np.any(vars_ <= 0):
        return float("nan"), float(k - 1), float("nan"), float("nan")
    w = ns / vars_
    w_sum = np.sum(w)
    x_bar_w = np.sum(w * means) / w_sum
    num = np.sum(w * ((means - x_bar_w) ** 2)) / (k - 1)
    tmp = np.sum(((1.0 - w / w_sum) ** 2) / (ns - 1.0))
    denom = 1.0 + (2.0 * (k - 2) / ((k ** 2) - 1.0)) * tmp
    f_welch = float(num / denom)
    df1 = float(k - 1)
    df2 = float(((k ** 2) - 1.0) / (3.0 * tmp))
    p_welch = float(stats.f.sf(f_welch, df1, df2))
    return f_welch, df1, df2, p_welch


def run_anova(payload_json: str) -> str:
    payload = json.loads(payload_json)
    df = _get_clean_df()
    dep_var = payload["dep_var"]
    factor_var = payload["factor_var"]
    missing_mode: str = payload.get("missing_mode", "pairwise")
    alpha: float = float(payload.get("alpha", 0.05))

    work_df = df.dropna() if missing_mode == "listwise" else df
    sub_df = pd.DataFrame({
        "dep": _to_numeric_series(work_df, dep_var),
        "grp": _to_cat_series(work_df, factor_var),
    }).dropna()

    groups = []
    arrays = []
    group_summaries = []
    for grp_name, grp_df in sub_df.groupby("grp", sort=False):
        vals = grp_df["dep"].to_numpy(dtype=float)
        if len(vals) >= 1:
            groups.append(str(grp_name))
            arrays.append(vals)
            group_summaries.append({"name": str(grp_name), **_numeric_summary(vals, len(vals))})

    if len(arrays) < 2:
        raise ValueError("單因子 ANOVA 至少需要 2 個有效組別。")
    if any(len(a) < 2 for a in arrays):
        raise ValueError("ANOVA 每個組別至少需有 2 筆有效數值。")

    all_vals = np.concatenate(arrays)
    n_total = len(all_vals)
    k = len(arrays)
    grand_mean = float(np.mean(all_vals))

    ss_between = float(sum(len(a) * ((np.mean(a) - grand_mean) ** 2) for a in arrays))
    ss_within = float(sum(np.sum((a - np.mean(a)) ** 2) for a in arrays))
    ss_total = ss_between + ss_within
    df_between = k - 1
    df_within = n_total - k
    df_total = n_total - 1
    ms_between = ss_between / df_between
    ms_within = ss_within / df_within if df_within > 0 else 0.0
    f_stat, p_val = stats.f_oneway(*arrays)

    eta_sq = ss_between / ss_total if ss_total > 0 else 0.0
    omega_sq = ((ss_between - df_between * ms_within) / (ss_total + ms_within)) if (ss_total + ms_within) > 0 else 0.0
    omega_sq = max(0.0, omega_sq)

    lev_f, lev_p = stats.levene(*arrays, center="mean")
    f_w, df1_w, df2_w, p_w = _welch_anova(arrays)
    kw_h, kw_p = stats.kruskal(*arrays)

    # Tukey HSD post-hoc
    tukey_rows = []
    try:
        res = stats.tukey_hsd(*arrays)
        ci = res.confidence_interval(confidence_level=1.0 - alpha)
        for i in range(k):
            for j in range(i + 1, k):
                mean_diff = float(np.mean(arrays[i]) - np.mean(arrays[j]))
                p_adj = float(res.pvalue[i, j])
                tukey_rows.append({
                    "group_a": groups[i],
                    "group_b": groups[j],
                    "mean_diff": mean_diff,
                    "ci_low": float(ci.low[i, j]),
                    "ci_high": float(ci.high[i, j]),
                    "p_adj": p_adj,
                    "sig": _sig_stars(p_adj),
                    "significant": bool(p_adj < alpha),
                })
    except Exception:
        tukey_rows = []

    return json.dumps(_clean_json_val({
        "dep_var": dep_var,
        "factor_var": factor_var,
        "groups": group_summaries,
        "levene": {"f": float(lev_f), "p": float(lev_p), "equal_var_suggested": bool(lev_p >= alpha)},
        "anova_table": {
            "between": {"ss": ss_between, "df": df_between, "ms": ms_between, "f": float(f_stat), "p": float(p_val), "sig": _sig_stars(float(p_val))},
            "within": {"ss": ss_within, "df": df_within, "ms": ms_within},
            "total": {"ss": ss_total, "df": df_total},
        },
        "effect_size": {"eta_sq": eta_sq, "omega_sq": omega_sq},
        "welch_anova": {"f": f_w, "df1": df1_w, "df2": df2_w, "p": p_w, "sig": _sig_stars(p_w) if not math.isnan(p_w) else "-"},
        "kruskal_wallis": {"h": float(kw_h), "df": df_between, "p": float(kw_p), "sig": _sig_stars(float(kw_p))},
        "tukey_hsd": tukey_rows,
    }))


def run_chisq(payload_json: str) -> str:
    payload = json.loads(payload_json)
    df = _get_clean_df()
    row_var = payload["row_var"]
    col_var = payload["col_var"]
    missing_mode: str = payload.get("missing_mode", "pairwise")
    if row_var == col_var:
        raise ValueError("卡方檢定請選擇兩個不同的類別變數。")

    work_df = df.dropna() if missing_mode == "listwise" else df
    sub_df = pd.DataFrame({
        "row": _to_cat_series(work_df, row_var),
        "col": _to_cat_series(work_df, col_var),
    }).dropna()

    if len(sub_df) == 0:
        raise ValueError("沒有足夠的配對有效資料進行卡方檢定。")

    ct = pd.crosstab(sub_df["row"], sub_df["col"])
    if ct.shape[0] < 2 or ct.shape[1] < 2:
        raise ValueError("列聯表至少需要 2×2 維度（每個變數至少 2 個不同類別）。")

    obs = ct.to_numpy(dtype=float)
    n_total = float(obs.sum())
    chi2_p, p_pearson, dof, exp = stats.chi2_contingency(obs, correction=False)
    lr_stat, lr_p, _, _ = stats.chi2_contingency(obs, correction=False, lambda_="log-likelihood")

    is_2x2 = (ct.shape == (2, 2))
    yates_stat, yates_p, fisher_or, fisher_p = (None, None, None, None)
    if is_2x2:
        yates_stat, yates_p, _, _ = stats.chi2_contingency(obs, correction=True)
        fisher_res = stats.fisher_exact(obs, alternative="two-sided")
        fisher_or = float(fisher_res.statistic)
        fisher_p = float(fisher_res.pvalue)

    n_cells = obs.size
    cells_lt_5 = int(np.sum(exp < 5.0))
    pct_lt_5 = (cells_lt_5 / n_cells) * 100.0
    min_exp = float(np.min(exp))

    min_dim = min(ct.shape[0] - 1, ct.shape[1] - 1)
    cramers_v = math.sqrt(chi2_p / (n_total * min_dim)) if (n_total > 0 and min_dim > 0) else 0.0
    phi = math.sqrt(chi2_p / n_total) if (is_2x2 and n_total > 0) else None

    row_labels = [str(r) for r in ct.index.tolist()]
    col_labels = [str(c) for c in ct.columns.tolist()]
    row_totals = obs.sum(axis=1)
    col_totals = obs.sum(axis=0)

    cells = []
    for i, r_name in enumerate(row_labels):
        row_cells = []
        for j, c_name in enumerate(col_labels):
            o_val = int(obs[i, j])
            e_val = float(exp[i, j])
            row_cells.append({
                "observed": o_val,
                "expected": e_val,
                "row_pct": (o_val / row_totals[i] * 100.0) if row_totals[i] > 0 else 0.0,
                "col_pct": (o_val / col_totals[j] * 100.0) if col_totals[j] > 0 else 0.0,
                "total_pct": (o_val / n_total * 100.0) if n_total > 0 else 0.0,
            })
        cells.append({"row_name": r_name, "row_total": int(row_totals[i]), "cells": row_cells})

    return json.dumps(_clean_json_val({
        "row_var": row_var,
        "col_var": col_var,
        "n_total": int(n_total),
        "is_2x2": is_2x2,
        "col_labels": col_labels,
        "col_totals": [int(x) for x in col_totals],
        "rows": cells,
        "tests": {
            "pearson": {"chi2": float(chi2_p), "df": int(dof), "p": float(p_pearson), "sig": _sig_stars(float(p_pearson))},
            "yates": {"chi2": float(yates_stat), "df": 1, "p": float(yates_p), "sig": _sig_stars(float(yates_p))} if is_2x2 else None,
            "likelihood_ratio": {"g2": float(lr_stat), "df": int(dof), "p": float(lr_p), "sig": _sig_stars(float(lr_p))},
            "fisher": {"odds_ratio": fisher_or, "p": fisher_p, "sig": _sig_stars(fisher_p)} if is_2x2 else None,
        },
        "assumption": {
            "cells_lt_5": cells_lt_5,
            "n_cells": int(n_cells),
            "pct_lt_5": pct_lt_5,
            "min_expected": min_exp,
            "warning": bool(pct_lt_5 > 20.0 or min_exp < 1.0),
        },
        "effect_size": {"phi": phi, "cramers_v": cramers_v},
    }))


def run_correlation(payload_json: str) -> str:
    payload = json.loads(payload_json)
    df = _get_clean_df()
    vars_list: List[str] = payload.get("vars", [])
    method: str = payload.get("method", "both")  # 'pearson', 'spearman', 'both'
    missing_mode: str = payload.get("missing_mode", "pairwise")
    alpha: float = float(payload.get("alpha", 0.05))

    if len(vars_list) < 2:
        raise ValueError("相關分析至少需要選擇 2 個數值變數。")

    num_df = pd.DataFrame({v: _to_numeric_series(df, v) for v in vars_list})
    if missing_mode == "listwise":
        num_df = num_df.dropna()

    k = len(vars_list)
    pearson_mat = np.eye(k)
    pearson_p_mat = np.zeros((k, k))
    spearman_mat = np.eye(k)
    spearman_p_mat = np.zeros((k, k))
    n_mat = np.zeros((k, k), dtype=int)

    pairs = []
    z_crit = float(stats.norm.ppf(1.0 - alpha / 2.0))

    for i in range(k):
        n_mat[i, i] = int(num_df[vars_list[i]].dropna().shape[0])
        for j in range(i + 1, k):
            pair = num_df[[vars_list[i], vars_list[j]]].dropna()
            n_ij = len(pair)
            n_mat[i, j] = n_mat[j, i] = n_ij
            r_p, p_p, ci_lo, ci_hi = (None, None, None, None)
            r_s, p_s = (None, None)

            if n_ij >= 3:
                x = pair[vars_list[i]].to_numpy(dtype=float)
                y = pair[vars_list[j]].to_numpy(dtype=float)
                if np.std(x) > 0 and np.std(y) > 0:
                    r_p, p_p = stats.pearsonr(x, y)
                    r_p, p_p = float(r_p), float(p_p)
                    if n_ij > 3 and abs(r_p) < 0.9999999:
                        z = math.atanh(r_p)
                        se_z = 1.0 / math.sqrt(n_ij - 3)
                        ci_lo = math.tanh(z - z_crit * se_z)
                        ci_hi = math.tanh(z + z_crit * se_z)
                    r_s_res = stats.spearmanr(x, y)
                    r_s, p_s = float(r_s_res.statistic), float(r_s_res.pvalue)

            pearson_mat[i, j] = pearson_mat[j, i] = r_p if r_p is not None else np.nan
            pearson_p_mat[i, j] = pearson_p_mat[j, i] = p_p if p_p is not None else np.nan
            spearman_mat[i, j] = spearman_mat[j, i] = r_s if r_s is not None else np.nan
            spearman_p_mat[i, j] = spearman_p_mat[j, i] = p_s if p_s is not None else np.nan

            pairs.append({
                "var1": vars_list[i],
                "var2": vars_list[j],
                "n": n_ij,
                "pearson_r": r_p,
                "pearson_p": p_p,
                "pearson_sig": _sig_stars(p_p),
                "pearson_ci_low": ci_lo,
                "pearson_ci_high": ci_hi,
                "spearman_rho": r_s,
                "spearman_p": p_s,
                "spearman_sig": _sig_stars(p_s),
            })

    return json.dumps(_clean_json_val({
        "vars": vars_list,
        "method": method,
        "missing_mode": missing_mode,
        "n_matrix": n_mat.tolist(),
        "pearson_matrix": pearson_mat.tolist(),
        "pearson_p_matrix": pearson_p_mat.tolist(),
        "spearman_matrix": spearman_mat.tolist(),
        "spearman_p_matrix": spearman_p_mat.tolist(),
        "pairs": pairs,
    }))


def _get_palette(palette_name: str, n_colors: int, custom_color: Optional[str] = None) -> List[Any]:
    if custom_color:
        return [custom_color] * max(1, n_colors)
    if palette_name == "disney_magic":
        base = DISNEY_MAGIC_PALETTE
        return [base[i % len(base)] for i in range(max(1, n_colors))]
    return sns.color_palette(palette_name, n_colors=max(1, n_colors))


def _add_sig_bracket(ax: plt.Axes, x1: float, x2: float, y: float, h: float, text: str, fontsize: float) -> None:
    ax.plot([x1, x1, x2, x2], [y, y + h, y + h, y], lw=1.3, c="#22223b")
    ax.text((x1 + x2) * 0.5, y + h * 1.05, text, ha="center", va="bottom", color="#22223b", fontsize=fontsize, fontweight="bold")


def render_seaborn_plot(config_json: str) -> str:
    """
    Render a fully customizable Seaborn/Matplotlib figure and return both SVG and high-DPI PNG.
    """
    cfg = json.loads(config_json)
    df = _get_clean_df()

    plot_type: str = cfg.get("plot_type", "box_strip")
    x_var: Optional[str] = cfg.get("x_var") or None
    y_var: Optional[str] = cfg.get("y_var") or None
    hue_var: Optional[str] = cfg.get("hue_var") or None
    vars_list: List[str] = cfg.get("vars_list", [])
    corr_method: str = cfg.get("corr_method", "pearson")
    missing_mode: str = cfg.get("missing_mode", "pairwise")

    # Style & Fonts
    sns_style: str = cfg.get("sns_style", "whitegrid")
    font_family: str = cfg.get("font_family", "Noto Sans TC")
    title_size: float = float(cfg.get("title_size", 15))
    label_size: float = float(cfg.get("label_size", 12))
    tick_size: float = float(cfg.get("tick_size", 10))
    legend_size: float = float(cfg.get("legend_size", 10))

    # Palette & Geometry
    palette_name: str = cfg.get("palette", "disney_magic")
    cmap_name: str = cfg.get("cmap", "coolwarm")
    single_color: Optional[str] = cfg.get("single_color") or None
    alpha_val: float = float(cfg.get("alpha", 0.85))
    fig_w: float = float(cfg.get("fig_width", 7.5))
    fig_h: float = float(cfg.get("fig_height", 5.2))
    dpi: int = int(cfg.get("dpi", 300))
    transparent_bg: bool = bool(cfg.get("transparent_bg", False))

    # Axes / Labels / Ticks
    title_text: str = cfg.get("title", "")
    xlabel_text: str = cfg.get("xlabel", "")
    ylabel_text: str = cfg.get("ylabel", "")
    show_legend: bool = bool(cfg.get("show_legend", True))
    show_grid: bool = bool(cfg.get("show_grid", True))
    show_points: bool = bool(cfg.get("show_points", True))
    show_sig: bool = bool(cfg.get("show_sig", True))
    error_mode: str = cfg.get("error_mode", "sd")  # 'sd', 'se', 'ci'

    xmin = cfg.get("xmin")
    xmax = cfg.get("xmax")
    ymin = cfg.get("ymin")
    ymax = cfg.get("ymax")
    x_step = cfg.get("x_step")
    y_step = cfg.get("y_step")
    x_tick_rot: float = float(cfg.get("x_tick_rot", 0))

    sns.set_theme(style=sns_style)
    resolved_fonts = _resolve_font_family(font_family)
    plt.rcParams["font.family"] = "sans-serif"
    plt.rcParams["font.sans-serif"] = resolved_fonts
    plt.rcParams["axes.unicode_minus"] = False
    plt.rcParams["svg.fonttype"] = "path"  # Crisp vector glyphs in exported SVG

    work_df = df.dropna() if missing_mode == "listwise" else df.copy()
    fig, ax = plt.subplots(figsize=(fig_w, fig_h))
    if not transparent_bg:
        fig.patch.set_facecolor("#ffffff")
        ax.set_facecolor("#ffffff" if sns_style != "darkgrid" else "#EAEAF2")

    default_title = ""
    default_xlabel = x_var or ""
    default_ylabel = y_var or ""

    if plot_type == "hist_kde":
        target = y_var or x_var
        if not target:
            raise ValueError("請選擇要繪製直方圖的數值變數。")
        s = _to_numeric_series(work_df, target)
        plot_df = pd.DataFrame({target: s})
        if hue_var and hue_var != target:
            plot_df[hue_var] = _to_cat_series(work_df, hue_var)
        plot_df = plot_df.dropna()
        n_cats = plot_df[hue_var].nunique() if (hue_var and hue_var in plot_df) else 1
        pal = _get_palette(palette_name, n_cats, single_color if n_cats == 1 else None)
        sns.histplot(
            data=plot_df, x=target, hue=hue_var if (hue_var and hue_var in plot_df) else None,
            kde=True, palette=pal if (hue_var and hue_var in plot_df) else None,
            color=pal[0] if not (hue_var and hue_var in plot_df) else None,
            alpha=alpha_val, ax=ax,
        )
        default_title = f"{target} 分布直方圖與密度曲線"
        default_xlabel = target
        default_ylabel = "次數 (Count)"

    elif plot_type in ("box_strip", "violin_box", "bar_ci"):
        if not y_var:
            raise ValueError("請選擇 Y 軸數值變數。")
        cols = {"y": _to_numeric_series(work_df, y_var)}
        if x_var:
            cols["x"] = _to_cat_series(work_df, x_var)
        else:
            cols["x"] = pd.Series(["全部樣本"] * len(work_df), index=work_df.index)
        plot_df = pd.DataFrame(cols).dropna()
        if len(plot_df) == 0:
            raise ValueError("沒有足夠的有效資料可繪製圖表。")
        order = plot_df["x"].unique().tolist()
        pal = _get_palette(palette_name, len(order), single_color)

        if plot_type == "box_strip":
            sns.boxplot(data=plot_df, x="x", y="y", hue="x", order=order, palette=pal, legend=False, width=0.55,
                        boxprops={"alpha": alpha_val}, ax=ax)
            if show_points:
                sns.stripplot(data=plot_df, x="x", y="y", order=order, color="#2b2d42", alpha=0.55, size=4.5, jitter=0.18, ax=ax)
            default_title = f"{y_var} 依 {x_var or '樣本'} 分組箱型圖"
        elif plot_type == "violin_box":
            sns.violinplot(data=plot_df, x="x", y="y", hue="x", order=order, palette=pal, legend=False,
                           inner="box", alpha=alpha_val, ax=ax)
            if show_points:
                sns.stripplot(data=plot_df, x="x", y="y", order=order, color="#2b2d42", alpha=0.45, size=3.8, jitter=0.15, ax=ax)
            default_title = f"{y_var} 依 {x_var or '樣本'} 分組小提琴圖"
        else:
            eb = ("ci", 95) if error_mode == "ci" else ("se" if error_mode == "se" else "sd")
            sns.barplot(data=plot_df, x="x", y="y", hue="x", order=order, palette=pal, legend=False,
                        errorbar=eb, capsize=0.14, err_kws={"linewidth": 1.6}, alpha=alpha_val, ax=ax)
            if show_points:
                sns.stripplot(data=plot_df, x="x", y="y", order=order, color="#2b2d42", alpha=0.5, size=4.2, jitter=0.16, ax=ax)
            eb_label = "95% CI" if error_mode == "ci" else error_mode.upper()
            default_title = f"{y_var} 依 {x_var or '樣本'} 長條圖 (Mean ± {eb_label})"

        # Optional significance annotation when 2 groups (t-test) or >=3 groups (ANOVA + Tukey)
        if show_sig and len(order) >= 2:
            arrays = [plot_df.loc[plot_df["x"] == g, "y"].to_numpy(dtype=float) for g in order]
            if all(len(a) >= 2 for a in arrays):
                y_max_data = float(plot_df["y"].max())
                y_min_data = float(plot_df["y"].min())
                span = max(1e-6, y_max_data - y_min_data)
                step_h = span * 0.08
                cur_y = y_max_data + span * 0.06
                if len(order) == 2:
                    _, p_val = stats.ttest_ind(arrays[0], arrays[1], equal_var=False)
                    _add_sig_bracket(ax, 0, 1, cur_y, step_h * 0.45, f"{_sig_stars(float(p_val))} (p={p_val:.3g})", tick_size)
                    ax.set_ylim(top=cur_y + step_h * 1.45)
                elif len(order) <= 6:
                    try:
                        res = stats.tukey_hsd(*arrays)
                        sig_pairs = []
                        for i in range(len(order)):
                            for j in range(i + 1, len(order)):
                                pv = float(res.pvalue[i, j])
                                if pv < 0.05:
                                    sig_pairs.append((i, j, pv))
                        for i, j, pv in sig_pairs[:4]:
                            _add_sig_bracket(ax, i, j, cur_y, step_h * 0.4, _sig_stars(pv), tick_size)
                            cur_y += step_h * 1.15
                        if sig_pairs:
                            ax.set_ylim(top=cur_y + step_h * 0.6)
                    except Exception:
                        pass

        default_xlabel = x_var or "組別"
        default_ylabel = y_var

    elif plot_type == "paired_lines":
        if not x_var or not y_var:
            raise ValueError("成對比較圖請同時選擇前測變數 (X) 與後測變數 (Y)。")
        pair_df = pd.DataFrame({
            x_var: _to_numeric_series(work_df, x_var),
            y_var: _to_numeric_series(work_df, y_var),
        }).dropna()
        if len(pair_df) < 2:
            raise ValueError("成對資料不足。")
        long_df = pair_df.melt(var_name="Condition", value_name="Value")
        pal = _get_palette(palette_name, 2, single_color)
        sns.boxplot(data=long_df, x="Condition", y="Value", hue="Condition", palette=pal, legend=False,
                    width=0.42, boxprops={"alpha": alpha_val * 0.85}, ax=ax)
        for _, row in pair_df.iterrows():
            ax.plot([0, 1], [row[x_var], row[y_var]], color="#6c757d", alpha=0.4, linewidth=1.0, zorder=2)
        ax.scatter([0] * len(pair_df), pair_df[x_var], color=pal[0], edgecolor="#22223b", zorder=3, s=36)
        ax.scatter([1] * len(pair_df), pair_df[y_var], color=pal[1 % len(pal)], edgecolor="#22223b", zorder=3, s=36)
        if show_sig:
            _, p_val = stats.ttest_rel(pair_df[x_var], pair_df[y_var])
            ymax_d = float(long_df["Value"].max())
            span = max(1e-6, ymax_d - float(long_df["Value"].min()))
            _add_sig_bracket(ax, 0, 1, ymax_d + span * 0.06, span * 0.04, f"{_sig_stars(float(p_val))} (p={p_val:.3g})", tick_size)
            ax.set_ylim(top=ymax_d + span * 0.2)
        default_title = f"成對比較圖：{x_var} vs {y_var}"
        default_xlabel = "量測階段"
        default_ylabel = "數值"

    elif plot_type in ("cat_grouped", "cat_stacked", "crosstab_heatmap"):
        if not x_var or not hue_var:
            raise ValueError("類別比較圖請選擇列變數 (X) 與分層變數 (Hue)。")
        sub = pd.DataFrame({
            x_var: _to_cat_series(work_df, x_var),
            hue_var: _to_cat_series(work_df, hue_var),
        }).dropna()
        if len(sub) == 0:
            raise ValueError("沒有足夠的類別資料。")
        ct = pd.crosstab(sub[x_var], sub[hue_var])
        pal = _get_palette(palette_name, ct.shape[1], single_color)
        if plot_type == "cat_grouped":
            sns.countplot(data=sub, x=x_var, hue=hue_var, palette=pal, alpha=alpha_val, ax=ax)
            default_title = f"{x_var} × {hue_var} 分組長條圖"
            default_xlabel = x_var
            default_ylabel = "次數 (Count)"
        elif plot_type == "cat_stacked":
            pct = ct.div(ct.sum(axis=1), axis=0) * 100.0
            pct.plot(kind="bar", stacked=True, color=pal, alpha=alpha_val, edgecolor="#ffffff", linewidth=1.0, ax=ax)
            default_title = f"{x_var} × {hue_var} 堆疊百分比圖"
            default_xlabel = x_var
            default_ylabel = "百分比 (%)"
        else:
            sns.heatmap(ct, annot=True, fmt="d", cmap=cmap_name, linewidths=1.0, linecolor="#ffffff",
                        annot_kws={"size": legend_size}, ax=ax)
            default_title = f"{x_var} × {hue_var} 列聯表熱圖"
            default_xlabel = hue_var
            default_ylabel = x_var

    elif plot_type == "scatter_reg":
        if not x_var or not y_var:
            raise ValueError("散佈回歸圖請選擇 X 軸與 Y 軸數值變數。")
        pair = pd.DataFrame({
            x_var: _to_numeric_series(work_df, x_var),
            y_var: _to_numeric_series(work_df, y_var),
        }).dropna()
        if len(pair) < 3:
            raise ValueError("散佈回歸圖至少需要 3 筆配對數值。")
        pal = _get_palette(palette_name, 2, single_color)
        sns.regplot(
            data=pair, x=x_var, y=y_var,
            scatter_kws={"color": pal[0], "alpha": alpha_val, "s": 48, "edgecolors": "#ffffff"},
            line_kws={"color": pal[1 % len(pal)] if not single_color else pal[0], "linewidth": 2.2},
            ax=ax,
        )
        if show_sig and pair[x_var].std() > 0 and pair[y_var].std() > 0:
            if corr_method == "spearman":
                r_val, p_val = stats.spearmanr(pair[x_var], pair[y_var])
                r_lbl = "ρ"
            else:
                r_val, p_val = stats.pearsonr(pair[x_var], pair[y_var])
                r_lbl = "r"
            ax.text(
                0.04, 0.94, f"{r_lbl} = {r_val:.3f}, p = {p_val:.3g} ({_sig_stars(float(p_val))})",
                transform=ax.transAxes, fontsize=legend_size, va="top",
                bbox={"boxstyle": "round,pad=0.4", "facecolor": "#ffffff", "edgecolor": pal[0], "alpha": 0.9},
            )
        default_title = f"{x_var} vs {y_var} 散佈與線性回歸圖"
        default_xlabel = x_var
        default_ylabel = y_var

    elif plot_type == "corr_heatmap":
        if len(vars_list) < 2:
            raise ValueError("相關熱圖至少需要選擇 2 個數值變數。")
        num_df = pd.DataFrame({v: _to_numeric_series(work_df, v) for v in vars_list})
        if missing_mode == "listwise":
            num_df = num_df.dropna()
        m_name = "spearman" if corr_method == "spearman" else "pearson"
        corr_mat = num_df.corr(method=m_name)
        sns.heatmap(
            corr_mat, annot=True, fmt=".2f", cmap=cmap_name, vmin=-1, vmax=1, center=0,
            square=True, linewidths=1.0, linecolor="#ffffff",
            annot_kws={"size": legend_size}, ax=ax,
        )
        default_title = f"相關係數矩陣熱圖 ({'Spearman' if m_name == 'spearman' else 'Pearson'})"
        default_xlabel = ""
        default_ylabel = ""

    else:
        raise ValueError(f"不支援的圖表類型: {plot_type}")

    # Apply Titles, Labels, Font Sizes
    ax.set_title(title_text if title_text else default_title, fontsize=title_size, fontweight="bold", pad=12)
    final_xlabel = xlabel_text if xlabel_text != "" else default_xlabel
    final_ylabel = ylabel_text if ylabel_text != "" else default_ylabel
    if final_xlabel:
        ax.set_xlabel(final_xlabel, fontsize=label_size, fontweight="bold")
    else:
        ax.set_xlabel("")
    if final_ylabel:
        ax.set_ylabel(final_ylabel, fontsize=label_size, fontweight="bold")
    else:
        ax.set_ylabel("")

    # Tick Sizes & Rotation
    ax.tick_params(axis="both", which="major", labelsize=tick_size)
    if plot_type not in ("crosstab_heatmap", "corr_heatmap"):
        for lbl in ax.get_xticklabels():
            lbl.set_rotation(x_tick_rot)
            lbl.set_horizontalalignment("right" if 0 < x_tick_rot < 90 else "center")

    # Axis Ranges (Limits)
    if xmin is not None or xmax is not None:
        cur_lo, cur_hi = ax.get_xlim()
        ax.set_xlim(left=float(xmin) if xmin is not None else cur_lo, right=float(xmax) if xmax is not None else cur_hi)
    if ymin is not None or ymax is not None:
        cur_lo, cur_hi = ax.get_ylim()
        ax.set_ylim(bottom=float(ymin) if ymin is not None else cur_lo, top=float(ymax) if ymax is not None else cur_hi)

    # Tick Intervals (Step)
    if x_step is not None and float(x_step) > 0:
        ax.xaxis.set_major_locator(ticker.MultipleLocator(float(x_step)))
    if y_step is not None and float(y_step) > 0:
        ax.yaxis.set_major_locator(ticker.MultipleLocator(float(y_step)))

    # Grid & Legend
    if plot_type not in ("crosstab_heatmap", "corr_heatmap"):
        ax.grid(show_grid, linestyle="--", alpha=0.45)
        sns.despine(ax=ax, top=True, right=True)

    leg = ax.get_legend()
    if leg is not None:
        if not show_legend:
            leg.remove()
        else:
            for txt in leg.get_texts():
                txt.set_fontsize(legend_size)
            if leg.get_title() is not None:
                leg.get_title().set_fontsize(legend_size)

    fig.tight_layout()

    svg_buf = io.StringIO()
    fig.savefig(svg_buf, format="svg", transparent=transparent_bg, bbox_inches="tight")
    svg_str = svg_buf.getvalue()

    png_buf = io.BytesIO()
    fig.savefig(png_buf, format="png", dpi=dpi, transparent=transparent_bg, bbox_inches="tight")
    png_b64 = base64.b64encode(png_buf.getvalue()).decode("ascii")

    plt.close(fig)
    return json.dumps({
        "svg": svg_str,
        "png_base64": png_b64,
        "dpi": dpi,
    })
