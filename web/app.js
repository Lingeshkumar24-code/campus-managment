/* ==========================================================================
   YANTRIX 2026 · frontend controller
   Live dashboard, streaming LangGraph workspace and session history.
   ========================================================================== */
import { initCampus } from "./campus3d.js";

const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => Array.from(root.querySelectorAll(selector));

const PALETTE = ["#2563eb", "#0d9488", "#ea580c", "#7c3aed", "#e11d48", "#059669", "#d97706", "#0284c7", "#db2777", "#4f46e5"];
const STATUS_COLORS = { Paid: "#16a34a", Partial: "#f59e0b", Overdue: "#e11d48", Pending: "#0284c7" };
const EXAMPLES = [
  "How many students are in each department?",
  "Which students have attendance below 75% in any course?",
  "Which students have attendance below 75% AND average marks below 40 AND pending fees?",
  "Which department has the best average exam marks?",
  "Top 10 students by total marks.",
  "What is the total outstanding fee per department, and who owes the most?",
];

const state = {
  status: null,
  dashboard: null,
  page: "landing",
  dept: "All",
  sem: "All",
  user: null,
  records: null,
  recordsTab: "students",
  recordsSearch: "",
  recordsDept: "All",
  recordsOverlay: loadRecordsOverlay(),
  messages: [],
  history: loadStoredHistory(),
  streaming: false,
  campus: null,
  charts: new Map(),
  resultCharts: new Map(),
  historyCharts: new Map(),
  lastSteps: [],
  controller: null,
  messageSeq: 0,
};

/* --------------------------------------------------------------------------
   Small helpers
   -------------------------------------------------------------------------- */
const numberFormat = new Intl.NumberFormat("en-IN");
const escapeHtml = (value) =>
  String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");

const escapeAttr = (value) => escapeHtml(value).replaceAll("`", "&#096;");

const toNumber = (value) => {
  const parsed = typeof value === "number" ? value : Number(String(value ?? "").replace(/[^0-9.+-]/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
};

const fmt = (value, digits = 0) => {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return number.toLocaleString("en-IN", { maximumFractionDigits: digits, minimumFractionDigits: 0 });
};

const fmtCurrency = (value) => `₹${fmt(value)}`;

const fmtDuration = (ms) => {
  const value = Number(ms);
  if (!Number.isFinite(value)) return "";
  return value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(2)} s`;
};

const truncate = (value, limit = 28) => {
  const text = String(value ?? "");
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
};

const statusLabel = {
  success: "success",
  empty: "no rows",
  failed: "failed",
  blocked: "blocked",
  out_of_scope: "out of scope",
  clarification: "clarification",
  setup: "setup",
};

function toast(message, type = "") {
  const el = $("#toast");
  el.textContent = message;
  el.className = `toast show ${type}`;
  window.clearTimeout(toast._timer);
  toast._timer = window.setTimeout(() => {
    el.className = "toast";
  }, 3800);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(options.headers || {}) },
    ...options,
  });
  if (!response.ok) {
    let detail = `Request failed (${response.status})`;
    try {
      const payload = await response.json();
      detail = payload.detail || detail;
    } catch {
      /* keep the status message */
    }
    throw new Error(detail);
  }
  return response.json();
}

function loadStoredHistory() {
  try {
    const raw = sessionStorage.getItem("yantrix_history_v2");
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function persistHistory() {
  try {
    sessionStorage.setItem("yantrix_history_v2", JSON.stringify(state.history.slice(0, 30)));
  } catch {
    /* session storage can be full or disabled; history stays in memory */
  }
}

/* --------------------------------------------------------------------------
   Safe markdown (the LLM answer is untrusted text)
   -------------------------------------------------------------------------- */
function inlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function renderMarkdown(text) {
  const escaped = escapeHtml(text || "");
  const lines = escaped.split(/\r?\n/);
  let html = "";
  let list = null;
  let paragraph = [];

  const flushParagraph = () => {
    if (paragraph.length) {
      html += `<p>${inlineMarkdown(paragraph.join(" "))}</p>`;
      paragraph = [];
    }
  };
  const closeList = () => {
    if (list) {
      html += `</${list}>`;
      list = null;
    }
  };

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) {
      flushParagraph();
      closeList();
      continue;
    }
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushParagraph();
      closeList();
      const level = Math.min(4, Math.max(2, heading[1].length));
      html += `<h${level}>${inlineMarkdown(heading[2])}</h${level}>`;
      continue;
    }
    if (/^[-*]\s+/.test(line)) {
      flushParagraph();
      if (list !== "ul") {
        closeList();
        html += "<ul>";
        list = "ul";
      }
      html += `<li>${inlineMarkdown(line.replace(/^[-*]\s+/, ""))}</li>`;
      continue;
    }
    if (/^\d+[.)]\s+/.test(line)) {
      flushParagraph();
      if (list !== "ol") {
        closeList();
        html += "<ol>";
        list = "ol";
      }
      html += `<li>${inlineMarkdown(line.replace(/^\d+[.)]\s+/, ""))}</li>`;
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushParagraph();
      closeList();
      html += `<blockquote>${inlineMarkdown(line.replace(/^>\s?/, ""))}</blockquote>`;
      continue;
    }
    if (/^-{3,}$/.test(line)) {
      flushParagraph();
      closeList();
      html += "<hr/>";
      continue;
    }
    closeList();
    paragraph.push(line);
  }
  flushParagraph();
  closeList();
  return html || "<p></p>";
}

/* --------------------------------------------------------------------------
   ECharts shared theme
   -------------------------------------------------------------------------- */
function chartBase() {
  return {
    backgroundColor: "transparent",
    animationDuration: 650,
    textStyle: { fontFamily: "Inter, Segoe UI, sans-serif", color: "#26282d" },
    tooltip: {
      trigger: "axis",
      backgroundColor: "rgba(17, 18, 20, 0.96)",
      borderColor: "rgba(17, 18, 20, 0.2)",
      borderWidth: 1,
      padding: [8, 10],
      textStyle: { color: "#ffffff", fontSize: 10.5 },
      extraCssText: "backdrop-filter: blur(10px); border-radius: 10px; box-shadow: 0 18px 40px -24px rgba(17,18,20,0.45);",
      axisPointer: { type: "shadow", shadowStyle: { color: "rgba(17, 18, 20, 0.05)" } },
    },
    grid: { left: 8, right: 18, top: 30, bottom: 6, containLabel: true },
    legend: {
      top: 0,
      right: 0,
      itemWidth: 8,
      itemHeight: 8,
      itemGap: 10,
      textStyle: { color: "#525660", fontSize: 9 },
      icon: "circle",
    },
  };
}

function categoryAxis(data, inverse = false) {
  return {
    type: "category",
    data,
    inverse,
    axisLine: { lineStyle: { color: "rgba(17,18,20,0.16)" } },
    axisTick: { show: false },
    axisLabel: { color: "#525660", fontSize: 9.5, margin: 9, hideOverlap: true },
  };
}

function valueAxis(unit = "", formatter = null) {
  return {
    type: "value",
    name: unit,
    nameTextStyle: { color: "#525660", fontSize: 9, padding: [0, 0, 0, 2] },
    axisLine: { show: false },
    axisTick: { show: false },
    axisLabel: { color: "#525660", fontSize: 9.5, formatter: formatter || "{value}" },
    splitLine: { lineStyle: { color: "rgba(17,18,20,0.08)", type: "dashed" } },
  };
}

function verticalGradient(color) {
  return new echarts.graphic.LinearGradient(0, 0, 0, 1, [
    { offset: 0, color },
    { offset: 1, color: hexAlpha(color, 0.22) },
  ]);
}

function horizontalGradient(color) {
  return new echarts.graphic.LinearGradient(0, 0, 1, 0, [
    { offset: 0, color: hexAlpha(color, 0.22) },
    { offset: 1, color },
  ]);
}

function hexAlpha(hex, alpha) {
  const clean = hex.replace("#", "");
  const value = parseInt(clean.length === 3 ? clean.split("").map((c) => c + c).join("") : clean, 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function chartMount(el, option) {
  if (!el || !option) return null;
  let instance = echarts.getInstanceByDom(el);
  if (!instance) {
    instance = echarts.init(el, null, { renderer: "canvas" });
  }
  instance.setOption(option, true);
  return instance;
}

function disposeChart(container) {
  if (!container) return;
  const instance = echarts.getInstanceByDom(container);
  if (instance) instance.dispose();
}

function resizeCharts() {
  state.charts.forEach((instance) => instance?.resize?.());
  state.resultCharts.forEach((instance) => instance?.resize?.());
  state.historyCharts.forEach((instance) => instance?.resize?.());
}

/* --------------------------------------------------------------------------
   Dashboard chart options
   -------------------------------------------------------------------------- */
function dashboardOption(key, data) {
  if (!data) return null;
  const base = chartBase();

  if (key === "departments") {
    return {
      ...base,
      xAxis: categoryAxis(data.labels),
      yAxis: valueAxis(),
      series: [
        {
          type: "bar",
          data: (data.values || []).map((val, idx) => ({
            value: val,
            itemStyle: { color: verticalGradient(PALETTE[idx % PALETTE.length]), borderRadius: [5, 5, 0, 0] },
          })),
          barWidth: "46%",
          label: { show: true, position: "top", color: "#111214", fontSize: 9.5, fontWeight: 600 },
        },
      ],
    };
  }

  if (key === "attendance") {
    return {
      ...base,
      grid: { left: 8, right: 32, top: 12, bottom: 6, containLabel: true },
      xAxis: valueAxis("%", "{value}%"),
      yAxis: categoryAxis(data.labels, true),
      series: [
        {
          type: "bar",
          data: data.values,
          barWidth: "52%",
          itemStyle: { color: horizontalGradient("#0d9488"), borderRadius: [0, 5, 5, 0] },
          label: { show: true, position: "right", color: "#111214", fontSize: 9, formatter: "{c}%" },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: "#e11d48", type: "dashed", width: 1.2 },
            label: { formatter: "75% threshold", color: "#e11d48", fontSize: 8.5, position: "insideEndTop" },
            data: [{ xAxis: 75 }],
          },
        },
      ],
    };
  }

  if (key === "marks_distribution") {
    return {
      ...base,
      grid: { left: 8, right: 12, top: 26, bottom: 6, containLabel: true },
      xAxis: categoryAxis(data.labels),
      yAxis: valueAxis(),
      graphic: data.mean == null ? [] : [
        {
          type: "text",
          right: 12,
          top: 4,
          style: { text: `mean ${data.mean}`, fill: "#d97706", font: "600 9.5px Inter, sans-serif" },
        },
      ],
      series: [
        {
          type: "bar",
          data: data.values,
          barWidth: "72%",
          itemStyle: { color: verticalGradient("#7c3aed"), borderRadius: [4, 4, 0, 0] },
        },
      ],
    };
  }

  if (key === "fee_status") {
    return {
      ...base,
      grid: { left: 8, right: 12, top: 34, bottom: 6, containLabel: true },
      xAxis: categoryAxis(data.labels),
      yAxis: valueAxis(),
      series: data.series.map((item, index) => ({
        name: item.name,
        type: "bar",
        stack: "fees",
        barWidth: "48%",
        data: item.values,
        itemStyle: {
          color: STATUS_COLORS[item.name] || PALETTE[index % PALETTE.length],
          borderRadius: index === data.series.length - 1 ? [4, 4, 0, 0] : 0,
        },
      })),
    };
  }

  if (key === "course_marks") {
    return {
      ...base,
      grid: { left: 8, right: 36, top: 12, bottom: 6, containLabel: true },
      xAxis: valueAxis(),
      yAxis: categoryAxis(data.labels, true),
      series: [
        {
          type: "bar",
          data: data.values,
          barWidth: "52%",
          itemStyle: { color: horizontalGradient("#2563eb"), borderRadius: [0, 5, 5, 0] },
          label: { show: true, position: "right", color: "#111214", fontSize: 9 },
          markLine: {
            silent: true,
            symbol: "none",
            lineStyle: { color: "#e11d48", type: "dashed", width: 1.2 },
            label: { formatter: "pass 40", color: "#e11d48", fontSize: 8.5, position: "insideEndTop" },
            data: [{ xAxis: 40 }],
          },
        },
      ],
    };
  }

  if (key === "outstanding") {
    const labels = data.labels.map((label) => truncate(label, 18));
    return {
      ...base,
      grid: { left: 8, right: 42, top: 12, bottom: 6, containLabel: true },
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params) => {
          const item = data.items?.[params.dataIndex] || {};
          return `<strong>${escapeHtml(item.name || "")}</strong><br/>${escapeHtml(item.student_id || "")} · ${escapeHtml(item.department || "")}<br/>Outstanding: <strong>${fmtCurrency(item.value)}</strong>`;
        },
      },
      xAxis: valueAxis("₹", (value) => `₹${Math.round(value / 1000)}k`),
      yAxis: categoryAxis(labels, true),
      series: [
        {
          type: "bar",
          data: data.values,
          barWidth: "52%",
          itemStyle: { color: horizontalGradient("#ea580c"), borderRadius: [0, 5, 5, 0] },
          label: {
            show: true,
            position: "right",
            color: "#111214",
            fontSize: 8.5,
            formatter: (params) => `₹${Math.round(params.value / 1000)}k`,
          },
        },
      ],
    };
  }

  if (key === "scatter") {
    const groups = new Map();
    for (const point of data.points || []) {
      const dept = point.department || "Unknown";
      if (!groups.has(dept)) groups.set(dept, []);
      groups.get(dept).push({
        value: [point.x, point.y],
        name: point.name,
        department: dept,
      });
    }
    return {
      ...base,
      grid: { left: 8, right: 18, top: 30, bottom: 6, containLabel: true },
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params) =>
          `<strong>${escapeHtml(params.data.name || "")}</strong><br/>${escapeHtml(params.data.department || "")}<br/>Attendance: <strong>${params.value[0]}%</strong> · Marks: <strong>${params.value[1]}</strong>`,
      },
      xAxis: { ...valueAxis("%", "{value}%"), name: "attendance" },
      yAxis: { ...valueAxis("", "{value}"), name: "total marks" },
      series: Array.from(groups.entries()).map(([dept, points], index) => ({
        name: dept,
        type: "scatter",
        data: points,
        symbolSize: 7,
        large: points.length > 120,
        itemStyle: { color: PALETTE[index % PALETTE.length], opacity: 0.78, borderWidth: 0 },
        emphasis: { scale: 1.7, itemStyle: { opacity: 1 } },
      })),
    };
  }
  return null;
}

/* --------------------------------------------------------------------------
   Result chart options (agent chart_spec + live rows)
   -------------------------------------------------------------------------- */
function resultOption(spec, rows) {
  if (!spec || !Array.isArray(rows) || rows.length === 0) return null;
  const type = String(spec.type || "table");
  if (type === "table") return null;
  const base = chartBase();
  const xKey = spec.x;
  const yKey = spec.y;
  const colorKey = spec.color;

  const categories = (key) => rows.map((row) => String(row[key] ?? ""));
  const numbers = (key) => rows.map((row) => toNumber(row[key]));

  if (type === "bar" || type === "line") {
    if (!xKey || !yKey) return null;
    const labels = categories(xKey);
    const values = numbers(yKey);
    const horizontal = spec.orientation === "h";
    const series = {
      type: type === "line" ? "line" : "bar",
      data: type === "line"
        ? values
        : values.map((val, idx) => ({
            value: val,
            itemStyle: {
              color: horizontal ? horizontalGradient(PALETTE[idx % PALETTE.length]) : verticalGradient(PALETTE[idx % PALETTE.length]),
              borderRadius: horizontal ? [0, 4, 4, 0] : [4, 4, 0, 0],
            },
          })),
      smooth: type === "line",
      symbolSize: 5,
      barWidth: "50%",
      lineStyle: { width: 2, color: PALETTE[0] },
      areaStyle: type === "line" ? { color: hexAlpha(PALETTE[0], 0.12) } : undefined,
    };
    return {
      ...base,
      grid: { left: 8, right: 20, top: 16, bottom: 6, containLabel: true },
      xAxis: horizontal ? valueAxis() : categoryAxis(labels),
      yAxis: horizontal ? categoryAxis(labels, true) : valueAxis(),
      series: [series],
    };
  }

  if (type === "count_bar") {
    const counts = new Map();
    rows.forEach((row) => {
      const key = String(row[xKey] ?? "Unknown");
      counts.set(key, (counts.get(key) || 0) + 1);
    });
    const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]).slice(0, 30);
    return {
      ...base,
      grid: { left: 8, right: 20, top: 16, bottom: 6, containLabel: true },
      xAxis: valueAxis(),
      yAxis: categoryAxis(entries.map(([key]) => key), true),
      series: [
        {
          type: "bar",
          data: entries.map(([, value], idx) => ({
            value,
            itemStyle: { color: horizontalGradient(PALETTE[idx % PALETTE.length]), borderRadius: [0, 4, 4, 0] },
          })),
          barWidth: "52%",
          label: { show: true, position: "right", color: "#111214", fontSize: 9 },
        },
      ],
    };
  }

  if (type === "histogram") {
    const values = numbers(xKey).filter((value) => Number.isFinite(value));
    if (!values.length) return null;
    const min = Math.min(...values);
    const max = Math.max(...values);
    const bins = Math.max(5, Math.min(24, Number(spec.nbins) || 12));
    const width = (max - min) / bins || 1;
    const labels = [];
    const counts = Array.from({ length: bins }, () => 0);
    for (let index = 0; index < bins; index += 1) {
      labels.push(`${(min + index * width).toFixed(0)}–${(min + (index + 1) * width).toFixed(0)}`);
    }
    values.forEach((value) => {
      const index = Math.min(bins - 1, Math.max(0, Math.floor((value - min) / width)));
      counts[index] += 1;
    });
    return {
      ...base,
      grid: { left: 8, right: 12, top: 16, bottom: 6, containLabel: true },
      xAxis: categoryAxis(labels),
      yAxis: valueAxis(),
      series: [
        {
          type: "bar",
          data: counts,
          barWidth: "76%",
          itemStyle: { color: verticalGradient("#7c3aed"), borderRadius: [4, 4, 0, 0] },
        },
      ],
    };
  }

  if (type === "scatter") {
    if (!xKey || !yKey) return null;
    const groups = new Map();
    rows.forEach((row) => {
      const group = colorKey ? String(row[colorKey] ?? "Unknown") : "Students";
      if (!groups.has(group)) groups.set(group, []);
      groups.get(group).push({
        value: [toNumber(row[xKey]), toNumber(row[yKey])],
        name: row.name || row.full_name || row.student_id || "",
        group,
      });
    });
    return {
      ...base,
      grid: { left: 8, right: 18, top: 26, bottom: 6, containLabel: true },
      tooltip: {
        ...base.tooltip,
        trigger: "item",
        formatter: (params) =>
          `${params.data.name ? `<strong>${escapeHtml(params.data.name)}</strong><br/>` : ""}${escapeHtml(params.data.group)}<br/>${escapeHtml(xKey)}: <strong>${params.value[0]}</strong> · ${escapeHtml(yKey)}: <strong>${params.value[1]}</strong>`,
      },
      xAxis: { ...valueAxis(), name: xKey },
      yAxis: { ...valueAxis(), name: yKey },
      series: Array.from(groups.entries()).map(([group, points], index) => ({
        name: group,
        type: "scatter",
        data: points,
        symbolSize: 7,
        itemStyle: { color: PALETTE[index % PALETTE.length], opacity: 0.8 },
        emphasis: { scale: 1.6 },
      })),
    };
  }

  if (type === "pie") {
    const namesKey = spec.names || xKey;
    const valuesKey = spec.values || yKey;
    if (!namesKey || !valuesKey) return null;
    return {
      ...base,
      tooltip: { ...base.tooltip, trigger: "item", formatter: "{b}: {c} ({d}%)" },
      legend: { ...base.legend, orient: "vertical", right: 0, top: "center" },
      series: [
        {
          type: "pie",
          radius: ["48%", "72%"],
          center: ["38%", "50%"],
          data: rows.slice(0, 8).map((row) => ({ name: String(row[namesKey] ?? ""), value: toNumber(row[valuesKey]) })),
          label: { color: "#111214", fontSize: 9, formatter: "{b}\n{d}%" },
          itemStyle: { borderColor: "#ffffff", borderWidth: 2 },
          color: PALETTE,
        },
      ],
    };
  }

  if (type === "stacked_bar") {
    if (!xKey || !yKey || !colorKey) return null;
    const xValues = [...new Set(rows.map((row) => String(row[xKey] ?? "")))];
    const groups = [...new Set(rows.map((row) => String(row[colorKey] ?? "")))];
    return {
      ...base,
      grid: { left: 8, right: 12, top: 30, bottom: 6, containLabel: true },
      xAxis: categoryAxis(xValues),
      yAxis: valueAxis(),
      series: groups.map((group, index) => ({
        name: group,
        type: "bar",
        stack: "total",
        barWidth: "48%",
        data: xValues.map((x) => {
          const match = rows.find((row) => String(row[xKey]) === x && String(row[colorKey]) === group);
          return match ? toNumber(match[yKey]) : 0;
        }),
        itemStyle: { color: STATUS_COLORS[group] || PALETTE[index % PALETTE.length] },
      })),
    };
  }

  if (type === "multi_bar") {
    if (!xKey || !Array.isArray(spec.ys) || !spec.ys.length) return null;
    const labels = categories(xKey);
    return {
      ...base,
      grid: { left: 8, right: 12, top: 30, bottom: 6, containLabel: true },
      xAxis: categoryAxis(labels),
      yAxis: valueAxis(),
      series: spec.ys.map((key, index) => ({
        name: key,
        type: "bar",
        barWidth: "36%",
        data: numbers(key),
        itemStyle: { color: PALETTE[index % PALETTE.length], borderRadius: [3, 3, 0, 0] },
      })),
    };
  }

  return null;
}

/* --------------------------------------------------------------------------
   Status + sidebar
   -------------------------------------------------------------------------- */
async function refreshStatus() {
  try {
    const data = await api("/api/status");
    state.status = data;
    const db = data.database;
    const llm = data.llm;

    $("#dbStatus").innerHTML = `<span class="pulse-dot"></span><div><strong>Read-only SQLite</strong><small>mode=ro · query_only=ON</small></div>`;
    $("#dbMeta").innerHTML = `${escapeHtml(db.name)}<br/>${db.tables.length} tables · ${fmt(db.rows)} rows`;

    const llmDot = llm.ready ? "pulse-dot" : "pulse-dot amber";
    $("#llmStatus").innerHTML = `<span class="${llmDot}"></span><div><strong>${llm.ready ? "Groq ready" : "Model not configured"}</strong><small>${escapeHtml(llm.model)}</small></div>`;
    $("#llmMeta").textContent = llm.ready
      ? `${llm.provider} · autonomous workspace enabled`
      : llm.reason || "Add GROQ_API_KEY to .env";

    const pill = $("#agentPill");
    pill.className = `agent-pill${llm.ready ? "" : " warn"}`;
    pill.innerHTML = `<span class="pulse-dot${llm.ready ? "" : " amber"}"></span><div><strong>${llm.ready ? "Agent ready" : "Model not configured"}</strong><small>${escapeHtml(llm.provider)} · ${escapeHtml(llm.model)}</small></div>`;

    const overlay = $("#setupOverlay");
    overlay.classList.toggle("hidden", llm.ready);
    $("#setupReason").textContent = llm.ready
      ? ""
      : llm.reason || "The dashboard is live. Add a Groq key to enable the autonomous query workspace.";
    const input = $("#askInput");
    input.disabled = !llm.ready;
    $("#sendBtn").disabled = !llm.ready;
    input.placeholder = llm.ready
      ? "Ask about students, attendance, marks, courses, faculty or fees…"
      : "Add GROQ_API_KEY to .env to enable the agent";
    $("#composerStatus").textContent = llm.ready
      ? "Read-only · LIMIT 500 · 8s timeout"
      : "Workspace locked until a model is configured";

    populateFilters(data.filters);
  } catch (error) {
    $("#dbStatus").innerHTML = `<span class="pulse-dot rose"></span><div><strong>Database unavailable</strong><small>check server logs</small></div>`;
    $("#dbMeta").textContent = error.message;
    toast(`Could not load server status: ${error.message}`, "error");
  }
}

function populateFilters(filters) {
  const dept = $("#deptFilter");
  const sem = $("#semFilter");
  const departmentOptions = ["All", ...(filters.departments || [])];
  const semesterOptions = ["All", ...(filters.semesters || []).map(String)];
  dept.innerHTML = departmentOptions.map((value) => `<option value="${escapeAttr(value)}">${escapeHtml(value)}</option>`).join("");
  sem.innerHTML = semesterOptions.map((value) => `<option value="${escapeAttr(value)}">${escapeHtml(value)}</option>`).join("");
  dept.value = state.dept;
  sem.value = state.sem;
}

/* --------------------------------------------------------------------------
   Dashboard
   -------------------------------------------------------------------------- */
async function loadDashboard() {
  const filterState = $("#filterState");
  filterState.classList.add("loading");
  filterState.innerHTML = "<i></i>Querying…";
  try {
    const query = new URLSearchParams({
      department: state.dept || "All",
      semester: state.sem || "All",
    });
    const data = await api(`/api/dashboard?${query.toString()}`);
    state.dashboard = data;
    renderKpis(data.kpis);
    renderDashboardCharts(data.charts);
    renderDefinitions(data.definitions);
    renderDashboardSql(data.sql);
    renderHeroStats(data.kpis);
    filterState.classList.remove("loading");
    filterState.innerHTML = `<i></i>${data.meta.tables} tables · ${fmt(data.meta.rows)} rows`;
  } catch (error) {
    filterState.classList.remove("loading");
    filterState.innerHTML = "<i></i>Query failed";
    toast(`Dashboard query failed: ${error.message}`, "error");
  }
}

function sparkline(values, color) {
  const numbers = (values || []).map(Number).filter((value) => Number.isFinite(value));
  if (numbers.length < 2) return "";
  const max = Math.max(...numbers);
  const min = Math.min(...numbers);
  const span = max - min || 1;
  const width = 100;
  const height = 26;
  const step = width / (numbers.length - 1);
  const points = numbers.map((value, index) => [index * step, height - 2 - ((value - min) / span) * (height - 5)]);
  const path = points.map(([x, y], index) => `${index ? "L" : "M"}${x.toFixed(2)},${y.toFixed(2)}`).join(" ");
  const area = `${path} L${width},${height} L0,${height} Z`;
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true">
    <path d="${area}" fill="${hexAlpha(color, 0.14)}"></path>
    <path d="${path}" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"></path>
    <circle cx="${points.at(-1)[0].toFixed(2)}" cy="${points.at(-1)[1].toFixed(2)}" r="1.8" fill="${color}"></circle>
  </svg>`;
}

function renderKpis(kpis) {
  const colors = {
    indigo: "#4f46e5",
    sky: "#0284c7",
    teal: "#0d9488",
    violet: "#7c3aed",
    green: "#16a34a",
    amber: "#ea580c",
    rose: "#e11d48",
  };
  const markup = kpis
    .map(
      (kpi) => `<article class="kpi accent-${escapeAttr(kpi.accent)}" title="${escapeAttr(kpi.help)}">
        <div class="kpi-label">${escapeHtml(kpi.label)}</div>
        <div class="kpi-value">${escapeHtml(kpi.display)}</div>
        <div class="kpi-help">${escapeHtml(kpi.help)}</div>
        <div class="kpi-spark">${sparkline(kpi.spark, colors[kpi.accent] || "#111214")}</div>
      </article>`
    )
    .join("");
  const grid = $("#kpiGrid");
  if (grid) grid.innerHTML = markup;
  const landingGrid = $("#landingKpis");
  if (landingGrid) landingGrid.innerHTML = markup;
}

function renderHeroStats(kpis) {
  const map = Object.fromEntries(kpis.map((kpi) => [kpi.key, kpi]));
  $("#heroStudents").textContent = map.students?.display ?? "—";
  $("#heroAttendance").textContent = map.attendance?.display ?? "—";
  $("#heroAtRisk").textContent = map.at_risk?.display ?? "—";
}

function renderDashboardCharts(charts) {
  Object.entries(charts).forEach(([key, data]) => {
    const el = $(`#chart-${key}`);
    if (!el) return;
    const option = dashboardOption(key, data);
    if (!option) {
      el.innerHTML = '<div class="chart-empty">No rows for this filter.</div>';
      disposeChart(el);
      state.charts.delete(key);
      return;
    }
    const instance = chartMount(el, option);
    if (instance) state.charts.set(key, instance);
  });
}

function renderDefinitions(definitions) {
  const grid = $("#definitions");
  grid.innerHTML = (definitions || [])
    .map((item) => `<div class="def-item"><i></i><span>${escapeHtml(item)}</span></div>`)
    .join("");
}

function renderDashboardSql(sql) {
  const body = $("#dashSql");
  const entries = Object.entries(sql || {});
  if (!entries.length) {
    body.innerHTML = '<div class="audit-item">No SQL metadata returned.</div>';
    return;
  }
  body.innerHTML = entries
    .map(
      ([label, item]) => `<div class="audit-item">
        <h4>${escapeHtml(label.replaceAll("_", " "))}</h4>
        <pre><code>${escapeHtml(item.sql)}</code></pre>
        ${item.params?.length ? `<div class="side-meta">params: ${escapeHtml(JSON.stringify(item.params))}</div>` : ""}
      </div>`
    )
    .join("");
}

/* --------------------------------------------------------------------------
   Messages
   -------------------------------------------------------------------------- */
function clearMessages() {
  state.messages = [];
  state.resultCharts.forEach((instance) => instance?.dispose?.());
  state.resultCharts.clear();
  $("#messages").innerHTML = "";
  $("#emptyChat").classList.remove("hidden");
  $("#rowCount").textContent = "—";
  $("#lastDuration").textContent = "—";
  renderActivity([], "idle", false);
}

function buildHistoryPayload() {
  const history = [];
  for (const message of state.messages.slice(-8)) {
    if (message.role === "user") {
      history.push({ role: "user", content: message.content });
    } else if (message.kind === "result" && message.result) {
      history.push({
        role: "assistant",
        content: String(message.result.answer || "").slice(0, 1200),
        sql: String(message.result.sql || ""),
      });
    } else if (message.content) {
      history.push({ role: "assistant", content: String(message.content).slice(0, 1200) });
    }
  }
  return history;
}

function appendUserMessage(content) {
  const message = { role: "user", content };
  state.messages.push(message);
  $("#emptyChat").classList.add("hidden");
  const el = document.createElement("div");
  el.className = "msg user";
  el.innerHTML = `<div class="avatar">YOU</div><div class="msg-body"><div class="bubble">${renderMarkdown(content)}</div></div>`;
  $("#messages").appendChild(el);
  scrollChat();
}

function appendAssistantMessage(message) {
  state.messages.push(message);
  const id = ++state.messageSeq;
  message.id = id;
  $("#emptyChat").classList.add("hidden");
  const el = document.createElement("div");
  el.className = "msg assistant";
  el.dataset.msg = String(id);
  el.innerHTML = messageBody(message, id);
  $("#messages").appendChild(el);
  scrollChat();
  requestAnimationFrame(() => mountResultChart(message, id));
  return el;
}

function messageBody(message, id) {
  const kind = message.kind || "text";
  if (kind === "clarification") {
    const options = (message.options || message.suggested_followups || [])
      .map((option) => `<button class="chip-btn" data-q="${escapeAttr(option)}" data-fresh="1">${escapeHtml(option)}</button>`)
      .join("");
    return `<div class="avatar">AI</div><div class="msg-body">
      <div class="bubble status-bubble clarification">${renderMarkdown(message.content || "")}</div>
      ${options ? `<div class="option-grid">${options}</div>` : ""}
    </div>`;
  }
  if (kind === "result") {
    const result = message.result || {};
    const status = result.status || "success";
    const chartId = `result-chart-${id}`;
    const spec = result.chart_spec || {};
    const hasChart = spec.type && spec.type !== "table" && Array.isArray(result.rows) && result.rows.length > 0;
    const table = result.columns?.length ? tableHtml(result.columns, result.rows || [], result.row_count || 0) : "";
    const followups = (result.suggested_followups || [])
      .slice(0, 3)
      .map((question) => `<button class="chip-btn" data-q="${escapeAttr(question)}">${escapeHtml(question)}</button>`)
      .join("");
    const trace = result.steps?.length
      ? `<details class="result-details"><summary><span>Agent trace</span><span>${result.steps.length} stages</span></summary><div class="details-body"><div class="mini-trace">${result.steps
          .map(
            (step) => `<div class="trace-row"><span class="trace-dot ${escapeAttr(step.status || "info")}"></span><span class="trace-stage">${escapeHtml(step.stage || "")}</span><span class="trace-detail">${escapeHtml(step.detail || "")}</span><span class="trace-time">${fmtDuration(step.duration_ms)}</span></div>`
          )
          .join("")}</div></div></details>`
      : "";
    const sql = result.sql
      ? `<details class="result-details"><summary><span>Executed SQL</span><span>${escapeHtml(result.intent || "query")}</span></summary><div class="details-body"><pre><code>${escapeHtml(result.sql)}</code></pre></div></details>`
      : "";
    const queries = (result.queries || []).length > 1
      ? `<details class="result-details"><summary><span>All generated queries</span><span>${result.queries.length}</span></summary><div class="details-body">${result.queries
          .map((query, index) => `<div class="audit-item"><h4>${escapeHtml(query.label || `Query ${index + 1}`)}</h4><pre><code>${escapeHtml(query.sql || "")}</code></pre></div>`)
          .join("")}</div></details>`
      : "";
    return `<div class="avatar">AI</div><div class="msg-body">
      <div class="bubble status-bubble ${escapeAttr(status)}">${renderMarkdown(result.answer || "")}</div>
      ${hasChart ? `<div class="result-chart${spec.type === "scatter" ? " tall" : ""}" id="${chartId}"></div>` : ""}
      ${table}
      <div class="result-tools">
        ${result.columns?.length ? `<button class="tool-btn" data-csv="${id}"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v12m0 0 4-4m-4 4-4-4M5 21h14" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>CSV</button>` : ""}
        <span class="row-note">${fmt(result.row_count || 0)} row(s) · ${escapeHtml(statusLabel[status] || status)}</span>
      </div>
      ${sql}${queries}${trace}
      ${followups ? `<div class="followups">${followups}</div>` : ""}
    </div>`;
  }
  const followups = (message.suggested_followups || [])
    .slice(0, 3)
    .map((question) => `<button class="chip-btn" data-q="${escapeAttr(question)}">${escapeHtml(question)}</button>`)
    .join("");
  return `<div class="avatar">AI</div><div class="msg-body">
    <div class="bubble status-bubble ${escapeAttr(message.status || "info")}">${renderMarkdown(message.content || "")}</div>
    ${followups ? `<div class="followups">${followups}</div>` : ""}
  </div>`;
}

function tableHtml(columns, rows, total) {
  const shown = rows.slice(0, 120);
  const head = columns.map((column) => `<th>${escapeHtml(column)}</th>`).join("");
  const body = shown
    .map(
      (row) =>
        `<tr>${columns
          .map((column) => {
            const value = row[column];
            const display = value === null || value === undefined || value === "" ? "—" : typeof value === "number" ? fmt(value, 2) : String(value);
            return `<td title="${escapeAttr(display)}">${escapeHtml(display)}</td>`;
          })
          .join("")}</tr>`
    )
    .join("");
  const note = total > shown.length ? `<div class="row-note" style="padding:6px 10px">Showing ${shown.length} of ${fmt(total)} rows</div>` : "";
  return `<div class="table-wrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${note}`;
}

function mountResultChart(message, id) {
  const result = message.result || {};
  const spec = result.chart_spec || {};
  if (!spec.type || spec.type === "table" || !result.rows?.length) return;
  const el = $(`#result-chart-${id}`);
  if (!el) return;
  const option = resultOption(spec, result.rows);
  if (!option) {
    el.style.display = "none";
    return;
  }
  const instance = chartMount(el, option);
  if (instance) state.resultCharts.set(id, instance);
}

function scrollChat() {
  const scroll = $("#chatScroll");
  scroll.scrollTop = scroll.scrollHeight;
}

function showTyping() {
  removeTyping();
  const el = document.createElement("div");
  el.className = "msg assistant";
  el.id = "typingMessage";
  el.innerHTML = `<div class="avatar">AI</div><div class="msg-body"><div class="bubble"><span class="typing"><i></i><i></i><i></i></span> Investigating the live database…</div></div>`;
  $("#messages").appendChild(el);
  scrollChat();
}

function removeTyping() {
  $("#typingMessage")?.remove();
}

/* --------------------------------------------------------------------------
   Activity timeline
   -------------------------------------------------------------------------- */
const STEP_ICON = { ok: "✓", warning: "!", error: "✕", blocked: "⊘", retry: "↻", info: "i" };

function renderActivity(steps, phase = "idle", live = false) {
  state.lastSteps = steps || [];
  const list = $("#activityList");
  const stateEl = $("#activityState");
  const sub = $("#activitySub");
  stateEl.className = `activity-state ${live ? "live" : steps?.length ? "done" : "idle"}`;
  stateEl.textContent = live ? "live" : steps?.length ? "complete" : "idle";
  sub.textContent = phase || (steps?.length ? "Last investigation" : "Waiting for a question");

  if (!steps?.length) {
    list.innerHTML = `<div class="activity-idle">
      <div class="orbit-loader"><span></span><span></span><span></span></div>
      <p>${live ? "Starting the investigation…" : "Stages appear here live:<br/>understand · schema · plan · SQL · execute · validate · repair · analyse · respond"}</p>
    </div>`;
    return;
  }

  list.innerHTML =
    steps
      .map((step) => {
        const status = step.status && STEP_ICON[step.status] ? step.status : "info";
        const attempt = step.attempt ? ` · attempt ${step.attempt}` : "";
        return `<div class="step ${status}">
          <div class="step-icon">${STEP_ICON[status]}</div>
          <div class="step-body">
            <div class="step-head"><span>${escapeHtml(step.stage || "Step")}${escapeHtml(attempt)}</span><span>${escapeHtml(fmtDuration(step.duration_ms))}</span></div>
            <div class="step-detail">${escapeHtml(step.detail || "")}</div>
          </div>
        </div>`;
      })
      .join("") +
    (live
      ? `<div class="step running info"><div class="step-icon">•••</div><div class="step-body"><div class="step-head"><span>Agent is working…</span><span>live</span></div><div class="step-detail">Inspecting the next stage of the investigation.</div></div></div>`
      : "");

  if (live) {
    list.scrollTop = list.scrollHeight;
  }
  const retries = Math.max(0, ...steps.map((step) => Number(step.attempt) || 0));
  $("#retryCount").textContent = `${retries} / 3`;
  const duration = steps.reduce((sum, step) => sum + (Number(step.duration_ms) || 0), 0);
  $("#lastDuration").textContent = fmtDuration(duration);
}

/* --------------------------------------------------------------------------
   Ask the agent (SSE over POST)
   -------------------------------------------------------------------------- */
async function ask(question, options = {}) {
  const text = String(question || "").trim();
  if (!text || state.streaming) return;
  if (!state.status?.llm?.ready) {
    toast("Add GROQ_API_KEY to .env and restart the server to enable the workspace.", "error");
    return;
  }

  navigate("workspace");
  // A clarification option is a self-contained interpretation; sending it with
  // the ambiguous question in history makes the model treat it as a follow-up.
  const history = options.fresh ? [] : buildHistoryPayload();
  appendUserMessage(text);
  showTyping();
  state.streaming = true;
  $("#sendBtn").disabled = true;
  $("#askInput").value = "";
  autoGrow($("#askInput"));
  $("#activityState").className = "activity-state live";
  $("#activityState").textContent = "live";
  $("#activitySub").textContent = "Starting the investigation";
  renderActivity([], "Starting the investigation", true);

  const controller = new AbortController();
  state.controller = controller;

  try {
    const response = await fetch("/api/query/stream", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question: text, history }),
      signal: controller.signal,
    });
    if (!response.ok) {
      let detail = `Request failed (${response.status})`;
      try {
        detail = (await response.json()).detail || detail;
      } catch {
        /* ignore */
      }
      throw new Error(detail);
    }
    if (!response.body) throw new Error("Streaming is not supported by this browser.");

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finalResult = null;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const chunk = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSse(chunk);
        if (parsed?.event === "steps") {
          renderActivity(parsed.data.steps || [], parsed.data.stage || "Working", true);
          $("#retryCount").textContent = `${parsed.data.retries || 0} / 3`;
        } else if (parsed?.event === "result") {
          finalResult = parsed.data;
        } else if (parsed?.event === "error") {
          throw new Error(parsed.data.message || "The agent stream failed.");
        }
        boundary = buffer.indexOf("\n\n");
      }
    }

    if (!finalResult) throw new Error("The agent finished without returning a result.");
    removeTyping();

    if (finalResult.status === "setup") {
      appendAssistantMessage({ role: "assistant", kind: "text", status: "setup", content: finalResult.answer });
      await refreshStatus();
      return;
    }

    const message = { role: "assistant", kind: finalResult.status === "clarification" ? "clarification" : "result", result: finalResult };
    if (finalResult.status === "clarification") {
      message.options = finalResult.clarification_options || [];
    }
    appendAssistantMessage(message);
    renderActivity(finalResult.steps || [], "Investigation complete", false);
    $("#rowCount").textContent = fmt(finalResult.row_count || 0);
    saveHistoryEntry(text, finalResult);
    if (finalResult.status === "success") {
      toast(`Answer grounded in ${fmt(finalResult.row_count)} live row(s).`);
    }
  } catch (error) {
    removeTyping();
    if (error.name === "AbortError") {
      toast("Investigation cancelled.");
    } else {
      appendAssistantMessage({
        role: "assistant",
        kind: "text",
        status: "failed",
        content: `### Investigation failed\n\nThe agent raised an error: **${String(error.message).slice(0, 500)}**\n\nNo answer was fabricated. Check the server logs and try again.`,
      });
      toast(error.message, "error");
    }
  } finally {
    state.streaming = false;
    state.controller = null;
    $("#sendBtn").disabled = !state.status?.llm?.ready;
    $("#askInput").disabled = !state.status?.llm?.ready;
    $("#activityState").className = `activity-state ${state.lastSteps.length ? "done" : "idle"}`;
    $("#activityState").textContent = state.lastSteps.length ? "complete" : "idle";
    $("#askInput").focus();
  }
}

function parseSse(chunk) {
  const lines = chunk.split(/\r?\n/);
  let event = "message";
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith("event:")) event = line.slice(6).trim();
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
  }
  if (!dataLines.length) return null;
  try {
    return { event, data: JSON.parse(dataLines.join("\n")) };
  } catch {
    return null;
  }
}

/* --------------------------------------------------------------------------
   History
   -------------------------------------------------------------------------- */
function saveHistoryEntry(question, result) {
  const entry = {
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: new Date().toISOString(),
    question,
    standalone_question: result.standalone_question || question,
    intent: result.intent || "data_query",
    status: result.status || "success",
    answer: result.answer || "",
    sql: result.sql || "",
    queries: result.queries || [],
    columns: result.columns || [],
    rows: result.rows || [],
    row_count: result.row_count || 0,
    chart_spec: result.chart_spec || {},
    validation: result.validation || {},
    steps: result.steps || [],
    suggested_followups: result.suggested_followups || [],
    clarification_options: result.clarification_options || [],
  };
  state.history.unshift(entry);
  state.history = state.history.slice(0, 30);
  persistHistory();
  renderHistory();
}

function renderHistory() {
  const list = $("#historyList");
  const stats = $("#historyStats");
  const entries = state.history;
  if (!entries.length) {
    stats.innerHTML = "";
    list.innerHTML = `<div class="empty-state">
      <div class="empty-orb"><svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="12" cy="12" r="8.5" stroke="currentColor" stroke-width="1.5"/><path d="M12 7.5V12l3 2" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg></div>
      <h3>No investigations yet</h3>
      <p>Ask a question in the workspace and it will appear here with its SQL, rows and trace.</p>
    </div>`;
    return;
  }

  const successes = entries.filter((entry) => entry.status === "success").length;
  const blocked = entries.filter((entry) => ["blocked", "out_of_scope", "clarification"].includes(entry.status)).length;
  const rows = entries.reduce((sum, entry) => sum + (Number(entry.row_count) || 0), 0);
  stats.innerHTML = [
    ["Investigations", entries.length],
    ["Grounded answers", successes],
    ["Guard / scope", blocked],
    ["Rows returned", fmt(rows)],
  ]
    .map(([label, value]) => `<div class="hstat"><span>${escapeHtml(label)}</span><strong>${escapeHtml(value)}</strong></div>`)
    .join("");

  list.innerHTML = entries
    .map(
      (entry) => `<article class="history-item" data-history="${escapeAttr(entry.id)}">
        <div class="history-head">
          <div class="history-main">
            <h3>${escapeHtml(entry.question)}</h3>
            <p>${new Date(entry.timestamp).toLocaleString()} · ${fmt(entry.row_count)} row(s) · ${escapeHtml(entry.intent || "data_query")}</p>
          </div>
          <div class="history-side">
            <span class="status-chip ${escapeAttr(entry.status)}">${escapeHtml(statusLabel[entry.status] || entry.status)}</span>
            <div class="history-actions">
              <button class="tool-btn" data-history-action="toggle" data-id="${escapeAttr(entry.id)}">Details</button>
              <button class="tool-btn" data-history-action="open" data-id="${escapeAttr(entry.id)}">Open</button>
              <button class="tool-btn" data-history-action="rerun" data-id="${escapeAttr(entry.id)}">Re-run</button>
            </div>
          </div>
        </div>
        <div class="history-body" id="history-body-${escapeAttr(entry.id)}"></div>
      </article>`
    )
    .join("");
}

function renderHistoryBody(entry) {
  const body = $(`#history-body-${CSS.escape(entry.id)}`);
  if (!body) return;
  if (body.dataset.rendered === "1") {
    body.closest(".history-item").classList.toggle("open");
    return;
  }
  body.dataset.rendered = "1";
  const result = { ...entry, status: entry.status };
  const chartId = `history-chart-${entry.id}`;
  const hasChart = entry.chart_spec?.type && entry.chart_spec.type !== "table" && entry.rows?.length;
  body.innerHTML = `<div class="bubble status-bubble ${escapeAttr(entry.status)}">${renderMarkdown(entry.answer)}</div>
    ${hasChart ? `<div class="result-chart" id="${chartId}"></div>` : ""}
    ${entry.columns?.length ? tableHtml(entry.columns, entry.rows || [], entry.row_count || 0) : ""}
    ${entry.sql ? `<details class="result-details"><summary><span>Executed SQL</span><span>read-only</span></summary><div class="details-body"><pre><code>${escapeHtml(entry.sql)}</code></pre></div></details>` : ""}
    ${entry.steps?.length ? `<details class="result-details"><summary><span>Agent trace</span><span>${entry.steps.length} stages</span></summary><div class="details-body"><div class="mini-trace">${entry.steps
      .map((step) => `<div class="trace-row"><span class="trace-dot ${escapeAttr(step.status || "info")}"></span><span class="trace-stage">${escapeHtml(step.stage || "")}</span><span class="trace-detail">${escapeHtml(step.detail || "")}</span><span class="trace-time">${fmtDuration(step.duration_ms)}</span></div>`)
      .join("")}</div></div></details>` : ""}`;
  body.closest(".history-item").classList.add("open");
  if (hasChart) {
    requestAnimationFrame(() => {
      const el = $(`#${CSS.escape(chartId)}`);
      if (!el) return;
      const option = resultOption(entry.chart_spec, entry.rows || []);
      if (!option) {
        el.style.display = "none";
        return;
      }
      const instance = chartMount(el, option);
      if (instance) state.historyCharts.set(entry.id, instance);
    });
  }
  body.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

function openHistoryEntry(entry) {
  state.messages = [
    { role: "user", content: entry.question },
    {
      role: "assistant",
      kind: entry.status === "clarification" ? "clarification" : "result",
      result: { ...entry },
      options: entry.clarification_options || [],
    },
  ];
  $("#emptyChat").classList.add("hidden");
  renderMessages();
  navigate("workspace");
  toast("Investigation re-opened from history.");
}

function rerunHistoryEntry(entry) {
  navigate("workspace");
  ask(entry.standalone_question || entry.question, { fresh: true });
}

function renderMessages() {
  state.resultCharts.forEach((instance) => instance?.dispose?.());
  state.resultCharts.clear();
  const container = $("#messages");
  container.innerHTML = "";
  state.messages.forEach((message) => {
    const id = ++state.messageSeq;
    message.id = id;
    const el = document.createElement("div");
    el.className = `msg ${message.role}`;
    el.dataset.msg = String(id);
    if (message.role === "user") {
      el.innerHTML = `<div class="avatar">YOU</div><div class="msg-body"><div class="bubble">${renderMarkdown(message.content || "")}</div></div>`;
    } else {
      el.innerHTML = messageBody(message, id);
    }
    container.appendChild(el);
    if (message.kind === "result") requestAnimationFrame(() => mountResultChart(message, id));
  });
  scrollChat();
}

/* --------------------------------------------------------------------------
   Composer, navigation, events
   -------------------------------------------------------------------------- */
function autoGrow(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(120, textarea.scrollHeight)}px`;
}

function renderExamples() {
  const html = EXAMPLES.map(
    (question) => `<button class="chip-btn" data-q="${escapeAttr(question)}">${escapeHtml(question)}</button>`
  ).join("");
  $("#exampleChips").innerHTML = html;
  const landingChips = $("#landingExampleChips");
  if (landingChips) landingChips.innerHTML = html;
}

function navigate(page) {
  const allowed = ["landing", "dashboard", "workspace", "history", "records"];
  const target = allowed.includes(page) ? page : "landing";
  state.page = target;
  document.body.classList.toggle("is-landing", target === "landing");
  $$(".page").forEach((section) => section.classList.toggle("hidden", section.id !== `page-${target}`));
  $$(".nav-link").forEach((link) => link.classList.toggle("active", link.dataset.page === target));
  const labels = { landing: "3D Campus", dashboard: "Dashboard", workspace: "Ask Campus", history: "History", records: "Records" };
  $("#pageName").textContent = labels[target];
  if (window.location.hash !== `#${target}`) {
    history.replaceState(null, "", `#${target}`);
  }
  window.scrollTo({ top: 0, behavior: "instant" });
  if (target === "history") renderHistory();
  if (target === "records") {
    if (!state.records) loadRecords();
    else renderRecords();
  }
  requestAnimationFrame(() => {
    resizeCharts();
    if (target === "landing") state.campus?.resize?.();
  });
}

function handleHash() {
  const raw = window.location.hash || "#landing";
  if (raw.startsWith("#landing-")) {
    navigate("landing");
    requestAnimationFrame(() => {
      document.getElementById(raw.slice(1))?.scrollIntoView({ behavior: "smooth" });
    });
    return;
  }
  navigate(raw.slice(1));
}

function setPresetUi(preset) {
  $$(".preset-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.preset === preset));
}

function setMoodUi(mood) {
  $$(".mood-btn").forEach((btn) => btn.classList.toggle("active", btn.dataset.mood === mood));
}

/* --------------------------------------------------------------------------
   Sign In / Create Account & Role-Based Access Control (Admin / Faculty / Student)
   -------------------------------------------------------------------------- */
const AUTH_USERS_KEY = "yantrix_users_v1";
const AUTH_SESSION_KEY = "yantrix_session_v1";
const RECORDS_OVERLAY_KEY = "yantrix_records_overlay_v1";

const ROLE_POLICY = {
  Admin: {
    label: "Admin · Full Read / Write / Delete",
    summary: "Can read, add, edit, and delete student names, attendance, marks, and fees.",
    canAddStudent: true,
    canEditStudent: true,
    canDeleteStudent: true,
    canWriteAttendance: true,
    canDeleteAttendance: true,
    canWriteMarks: true,
    canDeleteMarks: true,
    canEditFees: true,
    canDeleteFees: true,
  },
  Faculty: {
    label: "Faculty · Add Attendance & Marks",
    summary: "Can read all records and add/update Attendance & Marks. Cannot add, edit, or remove student names.",
    canAddStudent: false,
    canEditStudent: false,
    canDeleteStudent: false,
    canWriteAttendance: true,
    canDeleteAttendance: false,
    canWriteMarks: true,
    canDeleteMarks: false,
    canEditFees: false,
    canDeleteFees: false,
  },
  Student: {
    label: "Student · Read-Only",
    summary: "Read-only access: can inspect dashboards, Ask Campus insights, and records without editing.",
    canAddStudent: false,
    canEditStudent: false,
    canDeleteStudent: false,
    canWriteAttendance: false,
    canDeleteAttendance: false,
    canWriteMarks: false,
    canDeleteMarks: false,
    canEditFees: false,
    canDeleteFees: false,
  },
};

function normalizeRole(rawRole) {
  if (rawRole === "Admin" || rawRole === "Administrator") return "Admin";
  if (rawRole === "Faculty" || rawRole === "Academic Advisor" || rawRole === "Department Head") return "Faculty";
  return "Student";
}

function getActiveRole() {
  return normalizeRole(state.user?.role || "Student");
}

function getRolePolicy() {
  return ROLE_POLICY[getActiveRole()] || ROLE_POLICY.Student;
}

function emptyOverlay() {
  return {
    addedStudents: [],
    editedStudents: {},
    deletedStudents: [],
    addedAttendance: [],
    editedAttendance: {},
    deletedAttendance: [],
    addedMarks: [],
    editedMarks: {},
    deletedMarks: [],
    editedFees: {},
    deletedFees: [],
  };
}

function loadRecordsOverlay() {
  try {
    const raw = localStorage.getItem(RECORDS_OVERLAY_KEY);
    if (!raw) return emptyOverlay();
    return { ...emptyOverlay(), ...JSON.parse(raw) };
  } catch {
    return emptyOverlay();
  }
}

function saveRecordsOverlay() {
  try {
    localStorage.setItem(RECORDS_OVERLAY_KEY, JSON.stringify(state.recordsOverlay));
  } catch {
    /* ignore storage limits */
  }
}

function overlayHasChanges() {
  const o = state.recordsOverlay;
  return Boolean(
    o.addedStudents.length ||
      Object.keys(o.editedStudents).length ||
      o.deletedStudents.length ||
      o.addedAttendance.length ||
      Object.keys(o.editedAttendance).length ||
      o.deletedAttendance.length ||
      o.addedMarks.length ||
      Object.keys(o.editedMarks).length ||
      o.deletedMarks.length ||
      Object.keys(o.editedFees).length ||
      o.deletedFees.length
  );
}

async function hashSecret(secret) {
  const input = `yantrix-au-2026:${secret}`;
  if (window.crypto?.subtle) {
    const bytes = new TextEncoder().encode(input);
    const digest = await window.crypto.subtle.digest("SHA-256", bytes);
    return Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("");
  }
  let hash = 2166136261;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

function loadUsers() {
  try {
    const raw = localStorage.getItem(AUTH_USERS_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveUsers(users) {
  try {
    localStorage.setItem(AUTH_USERS_KEY, JSON.stringify(users));
  } catch {
    /* ignore storage quota errors */
  }
}

async function ensureDemoUser() {
  const users = loadUsers();
  const demos = [
    { id: "demo-admin", name: "Vikram Shetty", email: "admin@alliance.edu.in", role: "Admin", department: "Administration", pass: "Admin@2026" },
    { id: "demo-faculty", name: "Dr. Priya Nair", email: "faculty@alliance.edu.in", role: "Faculty", department: "MCA", pass: "Alliance@2026" },
    { id: "demo-student", name: "Ananya Sharma", email: "student@alliance.edu.in", role: "Student", department: "BCA", pass: "Student@2026" },
  ];
  let changed = false;
  for (const demo of demos) {
    if (!users.some((u) => u.email === demo.email)) {
      users.push({
        id: demo.id,
        name: demo.name,
        email: demo.email,
        role: demo.role,
        department: demo.department,
        passwordHash: await hashSecret(demo.pass),
        createdAt: new Date().toISOString(),
      });
      changed = true;
    }
  }
  if (changed) saveUsers(users);
}

function loadSessionUser() {
  try {
    const raw = localStorage.getItem(AUTH_SESSION_KEY) || sessionStorage.getItem(AUTH_SESSION_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function setSessionUser(user, remember = true) {
  state.user = user
    ? { name: user.name, email: user.email, role: normalizeRole(user.role), department: user.department }
    : null;
  try {
    localStorage.removeItem(AUTH_SESSION_KEY);
    sessionStorage.removeItem(AUTH_SESSION_KEY);
    if (state.user) {
      const targetStorage = remember ? localStorage : sessionStorage;
      targetStorage.setItem(AUTH_SESSION_KEY, JSON.stringify(state.user));
    }
  } catch {
    /* ignore storage errors */
  }
  renderAccountUi();
  if (state.page === "records") renderRecords();
}

function userInitials(name) {
  const parts = String(name || "AU").trim().split(/\s+/);
  return parts.slice(0, 2).map((p) => p[0]?.toUpperCase() || "").join("") || "AU";
}

function renderAccountUi() {
  const user = state.user;
  const role = getActiveRole();
  const policy = getRolePolicy();
  const navActions = $("#landingAuthActions");
  const heroCtas = $("#heroAuthCtas");
  const sideAccount = $("#sideAccountBody");
  const topbarRole = $("#topbarRoleBadge");

  if (topbarRole) {
    topbarRole.textContent = policy.label;
    topbarRole.className = `role-badge-pill ${role.toLowerCase()}`;
  }

  if (user) {
    const initials = escapeHtml(userInitials(user.name));
    if (navActions) {
      navActions.innerHTML = `
        <a class="btn ghost" href="#records" data-page="records">Records</a>
        <a class="btn ghost" href="#dashboard" data-page="dashboard">Dashboard</a>
        <button type="button" class="user-chip" data-open-settings="1" title="Open Role Settings">
          <span class="user-avatar">${initials}</span>
          <span class="user-meta"><strong>${escapeHtml(user.name)}</strong><small>${escapeHtml(role)} · ${escapeHtml(user.department)}</small></span>
        </button>
        <button type="button" class="btn ghost" data-signout="1">Sign Out</button>
      `;
    }
    if (heroCtas) {
      heroCtas.innerHTML = `
        <a class="btn primary btn-lg" href="#records" data-page="records">
          Open ${escapeHtml(role)} Records
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-5-6 6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </a>
        <a class="btn ghost btn-lg" href="#dashboard" data-page="dashboard">Live Dashboard</a>
        <a class="btn ghost btn-lg" href="#workspace" data-page="workspace">Ask Campus AI</a>
      `;
    }
    if (sideAccount) {
      sideAccount.innerHTML = `
        <div class="side-account-user">
          <strong>${escapeHtml(user.name)}</strong>
          <small>${escapeHtml(role)} · ${escapeHtml(user.department)}</small>
        </div>
        <button type="button" class="btn ghost btn-sm" data-open-settings="1">Settings</button>
      `;
    }
  } else {
    if (navActions) {
      navActions.innerHTML = `
        <a class="btn ghost" href="#dashboard" data-page="dashboard">Dashboard</a>
        <button type="button" class="btn ghost" data-open-auth="signin">Sign In</button>
        <button type="button" class="btn primary" data-open-auth="signup">
          Create Account
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-5-6 6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
      `;
    }
    if (heroCtas) {
      heroCtas.innerHTML = `
        <button type="button" class="btn primary btn-lg" data-open-auth="signup">
          Create Free Account
          <svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M5 12h14m-5-6 6 6-6 6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>
        </button>
        <button type="button" class="btn ghost btn-lg" data-open-auth="signin">Sign In</button>
        <a class="btn ghost btn-lg" href="#dashboard" data-page="dashboard">Preview Dashboard</a>
      `;
    }
    if (sideAccount) {
      sideAccount.innerHTML = `
        <div class="side-account-guest">
          <strong>Guest (Read-Only)</strong>
          <small>Sign in as Admin, Faculty, or Student</small>
        </div>
        <button type="button" class="btn ghost btn-sm" data-open-auth="signin">Sign In</button>
      `;
    }
  }

  renderSettingsModalState();
}

function renderSettingsModalState() {
  const role = getActiveRole();
  const user = state.user;
  const sub = $("#settingsUserSubtitle");
  if (sub) {
    sub.textContent = user
      ? `${user.name} (${user.email}) · Active Role: ${role}`
      : "Not signed in · Browsing with Student (Read-Only) permissions";
  }
  $$(".matrix-row[data-matrix-role]").forEach((row) => {
    row.classList.toggle("active-role", row.dataset.matrixRole === role);
  });
  $("#settingsSignoutBtn")?.classList.toggle("hidden", !user);
}

function updateSignupRoleNote() {
  const sel = $("#signupRole");
  const note = $("#authRoleNote");
  if (!sel || !note) return;
  const role = normalizeRole(sel.value);
  note.innerHTML = `<strong>${escapeHtml(role)} Permissions:</strong> ${escapeHtml(ROLE_POLICY[role].summary)}`;
}

function showAuthError(message) {
  const err = $("#authError");
  if (!err) return;
  err.textContent = message || "";
  err.classList.toggle("hidden", !message);
}

function switchAuthTab(tab) {
  const isSignup = tab === "signup";
  $$(".auth-tab").forEach((el) => {
    const active = el.dataset.authTab === tab;
    el.classList.toggle("active", active);
    el.setAttribute("aria-selected", active ? "true" : "false");
  });
  $("#signinForm")?.classList.toggle("hidden", isSignup);
  $("#signupForm")?.classList.toggle("hidden", !isSignup);
  $("#authModalTitle").textContent = isSignup ? "Create Your Account" : "Welcome Back";
  updateSignupRoleNote();
  showAuthError("");
}

function openAuthModal(tab = "signin") {
  switchAuthTab(tab);
  $("#authModal")?.classList.remove("hidden");
  requestAnimationFrame(() => {
    const targetInput = tab === "signup" ? $("#signupName") : $("#signinEmail");
    targetInput?.focus();
  });
}

function closeAuthModal() {
  $("#authModal")?.classList.add("hidden");
  showAuthError("");
}

function openSettingsModal() {
  renderSettingsModalState();
  $("#settingsModal")?.classList.remove("hidden");
}

function closeSettingsModal() {
  $("#settingsModal")?.classList.add("hidden");
}

async function loginDemoRole(roleName) {
  await ensureDemoUser();
  const targetRole = normalizeRole(roleName);
  const emailMap = {
    Admin: "admin@alliance.edu.in",
    Faculty: "faculty@alliance.edu.in",
    Student: "student@alliance.edu.in",
  };
  const users = loadUsers();
  const found = users.find((u) => u.email === emailMap[targetRole]);
  if (found) {
    setSessionUser(found, true);
    closeAuthModal();
    closeSettingsModal();
    toast(`Signed in as ${found.name} (${found.role})`);
  }
}

/* --------------------------------------------------------------------------
   Role-Based Records Workspace (#page-records)
   -------------------------------------------------------------------------- */
async function loadRecords() {
  const wrap = $("#recordsTableWrap");
  if (wrap) wrap.innerHTML = '<div class="chart-empty">Loading live university records…</div>';
  try {
    const data = await api("/api/records");
    state.records = data;
    const deptSel = $("#recordsDeptFilter");
    if (deptSel) {
      const depts = [...new Set((data.students || []).map((s) => s.department).filter(Boolean))].sort();
      deptSel.innerHTML = ["All", ...depts]
        .map((d) => `<option value="${escapeAttr(d)}">${d === "All" ? "All Departments" : escapeHtml(d)}</option>`)
        .join("");
      deptSel.value = state.recordsDept;
    }
    renderRecords();
  } catch (error) {
    if (wrap) wrap.innerHTML = `<div class="chart-empty">Could not load records: ${escapeHtml(error.message)}</div>`;
  }
}

function getMergedStudents() {
  const base = state.records?.students || [];
  const o = state.recordsOverlay;
  const deleted = new Set(o.deletedStudents);
  const merged = base
    .filter((s) => !deleted.has(s.student_id))
    .map((s) => (o.editedStudents[s.student_id] ? { ...s, ...o.editedStudents[s.student_id] } : s));
  for (const added of o.addedStudents) {
    if (!deleted.has(added.student_id)) merged.unshift(added);
  }
  return merged;
}

function getStudentNameMap() {
  const map = new Map();
  for (const s of getMergedStudents()) {
    map.set(s.student_id, { name: s.full_name, department: s.department });
  }
  return map;
}

function getMergedAttendance() {
  const base = state.records?.attendance || [];
  const o = state.recordsOverlay;
  const deleted = new Set(o.deletedAttendance);
  const deletedStudents = new Set(o.deletedStudents);
  const nameMap = getStudentNameMap();
  const merged = base
    .filter((r) => !deleted.has(String(r.attendance_id)) && !deletedStudents.has(r.student_id))
    .map((r) => {
      const row = o.editedAttendance[String(r.attendance_id)] ? { ...r, ...o.editedAttendance[String(r.attendance_id)] } : { ...r };
      const st = nameMap.get(row.student_id);
      if (st) {
        row.student_name = st.name;
        row.department = st.department;
      }
      row.attendance_pct = row.total_classes > 0 ? Math.round((row.classes_attended * 1000) / row.total_classes) / 10 : 0;
      return row;
    });
  for (const added of o.addedAttendance) {
    if (!deleted.has(String(added.attendance_id)) && !deletedStudents.has(added.student_id)) {
      const st = nameMap.get(added.student_id);
      merged.unshift({
        ...added,
        student_name: st?.name || added.student_name || added.student_id,
        department: st?.department || added.department || "—",
        attendance_pct: added.total_classes > 0 ? Math.round((added.classes_attended * 1000) / added.total_classes) / 10 : 0,
      });
    }
  }
  return merged;
}

function getMergedMarks() {
  const base = state.records?.marks || [];
  const o = state.recordsOverlay;
  const deleted = new Set(o.deletedMarks);
  const deletedStudents = new Set(o.deletedStudents);
  const nameMap = getStudentNameMap();
  const merged = base
    .filter((r) => !deleted.has(String(r.assessment_id)) && !deletedStudents.has(r.student_id))
    .map((r) => {
      const row = o.editedMarks[String(r.assessment_id)] ? { ...r, ...o.editedMarks[String(r.assessment_id)] } : { ...r };
      const st = nameMap.get(row.student_id);
      if (st) {
        row.student_name = st.name;
        row.department = st.department;
      }
      row.total_marks = Math.round((Number(row.internal_marks) + Number(row.exam_marks)) * 10) / 10;
      return row;
    });
  for (const added of o.addedMarks) {
    if (!deleted.has(String(added.assessment_id)) && !deletedStudents.has(added.student_id)) {
      const st = nameMap.get(added.student_id);
      merged.unshift({
        ...added,
        student_name: st?.name || added.student_name || added.student_id,
        department: st?.department || added.department || "—",
        total_marks: Math.round((Number(added.internal_marks) + Number(added.exam_marks)) * 10) / 10,
      });
    }
  }
  return merged;
}

function getMergedFees() {
  const base = state.records?.fees || [];
  const o = state.recordsOverlay;
  const deleted = new Set(o.deletedFees);
  const deletedStudents = new Set(o.deletedStudents);
  const nameMap = getStudentNameMap();
  return base
    .filter((r) => !deleted.has(String(r.payment_id)) && !deletedStudents.has(r.student_id))
    .map((r) => {
      const row = o.editedFees[String(r.payment_id)] ? { ...r, ...o.editedFees[String(r.payment_id)] } : { ...r };
      const st = nameMap.get(row.student_id);
      if (st) {
        row.student_name = st.name;
        row.department = st.department;
      }
      row.balance = Math.max(0, Number(row.total_fees) - Number(row.amount_paid));
      return row;
    });
}

function renderRecords() {
  const role = getActiveRole();
  const policy = getRolePolicy();
  const tab = state.recordsTab;
  const banner = $("#recordsRoleBanner");
  const titleEl = $("#recordsBannerTitle");
  const descEl = $("#recordsBannerDesc");
  const primaryBtn = $("#recordsPrimaryActionBtn");
  const resetBtn = $("#resetOverlayBtn");
  const countLabel = $("#recordsCountLabel");
  const wrap = $("#recordsTableWrap");

  if (banner) banner.className = `role-banner glass ${role.toLowerCase()}`;
  if (titleEl) titleEl.textContent = policy.label;
  if (descEl) descEl.textContent = policy.summary;
  if (resetBtn) resetBtn.classList.toggle("hidden", !overlayHasChanges() || role === "Student");

  $$(".records-tab").forEach((b) => b.classList.toggle("active", b.dataset.recTab === tab));

  if (primaryBtn) {
    let btnLabel = "";
    if (tab === "students" && policy.canAddStudent) btnLabel = "+ Add Student";
    else if (tab === "attendance" && policy.canWriteAttendance) btnLabel = "+ Add Attendance";
    else if (tab === "marks" && policy.canWriteMarks) btnLabel = "+ Add Marks";
    primaryBtn.textContent = btnLabel;
    primaryBtn.classList.toggle("hidden", !btnLabel);
  }

  if (!state.records) return;

  const q = state.recordsSearch.trim().toLowerCase();
  const dept = state.recordsDept || "All";
  let rows = [];
  if (tab === "students") rows = getMergedStudents();
  else if (tab === "attendance") rows = getMergedAttendance();
  else if (tab === "marks") rows = getMergedMarks();
  else rows = getMergedFees();

  rows = rows.filter((row) => {
    if (dept !== "All" && row.department !== dept) return false;
    if (!q) return true;
    return Object.values(row).some((val) => String(val ?? "").toLowerCase().includes(q));
  });

  if (countLabel) {
    countLabel.textContent = `Showing ${Math.min(rows.length, 150)} of ${rows.length} matching ${tab} records`;
  }

  const slice = rows.slice(0, 150);
  if (!slice.length) {
    wrap.innerHTML = '<div class="chart-empty">No matching records found.</div>';
    return;
  }

  if (tab === "students") {
    wrap.innerHTML = `<table>
      <thead><tr><th>ID</th><th>Student Name</th><th>Department</th><th>Sem</th><th>Email</th><th>Admission</th><th>Actions</th></tr></thead>
      <tbody>${slice.map((r) => `<tr>
        <td>${escapeHtml(r.student_id)}</td>
        <td><strong>${escapeHtml(r.full_name)}</strong></td>
        <td>${escapeHtml(r.department)}</td>
        <td>${escapeHtml(r.semester)}</td>
        <td>${escapeHtml(r.email)}</td>
        <td>${escapeHtml(r.admission_year)}</td>
        <td>${
          policy.canEditStudent || policy.canDeleteStudent
            ? `<div class="row-actions">
                ${policy.canEditStudent ? `<button type="button" class="row-btn" data-rec-edit="student" data-rec-id="${escapeAttr(r.student_id)}">Edit</button>` : ""}
                ${policy.canDeleteStudent ? `<button type="button" class="row-btn danger" data-rec-del="student" data-rec-id="${escapeAttr(r.student_id)}">Delete</button>` : ""}
              </div>`
            : `<span class="row-lock">Read-Only</span>`
        }</td>
      </tr>`).join("")}</tbody></table>`;
    return;
  }

  if (tab === "attendance") {
    wrap.innerHTML = `<table>
      <thead><tr><th>ID</th><th>Student</th><th>Department</th><th>Course</th><th>Attended</th><th>Total</th><th>%</th><th>Actions</th></tr></thead>
      <tbody>${slice.map((r) => `<tr>
        <td>#${escapeHtml(r.attendance_id)}</td>
        <td><strong>${escapeHtml(r.student_name)}</strong> (${escapeHtml(r.student_id)})</td>
        <td>${escapeHtml(r.department)}</td>
        <td>${escapeHtml(r.course_name)}</td>
        <td>${escapeHtml(r.classes_attended)}</td>
        <td>${escapeHtml(r.total_classes)}</td>
        <td>${escapeHtml(r.attendance_pct)}%</td>
        <td>${
          policy.canWriteAttendance || policy.canDeleteAttendance
            ? `<div class="row-actions">
                ${policy.canWriteAttendance ? `<button type="button" class="row-btn" data-rec-edit="attendance" data-rec-id="${escapeAttr(r.attendance_id)}">Update</button>` : ""}
                ${policy.canDeleteAttendance ? `<button type="button" class="row-btn danger" data-rec-del="attendance" data-rec-id="${escapeAttr(r.attendance_id)}">Delete</button>` : ""}
              </div>`
            : `<span class="row-lock">Read-Only</span>`
        }</td>
      </tr>`).join("")}</tbody></table>`;
    return;
  }

  if (tab === "marks") {
    wrap.innerHTML = `<table>
      <thead><tr><th>ID</th><th>Student</th><th>Department</th><th>Course</th><th>Internal</th><th>Exam</th><th>Total /100</th><th>Assignment</th><th>Actions</th></tr></thead>
      <tbody>${slice.map((r) => `<tr>
        <td>#${escapeHtml(r.assessment_id)}</td>
        <td><strong>${escapeHtml(r.student_name)}</strong> (${escapeHtml(r.student_id)})</td>
        <td>${escapeHtml(r.department)}</td>
        <td>${escapeHtml(r.course_name)}</td>
        <td>${escapeHtml(r.internal_marks)}</td>
        <td>${escapeHtml(r.exam_marks)}</td>
        <td><strong>${escapeHtml(r.total_marks)}</strong></td>
        <td>${escapeHtml(r.assignment_score)}</td>
        <td>${
          policy.canWriteMarks || policy.canDeleteMarks
            ? `<div class="row-actions">
                ${policy.canWriteMarks ? `<button type="button" class="row-btn" data-rec-edit="marks" data-rec-id="${escapeAttr(r.assessment_id)}">Update</button>` : ""}
                ${policy.canDeleteMarks ? `<button type="button" class="row-btn danger" data-rec-del="marks" data-rec-id="${escapeAttr(r.assessment_id)}">Delete</button>` : ""}
              </div>`
            : `<span class="row-lock">Read-Only</span>`
        }</td>
      </tr>`).join("")}</tbody></table>`;
    return;
  }

  wrap.innerHTML = `<table>
    <thead><tr><th>ID</th><th>Student</th><th>Department</th><th>Total Fees</th><th>Paid</th><th>Balance</th><th>Status</th><th>Actions</th></tr></thead>
    <tbody>${slice.map((r) => `<tr>
      <td>#${escapeHtml(r.payment_id)}</td>
      <td><strong>${escapeHtml(r.student_name)}</strong> (${escapeHtml(r.student_id)})</td>
      <td>${escapeHtml(r.department)}</td>
      <td>${fmtCurrency(r.total_fees)}</td>
      <td>${fmtCurrency(r.amount_paid)}</td>
      <td>${fmtCurrency(r.balance)}</td>
      <td>${escapeHtml(r.payment_status)}</td>
      <td>${
        policy.canEditFees || policy.canDeleteFees
          ? `<div class="row-actions">
              ${policy.canEditFees ? `<button type="button" class="row-btn" data-rec-edit="fee" data-rec-id="${escapeAttr(r.payment_id)}">Update</button>` : ""}
              ${policy.canDeleteFees ? `<button type="button" class="row-btn danger" data-rec-del="fee" data-rec-id="${escapeAttr(r.payment_id)}">Delete</button>` : ""}
            </div>`
          : `<span class="row-lock">Read-Only</span>`
      }</td>
    </tr>`).join("")}</tbody></table>`;
}

function closeRecordEditModal() {
  $("#recordEditModal")?.classList.add("hidden");
  $("#recordEditError")?.classList.add("hidden");
}

function showRecordEditError(msg) {
  const el = $("#recordEditError");
  if (!el) return;
  el.textContent = msg || "";
  el.classList.toggle("hidden", !msg);
}

function openRecordEditor(kind, recordId = null) {
  const policy = getRolePolicy();
  const role = getActiveRole();
  const modal = $("#recordEditModal");
  const title = $("#recordEditTitle");
  const sub = $("#recordEditSub");
  const form = $("#recordEditForm");
  if (!modal || !form) return;

  if (kind === "student") {
    if (recordId ? !policy.canEditStudent : !policy.canAddStudent) {
      toast(`${role} role cannot ${recordId ? "edit" : "add"} students.`, "error");
      return;
    }
    const existing = recordId ? getMergedStudents().find((s) => s.student_id === recordId) : null;
    title.textContent = existing ? `Edit Student · ${existing.student_id}` : "Add New Student";
    sub.textContent = "Admin permission · Student directory record";
    const nextId = existing?.student_id || `U${String(getMergedStudents().length + 1).padStart(4, "0")}`;
    form.dataset.kind = "student";
    form.dataset.recId = existing ? existing.student_id : "";
    form.innerHTML = `
      <label class="field"><span>Student ID</span><input type="text" name="student_id" value="${escapeAttr(nextId)}" ${existing ? "readonly" : "required"} /></label>
      <label class="field"><span>Full Name</span><input type="text" name="full_name" value="${escapeAttr(existing?.full_name || "")}" required placeholder="e.g. Rohan Verma" /></label>
      <div class="field-grid">
        <label class="field"><span>Department</span><select name="department">
          ${["BCA", "BSc Data Science", "MCA"].map((d) => `<option value="${d}" ${existing?.department === d ? "selected" : ""}>${d}</option>`).join("")}
        </select></label>
        <label class="field"><span>Semester</span><select name="semester">
          ${[2, 4, 6].map((s) => `<option value="${s}" ${Number(existing?.semester) === s ? "selected" : ""}>Semester ${s}</option>`).join("")}
        </select></label>
      </div>
      <div class="field-grid">
        <label class="field"><span>Email</span><input type="email" name="email" value="${escapeAttr(existing?.email || `${nextId.toLowerCase()}@example.edu`)}" required /></label>
        <label class="field"><span>Admission Year</span><input type="number" name="admission_year" value="${escapeAttr(existing?.admission_year || 2026)}" min="2020" max="2030" required /></label>
      </div>
      <button type="submit" class="btn primary btn-block">${existing ? "Save Student Changes" : "Add Student"}</button>
    `;
  } else if (kind === "attendance") {
    if (!policy.canWriteAttendance) {
      toast(`${role} role cannot modify attendance.`, "error");
      return;
    }
    const existing = recordId ? getMergedAttendance().find((r) => String(r.attendance_id) === String(recordId)) : null;
    const students = getMergedStudents();
    const courses = state.records?.courses || [];
    title.textContent = existing ? `Update Attendance · #${existing.attendance_id}` : "Add Attendance Record";
    sub.textContent = `${role} permission · Attendance tracking`;
    form.dataset.kind = "attendance";
    form.dataset.recId = existing ? String(existing.attendance_id) : "";
    form.innerHTML = `
      <label class="field"><span>Student</span><select name="student_id" ${existing ? "disabled" : ""}>
        ${students.map((s) => `<option value="${escapeAttr(s.student_id)}" ${existing?.student_id === s.student_id ? "selected" : ""}>${escapeHtml(s.student_id)} · ${escapeHtml(s.full_name)}</option>`).join("")}
      </select></label>
      <label class="field"><span>Course</span><select name="course_id" ${existing ? "disabled" : ""}>
        ${courses.map((c) => `<option value="${escapeAttr(c.course_id)}" ${existing?.course_id === c.course_id ? "selected" : ""}>${escapeHtml(c.course_id)} · ${escapeHtml(c.course_name)}</option>`).join("")}
      </select></label>
      <div class="field-grid">
        <label class="field"><span>Classes Attended</span><input type="number" name="classes_attended" value="${escapeAttr(existing?.classes_attended ?? 24)}" min="0" max="100" required /></label>
        <label class="field"><span>Total Classes</span><input type="number" name="total_classes" value="${escapeAttr(existing?.total_classes ?? 30)}" min="1" max="120" required /></label>
      </div>
      <button type="submit" class="btn primary btn-block">${existing ? "Update Attendance" : "Add Attendance"}</button>
    `;
  } else if (kind === "marks") {
    if (!policy.canWriteMarks) {
      toast(`${role} role cannot modify marks.`, "error");
      return;
    }
    const existing = recordId ? getMergedMarks().find((r) => String(r.assessment_id) === String(recordId)) : null;
    const students = getMergedStudents();
    const courses = state.records?.courses || [];
    title.textContent = existing ? `Update Marks · #${existing.assessment_id}` : "Add Assessment Marks";
    sub.textContent = `${role} permission · Internal & Exam scores`;
    form.dataset.kind = "marks";
    form.dataset.recId = existing ? String(existing.assessment_id) : "";
    form.innerHTML = `
      <label class="field"><span>Student</span><select name="student_id" ${existing ? "disabled" : ""}>
        ${students.map((s) => `<option value="${escapeAttr(s.student_id)}" ${existing?.student_id === s.student_id ? "selected" : ""}>${escapeHtml(s.student_id)} · ${escapeHtml(s.full_name)}</option>`).join("")}
      </select></label>
      <label class="field"><span>Course</span><select name="course_id" ${existing ? "disabled" : ""}>
        ${courses.map((c) => `<option value="${escapeAttr(c.course_id)}" ${existing?.course_id === c.course_id ? "selected" : ""}>${escapeHtml(c.course_id)} · ${escapeHtml(c.course_name)}</option>`).join("")}
      </select></label>
      <div class="field-grid">
        <label class="field"><span>Internal (/30)</span><input type="number" step="0.1" name="internal_marks" value="${escapeAttr(existing?.internal_marks ?? 22)}" min="0" max="30" required /></label>
        <label class="field"><span>Exam (/70)</span><input type="number" step="0.1" name="exam_marks" value="${escapeAttr(existing?.exam_marks ?? 48)}" min="0" max="70" required /></label>
      </div>
      <label class="field"><span>Assignment Score (/100)</span><input type="number" step="0.1" name="assignment_score" value="${escapeAttr(existing?.assignment_score ?? 75)}" min="0" max="100" required /></label>
      <button type="submit" class="btn primary btn-block">${existing ? "Update Marks" : "Add Marks"}</button>
    `;
  } else if (kind === "fee") {
    if (!policy.canEditFees) {
      toast(`${role} role cannot update fee records.`, "error");
      return;
    }
    const existing = getMergedFees().find((r) => String(r.payment_id) === String(recordId));
    if (!existing) return;
    title.textContent = `Update Fee · ${existing.student_name}`;
    sub.textContent = "Admin permission · Fee status update";
    form.dataset.kind = "fee";
    form.dataset.recId = String(existing.payment_id);
    form.innerHTML = `
      <label class="field"><span>Total Fees (₹)</span><input type="number" name="total_fees" value="${escapeAttr(existing.total_fees)}" min="0" required /></label>
      <label class="field"><span>Amount Paid (₹)</span><input type="number" name="amount_paid" value="${escapeAttr(existing.amount_paid)}" min="0" required /></label>
      <label class="field"><span>Payment Status</span><select name="payment_status">
        ${["Paid", "Partial"].map((st) => `<option value="${st}" ${existing.payment_status === st ? "selected" : ""}>${st}</option>`).join("")}
      </select></label>
      <button type="submit" class="btn primary btn-block">Save Fee Update</button>
    `;
  }

  showRecordEditError("");
  modal.classList.remove("hidden");
}

function handleDeleteRecord(kind, recId) {
  const policy = getRolePolicy();
  const role = getActiveRole();
  const o = state.recordsOverlay;

  if (kind === "student") {
    if (!policy.canDeleteStudent) {
      toast(`${role} role cannot remove student records.`, "error");
      return;
    }
    if (!o.deletedStudents.includes(recId)) o.deletedStudents.push(recId);
    o.addedStudents = o.addedStudents.filter((s) => s.student_id !== recId);
    delete o.editedStudents[recId];
    toast(`Removed student ${recId} from workspace view.`);
  } else if (kind === "attendance") {
    if (!policy.canDeleteAttendance) {
      toast(`${role} role cannot delete attendance records.`, "error");
      return;
    }
    const key = String(recId);
    if (!o.deletedAttendance.includes(key)) o.deletedAttendance.push(key);
    o.addedAttendance = o.addedAttendance.filter((r) => String(r.attendance_id) !== key);
    delete o.editedAttendance[key];
    toast(`Deleted attendance #${key}.`);
  } else if (kind === "marks") {
    if (!policy.canDeleteMarks) {
      toast(`${role} role cannot delete marks records.`, "error");
      return;
    }
    const key = String(recId);
    if (!o.deletedMarks.includes(key)) o.deletedMarks.push(key);
    o.addedMarks = o.addedMarks.filter((r) => String(r.assessment_id) !== key);
    delete o.editedMarks[key];
    toast(`Deleted marks #${key}.`);
  } else if (kind === "fee") {
    if (!policy.canDeleteFees) {
      toast(`${role} role cannot delete fee records.`, "error");
      return;
    }
    const key = String(recId);
    if (!o.deletedFees.includes(key)) o.deletedFees.push(key);
    delete o.editedFees[key];
    toast(`Deleted fee record #${key}.`);
  }
  saveRecordsOverlay();
  renderRecords();
}

function bindEvents() {
  window.addEventListener("hashchange", handleHash);

  $$(".mood-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.campus?.setMode?.(btn.dataset.mood);
      setMoodUi(btn.dataset.mood);
    });
  });

  $$(".preset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.campus?.setPreset?.(btn.dataset.preset);
      setPresetUi(btn.dataset.preset);
    });
  });

  $$(".arch-card").forEach((card) => {
    card.addEventListener("click", () => {
      const preset = card.dataset.fly;
      state.campus?.setPreset?.(preset);
      setPresetUi(preset);
      $("#hero")?.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  });

  $("#signupRole")?.addEventListener("change", updateSignupRoleNote);

  $("#authCloseBtn")?.addEventListener("click", closeAuthModal);
  $("#authModal")?.addEventListener("click", (event) => {
    if (event.target.id === "authModal") closeAuthModal();
  });
  $("#settingsCloseBtn")?.addEventListener("click", closeSettingsModal);
  $("#settingsModal")?.addEventListener("click", (event) => {
    if (event.target.id === "settingsModal") closeSettingsModal();
  });
  $("#recordEditCloseBtn")?.addEventListener("click", closeRecordEditModal);
  $("#recordEditModal")?.addEventListener("click", (event) => {
    if (event.target.id === "recordEditModal") closeRecordEditModal();
  });

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      closeAuthModal();
      closeSettingsModal();
      closeRecordEditModal();
    }
  });

  $("#signinForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = $("#signinEmail").value.trim().toLowerCase();
    const password = $("#signinPassword").value;
    const remember = $("#signinRemember")?.checked ?? true;
    if (!email || !email.includes("@")) {
      showAuthError("Please enter a valid university email address.");
      return;
    }
    if (!password) {
      showAuthError("Please enter your password.");
      return;
    }
    await ensureDemoUser();
    const users = loadUsers();
    const found = users.find((u) => u.email === email);
    const hashed = await hashSecret(password);
    if (!found || found.passwordHash !== hashed) {
      showAuthError("Invalid email or password. Use a Quick Demo button or create a new account.");
      return;
    }
    setSessionUser(found, remember);
    closeAuthModal();
    toast(`Signed in as ${found.name} (${normalizeRole(found.role)})`);
  });

  $("#signupForm")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = $("#signupName").value.trim();
    const email = $("#signupEmail").value.trim().toLowerCase();
    const role = normalizeRole($("#signupRole").value);
    const department = $("#signupDept").value;
    const password = $("#signupPassword").value;
    const confirm = $("#signupConfirm").value;

    if (name.length < 2) {
      showAuthError("Please enter your full name (at least 2 characters).");
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      showAuthError("Please enter a valid email address.");
      return;
    }
    if (password.length < 6) {
      showAuthError("Password must be at least 6 characters.");
      return;
    }
    if (password !== confirm) {
      showAuthError("Passwords do not match.");
      return;
    }

    await ensureDemoUser();
    const users = loadUsers();
    if (users.some((u) => u.email === email)) {
      showAuthError("An account with this email already exists. Please sign in instead.");
      return;
    }

    const newUser = {
      id: `user-${Date.now()}`,
      name,
      email,
      role,
      department,
      passwordHash: await hashSecret(password),
      createdAt: new Date().toISOString(),
    };
    users.push(newUser);
    saveUsers(users);
    setSessionUser(newUser, true);
    closeAuthModal();
    $("#signupForm").reset();
    toast(`Account created (${role})! Welcome, ${name}`);
  });

  $("#recordsSearch")?.addEventListener("input", (event) => {
    state.recordsSearch = event.target.value || "";
    renderRecords();
  });
  $("#recordsDeptFilter")?.addEventListener("change", (event) => {
    state.recordsDept = event.target.value || "All";
    renderRecords();
  });
  $("#recordsPrimaryActionBtn")?.addEventListener("click", () => {
    const tab = state.recordsTab;
    if (tab === "students") openRecordEditor("student");
    else if (tab === "attendance") openRecordEditor("attendance");
    else if (tab === "marks") openRecordEditor("marks");
  });

  const resetOverlay = () => {
    state.recordsOverlay = emptyOverlay();
    saveRecordsOverlay();
    renderRecords();
    toast("Workspace edits reset to live read-only database.");
  };
  $("#resetOverlayBtn")?.addEventListener("click", resetOverlay);
  $("#settingsResetBtn")?.addEventListener("click", resetOverlay);

  $("#recordEditForm")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    const kind = form.dataset.kind;
    const recId = form.dataset.recId;
    const policy = getRolePolicy();
    const data = new FormData(form);
    const o = state.recordsOverlay;

    if (kind === "student") {
      if (recId ? !policy.canEditStudent : !policy.canAddStudent) {
        showRecordEditError("Permission denied for your current role.");
        return;
      }
      const studentId = (recId || String(data.get("student_id") || "")).trim().toUpperCase();
      const fullName = String(data.get("full_name") || "").trim();
      const department = String(data.get("department") || "BCA");
      const semester = Number(data.get("semester") || 2);
      const email = String(data.get("email") || "").trim();
      const admissionYear = Number(data.get("admission_year") || 2026);
      if (!studentId || fullName.length < 2) {
        showRecordEditError("Student ID and full name are required.");
        return;
      }
      if (recId) {
        const addedIdx = o.addedStudents.findIndex((s) => s.student_id === recId);
        const updated = { student_id: recId, full_name: fullName, department, semester, email, admission_year: admissionYear };
        if (addedIdx >= 0) o.addedStudents[addedIdx] = updated;
        else o.editedStudents[recId] = updated;
        toast(`Updated student ${fullName}`);
      } else {
        if (getMergedStudents().some((s) => s.student_id === studentId)) {
          showRecordEditError(`Student ID ${studentId} already exists.`);
          return;
        }
        o.addedStudents.unshift({ student_id: studentId, full_name: fullName, department, semester, email, admission_year: admissionYear });
        toast(`Added student ${fullName} (${studentId})`);
      }
    } else if (kind === "attendance") {
      if (!policy.canWriteAttendance) {
        showRecordEditError("Permission denied for your current role.");
        return;
      }
      const attended = Number(data.get("classes_attended"));
      const total = Number(data.get("total_classes"));
      if (!Number.isFinite(attended) || !Number.isFinite(total) || total <= 0 || attended < 0 || attended > total) {
        showRecordEditError("Classes attended must be between 0 and total classes.");
        return;
      }
      if (recId) {
        const addedIdx = o.addedAttendance.findIndex((r) => String(r.attendance_id) === recId);
        if (addedIdx >= 0) {
          o.addedAttendance[addedIdx].classes_attended = attended;
          o.addedAttendance[addedIdx].total_classes = total;
        } else {
          o.editedAttendance[recId] = { classes_attended: attended, total_classes: total };
        }
        toast(`Updated attendance #${recId}`);
      } else {
        const studentId = String(data.get("student_id") || "");
        const courseId = String(data.get("course_id") || "");
        const course = (state.records?.courses || []).find((c) => c.course_id === courseId);
        const newId = `NEW-${Date.now().toString().slice(-4)}`;
        o.addedAttendance.unshift({
          attendance_id: newId,
          student_id: studentId,
          course_id: courseId,
          course_name: course?.course_name || courseId,
          classes_attended: attended,
          total_classes: total,
        });
        toast(`Added attendance for ${studentId}`);
      }
    } else if (kind === "marks") {
      if (!policy.canWriteMarks) {
        showRecordEditError("Permission denied for your current role.");
        return;
      }
      const internal = Number(data.get("internal_marks"));
      const exam = Number(data.get("exam_marks"));
      const assign = Number(data.get("assignment_score"));
      if (internal < 0 || internal > 30 || exam < 0 || exam > 70 || assign < 0 || assign > 100) {
        showRecordEditError("Internal must be 0–30, Exam 0–70, and Assignment 0–100.");
        return;
      }
      if (recId) {
        const addedIdx = o.addedMarks.findIndex((r) => String(r.assessment_id) === recId);
        if (addedIdx >= 0) {
          o.addedMarks[addedIdx].internal_marks = internal;
          o.addedMarks[addedIdx].exam_marks = exam;
          o.addedMarks[addedIdx].assignment_score = assign;
        } else {
          o.editedMarks[recId] = { internal_marks: internal, exam_marks: exam, assignment_score: assign };
        }
        toast(`Updated marks #${recId}`);
      } else {
        const studentId = String(data.get("student_id") || "");
        const courseId = String(data.get("course_id") || "");
        const course = (state.records?.courses || []).find((c) => c.course_id === courseId);
        const newId = `NEW-${Date.now().toString().slice(-4)}`;
        o.addedMarks.unshift({
          assessment_id: newId,
          student_id: studentId,
          course_id: courseId,
          course_name: course?.course_name || courseId,
          internal_marks: internal,
          exam_marks: exam,
          assignment_score: assign,
        });
        toast(`Added marks for ${studentId}`);
      }
    } else if (kind === "fee") {
      if (!policy.canEditFees) {
        showRecordEditError("Permission denied for your current role.");
        return;
      }
      const totalFees = Number(data.get("total_fees"));
      const amountPaid = Number(data.get("amount_paid"));
      const status = String(data.get("payment_status") || "Partial");
      o.editedFees[recId] = { total_fees: totalFees, amount_paid: amountPaid, payment_status: status };
      toast(`Updated fee record #${recId}`);
    }

    saveRecordsOverlay();
    closeRecordEditModal();
    renderRecords();
  });

  $("#deptFilter").addEventListener("change", (event) => {
    state.dept = event.target.value || "All";
    loadDashboard();
  });
  $("#semFilter").addEventListener("change", (event) => {
    state.sem = event.target.value || "All";
    loadDashboard();
  });

  $("#refreshBtn").addEventListener("click", async () => {
    const button = $("#refreshBtn");
    button.classList.add("spin");
    try {
      await refreshStatus();
      await loadDashboard();
      renderHistory();
      toast("Live data refreshed.");
    } finally {
      window.setTimeout(() => button.classList.remove("spin"), 500);
    }
  });

  $("#tourBtn").addEventListener("click", () => {
    if (!state.campus) return;
    const running = state.campus.toggle();
    $("#tourLabel").textContent = running ? "Pause 3D" : "Play 3D";
  });

  $("#askForm").addEventListener("submit", (event) => {
    event.preventDefault();
    const input = $("#askInput");
    const question = input.value.trim();
    if (!question) return;
    input.value = "";
    autoGrow(input);
    ask(question);
  });

  $("#askInput").addEventListener("input", (event) => autoGrow(event.target));
  $("#askInput").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      $("#askForm").requestSubmit();
    }
  });

  $("#recheckBtn").addEventListener("click", async () => {
    await refreshStatus();
    await loadDashboard();
    if (state.status?.llm?.ready) toast("Model configured. The workspace is ready.");
    else toast("Still not configured. Check .env and restart the server.", "error");
  });

  $("#clearHistoryBtn").addEventListener("click", () => {
    if (!state.history.length) return;
    if (!window.confirm("Clear every saved investigation from this browser session?")) return;
    state.history = [];
    persistHistory();
    state.historyCharts.forEach((instance) => instance?.dispose?.());
    state.historyCharts.clear();
    renderHistory();
    toast("History cleared.");
  });

  document.addEventListener("click", (event) => {
    const pageLink = event.target.closest("[data-page]");
    if (pageLink) {
      event.preventDefault();
      navigate(pageLink.dataset.page);
      return;
    }
    const authOpen = event.target.closest("[data-open-auth]");
    if (authOpen) {
      event.preventDefault();
      openAuthModal(authOpen.dataset.openAuth || "signin");
      return;
    }
    const authTabBtn = event.target.closest("[data-auth-tab]");
    if (authTabBtn) {
      event.preventDefault();
      switchAuthTab(authTabBtn.dataset.authTab);
      return;
    }
    const passToggle = event.target.closest("[data-toggle-pass]");
    if (passToggle) {
      const input = document.getElementById(passToggle.dataset.togglePass);
      if (input) {
        const show = input.type === "password";
        input.type = show ? "text" : "password";
        passToggle.textContent = show ? "Hide" : "Show";
      }
      return;
    }
    const signoutBtn = event.target.closest("[data-signout]");
    if (signoutBtn) {
      event.preventDefault();
      setSessionUser(null);
      closeSettingsModal();
      toast("Signed out.");
      return;
    }
    const settingsBtn = event.target.closest("[data-open-settings]");
    if (settingsBtn) {
      event.preventDefault();
      openSettingsModal();
      return;
    }
    const demoRoleBtn = event.target.closest("[data-demo-role]");
    if (demoRoleBtn) {
      event.preventDefault();
      loginDemoRole(demoRoleBtn.dataset.demoRole);
      return;
    }
    const recTabBtn = event.target.closest("[data-rec-tab]");
    if (recTabBtn) {
      state.recordsTab = recTabBtn.dataset.recTab;
      renderRecords();
      return;
    }
    const recEditBtn = event.target.closest("[data-rec-edit]");
    if (recEditBtn) {
      openRecordEditor(recEditBtn.dataset.recEdit, recEditBtn.dataset.recId);
      return;
    }
    const recDelBtn = event.target.closest("[data-rec-del]");
    if (recDelBtn) {
      handleDeleteRecord(recDelBtn.dataset.recDel, recDelBtn.dataset.recId);
      return;
    }
    const questionButton = event.target.closest("[data-q]");
    if (questionButton) {
      if (state.page !== "workspace") navigate("workspace");
      ask(questionButton.dataset.q, { fresh: questionButton.dataset.fresh === "1" });
      return;
    }
    const csvButton = event.target.closest("[data-csv]");
    if (csvButton) {
      const message = state.messages.find((item) => String(item.id) === csvButton.dataset.csv);
      if (message?.result) {
        downloadCsv(message.result.columns || [], message.result.rows || [], `yantrix-${message.result.intent || "result"}.csv`);
      }
      return;
    }
    const historyButton = event.target.closest("[data-history-action]");
    if (historyButton) {
      const entry = state.history.find((item) => item.id === historyButton.dataset.id);
      if (!entry) return;
      const action = historyButton.dataset.historyAction;
      if (action === "toggle") renderHistoryBody(entry);
      else if (action === "open") openHistoryEntry(entry);
      else if (action === "rerun") rerunHistoryEntry(entry);
    }
  });

  window.addEventListener("resize", () => {
    window.clearTimeout(bindEvents._resize);
    bindEvents._resize = window.setTimeout(resizeCharts, 140);
  });
}

function downloadCsv(columns, rows, filename) {
  if (!columns.length) return;
  const escape = (value) => {
    const text = value === null || value === undefined ? "" : String(value);
    return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
  };
  const lines = [columns.map(escape).join(",")];
  rows.forEach((row) => lines.push(columns.map((column) => escape(row[column])).join(",")));
  const blob = new Blob([`\ufeff${lines.join("\r\n")}`], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  toast(`Downloaded ${filename}`);
}

/* --------------------------------------------------------------------------
   Boot
   -------------------------------------------------------------------------- */
async function init() {
  await ensureDemoUser();
  state.user = loadSessionUser();
  renderAccountUi();
  renderExamples();
  bindEvents();
  renderActivity([], "Waiting for a question", false);

  const canvas = $("#campusCanvas");
  if (canvas) {
    state.campus = initCampus(canvas, {
      initialMode: "day",
      onToggle: (running) => {
        $("#tourLabel").textContent = running ? "Pause 3D" : "Play 3D";
      },
      onModeChange: setMoodUi,
      onPresetChange: setPresetUi,
    });
    if (canvas.closest(".hero, .landing-hero-stage")?.classList.contains("no-webgl")) {
      $("#tourBtn").disabled = true;
      $("#tourLabel").textContent = "3D unavailable";
    }
  }

  await refreshStatus();
  await loadDashboard();
  renderHistory();
  handleHash();
}

init();
