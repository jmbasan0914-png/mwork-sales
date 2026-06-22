/* ===========================================================
   MWORK EXECUTIVE SALES SYSTEM
   IndexedDB local cache + Google Sheets online sync
   =========================================================== */

(function(){
"use strict";

/* ---------------------------------------------------------
   0. SEED DATA (used once to populate the Representative
   Master List the very first time the app runs)
--------------------------------------------------------- */
const SEED_REPS_BY_LOCATION = {
  "Columbus - Kenny": ["Aries","Cody","James","John Roque","Marjorie","Paul"],
  "Columbus - Grove": ["Aries","Cody","James","John Roque","Marjorie","Paul"],
  "Cincinnati": ["Denmark","Ericka","Jay","Jk","Keith","Mak","Rhinehart","Ron"],
  "Toledo": ["Courtney","Gile","Martin","Sheila"],
  "Cleveland": ["Alex","Jay","Shane"]
};

const ALL_LOCATIONS = ["Columbus - Kenny","Columbus - Grove","Cincinnati","Toledo","Cleveland"];

/* ---------------------------------------------------------
   1. DATABASE LAYER (IndexedDB - local cache)
--------------------------------------------------------- */
const DB_NAME = "mworkSalesDB";
const DB_VERSION = 2;
const STORE_LEADS = "leads";
const STORE_SETTINGS = "settings";
const STORE_REPS = "reps";

let db = null;

function openDB(){
  return new Promise((resolve, reject)=>{
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e)=>{
      const _db = e.target.result;
      if(!_db.objectStoreNames.contains(STORE_LEADS)){
        const store = _db.createObjectStore(STORE_LEADS, {keyPath:"id", autoIncrement:true});
        store.createIndex("status", "status", {unique:false});
        store.createIndex("location", "location", {unique:false});
        store.createIndex("rep", "rep", {unique:false});
        store.createIndex("postedDate", "postedDate", {unique:false});
        store.createIndex("dateIn", "dateIn", {unique:false});
      }
      if(!_db.objectStoreNames.contains(STORE_SETTINGS)){
        _db.createObjectStore(STORE_SETTINGS, {keyPath:"key"});
      }
      if(!_db.objectStoreNames.contains(STORE_REPS)){
        const repStore = _db.createObjectStore(STORE_REPS, {keyPath:"id", autoIncrement:true});
        repStore.createIndex("status", "status", {unique:false});
        repStore.createIndex("name", "name", {unique:false});
      }
      // leads created before v2 won't have a repId column - that's fine,
      // IndexedDB is schemaless per-record; migration backfills it in JS after load.
    };
    req.onsuccess = (e)=>{ db = e.target.result; resolve(db); };
    req.onerror = (e)=>{ reject(e.target.error); };
  });
}

function txStore(storeName, mode){
  return db.transaction(storeName, mode).objectStore(storeName);
}

function dbGetAll(storeName){
  return new Promise((resolve, reject)=>{
    const req = txStore(storeName, "readonly").getAll();
    req.onsuccess = ()=> resolve(req.result || []);
    req.onerror = ()=> reject(req.error);
  });
}

function dbPut(storeName, value){
  return new Promise((resolve, reject)=>{
    const req = txStore(storeName, "readwrite").put(value);
    req.onsuccess = ()=> resolve(req.result);
    req.onerror = ()=> reject(req.error);
  });
}

function dbDelete(storeName, key){
  return new Promise((resolve, reject)=>{
    const req = txStore(storeName, "readwrite").delete(key);
    req.onsuccess = ()=> resolve();
    req.onerror = ()=> reject(req.error);
  });
}

function dbClear(storeName){
  return new Promise((resolve, reject)=>{
    const req = txStore(storeName, "readwrite").clear();
    req.onsuccess = ()=> resolve();
    req.onerror = ()=> reject(req.error);
  });
}

function dbGet(storeName, key){
  return new Promise((resolve, reject)=>{
    const req = txStore(storeName, "readonly").get(key);
    req.onsuccess = ()=> resolve(req.result);
    req.onerror = ()=> reject(req.error);
  });
}

/* ---------------------------------------------------------
   2. STATE
--------------------------------------------------------- */
let LEADS = [];
let REPS = [];
let SETTINGS = { monthlyTargets: {} }; // { "2026-06": 100 }

const todayISO = () => new Date().toISOString().slice(0,10);
const currentMonthKey = () => new Date().toISOString().slice(0,7); // YYYY-MM

function getRepById(id){
  if(id === undefined || id === null) return null;
  return REPS.find(r => r.id === Number(id)) || null;
}

function getRepDisplayName(lead){
  // repId is the source of truth when present (auto-corrects renames everywhere).
  // Falls back to the raw stored name string for legacy leads not yet migrated.
  if(lead.repId !== undefined && lead.repId !== null){
    const r = getRepById(lead.repId);
    if(r) return r.name;
  }
  return lead.rep || "";
}

function activeRepsForLocation(location){
  return REPS.filter(r => r.status === "Active" && r.locations.includes(location));
}

function normalizeLocation(loc){
  if(loc === "Columbus - Kenny" || loc === "Columbus - Grove") return "Columbus";
  return loc;
}

const REGION_ORDER = ["Columbus", "Cincinnati", "Toledo", "Cleveland"];

/* ---------------------------------------------------------
   2B. GOOGLE SHEETS SYNC LAYER
   Local IndexedDB stays the fast cache. This layer pushes/pulls
   rows to a Google Sheet using OAuth (Google Identity Services)
   + the Sheets REST API, so multiple people/devices share data.
--------------------------------------------------------- */
const SHEET_TAB = "Leads";
const SHEET_HEADER = ["id","rep","location","client","vehicle","vin","postedDate","dateIn","ro","status","updatedAt"];
const SHEET_RANGE = `${SHEET_TAB}!A:K`;

let gTokenClient = null;
let gAccessToken = null;
let gClientId = "";
let gSheetId = "";
let gConnected = false;
let gSyncInFlight = false;

function loadGoogleConfig(){
  try{
    gClientId = localStorage.getItem("mwork_g_client_id") || "";
    gSheetId = localStorage.getItem("mwork_g_sheet_id") || "";
    gAccessToken = null; // tokens are never persisted; re-auth each session for security
  } catch(e){ /* localStorage may be unavailable in some contexts */ }
}

function saveGoogleConfig(clientId, sheetId){
  gClientId = clientId; gSheetId = sheetId;
  try{
    localStorage.setItem("mwork_g_client_id", clientId);
    localStorage.setItem("mwork_g_sheet_id", sheetId);
  } catch(e){ /* ignore */ }
}

function clearGoogleConfig(){
  gClientId = ""; gSheetId = ""; gAccessToken = null; gConnected = false;
  try{
    localStorage.removeItem("mwork_g_client_id");
    localStorage.removeItem("mwork_g_sheet_id");
  } catch(e){ /* ignore */ }
}

function loadGisScript(){
  return new Promise((resolve, reject)=>{
    if(window.google && window.google.accounts && window.google.accounts.oauth2){
      resolve(); return;
    }
    const script = document.createElement("script");
    script.src = "https://accounts.google.com/gsi/client";
    script.async = true;
    script.onload = ()=> resolve();
    script.onerror = ()=> reject(new Error("Could not load Google Sign-In. Check your internet connection."));
    document.head.appendChild(script);
  });
}

function requestGoogleToken(){
  return new Promise((resolve, reject)=>{
    try{
      gTokenClient = google.accounts.oauth2.initTokenClient({
        client_id: gClientId,
        scope: "https://www.googleapis.com/auth/spreadsheets",
        callback: (resp)=>{
          if(resp.error){ reject(new Error(resp.error)); return; }
          gAccessToken = resp.access_token;
          resolve(resp.access_token);
        },
        error_callback: (err)=>{ reject(new Error(err.type || "Google sign-in failed")); }
      });
      gTokenClient.requestAccessToken({ prompt: gAccessToken ? "" : "consent" });
    } catch(e){ reject(e); }
  });
}

async function sheetsApiFetch(path, options={}){
  if(!gAccessToken) throw new Error("Not authenticated with Google yet.");
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${gSheetId}${path}`;
  const resp = await fetch(url, {
    ...options,
    headers: {
      "Authorization": `Bearer ${gAccessToken}`,
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  if(!resp.ok){
    const body = await resp.text();
    throw new Error(`Sheets API error (${resp.status}): ${body.slice(0,200)}`);
  }
  return resp.json();
}

async function ensureSheetHeader(){
  let data;
  try{
    data = await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_RANGE)}`);
  } catch(e){
    // Tab might not exist yet - try to create it
    await sheetsApiFetch(`:batchUpdate`, {
      method: "POST",
      body: JSON.stringify({ requests: [{ addSheet: { properties: { title: SHEET_TAB } } }] })
    }).catch(()=>{ /* tab may already exist under a race condition - ignore */ });
    data = { values: [] };
  }
  const rows = data.values || [];
  if(rows.length === 0 || rows[0][0] !== "id"){
    await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_TAB + "!A1")}?valueInputOption=RAW`, {
      method: "PUT",
      body: JSON.stringify({ range: SHEET_TAB + "!A1", values: [SHEET_HEADER] })
    });
  }
}

function leadToRow(lead){
  return [
    String(lead.id ?? ""), lead.rep || "", lead.location || "", lead.client || "",
    lead.vehicle || "", lead.vin || "", lead.postedDate || "", lead.dateIn || "",
    lead.ro || "", lead.status || "", lead.updatedAt || new Date().toISOString()
  ];
}

function rowToLead(row){
  const [id, rep, location, client, vehicle, vin, postedDate, dateIn, ro, status, updatedAt] = row;
  return {
    id: id ? Number(id) : undefined,
    rep: rep||"", location: location||"", client: client||"", vehicle: vehicle||"",
    vin: vin||"", postedDate: postedDate||"", dateIn: dateIn||"", ro: ro||"",
    status: status||"Posted", updatedAt: updatedAt||""
  };
}

async function pullLeadsFromSheet(){
  await ensureSheetHeader();
  const data = await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_RANGE)}`);
  const rows = (data.values || []).slice(1); // skip header
  return rows.filter(r => r[0]).map(rowToLead);
}

async function pushLeadToSheet(lead){
  await ensureSheetHeader();
  const data = await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_RANGE)}`);
  const rows = data.values || [];
  const idx = rows.findIndex((r,i) => i > 0 && String(r[0]) === String(lead.id));
  const rowValues = leadToRow(lead);

  if(idx === -1){
    // Append new row
    await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_RANGE)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`, {
      method: "POST",
      body: JSON.stringify({ values: [rowValues] })
    });
  } else {
    const rowNum = idx + 1; // 1-indexed in A1 notation, idx already accounts for header
    await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_TAB + "!A" + (rowNum+1))}?valueInputOption=RAW`, {
      method: "PUT",
      body: JSON.stringify({ range: SHEET_TAB + "!A" + (rowNum+1), values: [rowValues] })
    });
  }
}

async function deleteLeadFromSheet(leadId){
  const data = await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_RANGE)}`);
  const rows = data.values || [];
  const idx = rows.findIndex((r,i) => i > 0 && String(r[0]) === String(leadId));
  if(idx === -1) return;
  const rowNum = idx + 1;
  // Clear the row's contents (cheaper than deleting the row & shifting everything else)
  await sheetsApiFetch(`/values/${encodeURIComponent(SHEET_TAB + "!A" + (rowNum+1) + ":K" + (rowNum+1))}:clear`, {
    method: "POST", body: JSON.stringify({})
  });
}

function setSyncStatus(state, message){
  // state: "offline" | "connected" | "syncing" | "error"
  const dotEls = document.querySelectorAll(".sync-dot, #sidebarSyncDot");
  dotEls.forEach(el=>{
    el.classList.remove("offline","connected","syncing","error");
    el.classList.add(state);
  });
  const badge = document.getElementById("syncStatusBadge");
  if(badge){
    const dot = badge.querySelector(".sync-dot");
    if(dot){ dot.classList.remove("offline","connected","syncing","error"); dot.classList.add(state); }
  }
  const sidebarText = document.getElementById("sidebarSyncText");
  if(sidebarText) sidebarText.textContent = message;
}

async function connectGoogle(clientId, sheetId){
  if(!clientId || !sheetId){
    throw new Error("Enter both a Client ID and a Sheet ID first.");
  }
  saveGoogleConfig(clientId, sheetId);
  setSyncStatus("syncing", "Connecting to Google...");
  await loadGisScript();
  await requestGoogleToken();
  await ensureSheetHeader();
  gConnected = true;
  setSyncStatus("connected", "Synced with Google Sheets");
  return true;
}

async function fullSyncFromSheet(){
  if(!gConnected) return;
  setSyncStatus("syncing", "Syncing...");
  try{
    const remoteLeads = await pullLeadsFromSheet();
    await dbClear(STORE_LEADS);
    for(const lead of remoteLeads){
      if(lead.id !== undefined) await dbPut(STORE_LEADS, lead);
    }
    await loadAll();
    setSyncStatus("connected", "Synced with Google Sheets");
  } catch(e){
    console.error("Sync error:", e);
    setSyncStatus("error", "Sync failed - check connection");
    throw e;
  }
}

async function syncLeadToCloud(lead){
  if(!gConnected) return;
  try{
    setSyncStatus("syncing", "Saving to Google Sheets...");
    await pushLeadToSheet(lead);
    setSyncStatus("connected", "Synced with Google Sheets");
  } catch(e){
    console.error("Push error:", e);
    setSyncStatus("error", "Could not save to Google Sheets - saved locally only");
  }
}

async function deleteLeadFromCloud(leadId){
  if(!gConnected) return;
  try{
    setSyncStatus("syncing", "Updating Google Sheets...");
    await deleteLeadFromSheet(leadId);
    setSyncStatus("connected", "Synced with Google Sheets");
  } catch(e){
    console.error("Delete sync error:", e);
    setSyncStatus("error", "Could not update Google Sheets");
  }
}


async function loadAll(){
  LEADS = await dbGetAll(STORE_LEADS);
  REPS = await dbGetAll(STORE_REPS);
  const settingsRow = await dbGet(STORE_SETTINGS, "monthlyTargets");
  SETTINGS.monthlyTargets = (settingsRow && settingsRow.value) || {};
}

// Runs once: if the Representative Master List is empty (fresh install, or an
// upgrade from a version that only had the hardcoded roster), seed it from
// SEED_REPS_BY_LOCATION so nothing already in use is lost.
async function seedRepsIfEmpty(){
  const existing = await dbGetAll(STORE_REPS);
  if(existing.length > 0) return;

  const byName = {}; // name -> locations[]
  Object.keys(SEED_REPS_BY_LOCATION).forEach(loc=>{
    SEED_REPS_BY_LOCATION[loc].forEach(name=>{
      if(!byName[name]) byName[name] = [];
      if(byName[name].length < 2 && !byName[name].includes(loc)) byName[name].push(loc);
    });
  });

  for(const name of Object.keys(byName)){
    await dbPut(STORE_REPS, {
      name, employeeId: "", phone: "",
      locations: byName[name], status: "Active"
    });
  }
  REPS = await dbGetAll(STORE_REPS);
}

// One-time backfill: any existing lead saved before repId existed gets matched
// to a rep record by name (best-effort) so reports immediately benefit from
// the stable-ID system without losing history.
async function backfillLeadRepIds(){
  const unmigrated = LEADS.filter(l => l.repId === undefined || l.repId === null);
  if(unmigrated.length === 0) return;

  let changedCount = 0;
  for(const lead of unmigrated){
    if(!lead.rep) continue;
    const match = REPS.find(r => r.name.toLowerCase() === lead.rep.trim().toLowerCase());
    if(match){
      lead.repId = match.id;
      await dbPut(STORE_LEADS, lead);
      changedCount++;
    }
  }
  if(changedCount > 0) LEADS = await dbGetAll(STORE_LEADS);
}

async function saveTargets(){
  await dbPut(STORE_SETTINGS, {key:"monthlyTargets", value: SETTINGS.monthlyTargets});
}

function getTargetForMonth(monthKey){
  return SETTINGS.monthlyTargets[monthKey] || 0;
}

/* ---------------------------------------------------------
   3. TOAST + MODAL UTILITIES
--------------------------------------------------------- */
const toastStack = document.getElementById("toastStack");

function toast(message, type="success"){
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  const icon = type === "success"
    ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>'
    : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/></svg>';
  el.innerHTML = icon + `<span>${message}</span>`;
  toastStack.appendChild(el);
  setTimeout(()=>{
    el.style.transition = "opacity 0.3s, transform 0.3s";
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    setTimeout(()=> el.remove(), 300);
  }, 2600);
}

const confirmModal = document.getElementById("confirmModal");
const confirmTitle = document.getElementById("confirmTitle");
const confirmMessage = document.getElementById("confirmMessage");
const confirmOkBtn = document.getElementById("confirmOkBtn");
const confirmCancelBtn = document.getElementById("confirmCancelBtn");
let confirmResolver = null;

function askConfirm(title, message){
  confirmTitle.textContent = title;
  confirmMessage.textContent = message;
  confirmModal.classList.add("open");
  return new Promise((resolve)=>{ confirmResolver = resolve; });
}
confirmOkBtn.addEventListener("click", ()=>{
  confirmModal.classList.remove("open");
  if(confirmResolver) confirmResolver(true);
});
confirmCancelBtn.addEventListener("click", ()=>{
  confirmModal.classList.remove("open");
  if(confirmResolver) confirmResolver(false);
});
confirmModal.addEventListener("click", (e)=>{
  if(e.target === confirmModal){ confirmModal.classList.remove("open"); if(confirmResolver) confirmResolver(false); }
});

/* ---------------------------------------------------------
   4. NAVIGATION
--------------------------------------------------------- */
const navItems = document.querySelectorAll(".nav-item");
const views = document.querySelectorAll(".view");
const viewTitle = document.getElementById("viewTitle");
const sidebar = document.getElementById("sidebar");
const menuToggle = document.getElementById("menuToggle");

const VIEW_TITLES = {
  dashboard: "Executive Dashboard",
  entry: "New Lead Entry",
  pipeline: "Sales Pipeline",
  daily: "Daily Report",
  mtd: "Month-To-Date Report",
  team: "Team Performance",
  settings: "Target Settings"
};

function goToView(name, skipEntryReset){
  navItems.forEach(n => n.classList.toggle("active", n.dataset.view === name));
  views.forEach(v => v.classList.toggle("active", v.id === `view-${name}`));
  viewTitle.textContent = VIEW_TITLES[name] || "Dashboard";
  sidebar.classList.remove("open");
  if(name === "dashboard") renderDashboard();
  if(name === "pipeline") renderPipeline();
  if(name === "daily") renderDaily();
  if(name === "mtd") renderMTD();
  if(name === "team") renderTeam();
  if(name === "entry" && !skipEntryReset) resetForm();
}

navItems.forEach(item=>{
  item.addEventListener("click", ()=> goToView(item.dataset.view));
});
document.querySelectorAll("[data-view-link]").forEach(btn=>{
  btn.addEventListener("click", ()=> goToView(btn.dataset.viewLink));
});
menuToggle.addEventListener("click", ()=> sidebar.classList.toggle("open"));

/* ---------------------------------------------------------
   5. DATE HEADER
--------------------------------------------------------- */
document.getElementById("todayDate").textContent = new Date().toLocaleDateString(undefined, {
  weekday:"long", year:"numeric", month:"long", day:"numeric"
});

/* ---------------------------------------------------------
   6. KPI / DASHBOARD RENDERING
--------------------------------------------------------- */
function svgIcon(name){
  const icons = {
    post: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg>',
    car: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 13l2-6h14l2 6M5 13h14v5H5z"/><circle cx="7.5" cy="18" r="1.5"/><circle cx="16.5" cy="18" r="1.5"/></svg>',
    x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 6L6 18M6 6l12 12"/></svg>',
    calendar: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="17" rx="2"/><path d="M3 9h18M8 2v4M16 2v4"/></svg>',
    percent: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="6" cy="6" r="3"/><circle cx="18" cy="18" r="3"/><path d="M5 19L19 5"/></svg>',
    target: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/></svg>'
  };
  return icons[name] || "";
}

function computeCoreStats(){
  const today = todayISO();
  const month = currentMonthKey();

  const postedToday = LEADS.filter(l => l.postedDate === today).length;
  const inHouseToday = LEADS.filter(l => l.status === "In-House" && l.dateIn === today).length;
  const cancelledToday = LEADS.filter(l => l.status === "Cancelled" && l.postedDate === today).length;

  const mtdInHouse = LEADS.filter(l => l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month).length;
  const mtdPosted = LEADS.filter(l => l.postedDate && l.postedDate.slice(0,7) === month).length;

  const conversionPct = mtdPosted > 0 ? Math.round((mtdInHouse / mtdPosted) * 100) : 0;

  const target = getTargetForMonth(month);
  const targetPct = target > 0 ? Math.min(100, Math.round((mtdInHouse / target) * 100)) : 0;

  return { postedToday, inHouseToday, cancelledToday, mtdInHouse, mtdPosted, conversionPct, target, targetPct, month };
}

function renderKPIs(){
  const s = computeCoreStats();
  const grid = document.getElementById("kpiGrid");
  grid.innerHTML = `
    <div class="kpi-card c-posted">
      <div class="kpi-label">Posted Today <span class="kpi-icon">${svgIcon("post")}</span></div>
      <div class="kpi-value">${s.postedToday}</div>
      <div class="kpi-foot">New leads logged today</div>
    </div>
    <div class="kpi-card c-inhouse">
      <div class="kpi-label">In-House Today <span class="kpi-icon">${svgIcon("car")}</span></div>
      <div class="kpi-value">${s.inHouseToday}</div>
      <div class="kpi-foot">Vehicles arrived today</div>
    </div>
    <div class="kpi-card c-cancel">
      <div class="kpi-label">Cancelled Today <span class="kpi-icon">${svgIcon("x")}</span></div>
      <div class="kpi-value">${s.cancelledToday}</div>
      <div class="kpi-foot">Lost today</div>
    </div>
    <div class="kpi-card c-mtd">
      <div class="kpi-label">MTD In-House <span class="kpi-icon">${svgIcon("calendar")}</span></div>
      <div class="kpi-value">${s.mtdInHouse}</div>
      <div class="kpi-foot">Counts toward target</div>
    </div>
    <div class="kpi-card c-conv">
      <div class="kpi-label">Conversion Rate <span class="kpi-icon">${svgIcon("percent")}</span></div>
      <div class="kpi-value">${s.conversionPct}<span class="unit">%</span></div>
      <div class="kpi-foot">In-House ÷ Posted (MTD)</div>
    </div>
    <div class="kpi-card c-target">
      <div class="kpi-label">Target Progress <span class="kpi-icon">${svgIcon("target")}</span></div>
      <div class="kpi-value">${s.targetPct}<span class="unit">%</span></div>
      <div class="kpi-foot">${s.target > 0 ? `${s.mtdInHouse} of ${s.target} cars` : 'No target set'}</div>
    </div>
  `;
}

function renderProgressBar(){
  const s = computeCoreStats();
  const target = s.target;
  const current = s.mtdInHouse;
  const pct = target > 0 ? Math.min(100, Math.round((current/target)*100)) : 0;
  const remaining = Math.max(0, target - current);

  document.getElementById("targetMonthLabel").textContent =
    new Date(s.month + "-02").toLocaleDateString(undefined,{month:"long", year:"numeric"}) + " Target";
  document.getElementById("pgTarget").textContent = target || "—";
  document.getElementById("pgCurrent").textContent = current;
  document.getElementById("pgPercent").textContent = pct + "%";
  document.getElementById("pgRemaining").textContent = target > 0 ? remaining : "—";
  document.getElementById("progressFill").style.width = pct + "%";
  document.getElementById("progressFillLabel").textContent = pct > 8 ? pct + "%" : "";
  document.getElementById("trackTargetLabel").textContent = `Target: ${target || 0}`;

  const targetRow = SETTINGS.monthlyTargets[s.month];
  document.getElementById("targetUpdatedMeta").textContent = targetRow ? "Target configured" : "No target set for this month — set one in Target Settings";
}

function renderRecentActivity(){
  const recent = [...LEADS].sort((a,b)=> (b.id||0) - (a.id||0)).slice(0,8);
  const body = document.getElementById("recentActivityBody");
  if(recent.length === 0){
    body.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--ink-soft);padding:30px;">No leads recorded yet. Add your first lead to get started.</td></tr>`;
    return;
  }
  body.innerHTML = recent.map(l => `
    <tr>
      <td>${esc(getRepDisplayName(l))}</td>
      <td>${esc(l.location)}</td>
      <td class="client-cell">${esc(l.client)}</td>
      <td>${esc(l.vehicle)}</td>
      <td>${statusPill(l.status)}</td>
      <td>${l.dateIn || "—"}</td>
    </tr>
  `).join("");
}

function renderDashboard(){
  renderKPIs();
  renderRepMetrics();
  renderProgressBar();
  renderRecentActivity();
}

/* ---------------------------------------------------------
   7. HELPERS
--------------------------------------------------------- */
function esc(str){
  if(str === undefined || str === null) return "";
  return String(str).replace(/[&<>"']/g, c => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
}

function statusPill(status){
  const cls = status.replace(/\s+/g, "-");
  return `<span class="status-pill status-${cls}">${esc(status)}</span>`;
}

function conversionRate(posted, inHouse){
  if(!posted) return 0;
  return Math.round((inHouse / posted) * 100);
}

/* ---------------------------------------------------------
   7B. SMART PASTE PARSER
   Parses Slack/email-style lead blocks (often pasted with all
   line breaks collapsed) into structured fields.
--------------------------------------------------------- */
const LOCATION_MAP = {
  "KENNY": "Columbus - Kenny",
  "COLUMBUS - KENNY": "Columbus - Kenny",
  "COLUMBUS-KENNY": "Columbus - Kenny",
  "GROVE": "Columbus - Grove",
  "COLUMBUS - GROVE": "Columbus - Grove",
  "COLUMBUS-GROVE": "Columbus - Grove",
  "CINCINNATI": "Cincinnati",
  "CINCY": "Cincinnati",
  "TOLEDO": "Toledo",
  "CLEVELAND": "Cleveland"
};

const PARSE_FIELD_LABELS = [
  { key: "client",     labels: ["Name"] },
  { key: "location",   labels: ["Location"] },
  { key: "rep",        labels: ["Estimator"] },
  { key: "callback",   labels: ["Call back#", "Call back #", "Call back"] },
  { key: "vehicle",    labels: ["Year"] },
  { key: "vin",        labels: ["VIN"] },
  { key: "insCompany", labels: ["Insurance Company"] },
  { key: "insClaim",   labels: ["Insurance Claim #", "Insurance Claim"] },
  { key: "tow",        labels: ["Tow in By", "Tow In By"] },
  { key: "postedDate", labels: ["Booked on Calendar"] },
  { key: "notes",      labels: ["Note to the shop", "Notes"] },
  { key: "ro",         labels: ["RO Number", "RO No", "RO#", "RO #", "RO"] },
];

const PARSE_FLAT_LABELS = PARSE_FIELD_LABELS
  .flatMap(f => f.labels.map(label => ({ key: f.key, label })))
  .sort((a,b)=> b.label.length - a.label.length);

function escapeRegex(s){ return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

const PARSE_LABEL_REGEX = new RegExp(
  `(${PARSE_FLAT_LABELS.map(f => escapeRegex(f.label)).join('|')})\\s*:`, 'gi'
);

function cleanPastedText(raw){
  let t = raw;
  t = t.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"); // [text](url)
  t = t.replace(/<[^|>]+\|([^>]+)>/g, "$1");      // <url|text>
  t = t.replace(/<([^>]+)>/g, "$1");              // <url>
  return t;
}

function segmentPastedFields(rawText){
  const text = cleanPastedText(rawText);
  const matches = [...text.matchAll(PARSE_LABEL_REGEX)];
  const fields = {};
  for(let i=0; i<matches.length; i++){
    const m = matches[i];
    const valueStart = m.index + m[0].length;
    const valueEnd = (i+1 < matches.length) ? matches[i+1].index : text.length;
    const rawValue = text.slice(valueStart, valueEnd).trim();
    const found = PARSE_FLAT_LABELS.find(f => f.label.toLowerCase() === m[1].toLowerCase());
    if(found && rawValue && !fields[found.key]) fields[found.key] = rawValue;
  }
  return fields;
}

function extractEmailFreeName(str){
  return str.replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '').trim();
}

function parsePastedLead(text){
  const f = segmentPastedFields(text);
  const result = { client:"", locationRaw:"", repRaw:"", vehicle:"", vin:"", ro:"", postedDate:"" };

  if(f.client) result.client = extractEmailFreeName(f.client);
  if(f.location) result.locationRaw = f.location;
  if(f.rep) result.repRaw = f.rep.replace(/^@/,'').trim();
  if(f.vehicle) result.vehicle = f.vehicle;
  if(f.vin){
    const vinClean = f.vin.toUpperCase().match(/[A-HJ-NPR-Z0-9]{11,17}/);
    result.vin = vinClean ? vinClean[0] : f.vin;
  }
  if(f.ro) result.ro = f.ro;
  if(f.postedDate){
    const dm = f.postedDate.match(/(\d{1,2})\/(\d{1,2})\/(\d{2,4})/);
    if(dm){
      let [, mo, d, y] = dm;
      if(y.length === 2) y = '20'+y;
      result.postedDate = `${y}-${mo.padStart(2,'0')}-${d.padStart(2,'0')}`;
    }
  }
  return result;
}

function resolvePastedLocation(token){
  if(!token) return "";
  const key = token.trim().toUpperCase().replace(/\s+/g,' ');
  return LOCATION_MAP[key] || "";
}

// status: "matched" (active rep assigned to resolvedLocation),
//         "wrongLocation" (active rep exists, but not assigned here),
//         "inactive" (name matches but rep is deactivated),
//         "notFound" (name isn't in the master list at all)
function resolvePastedRep(repToken, resolvedLocation){
  if(!repToken) return { repId:null, name:"", location:resolvedLocation, status:"notFound" };
  const clean = repToken.replace(/^@/,'').trim().toLowerCase();

  const allMatches = REPS.filter(r => r.name.toLowerCase() === clean);
  if(allMatches.length === 0){
    return { repId:null, name:repToken, location:resolvedLocation, status:"notFound" };
  }

  // Prefer an active rep assigned to the resolved location
  if(resolvedLocation){
    const hereActive = allMatches.find(r => r.status === "Active" && r.locations.includes(resolvedLocation));
    if(hereActive) return { repId:hereActive.id, name:hereActive.name, location:resolvedLocation, status:"matched" };
  }

  const anyActive = allMatches.find(r => r.status === "Active");
  if(anyActive){
    return {
      repId: anyActive.id, name: anyActive.name,
      location: anyActive.locations[0] || resolvedLocation,
      status: resolvedLocation ? "wrongLocation" : "matched"
    };
  }

  // Only inactive matches exist
  const inactiveMatch = allMatches[0];
  return { repId: inactiveMatch.id, name: inactiveMatch.name, location: resolvedLocation, status: "inactive" };
}

const parseWarningEl = document.getElementById("parseWarning");
function showParseWarning(html){
  parseWarningEl.innerHTML = html;
  parseWarningEl.style.display = "flex";
}
function hideParseWarning(){
  parseWarningEl.style.display = "none";
  parseWarningEl.innerHTML = "";
}

document.getElementById("parsePasteBtn").addEventListener("click", ()=>{
  const raw = document.getElementById("pasteTextarea").value;
  const statusMsg = document.getElementById("pasteStatusMsg");
  hideParseWarning();

  if(!raw || !raw.trim()){
    statusMsg.textContent = "Paste some lead text first.";
    statusMsg.className = "warn";
    return;
  }

  const parsed = parsePastedLead(raw);
  const resolvedLocation = resolvePastedLocation(parsed.locationRaw);
  const repResult = resolvePastedRep(parsed.repRaw, resolvedLocation);

  let filledCount = 0;

  if(resolvedLocation){
    f_location.value = resolvedLocation;
    populateRepDropdown(resolvedLocation, null);
    filledCount++;
  } else if(parsed.locationRaw){
    populateRepDropdown("", null);
  }

  if(repResult.status === "matched"){
    f_rep.value = repResult.repId;
    filledCount++;
  } else if(repResult.status === "wrongLocation"){
    populateRepDropdown(resolvedLocation, repResult.repId);
    showParseWarning(`
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
      <span><strong>Heads up:</strong> the pasted Estimator "${esc(parsed.repRaw)}" isn't assigned to <strong>${esc(resolvedLocation)}</strong> &mdash; ${esc(repResult.name)} is assigned to <strong>${esc(repResult.location)}</strong>. Double-check the representative before saving.</span>
    `);
  } else if(repResult.status === "inactive"){
    populateRepDropdown(resolvedLocation, repResult.repId);
    showParseWarning(`
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
      <span><strong>Heads up:</strong> "${esc(repResult.name)}" is marked <strong>Inactive</strong> in Representative Management. Please select an active representative.</span>
    `);
  } else if(parsed.repRaw){
    showParseWarning(`
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.29 3.86L1.82 18a2 2 0 001.71 3h16.94a2 2 0 001.71-3L13.71 3.86a2 2 0 00-3.42 0z"/><path d="M12 9v4M12 17h.01"/></svg>
      <span><strong>Heads up:</strong> couldn't match the Estimator "${esc(parsed.repRaw)}" to anyone in Representative Management. Please select the representative manually.</span>
    `);
  }

  if(parsed.client){ document.getElementById("f-client").value = parsed.client; filledCount++; }
  if(parsed.vehicle){ document.getElementById("f-vehicle").value = parsed.vehicle; filledCount++; }
  if(parsed.vin){ document.getElementById("f-vin").value = parsed.vin; filledCount++; }
  if(parsed.ro){ document.getElementById("f-ro").value = parsed.ro; filledCount++; }
  if(parsed.postedDate){ document.getElementById("f-posted").value = parsed.postedDate; filledCount++; }

  if(filledCount > 0){
    statusMsg.textContent = `Filled ${filledCount} field${filledCount===1?"":"s"} — review below before saving.`;
    statusMsg.className = "";
  } else {
    statusMsg.textContent = "Couldn't recognize any fields in that text. Try pasting the full block.";
    statusMsg.className = "warn";
  }
});

/* ---------------------------------------------------------
   8. LEAD ENTRY FORM (CREATE / EDIT)
--------------------------------------------------------- */
const leadForm = document.getElementById("leadForm");
const leadIdField = document.getElementById("leadId");
const entryFormTitle = document.getElementById("entryFormTitle");
const entryFormEyebrow = document.getElementById("entryFormEyebrow");
const submitLeadBtn = document.getElementById("submitLeadBtn");
const f_location = document.getElementById("f-location");
const f_rep = document.getElementById("f-rep");

function populateRepDropdown(location, selectedRepId){
  const reps = activeRepsForLocation(location);
  if(!location){
    f_rep.innerHTML = `<option value="">Select location first</option>`;
    f_rep.disabled = true;
    return;
  }
  if(reps.length === 0){
    f_rep.innerHTML = `<option value="">No active reps assigned here</option>`;
    f_rep.disabled = true;
    return;
  }
  f_rep.disabled = false;
  const options = [`<option value="">Select representative</option>`]
    .concat(reps.map(r => `<option value="${r.id}">${esc(r.name)}</option>`));

  // If the lead's saved rep isn't active/assigned here (legacy data, deactivated
  // rep, or a parser mismatch the user chose to keep), still surface it rather
  // than silently dropping the selection.
  const selectedId = selectedRepId ? Number(selectedRepId) : null;
  const alreadyListed = selectedId && reps.some(r => r.id === selectedId);
  if(selectedId && !alreadyListed){
    const r = getRepById(selectedId);
    if(r){
      const reason = r.status !== "Active" ? "inactive" : `not assigned to ${esc(location)}`;
      options.push(`<option value="${r.id}">${esc(r.name)} (${reason})</option>`);
    }
  }
  f_rep.innerHTML = options.join("");
  f_rep.value = selectedId || "";
}

f_location.addEventListener("change", ()=>{
  populateRepDropdown(f_location.value, null);
});

function resetForm(){
  leadForm.reset();
  leadIdField.value = "";
  document.getElementById("f-posted").value = todayISO();
  document.getElementById("f-status").value = "Posted";
  populateRepDropdown("", null);
  entryFormTitle.textContent = "New Lead Entry";
  entryFormEyebrow.textContent = "Quick Entry";
  submitLeadBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14M5 12h14"/></svg> Save Lead`;
  hideParseWarning();
  document.getElementById("pasteTextarea").value = "";
  document.getElementById("pasteStatusMsg").textContent = "";
}

function loadLeadIntoForm(lead){
  leadIdField.value = lead.id;
  document.getElementById("f-location").value = lead.location;
  populateRepDropdown(lead.location, lead.repId); // must run after location is set
  document.getElementById("f-client").value = lead.client;
  document.getElementById("f-vehicle").value = lead.vehicle;
  document.getElementById("f-vin").value = lead.vin || "";
  document.getElementById("f-posted").value = lead.postedDate || "";
  document.getElementById("f-datein").value = lead.dateIn || "";
  document.getElementById("f-ro").value = lead.ro || "";
  document.getElementById("f-status").value = lead.status;
  entryFormTitle.textContent = "Edit Lead";
  entryFormEyebrow.textContent = `Editing #${lead.id}`;
  submitLeadBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg> Update Lead`;
  goToView("entry", true);
}

document.getElementById("clearFormBtn").addEventListener("click", resetForm);


leadForm.addEventListener("submit", async (e)=>{
  e.preventDefault();
  const status = document.getElementById("f-status").value;
  const dateInVal = document.getElementById("f-datein").value;
  const repIdVal = document.getElementById("f-rep").value;

  if(!repIdVal){
    toast("Select a representative before saving", "error");
    return;
  }
  const repRecord = getRepById(repIdVal);

  const lead = {
    repId: Number(repIdVal),
    rep: repRecord ? repRecord.name : "", // kept in sync for CSV/Sheets export columns
    location: document.getElementById("f-location").value,
    client: document.getElementById("f-client").value.trim(),
    vehicle: document.getElementById("f-vehicle").value.trim(),
    vin: document.getElementById("f-vin").value.trim().toUpperCase(),
    postedDate: document.getElementById("f-posted").value,
    dateIn: status === "In-House" && !dateInVal ? todayISO() : dateInVal,
    ro: document.getElementById("f-ro").value.trim(),
    status: status,
    updatedAt: new Date().toISOString()
  };

  const existingId = leadIdField.value;
  if(existingId){
    lead.id = Number(existingId);
    await dbPut(STORE_LEADS, lead);
    toast("Lead updated successfully");
  } else {
    const newId = await dbPut(STORE_LEADS, lead);
    lead.id = newId;
    toast("New lead saved");
  }

  await loadAll();
  resetForm();
  refreshActiveView();
  syncLeadToCloud(lead); // fire-and-forget - UI already updated from local cache
});

/* ---------------------------------------------------------
   9. PIPELINE TABLE (search / filter / edit / delete / inline status)
--------------------------------------------------------- */
const searchInput = document.getElementById("searchInput");
const filterStatus = document.getElementById("filterStatus");
const filterLocation = document.getElementById("filterLocation");
const filterDate = document.getElementById("filterDate");
const filterRep = document.getElementById("filterRep");
const pipelineBody = document.getElementById("pipelineBody");
const pipelineCount = document.getElementById("pipelineCount");

function populatePipelineRepFilter(){
  if(!filterRep) return;
  const current = filterRep.value;
  const sorted = [...REPS].sort((a,b)=> a.name.localeCompare(b.name));
  filterRep.innerHTML = `<option value="">All Representatives</option>` +
    sorted.map(r => `<option value="${r.id}">${esc(r.name)}${r.status!=="Active" ? " (Inactive)" : ""}</option>`).join("");
  filterRep.value = current;
}

function getFilteredLeads(){
  const q = searchInput.value.trim().toLowerCase();
  const st = filterStatus.value;
  const loc = filterLocation.value;
  const dt = filterDate.value;
  const repFilterVal = filterRep ? filterRep.value : "";

  return LEADS.filter(l=>{
    if(st && l.status !== st) return false;
    if(loc && l.location !== loc) return false;
    if(dt && l.postedDate !== dt && l.dateIn !== dt) return false;
    if(repFilterVal && String(l.repId) !== repFilterVal) return false;
    if(q){
      const repName = getRepDisplayName(l);
      const hay = `${l.client} ${l.vin} ${l.ro} ${l.vehicle} ${repName}`.toLowerCase();
      if(!hay.includes(q)) return false;
    }
    return true;
  }).sort((a,b)=> (b.id||0) - (a.id||0));
}

function renderPipeline(){
  const rows = getFilteredLeads();
  pipelineCount.textContent = `${rows.length} record${rows.length===1?"":"s"}`;

  if(rows.length === 0){
    pipelineBody.innerHTML = `<tr><td colspan="10">
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="11" cy="11" r="8"/><path d="M21 21l-4.35-4.35"/></svg>
        <p>No matching records</p>
        <span>Try adjusting your search or filters</span>
      </div>
    </td></tr>`;
    return;
  }

  pipelineBody.innerHTML = rows.map(l => `
    <tr>
      <td>${esc(getRepDisplayName(l))}</td>
      <td>${esc(l.location)}</td>
      <td class="client-cell">${esc(l.client)}</td>
      <td>${esc(l.vehicle)}</td>
      <td class="vin-cell">${esc(l.vin) || "—"}</td>
      <td>${l.postedDate || "—"}</td>
      <td>${l.dateIn || "—"}</td>
      <td>${esc(l.ro) || "—"}</td>
      <td>${statusPill(l.status)}</td>
      <td class="col-actions">
        <div class="row-actions">
          <button class="icon-btn" data-action="edit" data-id="${l.id}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 113 3L12 15l-4 1 1-4z"/></svg>
          </button>
          <button class="icon-btn danger" data-action="delete" data-id="${l.id}" title="Delete">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a2 2 0 012-2h4a2 2 0 012 2v2m3 0l-1 14a2 2 0 01-2 2H7a2 2 0 01-2-2L4 6"/></svg>
          </button>
        </div>
      </td>
    </tr>
  `).join("");
}

pipelineBody.addEventListener("click", async (e)=>{
  const btn = e.target.closest("button[data-action]");
  if(!btn) return;
  const id = Number(btn.dataset.id);
  const lead = LEADS.find(l => l.id === id);
  if(!lead) return;

  if(btn.dataset.action === "edit"){
    loadLeadIntoForm(lead);
  } else if(btn.dataset.action === "delete"){
    const ok = await askConfirm("Delete this lead?", `This will permanently remove ${lead.client}'s record (${lead.vehicle}). This cannot be undone.`);
    if(ok){
      await dbDelete(STORE_LEADS, id);
      await loadAll();
      toast("Lead deleted");
      refreshActiveView();
      deleteLeadFromCloud(id); // fire-and-forget
    }
  }
});

searchInput.addEventListener("input", renderPipeline);
[filterStatus, filterLocation, filterDate, filterRep].forEach(el=>{
  if(!el) return;
  el.addEventListener("change", renderPipeline);
});

document.getElementById("clearFiltersBtn").addEventListener("click", ()=>{
  searchInput.value = ""; filterStatus.value = ""; filterLocation.value = ""; filterDate.value = "";
  if(filterRep) filterRep.value = "";
  renderPipeline();
});

/* ---------------------------------------------------------
   10. DAILY REPORT
--------------------------------------------------------- */
const dailyReportDate = document.getElementById("dailyReportDate");
dailyReportDate.value = todayISO();
dailyReportDate.addEventListener("change", renderDaily);

function renderDaily(){
  const date = dailyReportDate.value || todayISO();

  const postedToday = LEADS.filter(l => l.postedDate === date);
  const inHouseToday = LEADS.filter(l => l.status === "In-House" && l.dateIn === date);
  const cancelledToday = LEADS.filter(l => l.status === "Cancelled" && l.postedDate === date);

  document.getElementById("dailyTotalsGrid").innerHTML = `
    <div class="report-tile"><div class="t-label">Posted</div><div class="t-val">${postedToday.length}</div></div>
    <div class="report-tile"><div class="t-label">In-House</div><div class="t-val">${inHouseToday.length}</div></div>
    <div class="report-tile"><div class="t-label">Cancelled</div><div class="t-val">${cancelledToday.length}</div></div>
    <div class="report-tile"><div class="t-label">Conversion %</div><div class="t-val">${conversionRate(postedToday.length, inHouseToday.length)}%</div></div>
  `;

  const regionMap = {};
  REGION_ORDER.forEach(r => regionMap[r] = {posted:0, inhouse:0, cancelled:0});

  LEADS.forEach(l=>{
    const region = normalizeLocation(l.location);
    if(!regionMap[region]) regionMap[region] = {posted:0, inhouse:0, cancelled:0};
    if(l.postedDate === date) regionMap[region].posted++;
    if(l.status === "In-House" && l.dateIn === date) regionMap[region].inhouse++;
    if(l.status === "Cancelled" && l.postedDate === date) regionMap[region].cancelled++;
  });

  let totalP=0, totalI=0, totalC=0;
  const rows = Object.keys(regionMap).map(region=>{
    const r = regionMap[region];
    totalP += r.posted; totalI += r.inhouse; totalC += r.cancelled;
    return `<tr>
      <td><strong>${esc(region)}</strong></td>
      <td>${r.posted}</td>
      <td>${r.inhouse}</td>
      <td>${r.cancelled}</td>
      <td>${conversionRate(r.posted, r.inhouse)}%</td>
    </tr>`;
  }).join("");

  document.getElementById("dailyByRegion").innerHTML = `
    <div class="region-table-title">By Location</div>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Location</th><th>Posted</th><th>In-House</th><th>Cancelled</th><th>Conversion %</th></tr></thead>
        <tbody>
          ${rows}
          <tr style="background:#f4f7fb;font-weight:700;">
            <td>GRAND TOTAL</td><td>${totalP}</td><td>${totalI}</td><td>${totalC}</td><td>${conversionRate(totalP,totalI)}%</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;
}

/* ---------------------------------------------------------
   11. MONTH-TO-DATE REPORT
--------------------------------------------------------- */
function renderMTD(){
  const month = currentMonthKey();
  const monthLeads = LEADS.filter(l => (l.postedDate && l.postedDate.slice(0,7) === month) || (l.dateIn && l.dateIn.slice(0,7) === month));

  const totalPosted = LEADS.filter(l => l.postedDate && l.postedDate.slice(0,7) === month).length;
  const totalInHouse = LEADS.filter(l => l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month).length;
  const totalCancelled = LEADS.filter(l => l.status === "Cancelled" && l.postedDate && l.postedDate.slice(0,7) === month).length;
  const convPct = conversionRate(totalPosted, totalInHouse);
  const target = getTargetForMonth(month);
  const targetPct = target > 0 ? Math.round((totalInHouse/target)*100) : 0;

  document.getElementById("mtdEyebrow").textContent = new Date(month+"-02").toLocaleDateString(undefined,{month:"long", year:"numeric"});
  document.getElementById("mtdMeta").textContent = target > 0 ? `Target: ${target} cars` : "No target set";

  document.getElementById("mtdTotalsGrid").innerHTML = `
    <div class="report-tile"><div class="t-label">Total Posted</div><div class="t-val">${totalPosted}</div></div>
    <div class="report-tile"><div class="t-label">Total In-House</div><div class="t-val">${totalInHouse}</div></div>
    <div class="report-tile"><div class="t-label">Total Cancelled</div><div class="t-val">${totalCancelled}</div></div>
    <div class="report-tile"><div class="t-label">Conversion %</div><div class="t-val">${convPct}%</div></div>
  `;

  // By Location
  const locMap = {};
  REGION_ORDER.forEach(r => locMap[r] = {posted:0, inhouse:0, cancelled:0});
  LEADS.forEach(l=>{
    const region = normalizeLocation(l.location);
    if(!locMap[region]) locMap[region] = {posted:0, inhouse:0, cancelled:0};
    if(l.postedDate && l.postedDate.slice(0,7) === month) locMap[region].posted++;
    if(l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month) locMap[region].inhouse++;
    if(l.status === "Cancelled" && l.postedDate && l.postedDate.slice(0,7) === month) locMap[region].cancelled++;
  });

  document.getElementById("mtdLocationBody").innerHTML = Object.keys(locMap).map(region=>{
    const r = locMap[region];
    const achv = target > 0 ? Math.round((r.inhouse/target)*100) : 0;
    return `<tr>
      <td><strong>${esc(region)}</strong></td>
      <td>${r.posted}</td><td>${r.inhouse}</td><td>${r.cancelled}</td>
      <td>${conversionRate(r.posted, r.inhouse)}%</td>
      <td>${target > 0 ? achv+"%" : "—"}</td>
    </tr>`;
  }).join("");

  // By Representative - grouped by stable repId so renames auto-correct in reports
  const repMap = {};
  LEADS.forEach(l=>{
    const key = (l.repId !== undefined && l.repId !== null) ? `id:${l.repId}` : `name:${l.rep || "Unassigned"}`;
    if(!repMap[key]) repMap[key] = {posted:0, inhouse:0, cancelled:0, displayName: getRepDisplayName(l)};
    if(l.postedDate && l.postedDate.slice(0,7) === month) repMap[key].posted++;
    if(l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month) repMap[key].inhouse++;
    if(l.status === "Cancelled" && l.postedDate && l.postedDate.slice(0,7) === month) repMap[key].cancelled++;
  });

  const repRows = Object.keys(repMap).filter(key => repMap[key].posted+repMap[key].inhouse+repMap[key].cancelled > 0)
    .sort((a,b)=> repMap[b].inhouse - repMap[a].inhouse);

  document.getElementById("mtdRepBody").innerHTML = repRows.length ? repRows.map(key=>{
    const r = repMap[key];
    return `<tr>
      <td><strong>${esc(r.displayName)}</strong></td>
      <td>${r.posted}</td><td>${r.inhouse}</td><td>${r.cancelled}</td>
      <td>${conversionRate(r.posted, r.inhouse)}%</td>
    </tr>`;
  }).join("") : `<tr><td colspan="5" style="text-align:center;color:var(--ink-soft);padding:24px;">No activity this month yet</td></tr>`;
}

/* ---------------------------------------------------------
   12. TEAM PERFORMANCE RANKING
--------------------------------------------------------- */
function renderTeam(){
  const repMap = {};
  LEADS.forEach(l=>{
    const key = (l.repId !== undefined && l.repId !== null) ? `id:${l.repId}` : `name:${l.rep || "Unassigned"}`;
    if(!repMap[key]) repMap[key] = {posted:0, inhouse:0, cancelled:0, displayName: getRepDisplayName(l)};
    repMap[key].posted += (l.postedDate ? 1 : 0);
    if(l.status === "In-House") repMap[key].inhouse++;
    if(l.status === "Cancelled") repMap[key].cancelled++;
  });

  const repKeys = Object.keys(repMap).filter(key => repMap[key].displayName && repMap[key].displayName.trim() !== "");
  repKeys.sort((a,b)=> repMap[b].inhouse - repMap[a].inhouse);

  const body = document.getElementById("teamRankBody");
  if(repKeys.length === 0){
    body.innerHTML = `<tr><td colspan="6" style="text-align:center;color:var(--ink-soft);padding:30px;">No representatives recorded yet</td></tr>`;
    return;
  }

  const maxInhouse = Math.max(...repKeys.map(k => repMap[k].inhouse), 1);

  body.innerHTML = repKeys.map((key, idx)=>{
    const r = repMap[key];
    const rank = idx+1;
    let badgeClass = "";
    if(rank === 1) badgeClass = "gold";
    else if(rank === 2) badgeClass = "silver";
    else if(rank === 3) badgeClass = "bronze";
    const barPct = Math.round((r.inhouse / maxInhouse) * 100);
    return `<tr>
      <td><span class="rank-badge ${badgeClass}">${rank}</span></td>
      <td><strong>${esc(r.displayName)}</strong></td>
      <td>${r.posted}</td>
      <td>
        <div class="bar-cell">
          <span>${r.inhouse}</span>
          <div class="bar-track"><div class="bar-fill" style="width:${barPct}%"></div></div>
        </div>
      </td>
      <td>${r.cancelled}</td>
      <td>${conversionRate(r.posted, r.inhouse)}%</td>
    </tr>`;
  }).join("");
}

/* ---------------------------------------------------------
   12B. GOOGLE SHEETS CONNECTION UI
--------------------------------------------------------- */
const gClientIdInput = document.getElementById("gClientId");
const gSheetIdInput = document.getElementById("gSheetId");
const gConnectBtn = document.getElementById("gConnectBtn");
const gDisconnectBtn = document.getElementById("gDisconnectBtn");
const gSyncNowBtn = document.getElementById("gSyncNowBtn");
const gConnectMsg = document.getElementById("gConnectMsg");

function refreshGoogleUI(){
  gClientIdInput.value = gClientId;
  gSheetIdInput.value = gSheetId;
  if(gConnected){
    gConnectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg> Connected`;
    gDisconnectBtn.style.display = "inline-flex";
    gSyncNowBtn.style.display = "inline-flex";
    setSyncStatus("connected", "Synced with Google Sheets");
  } else {
    gConnectBtn.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg> Connect Google Account`;
    gDisconnectBtn.style.display = "none";
    gSyncNowBtn.style.display = "none";
    setSyncStatus("offline", "Local only — not synced");
  }
  const badge = document.getElementById("syncStatusBadge");
  if(badge){
    badge.innerHTML = gConnected
      ? `<span class="sync-dot connected"></span>Connected to Google Sheets`
      : `<span class="sync-dot offline"></span>Not connected`;
  }
}

gConnectBtn.addEventListener("click", async ()=>{
  const clientId = gClientIdInput.value.trim();
  const sheetId = gSheetIdInput.value.trim();
  gConnectMsg.textContent = "Connecting...";
  gConnectMsg.style.color = "var(--ink-soft)";
  try{
    await connectGoogle(clientId, sheetId);
    gConnectMsg.textContent = "Connected! Pulling existing data...";
    gConnectMsg.style.color = "var(--green)";
    refreshGoogleUI();
    await fullSyncFromSheet();
    refreshActiveView();
    toast("Connected to Google Sheets");
    gConnectMsg.textContent = "Connected and synced.";
  } catch(e){
    console.error(e);
    gConnectMsg.textContent = e.message || "Connection failed";
    gConnectMsg.style.color = "var(--red)";
    toast("Could not connect: " + (e.message || "unknown error"), "error");
  }
});

gDisconnectBtn.addEventListener("click", async ()=>{
  const ok = await askConfirm("Disconnect Google Sheets?", "This device will stop syncing. Your local records stay on this device, but won't update or push changes until you reconnect.");
  if(ok){
    clearGoogleConfig();
    refreshGoogleUI();
    toast("Disconnected from Google Sheets");
  }
});

gSyncNowBtn.addEventListener("click", async ()=>{
  try{
    await fullSyncFromSheet();
    refreshActiveView();
    toast("Synced with Google Sheets");
  } catch(e){
    toast("Sync failed: " + (e.message || "unknown error"), "error");
  }
});

/* ---------------------------------------------------------
   12C. REPRESENTATIVE MANAGEMENT
   Master list of reps with up to 2 location assignments,
   active/inactive status, and per-rep performance metrics.
--------------------------------------------------------- */
const repModal = document.getElementById("repModal");
const repListPanel = document.getElementById("repListPanel");
const repEditPanel = document.getElementById("repEditPanel");
const repTableBody = document.getElementById("repTableBody");
const repSearchInput = document.getElementById("repSearchInput");
const repFilterLocation = document.getElementById("repFilterLocation");
const repFilterStatus = document.getElementById("repFilterStatus");

function openRepModal(){
  showRepListPanel();
  repModal.classList.add("open");
}
function closeRepModal(){
  repModal.classList.remove("open");
}
function showRepListPanel(){
  repListPanel.style.display = "";
  repEditPanel.style.display = "none";
  renderRepTable();
}
function showRepEditPanel(){
  repListPanel.style.display = "none";
  repEditPanel.style.display = "";
}

document.getElementById("manageRepsBtn").addEventListener("click", openRepModal);
document.getElementById("repModalCloseBtn").addEventListener("click", closeRepModal);
repModal.addEventListener("click", (e)=>{ if(e.target === repModal) closeRepModal(); });

// --- Per-rep computed metrics (total leads ever, MTD in-house sales) ---
function computeRepStats(repId){
  const month = currentMonthKey();
  const repLeads = LEADS.filter(l => l.repId === repId);
  const totalLeads = repLeads.length;
  const mtdSales = repLeads.filter(l => l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month).length;
  return { totalLeads, mtdSales };
}

function getFilteredReps(){
  const q = repSearchInput.value.trim().toLowerCase();
  const loc = repFilterLocation.value;
  const st = repFilterStatus.value;
  return REPS.filter(r=>{
    if(loc && !r.locations.includes(loc)) return false;
    if(st && r.status !== st) return false;
    if(q && !r.name.toLowerCase().includes(q)) return false;
    return true;
  }).sort((a,b)=> a.name.localeCompare(b.name));
}

function renderRepTable(){
  const rows = getFilteredReps();
  if(rows.length === 0){
    repTableBody.innerHTML = `<tr><td colspan="7">
      <div class="empty-state">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="9" cy="8" r="3"/><path d="M2 21c0-4 3-6 7-6s7 2 7 6"/></svg>
        <p>No representatives match</p>
        <span>Try adjusting your search or filters</span>
      </div>
    </td></tr>`;
    return;
  }

  repTableBody.innerHTML = rows.map(r=>{
    const stats = computeRepStats(r.id);
    const statusCls = r.status === "Active" ? "status-pill status-In-House" : "status-pill status-Cancelled";
    return `<tr>
      <td><strong>${esc(r.name)}</strong></td>
      <td>${esc(r.locations[0] || "—")}</td>
      <td>${esc(r.locations[1] || "—")}</td>
      <td>${stats.totalLeads}</td>
      <td>${stats.mtdSales}</td>
      <td><span class="${statusCls}">${esc(r.status)}</span></td>
      <td class="col-actions">
        <div class="row-actions">
          <button class="icon-btn" data-rep-edit="${r.id}" title="Edit">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 113 3L12 15l-4 1 1-4z"/></svg>
          </button>
        </div>
      </td>
    </tr>`;
  }).join("");
}

repTableBody.addEventListener("click", (e)=>{
  const btn = e.target.closest("button[data-rep-edit]");
  if(!btn) return;
  const rep = getRepById(btn.dataset.repEdit);
  if(rep) loadRepIntoEditForm(rep);
});

repSearchInput.addEventListener("input", renderRepTable);
[repFilterLocation, repFilterStatus].forEach(el=>{
  el.addEventListener("change", renderRepTable);
});

// --- Create / Edit form ---
const rep_id = document.getElementById("rep-id");
const rep_name = document.getElementById("rep-name");
const rep_status = document.getElementById("rep-status");
const rep_employeeId = document.getElementById("rep-employeeId");
const rep_phone = document.getElementById("rep-phone");
const rep_loc1 = document.getElementById("rep-loc1");
const rep_loc2 = document.getElementById("rep-loc2");
const repLocationHint = document.getElementById("repLocationHint");
const deleteRepBtn = document.getElementById("deleteRepBtn");

function resetRepEditForm(){
  rep_id.value = "";
  rep_name.value = "";
  rep_status.value = "Active";
  rep_employeeId.value = "";
  rep_phone.value = "";
  rep_loc1.value = "";
  rep_loc2.value = "";
  repLocationHint.textContent = "A representative can be assigned to a maximum of two locations.";
  repLocationHint.classList.remove("error");
  document.getElementById("repEditEyebrow").textContent = "New Representative";
  document.getElementById("repEditTitle").textContent = "Add Representative";
  deleteRepBtn.style.display = "none";
}

function loadRepIntoEditForm(rep){
  rep_id.value = rep.id;
  rep_name.value = rep.name;
  rep_status.value = rep.status;
  rep_employeeId.value = rep.employeeId || "";
  rep_phone.value = rep.phone || "";
  rep_loc1.value = rep.locations[0] || "";
  rep_loc2.value = rep.locations[1] || "";
  repLocationHint.textContent = "A representative can be assigned to a maximum of two locations.";
  repLocationHint.classList.remove("error");
  document.getElementById("repEditEyebrow").textContent = `Editing #${rep.id}`;
  document.getElementById("repEditTitle").textContent = "Edit Representative";
  deleteRepBtn.style.display = "inline-flex";
  showRepEditPanel();
}

document.getElementById("addRepBtn").addEventListener("click", ()=>{
  resetRepEditForm();
  showRepEditPanel();
});
document.getElementById("repEditBackBtn").addEventListener("click", showRepListPanel);
document.getElementById("cancelRepEditBtn").addEventListener("click", showRepListPanel);

// Prevent picking the same location twice in Location 1 / Location 2
function enforceDistinctRepLocations(){
  const l1 = rep_loc1.value, l2 = rep_loc2.value;
  if(l1 && l2 && l1 === l2){
    repLocationHint.textContent = "Location 1 and Location 2 can't be the same — pick two different locations.";
    repLocationHint.classList.add("error");
    return false;
  }
  repLocationHint.textContent = "A representative can be assigned to a maximum of two locations.";
  repLocationHint.classList.remove("error");
  return true;
}
rep_loc1.addEventListener("change", enforceDistinctRepLocations);
rep_loc2.addEventListener("change", enforceDistinctRepLocations);

document.getElementById("saveRepBtn").addEventListener("click", async ()=>{
  const name = rep_name.value.trim();
  if(!name){
    toast("Enter a representative name", "error");
    return;
  }

  const locations = [rep_loc1.value, rep_loc2.value].filter(Boolean);
  if(locations.length === 2 && locations[0] === locations[1]){
    toast("Location 1 and Location 2 must be different", "error");
    return;
  }
  // Hard rule: maximum of 2 locations, enforced structurally (only 2 selects exist)
  // plus this explicit guard in case the model is ever extended.
  if(locations.length > 2){
    toast("A representative can only be assigned to a maximum of two locations", "error");
    return;
  }

  const existingId = rep_id.value;
  const isRename = existingId && getRepById(existingId) && getRepById(existingId).name !== name;

  const repRecord = {
    name,
    employeeId: rep_employeeId.value.trim(),
    phone: rep_phone.value.trim(),
    locations,
    status: rep_status.value
  };

  if(existingId){
    repRecord.id = Number(existingId);
    await dbPut(STORE_REPS, repRecord);
    toast(isRename ? `Renamed to "${name}" — updates automatically everywhere in reports` : "Representative updated");
  } else {
    const newId = await dbPut(STORE_REPS, repRecord);
    repRecord.id = newId;
    toast("Representative added");
  }

  REPS = await dbGetAll(STORE_REPS);
  showRepListPanel();
  refreshActiveView();
});

deleteRepBtn.addEventListener("click", async ()=>{
  const id = Number(rep_id.value);
  const rep = getRepById(id);
  if(!rep) return;
  const leadCount = LEADS.filter(l => l.repId === id).length;
  const warningExtra = leadCount > 0
    ? ` ${leadCount} existing lead${leadCount===1?"":"s"} reference this rep and will show "${esc(rep.name)} (removed)" going forward.`
    : "";
  const ok = await askConfirm(
    "Delete this representative?",
    `This permanently removes ${rep.name} from the master list.${warningExtra} Consider setting them to Inactive instead if they may return.`
  );
  if(ok){
    await dbDelete(STORE_REPS, id);
    REPS = await dbGetAll(STORE_REPS);
    toast("Representative deleted");
    showRepListPanel();
    refreshActiveView();
  }
});

// --- Dashboard "Representative Metrics" card ---
function renderRepMetrics(){
  const grid = document.getElementById("repMetricsGrid");
  if(!grid) return;

  const total = REPS.length;
  const active = REPS.filter(r => r.status === "Active").length;
  const month = currentMonthKey();

  const repsWithLeads = REPS.map(r=>{
    const repLeads = LEADS.filter(l => l.repId === r.id);
    const mtdSales = repLeads.filter(l => l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month).length;
    return { rep: r, totalLeads: repLeads.length, mtdSales };
  });

  const avgLeadsPerRep = total > 0 ? (repsWithLeads.reduce((s,r)=> s+r.totalLeads, 0) / total).toFixed(1) : "0.0";
  const avgSalesPerRep = total > 0 ? (repsWithLeads.reduce((s,r)=> s+r.mtdSales, 0) / total).toFixed(1) : "0.0";

  const topRep = [...repsWithLeads].sort((a,b)=> b.mtdSales - a.mtdSales)[0];
  const topRepLabel = topRep && topRep.mtdSales > 0 ? `${topRep.rep.name} (${topRep.mtdSales})` : "—";

  // Sales per location (In-House, MTD), Columbus combined
  const locSales = {};
  LEADS.forEach(l=>{
    if(l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month){
      const region = normalizeLocation(l.location);
      locSales[region] = (locSales[region] || 0) + 1;
    }
  });
  const topLocationEntry = Object.entries(locSales).sort((a,b)=> b[1]-a[1])[0];
  const topLocationLabel = topLocationEntry ? `${topLocationEntry[0]} (${topLocationEntry[1]})` : "—";

  grid.innerHTML = `
    <div class="report-tile"><div class="t-label">Total Representatives</div><div class="t-val">${total}</div></div>
    <div class="report-tile"><div class="t-label">Active Representatives</div><div class="t-val">${active}</div></div>
    <div class="report-tile"><div class="t-label">Avg Leads / Rep</div><div class="t-val">${avgLeadsPerRep}</div></div>
    <div class="report-tile"><div class="t-label">Avg MTD Sales / Rep</div><div class="t-val">${avgSalesPerRep}</div></div>
    <div class="report-tile"><div class="t-label">Top Representative</div><div class="t-val" style="font-size:18px;">${esc(topRepLabel)}</div></div>
    <div class="report-tile"><div class="t-label">Top Location</div><div class="t-val" style="font-size:18px;">${esc(topLocationLabel)}</div></div>
  `;
  const meta = document.getElementById("repMetricsMeta");
  if(meta) meta.textContent = `${active} of ${total} active — Month to date`;
}

const targetMonthInput = document.getElementById("targetMonthInput");
const targetCountInput = document.getElementById("targetCountInput");

function initSettingsView(){
  targetMonthInput.value = currentMonthKey();
  targetCountInput.value = getTargetForMonth(currentMonthKey()) || "";
  refreshGoogleUI();
}

targetMonthInput.addEventListener("change", ()=>{
  targetCountInput.value = getTargetForMonth(targetMonthInput.value) || "";
});

document.getElementById("saveTargetBtn").addEventListener("click", async ()=>{
  const month = targetMonthInput.value;
  const count = Number(targetCountInput.value);
  if(!month || !count || count <= 0){
    toast("Enter a valid month and target number", "error");
    return;
  }
  SETTINGS.monthlyTargets[month] = count;
  await saveTargets();
  toast(`Target saved: ${count} cars for ${new Date(month+"-02").toLocaleDateString(undefined,{month:"long",year:"numeric"})}`);
  refreshActiveView();
});

document.getElementById("resetDataBtn").addEventListener("click", async ()=>{
  const ok = await askConfirm("Erase all records?", "This permanently deletes every lead stored on this device, including history. This cannot be undone.");
  if(ok){
    await dbClear(STORE_LEADS);
    await loadAll();
    toast("All records erased");
    refreshActiveView();
  }
});


/* ---------------------------------------------------------
   14. EXPORTS (CSV / Excel-style / Print)
--------------------------------------------------------- */
function downloadFile(filename, content, mime="text/csv"){
  const blob = new Blob([content], {type: mime});
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function toCSVRow(arr){
  return arr.map(v=>{
    const s = String(v ?? "");
    if(s.includes(",") || s.includes('"') || s.includes("\n")){
      return '"' + s.replace(/"/g,'""') + '"';
    }
    return s;
  }).join(",");
}

function exportAllCSV(){
  const header = ["Representative","Location","Client Name","Vehicle","VIN","Posted Date","Date In","RO Number","Status"];
  const lines = [toCSVRow(header)];
  LEADS.forEach(l=>{
    lines.push(toCSVRow([getRepDisplayName(l), l.location, l.client, l.vehicle, l.vin, l.postedDate, l.dateIn, l.ro, l.status]));
  });
  downloadFile(`mwork-pipeline-${todayISO()}.csv`, lines.join("\n"), "text/csv");
  toast("CSV export downloaded");
}

function exportDailyExcel(){
  const date = dailyReportDate.value || todayISO();
  const postedToday = LEADS.filter(l => l.postedDate === date);
  const inHouseToday = LEADS.filter(l => l.status === "In-House" && l.dateIn === date);
  const cancelledToday = LEADS.filter(l => l.status === "Cancelled" && l.postedDate === date);

  const regionMap = {};
  REGION_ORDER.forEach(r => regionMap[r] = {posted:0, inhouse:0, cancelled:0});
  LEADS.forEach(l=>{
    const region = normalizeLocation(l.location);
    if(!regionMap[region]) regionMap[region] = {posted:0, inhouse:0, cancelled:0};
    if(l.postedDate === date) regionMap[region].posted++;
    if(l.status === "In-House" && l.dateIn === date) regionMap[region].inhouse++;
    if(l.status === "Cancelled" && l.postedDate === date) regionMap[region].cancelled++;
  });

  let html = `<html><head><meta charset="UTF-8"></head><body>
  <h2>MWORK Daily Report — ${date}</h2>
  <table border="1" cellpadding="6">
    <tr><th>Metric</th><th>Count</th></tr>
    <tr><td>Posted Today</td><td>${postedToday.length}</td></tr>
    <tr><td>In-House Today</td><td>${inHouseToday.length}</td></tr>
    <tr><td>Cancelled Today</td><td>${cancelledToday.length}</td></tr>
  </table>
  <br>
  <table border="1" cellpadding="6">
    <tr><th>Location</th><th>Posted</th><th>In-House</th><th>Cancelled</th><th>Conversion %</th></tr>
    ${Object.keys(regionMap).map(r=>{
      const v = regionMap[r];
      return `<tr><td>${r}</td><td>${v.posted}</td><td>${v.inhouse}</td><td>${v.cancelled}</td><td>${conversionRate(v.posted,v.inhouse)}%</td></tr>`;
    }).join("")}
  </table>
  </body></html>`;

  downloadFile(`mwork-daily-report-${date}.xls`, html, "application/vnd.ms-excel");
  toast("Daily report exported to Excel");
}

function exportMTDExcel(){
  const month = currentMonthKey();
  const totalPosted = LEADS.filter(l => l.postedDate && l.postedDate.slice(0,7) === month).length;
  const totalInHouse = LEADS.filter(l => l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month).length;
  const totalCancelled = LEADS.filter(l => l.status === "Cancelled" && l.postedDate && l.postedDate.slice(0,7) === month).length;

  const locMap = {};
  REGION_ORDER.forEach(r => locMap[r] = {posted:0, inhouse:0, cancelled:0});
  LEADS.forEach(l=>{
    const region = normalizeLocation(l.location);
    if(!locMap[region]) locMap[region] = {posted:0, inhouse:0, cancelled:0};
    if(l.postedDate && l.postedDate.slice(0,7) === month) locMap[region].posted++;
    if(l.status === "In-House" && l.dateIn && l.dateIn.slice(0,7) === month) locMap[region].inhouse++;
    if(l.status === "Cancelled" && l.postedDate && l.postedDate.slice(0,7) === month) locMap[region].cancelled++;
  });

  let html = `<html><head><meta charset="UTF-8"></head><body>
  <h2>MWORK Month-To-Date Report — ${new Date(month+"-02").toLocaleDateString(undefined,{month:"long",year:"numeric"})}</h2>
  <table border="1" cellpadding="6">
    <tr><th>Metric</th><th>Count</th></tr>
    <tr><td>Total Posted</td><td>${totalPosted}</td></tr>
    <tr><td>Total In-House</td><td>${totalInHouse}</td></tr>
    <tr><td>Total Cancelled</td><td>${totalCancelled}</td></tr>
    <tr><td>Conversion %</td><td>${conversionRate(totalPosted,totalInHouse)}%</td></tr>
  </table>
  <br>
  <table border="1" cellpadding="6">
    <tr><th>Location</th><th>Posted</th><th>In-House</th><th>Cancelled</th><th>Conversion %</th></tr>
    ${Object.keys(locMap).map(r=>{
      const v = locMap[r];
      return `<tr><td>${r}</td><td>${v.posted}</td><td>${v.inhouse}</td><td>${v.cancelled}</td><td>${conversionRate(v.posted,v.inhouse)}%</td></tr>`;
    }).join("")}
  </table>
  </body></html>`;

  downloadFile(`mwork-mtd-report-${month}.xls`, html, "application/vnd.ms-excel");
  toast("MTD report exported to Excel");
}

function printCurrentView(){
  window.print();
}

document.getElementById("exportCsvBtn").addEventListener("click", exportAllCSV);
document.getElementById("printBtn").addEventListener("click", printCurrentView);
document.getElementById("settingsExportCsv").addEventListener("click", exportAllCSV);
document.getElementById("settingsExportDailyXls").addEventListener("click", exportDailyExcel);
document.getElementById("settingsExportMtdXls").addEventListener("click", exportMTDExcel);
document.getElementById("settingsPrintPdf").addEventListener("click", printCurrentView);

/* ---------------------------------------------------------
   15. ACTIVE VIEW REFRESH
--------------------------------------------------------- */
function refreshActiveView(){
  populatePipelineRepFilter();
  const activeNav = document.querySelector(".nav-item.active");
  const name = activeNav ? activeNav.dataset.view : "dashboard";
  if(name === "dashboard") renderDashboard();
  if(name === "pipeline") renderPipeline();
  if(name === "daily") renderDaily();
  if(name === "mtd") renderMTD();
  if(name === "team") renderTeam();
  if(name === "settings") initSettingsView();
}

/* ---------------------------------------------------------
   16. INIT
--------------------------------------------------------- */
async function init(){
  loadGoogleConfig();
  try{
    await openDB();
    await loadAll();
    await seedRepsIfEmpty();
    await backfillLeadRepIds();
  } catch(err){
    console.error("Database error:", err);
    toast("Could not open local database. Some browsers block storage in private mode.", "error");
  }
  resetForm();
  initSettingsView();
  populatePipelineRepFilter();
  renderDashboard();

  // We have saved credentials but no live token yet (tokens aren't persisted for security).
  // Don't auto-trigger the Google popup — browsers block popups outside a click gesture anyway.
  // Just surface that a one-click reconnect is needed.
  if(gClientId && gSheetId){
    setSyncStatus("offline", "Saved — click Connect to resume syncing");
    gConnectMsg.textContent = "Previously connected on this device. Click Connect to resume syncing this session.";
    gConnectMsg.style.color = "var(--ink-soft)";
  }
}

init();

})();
