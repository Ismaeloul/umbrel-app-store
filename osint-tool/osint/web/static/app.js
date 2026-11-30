"use strict";
/* OSINT Tool — interfaz web (vanilla JS, sin dependencias externas) */

const TOKEN = document.querySelector('meta[name="osint-token"]').content;
const app = document.getElementById("app");
let META = null;
let timers = [];

const MODULE_LABELS = {
  domain: "Dominio", web: "Web", ip: "IP", username: "Usernames", "username-quick": "Usernames (rápido)",
  email: "Email", phone: "Teléfono", metadata: "Metadatos", dorks: "Dorks", company: "Empresas",
  "company-person": "Directivo en empresas",
};
const SEVS = ["high", "medium", "low", "info"];
const SEV_ES = { high: "alta", medium: "media", low: "baja", info: "info" };
const STATUS_ES = { running: "en curso", done: "terminada", cancelled: "cancelada", interrupted: "interrumpida", error: "error" };

/* ------------------------------------------------------------------ utilidades */
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const lines = (s) => s.split(/[\n,;]+/).map((x) => x.trim()).filter(Boolean);

async function api(path, opts = {}) {
  const headers = { "X-OSINT-Token": TOKEN, ...(opts.headers || {}) };
  if (opts.json !== undefined) { headers["Content-Type"] = "application/json"; opts.body = JSON.stringify(opts.json); }
  const r = await fetch(path, { ...opts, headers });
  const data = r.headers.get("content-type")?.includes("json") ? await r.json() : await r.text();
  if (!r.ok) throw new Error(data?.detail ? (typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail)) : `HTTP ${r.status}`);
  return data;
}

function toast(msg, err = false) {
  const t = document.createElement("div");
  t.className = "toast" + (err ? " err" : "");
  t.textContent = msg;
  $("#toasts").appendChild(t);
  setTimeout(() => t.remove(), err ? 7000 : 3500);
}

function every(ms, fn) { const id = setInterval(fn, ms); timers.push(id); return id; }
function clearTimers() { timers.forEach(clearInterval); timers = []; }
function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

/* ------------------------------------------------------------------ router */
const routes = { new: viewNew, inv: viewInvestigation, history: viewHistory, tools: viewTools, settings: viewSettings };

async function route() {
  clearTimers();
  const [path, query] = location.hash.replace(/^#\/?/, "").split("?");
  const [name, arg] = path.split("/");
  const view = routes[name] ? name : "new";
  $$("nav a").forEach((a) => a.classList.toggle("active", a.dataset.view === view));
  app.innerHTML = '<div class="empty"><span class="spin"></span></div>';
  try {
    await routes[view](arg, new URLSearchParams(query || ""));
  } catch (e) {
    app.innerHTML = `<div class="panel">Error: ${esc(e.message)}</div>`;
  }
  document.getElementById("main").scrollTo({ top: 0, behavior: "instant" });
}
window.addEventListener("hashchange", route);

/* ------------------------------------------------------------------ nueva investigación */
async function viewNew(_, params) {
  const q = params.get("q") || "";
  app.innerHTML = `
    <div class="page-head"><div><h1>Nueva investigación</h1>
      <div class="muted">Prepara el plan, revisa qué módulos se lanzan y ejecútalo.</div></div></div>
    <div class="tabs">
      <button data-tab="target" class="active">🎯 Objetivo</button>
      <button data-tab="footprint">👣 Huella digital (varios datos)</button>
    </div>
    <section id="tab-target" class="panel">
      <label class="field">Objetivo: dominio, IP, email, username, teléfono, "Nombre Apellido", SIREN, URL o ruta local
        <input id="t-target" class="big-input" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="ejemplo.com · yo@gmail.com · miusuario · +34 600..." value="${esc(q)}" >
      </label>
      <div class="row mt">
        <span class="muted">Tipo detectado:</span> <span id="t-kind" class="badge kind">—</span>
        <select id="t-kind-override" class="w-auto"><option value="">(automático)</option>
          ${Object.entries(META.kinds).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select>
      </div>
      ${optionsHtml("t")}
      <div class="row mt"><button class="primary" id="t-plan">Preparar plan →</button></div>
    </section>
    <section id="tab-footprint" class="panel hidden">
      <div class="muted mb">Rellena solo lo que quieras. Varios valores: uno por línea.</div>
      <div class="grid2">
        <label class="field">Nombre y apellidos<input id="f-name" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="Nombre Apellido"></label>
        <label class="field">Teléfonos<textarea id="f-phones" placeholder="+34 600 000 000"></textarea></label>
        <label class="field">Emails<textarea id="f-emails" placeholder="yo@gmail.com"></textarea></label>
        <label class="field">Usernames<textarea id="f-usernames" placeholder="miusuario"></textarea></label>
        <label class="field">Dominios<textarea id="f-domains" placeholder="midominio.com"></textarea></label>
        <label class="field">Fotos/documentos para revisar metadatos (se borran tras analizarlos)
          <input id="f-files" type="file" multiple>
          <input id="f-paths" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="o una ruta local: C:\\Users\\...\\Fotos"></label>
      </div>
      ${optionsHtml("f")}
      <div class="row mt"><button class="primary" id="f-plan">Preparar plan →</button></div>
    </section>
    <section id="plan" class="panel hidden"></section>`;

  $$(".tabs button").forEach((b) => b.onclick = () => {
    $$(".tabs button").forEach((x) => x.classList.toggle("active", x === b));
    $("#tab-target").classList.toggle("hidden", b.dataset.tab !== "target");
    $("#tab-footprint").classList.toggle("hidden", b.dataset.tab !== "footprint");
    $("#plan").classList.add("hidden");
  });

  const detectKind = debounce(async () => {
    const v = $("#t-target").value.trim();
    if (!v) { $("#t-kind").textContent = "—"; return; }
    const r = await api(`/api/detect?q=${encodeURIComponent(v)}`);
    $("#t-kind").textContent = r.label;
  }, 250);
  $("#t-target").addEventListener("input", detectKind);
  $("#t-target").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#t-plan").click(); });

  $("#t-plan").onclick = async () => {
    const target = $("#t-target").value.trim();
    if (!target) return toast("Escribe un objetivo", true);
    await buildPlan({ mode: "target", target, kind: $("#t-kind-override").value || null, ...readOptions("t") }, target);
  };
  $("#f-plan").onclick = async () => {
    const files = [];
    const input = $("#f-files");
    if (input.files.length) {
      const fd = new FormData();
      [...input.files].forEach((f) => fd.append("files", f));
      try {
        const up = await api("/api/uploads", { method: "POST", body: fd });
        files.push(up.id);
        toast(`${up.files.length} fichero(s) subido(s)`);
      } catch (e) { return toast(e.message, true); }
    }
    files.push(...lines($("#f-paths").value));
    const name = $("#f-name").value.trim();
    await buildPlan({
      mode: "footprint", name, emails: lines($("#f-emails").value), usernames: lines($("#f-usernames").value),
      domains: lines($("#f-domains").value), phones: lines($("#f-phones").value), files, ...readOptions("f"),
    }, "Huella digital" + (name ? " · " + name : ""));
  };

  if (q) { detectKind(); $("#t-plan").click(); }
}

function optionsHtml(p) {
  return `<div class="row mt">
    <label class="check search-opt"><input type="checkbox" id="${p}-search" ${META.searx ? "checked" : "disabled"}>
      🔎 Ejecutar las búsquedas y mostrarme resultados ${META.searx ? "(SearXNG)" : '(<a href="#/settings">activa SearXNG en Ajustes</a>)'}</label>
  </div>
  <div class="row mt">
    <label class="check"><input type="checkbox" id="${p}-web" checked> Analizar la web de los dominios</label>
    <label class="check"><input type="checkbox" id="${p}-pivot" checked> Pivotar (usuario del email → username)</label>
    <label class="check"><input type="checkbox" id="${p}-quick"> Usernames rápido (~35 sitios)</label>
    <label class="check"><input type="checkbox" id="${p}-ghdb" ${META.ghdb.count ? (p === "f" ? "checked" : "") : "disabled"}> Dorks de la GHDB ${META.ghdb.count ? "" : "(descárgala en Ajustes)"}</label>
    <label class="check">Buscador <select id="${p}-engine">${META.engines.map((e) => `<option>${e}</option>`).join("")}</select></label>
  </div>`;
}
function readOptions(p) {
  return { web: $(`#${p}-web`).checked, pivot: $(`#${p}-pivot`).checked, quick: $(`#${p}-quick`).checked,
           ghdb: $(`#${p}-ghdb`).checked, engine: $(`#${p}-engine`).value, search: $(`#${p}-search`).checked };
}

async function buildPlan(req, title) {
  let plan;
  try { plan = await api("/api/plan", { method: "POST", json: req }); } catch (e) { return toast(e.message, true); }
  const box = $("#plan");
  box.classList.remove("hidden");
  box.innerHTML = `
    <h2>Plan: ${plan.jobs.length} módulos</h2>
    <label class="field">Título<input id="p-title" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" value="${esc(title)}"></label>
    <div class="plan-list">${plan.jobs.map((j, i) => `
      <label class="plan-item"><input type="checkbox" data-i="${i}" checked>
        <span class="mod">${esc(MODULE_LABELS[j.module] || j.module)}</span>
        <span class="mono">${esc(j.target.startsWith("upload:") ? "fichero(s) subido(s)" : j.target)}</span>
        <span class="opts">${esc(optSummary(j.options))}</span></label>`).join("")}
    </div>
    <div class="row mb"><label class="check"><input type="checkbox" id="p-deep" checked>
      🧠 Pivotado automático: investigar los emails, usernames y webs que se descubran en los perfiles</label></div>
    <div class="row"><button class="primary" id="p-run">▶ Lanzar investigación</button>
      <span class="muted small">Desmarca los módulos que no quieras ejecutar.</span></div>`;
  box.scrollIntoView({ behavior: "smooth" });
  $("#p-run").onclick = async () => {
    const jobs = plan.jobs.filter((_, i) => $(`.plan-item input[data-i="${i}"]`).checked);
    if (!jobs.length) return toast("Selecciona al menos un módulo", true);
    $("#p-run").disabled = true;
    try {
      const r = await api("/api/investigations", { method: "POST",
        json: { title: $("#p-title").value, jobs, depth: $("#p-deep").checked ? 1 : 0 } });
      location.hash = `#/inv/${r.id}`;
    } catch (e) { toast(e.message, true); $("#p-run").disabled = false; }
  };
}

function optSummary(o) {
  if (!o || !Object.keys(o).length) return "";
  const parts = [];
  if (o.execute) parts.push("🔎 búsqueda automática");
  else if (o.engine) parts.push(`enlaces de ${o.engine}`);
  if (o.ghdb) parts.push(`GHDB (${o.limit || 15}/cat.)`);
  if (o.keyword) parts.push(`«${o.keyword}»`);
  return parts.join(" · ");
}

/* ------------------------------------------------------------------ investigación */
async function viewInvestigation(id) {
  const state = { sev: new Set(SEVS), module: "", q: "", collapsed: new Set(), sig: "" };
  let inv = await api(`/api/investigations/${id}`);

  app.innerHTML = `
    <div class="page-head">
      <div><h1 id="i-title"></h1><div class="muted" id="i-sub"></div></div>
      <div class="row" id="i-actions"></div>
    </div>
    <div class="progress"><div id="i-progress"></div></div>
    <div class="cards" id="i-cards"></div>
    <div id="i-card"></div>
    <div class="filters">
      ${SEVS.map((s) => `<label class="check"><input type="checkbox" data-sev="${s}" checked><span class="badge sev-${s}">${SEV_ES[s]}</span></label>`).join("")}
      <select id="i-module"><option value="">Todos los módulos</option></select>
      <input id="i-q" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="Buscar en los resultados…">
      <span class="spacer"></span>
      <button class="small" id="i-expand">Expandir todo</button><button class="small" id="i-collapse">Contraer todo</button>
    </div>
    <div id="i-results"></div>`;

  $$(".filters [data-sev]").forEach((c) => c.onchange = () => { c.checked ? state.sev.add(c.dataset.sev) : state.sev.delete(c.dataset.sev); renderResults(inv, state); });
  $("#i-module").onchange = (e) => { state.module = e.target.value; renderResults(inv, state); };
  $("#i-q").oninput = debounce((e) => { state.q = e.target.value.toLowerCase(); renderResults(inv, state); }, 200);
  $("#i-expand").onclick = () => { state.collapsed.clear(); renderResults(inv, state); };
  $("#i-collapse").onclick = () => { inv.jobs.forEach((_, i) => state.collapsed.add(i)); renderResults(inv, state); };

  const draw = () => {
    renderHeader(inv);
    const mods = [...new Set(inv.jobs.map((j) => j.module))];
    const sel = $("#i-module");
    if (sel.options.length - 1 !== mods.length) {
      sel.innerHTML = '<option value="">Todos los módulos</option>' + mods.map((m) => `<option value="${m}">${esc(MODULE_LABELS[m] || m)}</option>`).join("");
      sel.value = state.module;
    }
    const sig = inv.status + inv.results.map((r) => (r ? 1 : 0)).join("");
    if (sig !== state.sig) { state.sig = sig; renderCard(inv.card); renderResults(inv, state); }
  };
  draw();
  if (inv.status === "running") {
    every(1500, async () => {
      try { inv = await api(`/api/investigations/${id}`); } catch { return clearTimers(); }
      draw();
      if (inv.status !== "running") { clearTimers(); toast(`Investigación ${STATUS_ES[inv.status]}`); refreshRunning(); }
    });
  }
}

function renderHeader(inv) {
  const done = inv.results.filter(Boolean).length;
  $("#i-title").textContent = inv.title;
  $("#i-sub").innerHTML = `#${inv.id} · ${esc(inv.created)} · <span class="badge st-${inv.status}">${STATUS_ES[inv.status] || inv.status}</span>
    · ${done}/${inv.jobs.length} módulos ${inv.status === "running" ? '<span class="spin"></span>' : ""}`;
  $("#i-progress").style.width = `${(done / inv.jobs.length) * 100}%`;
  $("#i-cards").innerHTML = `
    <div class="card"><span class="muted">Exposición</span><span class="n lvl-${inv.level}">${inv.level}</span><span class="muted small">puntuación ${inv.score}</span></div>
    ${SEVS.map((s) => `<div class="card"><span class="muted">${SEV_ES[s]}</span><span class="n c-${s}">${inv.counts[s]}</span></div>`).join("")}`;
  const tq = `token=${encodeURIComponent(TOKEN)}`;
  $("#i-actions").innerHTML = `
    ${inv.status === "running" ? '<button class="danger" id="a-cancel">■ Cancelar</button>' : '<button id="a-rerun">↻ Repetir</button>'}
    <a class="btn" href="/api/investigations/${inv.id}/report.html?${tq}">⬇ HTML</a>
    <a class="btn" href="/api/investigations/${inv.id}/report.json?${tq}">⬇ JSON</a>
    <button class="danger" id="a-delete">🗑 Borrar</button>`;
  $("#a-cancel")?.addEventListener("click", async () => { await api(`/api/investigations/${inv.id}/cancel`, { method: "POST" }); toast("Cancelando…"); });
  $("#a-rerun")?.addEventListener("click", async () => {
    try { const r = await api(`/api/investigations/${inv.id}/rerun`, { method: "POST" }); location.hash = `#/inv/${r.id}`; refreshRunning(); }
    catch (e) { toast(e.message, true); }
  });
  $("#a-delete").onclick = async () => {
    if (!confirm(`¿Borrar la investigación «${inv.title}»? No se puede deshacer.`)) return;
    await api(`/api/investigations/${inv.id}`, { method: "DELETE" });
    toast("Investigación borrada"); location.hash = "#/history";
  };
}

function renderCard(card) {
  const box = $("#i-card");
  if (!card || !card.headline) { box.innerHTML = ""; return; }
  const h = card.headline;
  const group = (items, label, opts = {}) => !items?.length ? "" : `
    <tr><td class="k">${label}</td><td>${items.slice(0, opts.limit || 10).map((g) => `
      <div class="ent ${g.weak ? "weak" : ""}"><b>${opts.link && /^https?:/i.test(g.value) ? `<a href="${esc(g.value)}" target="_blank" rel="noopener noreferrer">${esc(g.value)}</a>` : esc(g.value)}</b>
        ${pivotable(g.value) ? `<button class="pivot" data-pivot="${esc(g.value)}" title="Investigar">⤷</button>` : ""}
        ${g.investigated === false ? `<button class="pivot" data-pivot="${esc(g.value)}" title="Investigar este username">⤷ investigar</button>` : ""}
        <span class="conf">${"●".repeat(Math.min(g.count, 5))}${"○".repeat(Math.max(0, 5 - Math.min(g.count, 5)))}</span>
        <span class="muted small">${esc(g.sources.join(", "))}${g.weak ? " · indicio débil" : ""}</span></div>`).join("")}</td></tr>`;
  box.innerHTML = `<div class="panel person-card">
    <div class="pc-head">
      ${card.photos.length ? `<img class="avatar" src="${esc(card.photos[0].url)}" alt="" referrerpolicy="no-referrer">` : '<div class="avatar ph">👤</div>'}
      <div><div class="muted small">FICHA DE LA PERSONA · generada automáticamente</div>
        <div class="pc-name">${esc(h.name || "Nombre no encontrado")}</div>
        <div class="muted">${h.name ? `${h.name_sources} fuente(s)` : ""}${h.location ? ` · 📍 ${esc(h.location)}` : ""} · ${h.accounts} cuentas · ${h.emails} email(s)</div></div>
    </div>
    ${card.photos.length > 1 ? `<div class="pc-photos">${card.photos.map((p) => `<img src="${esc(p.url)}" title="${esc(p.source)}" alt="" referrerpolicy="no-referrer" loading="lazy">`).join("")}</div>` : ""}
    <table class="kv pc-table">
      ${group(card.names, "Nombres")}
      ${group(card.locations, "Ubicaciones")}
      ${group(card.companies, "Empresas")}
      ${group(card.emails, "Emails")}
      ${group(card.phones, "Teléfonos")}
      ${group(card.usernames, "Usernames", { limit: 20 })}
      ${card.accounts.length ? `<tr><td class="k">Cuentas</td><td class="accounts">${card.accounts.map((a) => `
        <a class="acc" href="${esc(safeUrl(a.url))}" target="_blank" rel="noopener noreferrer">
          ${a.photo ? `<img src="${esc(a.photo)}" alt="" referrerpolicy="no-referrer" loading="lazy">` : ""}
          <span><b>${esc(a.platform)}</b>${a.name ? `<br><span class="muted small">${esc(a.name)}</span>` : ""}</span></a>`).join("")}</td></tr>` : ""}
      ${group(card.urls, "Webs y enlaces", { link: true, limit: 15 })}
      ${card.bios.length ? `<tr><td class="k">Bios</td><td>${card.bios.map((b) => `<div class="ent">«${esc(b.value)}» <span class="muted small">${esc(b.sources.join(", "))}</span></div>`).join("")}</td></tr>` : ""}
    </table>
    <div class="muted small">● = número de fuentes independientes que coinciden. Verifica siempre: puede haber homónimos o cuentas de otras personas con el mismo username.</div>
  </div>`;
  // imágenes que la web de origen no deja cargar: fuera (sin círculos vacíos)
  $$("img", box).forEach((img) => img.addEventListener("error", () => {
    if (img.classList.contains("avatar")) img.replaceWith(Object.assign(document.createElement("div"), { className: "avatar ph", textContent: "👤" }));
    else img.remove();
  }));
  bindPivots(box);
}

function renderResults(inv, state) {
  const box = $("#i-results");
  let html = "";
  inv.jobs.forEach((job, i) => {
    if (state.module && job.module !== state.module) return;
    const r = inv.results[i];
    const label = MODULE_LABELS[job.module] || job.module;
    const target = (r?.target || job.target);
    const origin = job.origin ? ` <span class="badge kind" title="${esc(job.origin)}">⤷ ${esc(job.origin)}</span>` : "";
    if (!r) {
      const st = inv.status === "running" ? '<span class="spin"></span> en curso…' : "sin resultado (no terminó)";
      html += `<div class="module"><header><span class="modname">${esc(label)}</span><span class="target">${esc(target)}</span>${origin}</header><div class="pending">${st}</div></div>`;
      return;
    }
    const findings = r.findings.filter((f) => state.sev.has(f.severity) &&
      (!state.q || (f.category + " " + f.title + " " + JSON.stringify(f.value ?? "")).toLowerCase().includes(state.q)));
    if ((state.q || state.sev.size < 4) && !findings.length) return;
    const worst = SEVS.find((s) => r.findings.some((f) => f.severity === s)) || "info";
    const collapsed = state.collapsed.has(i);
    html += `<div class="module ${collapsed ? "collapsed" : ""}" data-i="${i}">
      <header><span class="chev">▾</span><span class="modname">${esc(label)}</span><span class="target">${esc(target)}</span>${origin}
        <span class="spacer"></span><span class="badge sev-${worst}">${findings.length}/${r.findings.length}</span>
        <span class="muted small">${r.duration}s</span></header>
      <div class="body">
        ${findings.length ? `<table class="findings"><tr><th>Sev.</th><th>Categoría</th><th>Hallazgo</th><th>Detalle</th><th>Fuente</th></tr>
          ${findings.map((f) => `<tr>
            <td><span class="badge sev-${f.severity}">${SEV_ES[f.severity]}</span></td>
            <td>${esc(f.category)}</td>
            <td>${f.url ? `<a href="${esc(safeUrl(f.url))}" target="_blank" rel="noopener noreferrer">${esc(f.title)}</a>` : esc(f.title)}</td>
            <td class="val">${renderValue(f.value)}</td>
            <td class="muted small">${esc(f.source)}</td></tr>`).join("")}</table>` : '<div class="pending">Sin hallazgos con estos filtros</div>'}
        ${r.errors.length ? `<div class="errors">⚠ ${r.errors.map(esc).join(" · ")}</div>` : ""}
      </div></div>`;
  });
  box.innerHTML = html || '<div class="empty">Nada que mostrar con estos filtros</div>';
  $$(".module[data-i] > header", box).forEach((h) => h.onclick = () => {
    const i = +h.parentElement.dataset.i;
    state.collapsed.has(i) ? state.collapsed.delete(i) : state.collapsed.add(i);
    h.parentElement.classList.toggle("collapsed");
  });
  bindPivots(box);
}

const RE_EMAIL = /^[\w.%+-]+@[\w.-]+\.[a-z]{2,}$/i;
const RE_IP = /^(\d{1,3}\.){3}\d{1,3}$/;
const RE_DOMAIN = /^(?!-)[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const RE_FILE = /\.(png|jpe?g|gif|svg|webp|css|js|php|html?|pdf|json|xml|txt)$/i;

function pivotable(s) {
  s = String(s).trim();
  return RE_EMAIL.test(s) || RE_IP.test(s) || (RE_DOMAIN.test(s) && !RE_FILE.test(s));
}
function safeUrl(u) { return /^https?:\/\//i.test(u) ? u : "#"; }

function renderScalar(v) {
  if (v === null || v === undefined) return "";
  if (typeof v === "boolean") return v ? "sí" : "no";
  const s = String(v);
  if (/^https?:\/\//i.test(s)) return `<a href="${esc(s)}" target="_blank" rel="noopener noreferrer">${esc(s.length > 120 ? s.slice(0, 117) + "…" : s)}</a>`;
  return esc(s) + (pivotable(s) ? ` <button class="pivot" data-pivot="${esc(s)}" title="Investigar ${esc(s)}">⤷</button>` : "");
}

const isUrl = (x) => typeof x === "string" && /^https?:\/\//i.test(x);
function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } }

/* {título: url, ...} -> lista de enlaces legible (resultados de búsqueda, dorks, perfiles) */
function renderLinks(obj) {
  return `<ul class="links">${Object.entries(obj).map(([label, url]) => {
    const [title, ...rest] = label.split(" — ");
    const snip = rest.join(" — ");
    return `<li><a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(title)}</a>
      <span class="host">${esc(hostOf(url))}</span>${snip ? `<span class="snip">${esc(snip)}</span>` : ""}</li>`;
  }).join("")}</ul>`;
}

function renderValue(v, depth = 0) {
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const vals = Object.values(v);
    if (vals.length && vals.every(isUrl)) return renderLinks(v);
  }
  if (Array.isArray(v)) {
    if (!v.length) return '<span class="muted">—</span>';
    const LIMIT = 25;
    const li = (x) => `<li>${renderValue(x, depth + 1)}</li>`;
    const cols = v.length > 8 && v.every((x) => typeof x !== "object") ? " cols" : "";
    let out = `<ul class="vals${cols}">${v.slice(0, LIMIT).map(li).join("")}</ul>`;
    if (v.length > LIMIT) out += `<details class="more"><summary>ver ${v.length - LIMIT} más</summary><ul class="vals${cols}">${v.slice(LIMIT).map(li).join("")}</ul></details>`;
    return out;
  }
  if (v && typeof v === "object") {
    const entries = Object.entries(v);
    const LIMIT = 30;
    const tr = ([k, x]) => `<tr><td class="k">${renderScalar(k)}</td><td>${renderValue(x, depth + 1)}</td></tr>`;
    let out = `<table class="kv">${entries.slice(0, LIMIT).map(tr).join("")}</table>`;
    if (entries.length > LIMIT) out += `<details class="more"><summary>ver ${entries.length - LIMIT} más</summary><table class="kv">${entries.slice(LIMIT).map(tr).join("")}</table></details>`;
    return out;
  }
  return renderScalar(v);
}

function bindPivots(root) {
  $$("[data-pivot]", root).forEach((b) => b.onclick = (e) => {
    e.stopPropagation();
    location.hash = `#/new?q=${encodeURIComponent(b.dataset.pivot)}`;
  });
}

/* ------------------------------------------------------------------ historial */
async function viewHistory() {
  const items = await api("/api/investigations");
  app.innerHTML = `
    <div class="page-head"><div><h1>Historial</h1><div class="muted">${items.length} investigaciones guardadas en tu PC</div></div>
      <input id="h-q" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="Filtrar por título…" class="w-auto"></div>
    <div class="panel p0">${items.length ? `<table class="hist"><tr><th>#</th><th>Título</th><th>Fecha</th><th>Estado</th><th>Módulos</th><th>Exposición</th><th>Hallazgos</th><th></th></tr>
      ${items.map((i) => `<tr data-id="${i.id}" data-title="${esc(i.title.toLowerCase())}">
        <td class="muted">${i.id}</td><td><b>${esc(i.title)}</b></td><td class="muted small">${esc(i.created)}</td>
        <td><span class="badge st-${i.status}">${STATUS_ES[i.status] || i.status}</span></td>
        <td>${i.done}/${i.modules}</td><td class="lvl-${i.level}"><b>${i.level}</b> <span class="muted small">${i.score}</span></td>
        <td class="counts">${SEVS.slice(0, 3).map((s) => `<span class="c-${s}">${i.counts[s]}</span>`).join("")}</td>
        <td><button class="small danger" data-del="${i.id}">🗑</button></td></tr>`).join("")}</table>`
      : '<div class="empty">Todavía no hay investigaciones. <a href="#/new">Empieza una</a>.</div>'}</div>`;
  $$("tr[data-id]").forEach((tr) => tr.onclick = () => location.hash = `#/inv/${tr.dataset.id}`);
  $$("[data-del]").forEach((b) => b.onclick = async (e) => {
    e.stopPropagation();
    if (!confirm("¿Borrar esta investigación? No se puede deshacer.")) return;
    await api(`/api/investigations/${b.dataset.del}`, { method: "DELETE" });
    b.closest("tr").remove(); toast("Borrada");
  });
  $("#h-q")?.addEventListener("input", (e) => {
    const q = e.target.value.toLowerCase();
    $$("tr[data-id]").forEach((tr) => tr.classList.toggle("hidden", !tr.dataset.title.includes(q)));
  });
}

/* ------------------------------------------------------------------ herramientas */
async function viewTools(arg) {
  const tab = arg || "ghdb";
  app.innerHTML = `
    <div class="page-head"><div><h1>Herramientas</h1></div></div>
    <div class="tabs">
      <button data-t="ghdb" class="${tab === "ghdb" ? "active" : ""}">Explorador GHDB</button>
      <button data-t="sites" class="${tab === "sites" ? "active" : ""}">Plataformas de usernames</button>
    </div><div id="tool"></div>`;
  $$(".tabs button").forEach((b) => b.onclick = () => location.hash = `#/tools/${b.dataset.t}`);
  tab === "sites" ? await toolSites() : await toolGhdb();
}

async function toolGhdb() {
  const box = $("#tool");
  if (!META.ghdb.count) {
    box.innerHTML = '<div class="panel">La GHDB no está descargada. Ve a <a href="#/settings">Ajustes</a> y pulsa «Actualizar GHDB».</div>';
    return;
  }
  box.innerHTML = `<div class="panel">
    <div class="grid2">
      <label class="field">Buscar (dork o descripción)<input id="g-q" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="wordpress, password, index of…"></label>
      <label class="field">Categoría<select id="g-cat"><option value="">Todas (${META.ghdb.count})</option>
        ${META.ghdb.categories.map((c) => `<option value="${esc(c.name)}">${esc(c.es)} (${c.count})</option>`).join("")}</select></label>
      <label class="field">Combinar con site: (opcional)<input id="g-site" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="midominio.com"></label>
      <label class="field">Buscador<select id="g-engine">${META.engines.map((e) => `<option>${e}</option>`).join("")}</select></label>
    </div></div><div id="g-res"></div>`;
  const ENG = { google: "https://www.google.com/search?q=", bing: "https://www.bing.com/search?q=", ddg: "https://duckduckgo.com/?q=" };
  const run = debounce(async () => {
    const r = await api(`/api/ghdb?q=${encodeURIComponent($("#g-q").value)}&category=${encodeURIComponent($("#g-cat").value)}&limit=200`);
    const site = $("#g-site").value.trim();
    const base = ENG[$("#g-engine").value];
    $("#g-res").innerHTML = `<div class="muted mb">${r.total} dorks${r.total > 200 ? " (se muestran 200)" : ""}</div>
      <div class="panel p0"><table><tr><th>#</th><th>Dork</th><th>Descripción</th><th>Fecha</th><th></th></tr>
      ${r.items.map((d) => {
        const q = (site && !/\bsite:/i.test(d.query) ? `site:${site} ` : "") + d.query;
        return `<tr><td class="muted small">${esc(d.id)}</td><td class="mono">${esc(q)}</td><td class="small">${esc(d.desc)}</td>
          <td class="muted small">${esc(d.date)}</td>
          <td><a class="btn small" target="_blank" rel="noopener noreferrer" href="${esc(base + encodeURIComponent(q))}">Buscar ↗</a></td></tr>`;
      }).join("")}</table></div>`;
  }, 250);
  ["#g-q", "#g-cat", "#g-site", "#g-engine"].forEach((s) => $(s).addEventListener("input", run));
  run();
}

async function toolSites() {
  const data = await api("/api/sites");
  const all = [
    ...data.curated.map((s) => ({ ...s, src: "curada" })),
    ...data.wmn.map((s) => ({ ...s, src: "WhatsMyName" })),
    ...data.manual.map((s) => ({ ...s, category: "manual", src: "manual" })),
  ];
  $("#tool").innerHTML = `<div class="panel"><input id="s-q" type="text" data-1p-ignore data-lpignore="true" autocomplete="off" placeholder="Filtrar ${all.length} plataformas…"></div>
    <div class="panel p0"><table id="s-t"><tr><th>Plataforma</th><th>Categoría</th><th>Fuente</th><th>URL</th><th>Protección</th></tr>
    ${all.map((s) => `<tr data-k="${esc((s.name + " " + s.category).toLowerCase())}"><td><b>${esc(s.name)}</b></td><td>${esc(s.category)}</td>
      <td class="muted small">${s.src}</td><td class="mono small">${esc(s.url)}</td><td class="muted small">${esc((s.protection || []).join(", "))}</td></tr>`).join("")}</table></div>`;
  $("#s-q").oninput = (e) => {
    const q = e.target.value.toLowerCase();
    $$("#s-t tr[data-k]").forEach((tr) => tr.classList.toggle("hidden", !tr.dataset.k.includes(q)));
  };
}

/* ------------------------------------------------------------------ ajustes */
async function viewSettings() {
  const draw = (services) => {
    app.innerHTML = `
      <div class="page-head"><div><h1>Ajustes</h1></div></div>
      <div class="panel"><h2>API keys opcionales</h2>
        <div class="muted mb">Sin ninguna key todo funciona. Cada key enriquece automáticamente los módulos.
          Se guardan en <span class="mono">~\\.osint-tool\\config.toml</span>, fuera del proyecto.</div>
        <table><tr><th>Servicio</th><th>Qué aporta</th><th>Gratis</th><th>Estado</th><th>Key</th></tr>
        ${services.map((s) => `<tr><td><b>${esc(s.title)}</b><br><a class="small" href="${esc(s.signup)}" target="_blank" rel="noopener noreferrer">registrarse ↗</a></td>
          <td class="small">${esc(s.adds)}</td><td class="small">${esc(s.free)}</td>
          <td>${s.configured ? `<span class="badge st-done">✔ ${esc(s.masked)}</span><br><span class="muted small">${esc(s.source)}</span>` : '<span class="muted">sin key</span>'}</td>
          <td><div class="row"><input type="password" data-1p-ignore data-lpignore="true" autocomplete="off" data-key="${s.name}" placeholder="pegar key" >
            <button class="small" data-save="${s.name}">Guardar</button>
            ${s.source === "config.toml" ? `<button class="small danger" data-unset="${s.name}">Quitar</button>` : ""}</div></td></tr>`).join("")}
        </table></div>
      <div class="panel"><h2>🔎 Búsqueda automática (SearXNG)</h2>
        <div class="muted mb">Metabuscador libre que corre en Docker en tu PC: ejecuta los dorks por ti y te muestra
          los resultados en vez de enlaces. Solo accesible desde este PC.</div>
        <div id="sx-body"><span class="spin"></span> Comprobando…</div></div>
      <div class="panel"><h2>Listas de datos</h2>
        <div class="row mb"><button id="u-wmn">↻ Actualizar WhatsMyName</button>
          <span class="muted">${META.sites.wmn} plataformas descargadas + ${META.sites.curated} curadas</span></div>
        <div class="row"><button id="u-ghdb">↻ Actualizar GHDB</button><span class="muted">${META.ghdb.count} dorks descargados</span></div>
      </div>
      <div class="panel"><h2>Servidor</h2>
        <div class="muted mb">osint-tool v${esc(META.version)} · solo accesible desde este PC (127.0.0.1)</div>
        <div class="row"><button id="restart2">↻ Reiniciar (cargar actualizaciones)</button>
          ${META.container ? '<span class="muted small">En Umbrel la app se para y se actualiza desde el panel de Umbrel.</span>'
            : '<button class="danger" id="shutdown">⏻ Apagar servidor</button>'}</div></div>`;
    $("#restart2").onclick = restartServer;
    loadSearx();

    $$("[data-save]").forEach((b) => b.onclick = async () => {
      const input = $(`[data-key="${b.dataset.save}"]`);
      if (!input.value.trim()) return toast("Pega la key primero", true);
      try { draw(await api(`/api/services/${b.dataset.save}`, { method: "PUT", json: { key: input.value } })); toast("Key guardada"); }
      catch (e) { toast(e.message, true); }
    });
    $$("[data-unset]").forEach((b) => b.onclick = async () => {
      if (!confirm(`¿Quitar la key de ${b.dataset.unset}?`)) return;
      draw(await api(`/api/services/${b.dataset.unset}`, { method: "DELETE" })); toast("Key eliminada");
    });
    const upd = (what, btn) => async () => {
      btn.disabled = true; btn.innerHTML = '<span class="spin"></span> Descargando…';
      try { const r = await api(`/api/update/${what}`, { method: "POST" }); toast(`Actualizado: ${r.count} elementos`); META = await api("/api/meta"); }
      catch (e) { toast(e.message, true); }
      draw(META.services);
    };
    $("#u-wmn").onclick = upd("wmn", $("#u-wmn"));
    $("#u-ghdb").onclick = upd("ghdb", $("#u-ghdb"));
    if ($("#shutdown")) $("#shutdown").onclick = async () => {
      if (!confirm("¿Apagar el servidor? Las investigaciones en curso se interrumpirán.")) return;
      await api("/api/shutdown", { method: "POST" });
      document.body.innerHTML = '<div class="empty">Servidor apagado. Puedes cerrar esta pestaña.</div>';
    };
  };
  META = await api("/api/meta");
  draw(META.services);
}

async function loadSearx() {
  const box = $("#sx-body");
  if (!box) return;
  let st;
  try { st = await api("/api/searx"); } catch (e) { box.textContent = e.message; return; }
  let state, action = "";
  if (st.managed) {  // Umbrel: SearXNG va en el mismo paquete
    state = st.available ? '<span class="badge st-done">✔ funcionando</span> <span class="muted">incluido en la app de Umbrel</span>'
      : '<span class="badge st-interrupted">arrancando…</span> <span class="muted">SearXNG va incluido en la app: espera unos segundos y pulsa «Comprobar».</span>';
    if (!st.available) action = '<button class="small" id="sx-check">↻ Comprobar</button>';
  } else if (st.available) {
    state = `<span class="badge st-done">✔ funcionando</span> <span class="muted mono">${esc(st.url)}</span>`;
    action = '<button class="danger small" id="sx-stop">■ Parar</button>';
  } else if (!st.docker_installed) {
    state = '<span class="badge st-error">Docker no instalado</span>';
  } else if (!st.docker_running) {
    state = '<span class="badge st-error">Docker no está en marcha</span> <span class="muted">Abre Docker Desktop, espera a que arranque y pulsa «Comprobar».</span>';
    action = '<button class="small" id="sx-check">↻ Comprobar</button>';
  } else {
    state = `<span class="badge st-interrupted">${st.container ? "parado" : "sin instalar"}</span>`;
    action = `<button class="primary small" id="sx-setup">▶ ${st.container ? "Arrancar" : "Instalar y arrancar"}</button>
      ${st.container ? "" : '<span class="muted small">La primera vez descarga la imagen (~200 MB).</span>'}`;
  }
  box.innerHTML = `<div class="row">${state} ${action}</div>`;
  $("#sx-check")?.addEventListener("click", loadSearx);
  $("#sx-setup")?.addEventListener("click", async (e) => {
    e.target.disabled = true; e.target.innerHTML = '<span class="spin"></span> Arrancando… (puede tardar un par de minutos)';
    try { await api("/api/searx/setup", { method: "POST" }); META = await api("/api/meta"); toast("SearXNG en marcha"); }
    catch (err) { toast(err.message, true); }
    loadSearx();
  });
  $("#sx-stop")?.addEventListener("click", async () => {
    await api("/api/searx/stop", { method: "POST" }); META = await api("/api/meta"); toast("SearXNG parado"); loadSearx();
  });
}

/* ------------------------------------------------------------------ investigaciones en curso (sidebar) */
async function refreshRunning() {
  try {
    const items = (await api("/api/investigations")).filter((i) => i.status === "running");
    $("#running").innerHTML = items.map((i) => `<a href="#/inv/${i.id}"><span class="spin"></span> ${esc(i.title)} · ${i.done}/${i.modules}</a>`).join("");
  } catch { /* servidor apagado */ }
}

/* ------------------------------------------------------------------ reinicio */
let BOOT = null;

async function restartServer() {
  let running = 0;
  try { running = (await api("/api/investigations")).filter((i) => i.status === "running").length; } catch { /* */ }
  const warn = running ? `\n\n⚠ Hay ${running} investigación(es) en curso: se interrumpirán.` : "";
  if (!confirm("¿Reiniciar el servidor para cargar la versión actualizada?" + warn)) return;
  try { await api("/api/restart", { method: "POST" }); } catch (e) { return toast(e.message, true); }
  document.body.insertAdjacentHTML("beforeend",
    '<div class="overlay"><div><span class="spin"></span> Reiniciando el servidor…</div></div>');
  const started = Date.now();
  const poll = setInterval(async () => {
    try {
      const r = await (await fetch("/api/ping", { cache: "no-store" })).json();
      if (r.boot && r.boot !== BOOT) { clearInterval(poll); location.reload(); }
    } catch { /* todavía arrancando */ }
    if (Date.now() - started > 45000) {
      clearInterval(poll);
      $(".overlay div").textContent = "El servidor no ha vuelto. Ábrelo con el acceso directo del escritorio.";
    }
  }, 700);
}
$("#restart").onclick = restartServer;

/* ------------------------------------------------------------------ inicio */
(async () => {
  BOOT = (await (await fetch("/api/ping", { cache: "no-store" })).json()).boot;
  META = await api("/api/meta");
  $("#version").textContent = `v${META.version}`;
  refreshRunning();
  setInterval(refreshRunning, 4000);
  route();
})();
