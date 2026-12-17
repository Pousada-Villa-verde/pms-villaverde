/* ============================================================
   PMS Villa Verde — sistema simples de reservas
   Persistência: localStorage (cache local instantâneo) + Firebase
   Firestore (sincronização em tempo real entre toda a equipe).
   ============================================================ */

import { buildLedger, ledgerTotal, buildMonthly, buildConsumption, fmtDateTimeBR, fmtDateBR, monthOfMs, monthLabel } from "./finance.js?v=20261217e";
import { diffState, removalsOnly, stableStringify, stripUi, groupOf, GROUP_LABEL, isDanger } from "./audit.js?v=20261217e";

const STORAGE_KEY = "pms_villaverde_v1";
const APP_VERSION = "20261217e";

/* ================= Sincronização em nuvem (Firebase Firestore) =================
   Preencha com as credenciais do seu projeto Firebase (Configurações do
   projeto > Seus apps > SDK setup and configuration). É gratuito.
   Enquanto não for preenchido, o sistema funciona só localmente (por navegador). */
const firebaseConfig = {
  apiKey: "AIzaSyDQu6jDUzAhiJO7_hr7k-lREs1-egvituQ",
  authDomain: "pms-villaverde.firebaseapp.com",
  projectId: "pms-villaverde",
  storageBucket: "pms-villaverde.firebasestorage.app",
  messagingSenderId: "343852764768",
  appId: "1:343852764768:web:5344a860329a40b3c1bd05",
};
const CLOUD_DOC = { collection: "villaverde", id: "state" };

let cloudDb = null;
let cloudDocRef = null;
let cloudEnabled = false;
let applyingRemoteUpdate = false;

/* ---------- Acesso: aprovação de aparelho ----------
   Sem login. Cada aparelho recebe do Firebase uma identidade própria (entrada anônima) e só vê
   os dados depois que um aparelho já liberado aprova. Quem garante isso são as regras do banco
   (rulesText), não esta tela. */
let authed = false, authApi = null, cloudStarted = false, myUid = "";
// Marca que a cópia deste aparelho já está na nuvem. Sem ela a cópia local nunca é apagada,
// porque pode conter reservas que ainda não subiram.
const SYNCED_KEY = "pms_villaverde_na_nuvem";
const LOCKED_KEY = "pms_villaverde_bloqueado";
const FIRST_KEY = "pms_villaverde_primeiro";
const lsGet = k => { try { return localStorage.getItem(k) || ""; } catch (e) { return ""; } };
const lsSet = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch (e) { /* sem armazenamento */ } };
const isDenied = e => !!e && e.code === "permission-denied";

function clearLocalCopy() {
  if (!lsGet(SYNCED_KEY) || pushPending || logPending.length) return;
  lsSet(STORAGE_KEY, ""); lsSet(SYNCED_KEY, "");
}
function showGate(title, body) {
  document.body.classList.add("locked");
  const app = document.getElementById("app");
  app.innerHTML = `<div class="login-wrap"><div class="login-card">
    <img src="Logo.png" alt="Villa Verde" class="login-logo"><h2>${title}</h2>${body}</div></div>`;
}
let cloudUnsubs = [];
function dropListeners() {
  cloudUnsubs.forEach(u => { try { u(); } catch (e) { /* ok */ } });
  cloudUnsubs = [];
  stopHistoryListener();
  histRemote = [];
}
/* Tira os dados da tela. A cópia do aparelho só é apagada se já estiver na nuvem. */
function lockOut() {
  authed = false; cloudEnabled = false; cloudStarted = false; devicesOn = false;
  pedidos = []; equipe = [];
  dropListeners();
  modalLocked = false; hideModal();
  document.getElementById("barTooltip").classList.add("hidden");
  document.getElementById("pedidosBar").innerHTML = "";
  lsSet(LOCKED_KEY, "1");
  showGate("Aguarde", "<p>Verificando este aparelho...</p>");
}
function openApp() {
  authed = true;
  document.body.classList.remove("locked");
  updateUserChip();
  render();
  if (!getUserName()) openNameModal(true);
}
function goOffline() {
  setSyncStatus("offline", "Sem conexão com a nuvem");
  if (lsGet(LOCKED_KEY)) showGate("Sem conexão", "<p>Verifique a internet e recarregue a página.</p>");
  else openApp();
}

/* O número vem da identidade do aparelho, então os dois lados calculam o mesmo e ninguém escolhe o seu. */
function deviceCode(uid) {
  let h = 2166136261;
  for (const c of String(uid)) { h ^= c.charCodeAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return String(h % 10000).padStart(4, "0");
}
function deviceKind() {
  const u = navigator.userAgent;
  return /iPhone/.test(u) ? "iPhone" : /iPad/.test(u) ? "iPad" : /Android/.test(u) ? (/Mobile/.test(u) ? "Celular Android" : "Tablet Android")
    : /Windows/.test(u) ? "Computador Windows" : /Macintosh/.test(u) ? "Computador Mac" : "Outro aparelho";
}
const cdoc = (col, id) => cloudFns.doc(cloudDb, col, id);

/* O banco recusou este aparelho: tenta se registrar (se for o primeiro) ou mostra o pedido de liberação. */
let denying = false;
async function handleDenied() {
  if (denying) return;
  denying = true;
  const wasFirst = myUid && lsGet(FIRST_KEY) === myUid;
  lockOut();
  if (!myUid) {
    showGate("Aparelho não liberado", "<p>Não foi possível identificar este aparelho. Recarregue a página.</p>");
    return;
  }
  if (wasFirst) {
    try { await registerFirst(); lsSet(FIRST_KEY, ""); return startCloudSession(); }
    catch (e) { if (!isDenied(e)) console.error(e); }
  }
  clearLocalCopy();
  watchApproval();
}
async function registerFirst() {
  const b = cloudFns.writeBatch(cloudDb), em = new Date().toISOString();
  b.set(cdoc("equipe", myUid), { nome: getUserName() || "Responsável", aparelho: deviceKind(), em, por: "primeiro aparelho" });
  b.set(cdoc("inicio", myUid), { em });
  await b.commit();
}
function watchApproval() {
  let asked = null, approved = false;
  const onErr = e => { console.error(e); if (!approved) showGate("Sem conexão", "<p>Verifique a internet e recarregue a página.</p>"); };
  cloudUnsubs.push(cloudFns.onSnapshot(cdoc("equipe", myUid), snap => {
    if (!snap.exists() || approved) return;
    approved = true; dropListeners(); startCloudSession();
  }, onErr));
  cloudUnsubs.push(cloudFns.onSnapshot(cdoc("pedidos", myUid), snap => {
    if (approved) return;
    const was = asked; asked = snap.exists();
    if (asked) gateWaiting(); else gateAsk(was === true);
  }, onErr));
}
function gateAsk(refused) {
  showGate("Liberar este aparelho", `<p>${refused ? "O pedido não foi aceito. Se foi engano, peça de novo." : "Diga quem é você e peça a liberação. É só na primeira vez."}</p>
    <form id="askForm"><div class="field"><label>Seu nome</label><input type="text" name="nome" required maxlength="40" value="${esc(getUserName())}" placeholder="Ex.: Maria"></div>
    <button type="submit" class="btn btn-primary">Pedir liberação</button><div class="login-msg" id="askMsg"></div></form>
    <button type="button" class="link-btn" id="btnRecover">Sou o responsável e nenhum aparelho está liberado</button>`);
  document.getElementById("btnRecover").onclick = openProtectModal;
  const f = document.getElementById("askForm");
  f.onsubmit = async ev => {
    ev.preventDefault();
    const nome = f.nome.value.trim(); if (!nome) return;
    const btn = f.querySelector("button"); btn.disabled = true;
    setUserName(nome);
    try { await cloudFns.setDoc(cdoc("pedidos", myUid), { nome, aparelho: deviceKind(), em: new Date().toISOString() }); }
    catch (e) { console.error(e); btn.disabled = false; document.getElementById("askMsg").textContent = "Não foi possível enviar o pedido. Tente de novo."; }
  };
}
function gateWaiting() {
  showGate("Aguardando liberação", `<p>Peça para alguém da equipe abrir o PMS e tocar em <b>Liberar</b>. O número deve ser este:</p>
    <div class="device-code">${deviceCode(myUid)}</div><p>Esta tela abre sozinha quando o aparelho for liberado.</p>
    <button type="button" class="link-btn" id="btnCancelAsk">Cancelar pedido</button>`);
  document.getElementById("btnCancelAsk").onclick = () => cloudFns.deleteDoc(cdoc("pedidos", myUid)).catch(e => console.error(e));
}

/* ---------- Aparelhos: pedidos e lista (só em aparelho liberado) ---------- */
let pedidos = [], equipe = [], devicesOn = false;
function startDevicesListener() {
  if (!myUid) return;
  // se este aparelho for removido, sai na hora
  cloudUnsubs.push(cloudFns.onSnapshot(cdoc("equipe", myUid), snap => {
    if (snap.exists()) devicesOn = true;
    else if (devicesOn) handleDenied();
  }, () => { /* banco ainda com as regras antigas */ }));
  const read = snap => snap.docs.map(d => ({ ...d.data(), id: d.id }));
  cloudUnsubs.push(cloudFns.onSnapshot(cloudFns.query(cloudFns.collection(cloudDb, "pedidos"), cloudFns.limit(20)), snap => { pedidos = read(snap); renderPedidos(); }, () => { }));
  cloudUnsubs.push(cloudFns.onSnapshot(cloudFns.collection(cloudDb, "equipe"), snap => { equipe = read(snap); renderDevices(); }, () => { }));
}
function renderPedidos() {
  const el = document.getElementById("pedidosBar");
  if (!authed) { el.innerHTML = ""; return; }
  el.innerHTML = pedidos.map(p => `<div class="pedido"><div><b>Novo aparelho: ${esc(p.nome)}</b> · ${esc(p.aparelho)} · número <b>${deviceCode(p.id)}</b>
    <small>Só libere se a pessoa confirmar que este número aparece na tela dela.</small></div>
    <button class="btn btn-sm" data-recusar="${esc(p.id)}">Recusar</button><button class="btn btn-sm btn-primary" data-liberar="${esc(p.id)}">Liberar</button></div>`).join("");
  el.querySelectorAll("[data-liberar]").forEach(b => { b.onclick = () => answerPedido(b, b.dataset.liberar, true); });
  el.querySelectorAll("[data-recusar]").forEach(b => { b.onclick = () => answerPedido(b, b.dataset.recusar, false); });
}
async function answerPedido(btn, id, ok) {
  const p = pedidos.find(x => x.id === id); if (!p) return;
  btn.disabled = true;
  try {
    const b = cloudFns.writeBatch(cloudDb);
    if (ok) b.set(cdoc("equipe", id), { nome: String(p.nome), aparelho: String(p.aparelho), em: new Date().toISOString(), por: getUserName() || "?" });
    b.delete(cdoc("pedidos", id));
    await b.commit();
    logEvent({ type: ok ? "system.device_add" : "system.device_refuse", summary: `Aparelho ${ok ? "liberado" : "recusado"}: ${p.nome} (${p.aparelho}, número ${deviceCode(id)})` });
    toast(ok ? `Aparelho de ${p.nome} liberado.` : "Pedido recusado.");
  } catch (e) { console.error(e); btn.disabled = false; toast("Não foi possível concluir. Tente de novo."); }
}
function renderDevices() {
  const el = document.getElementById("devicesBox");
  if (!el) return;
  if (!firebaseOn()) { el.innerHTML = `<p class="dev-note">Os dados estão só neste aparelho.</p>`; return; }
  if (!devicesOn) {
    el.innerHTML = `<div class="hist-banner warn"><div><b>Falta fechar o banco de dados.</b> Enquanto isso, quem tiver o endereço do PMS consegue ver os hóspedes.</div><button class="btn btn-sm btn-primary" id="btnProtect">Fechar agora</button></div>`;
    document.getElementById("btnProtect").onclick = openProtectModal;
    return;
  }
  el.innerHTML = [...equipe].sort((a, b) => String(a.em).localeCompare(String(b.em))).map(d => `<div class="dev-row"><div><b>${esc(d.nome)}</b> · ${esc(d.aparelho)} · número ${deviceCode(d.id)}</div>
    ${d.id === myUid ? `<span class="pill pill-green">Este aparelho</span>` : `<button class="btn btn-sm btn-danger" data-del-device="${esc(d.id)}">Remover</button>`}</div>`).join("");
  el.querySelectorAll("[data-del-device]").forEach(b => {
    b.onclick = () => {
      const d = equipe.find(x => x.id === b.dataset.delDevice); if (!d) return;
      confirmModal({
        title: "Remover aparelho", message: `O aparelho de <b>${esc(d.nome)}</b> (${esc(d.aparelho)}) não vai mais ver as reservas. Remover?`, confirmText: "Remover", danger: true,
        onConfirm: async () => {
          try { await cloudFns.deleteDoc(cdoc("equipe", d.id)); logEvent({ type: "system.device_remove", summary: `Aparelho REMOVIDO: ${d.nome} (${d.aparelho})` }); toast("Aparelho removido."); }
          catch (e) { console.error(e); toast("Não foi possível remover. Tente de novo."); }
        },
      });
    };
  });
}

/* ---------- Passo a passo para fechar o banco ---------- */
const firebaseOn = () => !!firebaseConfig.apiKey && firebaseConfig.apiKey !== "COLOQUE_AQUI";
/* Pergunta ao banco, sem nenhuma identificação, se ele entrega os dados. Pede só a data de virada, nada de hóspede. */
async function bankIsClosed() {
  const u = `https://firestore.googleapis.com/v1/projects/${firebaseConfig.projectId}/databases/(default)/documents/${CLOUD_DOC.collection}/${CLOUD_DOC.id}?mask.fieldPaths=cutover&key=${firebaseConfig.apiKey}`;
  const res = await fetch(u, { cache: "no-store", credentials: "omit" });
  if (res.status === 403 || res.status === 401) return true;
  if (res.ok || res.status === 404) return false;
  throw new Error("resposta " + res.status);
}
async function ensureIdentity() {
  if (myUid) return;
  await authApi.ready;
  const user = authApi.auth.currentUser || (await authApi.signInAnon(authApi.auth)).user;
  myUid = user.uid;
}
function openProtectModal() {
  const base = `https://console.firebase.google.com/project/${firebaseConfig.projectId}`;
  const html = `<div class="modal-head"><div><h3>Fechar o banco de dados</h3><div class="sub">Uma vez só, no site do Firebase. Faça neste aparelho: ele será o primeiro liberado.</div></div>
    <button class="modal-close" data-close-modal>${icon("x", 14)}</button></div>
  <div class="modal-body">
    <div class="section-title">1. Ligar a identificação dos aparelhos</div>
    <p class="dev-note"><a href="${base}/authentication/providers" target="_blank" rel="noopener noreferrer">Abra esta página do Firebase</a>. Se aparecer <b>Vamos começar</b>, clique. Depois escolha <b>Anônimo</b>, ative e salve.</p>
    <button class="btn btn-sm btn-primary" id="pStep1">Já ativei</button> <span class="dev-msg" id="pMsg1"></span>
    <div id="pRest" class="hidden">
      <div class="section-title">2. Colar as regras</div>
      <p class="dev-note">Copie as regras, <a href="${base}/firestore/rules" target="_blank" rel="noopener noreferrer">abra esta outra página</a>, apague tudo o que estiver lá, cole e clique em <b>Publicar</b>.</p>
      <button class="btn btn-sm btn-primary" id="pCopy">Copiar regras</button> <span class="dev-msg" id="pMsg2"></span>
      <pre class="rules-pre" id="pRules"></pre>
      <div class="section-title">3. Conferir</div>
      <button class="btn btn-sm btn-primary" id="pCheck">Já publiquei, conferir</button> <span class="dev-msg" id="pMsg3"></span>
    </div>
  </div>
  <div class="modal-foot"><button class="btn" data-close-modal>Fechar</button></div>`;
  showModal(html, false);
  const $ = id => document.getElementById(id), say = (id, t) => { const e = $(id); if (e) e.textContent = t; };
  const step2 = () => { $("pRest").classList.remove("hidden"); $("pRules").textContent = rulesText(myUid); say("pMsg1", "Ligado."); };
  if (myUid) step2();
  $("pStep1").onclick = async () => {
    say("pMsg1", "Conferindo...");
    try { await ensureIdentity(); step2(); }
    catch (e) {
      console.error(e);
      say("pMsg1", /operation-not-allowed|admin-restricted|configuration-not-found/.test((e && e.code) || "") ? "Ainda não está ativo. Confira se salvou a opção Anônimo." : "Não consegui conferir. Verifique a internet.");
    }
  };
  $("pCopy").onclick = () => {
    lsSet(FIRST_KEY, myUid);
    (navigator.clipboard ? navigator.clipboard.writeText(rulesText(myUid)) : Promise.reject()).then(
      () => say("pMsg2", "Copiado."), () => say("pMsg2", "Não consegui copiar. Selecione o texto abaixo e copie."));
  };
  $("pCheck").onclick = async () => {
    const btn = $("pCheck"); btn.disabled = true; lsSet(FIRST_KEY, myUid);
    say("pMsg3", "Conferindo, pode levar até um minuto...");
    let closed = false;
    for (let i = 0; i < 12 && !closed && $("pCheck"); i++) {
      try { closed = await bankIsClosed(); } catch (e) { console.error(e); }
      if (!closed) await new Promise(ok => setTimeout(ok, 5000));
    }
    if (!closed) { if ($("pCheck")) { btn.disabled = false; say("pMsg3", "O banco ainda está aberto. Confira se colou as regras e clicou em Publicar."); } return; }
    location.reload();
  };
}

async function initCloudSync() {
  if (!firebaseConfig.apiKey || firebaseConfig.apiKey === "COLOQUE_AQUI") {
    setSyncStatus("offline", "Dados só neste aparelho");
    openApp();
    return;
  }
  try {
    const [{ initializeApp }, fs, au] = await Promise.all([
      import("https://www.gstatic.com/firebasejs/10.13.2/firebase-app.js"),
      import("https://www.gstatic.com/firebasejs/10.13.2/firebase-firestore.js"),
      import("https://www.gstatic.com/firebasejs/10.13.2/firebase-auth.js"),
    ]);
    const fbApp = initializeApp(firebaseConfig);
    const auth = au.initializeAuth(fbApp, { persistence: [au.indexedDBLocalPersistence, au.browserLocalPersistence] });
    authApi = { auth, ready: auth.authStateReady(), signInAnon: au.signInAnonymously };
    cloudDb = fs.getFirestore(fbApp);
    cloudDocRef = fs.doc(cloudDb, CLOUD_DOC.collection, CLOUD_DOC.id);
    cloudFns = {
      doc: fs.doc, onSnapshot: fs.onSnapshot, setDoc: fs.setDoc, getDoc: fs.getDoc, deleteDoc: fs.deleteDoc,
      writeBatch: fs.writeBatch, collection: fs.collection, query: fs.query, orderBy: fs.orderBy, limit: fs.limit,
      serverTimestamp: fs.serverTimestamp,
    };
    // enquanto a opção Anônimo não for ligada no Firebase, segue sem identidade
    try { await ensureIdentity(); } catch (e) { console.warn("Aparelho sem identidade:", (e && e.code) || e); }
    await startCloudSession();
  } catch (e) {
    console.error("Falha ao iniciar:", e);
    goOffline();
  }
}

async function startCloudSession() {
  if (cloudStarted) return;
  cloudStarted = true; denying = false;
  try {
    setSyncStatus("syncing", "Conectando...");
    const snap = await cloudFns.getDoc(cloudDocRef); // as regras do banco decidem se este aparelho pode ler
    lsSet(LOCKED_KEY, "");
    if (snap.exists()) {
      const ui = { range: state.range, collapsedCats: state.collapsedCats };
      state = migrateState(snap.data());
      if (ui.range) state.range = ui.range;
      if (ui.collapsedCats) state.collapsedCats = ui.collapsedCats;
    } else {
      await cloudFns.setDoc(cloudDocRef, state);
    }
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    try { localStorage.setItem(SYNCED_KEY, "1"); } catch (e) { /* ok */ }
    snapshotNow();
    cloudEnabled = true;
    setSyncStatus("online", "Sincronizado com a equipe");
    openApp();
    startDevicesListener();
    scheduleFlush(200);
    if (currentView === "historico") startHistoryListener();

    cloudUnsubs.push(cloudFns.onSnapshot(cloudDocRef, (snap2) => {
      if (!snap2.exists()) return;
      if (snap2.metadata.hasPendingWrites) return; // eco das nossas próprias gravações
      const next = migrateState(snap2.data());
      if (stableStringify(stripUi(next)) === stableStringify(stripUi(state))) return;
      if (!pushPending) {
        try { observeRemoteRemovals(state, next); } catch (err) { console.error(err); }
      }
      applyingRemoteUpdate = true;
      // a posição do calendário é de cada pessoa: não é sobrescrita por outros aparelhos
      next.range = state.range || next.range;
      next.collapsedCats = state.collapsedCats || next.collapsedCats;
      state = next;
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
      snapshotNow();
      render();
      applyingRemoteUpdate = false;
      setSyncStatus("online", "Sincronizado com a equipe");
    }, (err) => {
      if (isDenied(err)) return handleDenied();
      setSyncStatus("offline", "Sem conexão com a nuvem");
    }));
  } catch (e) {
    console.error("Falha ao iniciar sincronização:", e);
    cloudStarted = false;
    if (isDenied(e)) return handleDenied();
    goOffline();
  }
}
let cloudFns = null;

let pushTimer = null;
let pushPending = false;
let pushSeq = 0;
function pushToCloud() {
  if (!cloudEnabled || applyingRemoteUpdate) return;
  setSyncStatus("syncing", "Salvando...");
  const seq = ++pushSeq;
  pushPending = true;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(() => {
    cloudFns.setDoc(cloudDocRef, state)
      .then(() => { if (seq === pushSeq) pushPending = false; setSyncStatus("online", "Sincronizado com a equipe"); scheduleFlush(100); })
      .catch(() => { if (seq === pushSeq) pushPending = false; setSyncStatus("offline", "Sem conexão com a nuvem"); });
  }, 500);
}
function setSyncStatus(kind, label) {
  const el = document.getElementById("syncStatus");
  if (!el) return;
  el.className = "sync-status " + kind;
  el.textContent = label;
}

/* ================= Quem está usando o sistema ================= */
const USER_KEY = "pms_villaverde_user";
const DEVICE_KEY = "pms_villaverde_device";
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const getUserName = () => (localStorage.getItem(USER_KEY) || "").trim();
function setUserName(name) { localStorage.setItem(USER_KEY, name.trim()); updateUserChip(); }
function deviceId() {
  let d = localStorage.getItem(DEVICE_KEY);
  if (!d) { d = "disp_" + Math.random().toString(36).slice(2, 8); localStorage.setItem(DEVICE_KEY, d); }
  return d;
}
function updateUserChip() {
  const name = getUserName();
  const label = document.getElementById("userLabel"), av = document.getElementById("userAvatar");
  if (label) label.textContent = name ? `Olá, ${name}` : "Quem é você?";
  if (av) av.textContent = name ? name.split(/\s+/).slice(0, 2).map(p => p[0]).join("").toUpperCase() : "?";
}
let modalLocked = false;
function openNameModal(locked) {
  const html = `<div class="modal-head">
    <div><h3>${locked ? "Quem está usando o sistema?" : "Trocar usuário"}</h3>
    <div class="sub">Seu nome fica registrado em todas as alterações feitas neste aparelho.</div></div>
    ${locked ? "" : `<button class="modal-close" data-close-modal>${icon("x", 14)}</button>`}
  </div>
  <form id="nameForm">
    <div class="modal-body"><div class="field"><label>Seu nome</label><input type="text" name="userName" required maxlength="40" value="${esc(getUserName())}" placeholder="Ex.: Maria"></div></div>
    <div class="modal-foot">${locked ? "" : `<button type="button" class="btn" data-close-modal>Cancelar</button>`}<button type="submit" class="btn btn-primary">Salvar</button></div>
  </form>`;
  showModal(html, "narrow");
  modalLocked = !!locked;
  const f = document.getElementById("nameForm");
  f.querySelector("[name=userName]").focus();
  f.onsubmit = (ev) => {
    ev.preventDefault();
    const v = f.querySelector("[name=userName]").value.trim();
    if (!v) return;
    setUserName(v);
    modalLocked = false;
    hideModal();
    toast(`Olá, ${v}!`);
  };
}

/* ================= Análise financeira simplificada ================= */
let finTab = "lancamentos", fatTab = "mes";
const ledgerFilter = { q: "", method: "", month: "", desc: false };
let consMonth = "", consSort = "qty";

function downloadCsv(filename, rows) {
  const safe = v => { v = String(v ?? ""); return /^[=+\-@]/.test(v) ? "'" + v : v; };
  const q = v => `"${safe(v).replace(/"/g, '""')}"`;
  const blob = new Blob(["\uFEFF" + rows.map(r => r.map(q).join(";")).join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob); a.download = filename;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const brNum = v => Number(v).toFixed(2).replace(".", ",");

function renderFinanceiroView() {
  return `<div class="page-head">
    <div><div class="page-title">Análise financeira</div><div class="page-subtitle">Versão simplificada, com tudo o que foi lançado desde o primeiro dia de uso.</div></div>
    <button class="btn" id="btnFinExport">${icon("download", 14)} Exportar CSV</button>
  </div>
  <div class="subtabs">
    <button class="subtab ${finTab === "lancamentos" ? "active" : ""}" data-fin-tab="lancamentos">Lançamentos</button>
    <button class="subtab ${finTab === "faturamento" ? "active" : ""}" data-fin-tab="faturamento">Faturamento</button>
  </div>
  <div id="finBody">${finTab === "lancamentos" ? renderLedgerTab() : renderFaturamentoTab()}</div>`;
}

/* ---------- Lançamentos ---------- */
function renderLedgerTab() {
  const all = buildLedger(state);
  const methods = [...new Set(all.map(x => x.method))].sort();
  const months = [...new Set(all.map(x => monthOfMs(x.ms)))].sort();
  return `<div class="controls-row">
    <div class="field search-field">${icon("search")}<input type="text" id="ledgerSearch" placeholder="Buscar hóspede" value="${esc(ledgerFilter.q)}" autocomplete="off"></div>
    <div class="field"><select id="ledgerMonth"><option value="">Todos os meses</option>${months.map(m => `<option value="${m}" ${ledgerFilter.month === m ? "selected" : ""}>${monthLabel(m)}</option>`).join("")}</select></div>
    <div class="field"><select id="ledgerMethod"><option value="">Todas as formas</option>${methods.map(m => `<option value="${esc(m)}" ${ledgerFilter.method === m ? "selected" : ""}>${esc(m)}</option>`).join("")}</select></div>
    <div class="toolbar-spacer"></div>
    <button class="btn btn-sm" id="ledgerOrder">${icon("arrows", 13)} <span id="ledgerOrderLabel"></span></button>
  </div>
  <div id="ledgerBox"></div>`;
}

function filteredLedger() {
  const q = ledgerFilter.q.trim().toLowerCase();
  let rows = buildLedger(state).filter(x =>
    (!ledgerFilter.method || x.method === ledgerFilter.method) &&
    (!ledgerFilter.month || monthOfMs(x.ms) === ledgerFilter.month) &&
    (!q || x.guest.toLowerCase().includes(q) || String(x.code).includes(q)));
  if (ledgerFilter.desc) rows = rows.reverse();
  return rows;
}

function renderLedgerRows() {
  const box = document.getElementById("ledgerBox");
  if (!box) return;
  const lbl = document.getElementById("ledgerOrderLabel");
  if (lbl) lbl.textContent = ledgerFilter.desc ? "Mais recentes primeiro" : "Ordem de lançamento (mais antigos primeiro)";
  const rows = filteredLedger();
  if (!rows.length) { box.innerHTML = `<div class="empty-msg">Nenhum lançamento encontrado.</div>`; return; }
  const est = rows.filter(x => x.estornado).length;
  box.innerHTML = `<div class="fin-wrap"><table class="fin-table">
    <thead><tr><th>Check-in / Check-out</th><th>Hóspede</th><th>Data do lançamento</th><th class="num">Valor</th><th>Forma de pagamento</th></tr></thead>
    <tbody>${rows.map(x => `<tr class="${x.estornado ? "estornado" : ""}">
      <td>${fmtDateBR(x.checkIn)} → ${fmtDateBR(x.checkOut)}</td>
      <td>${esc(x.guest)} <span class="fin-code">#${esc(x.code)}</span></td>
      <td>${fmtDateTimeBR(x.ms)}</td>
      <td class="num">${money(x.amount)}</td>
      <td>${esc(x.method)}${x.estornado ? ` <span class="pill pill-amber">Estornado</span>` : ""}</td>
    </tr>`).join("")}</tbody>
    <tfoot><tr><td colspan="3">${rows.length} lançamento(s)${est ? ` · ${est} estornado(s), que não entram na soma` : ""}</td><td class="num">${money(ledgerTotal(rows))}</td><td></td></tr></tfoot>
  </table></div>`;
}

/* ---------- Faturamento ---------- */
function renderFaturamentoTab() {
  const m = buildMonthly(state, monthOfMs(Date.now()));
  const t = m.totals;
  const aReceber = +(t.total - t.recebido).toFixed(2);
  return `<div class="fin-kpis">
    <div class="kpi kpi-main"><div class="kpi-k">Total que entrou na pousada</div><div class="kpi-v">${money(t.recebido)}</div><div class="kpi-s">todos os pagamentos, sem os estornos</div></div>
    <div class="kpi"><div class="kpi-k">Total faturado</div><div class="kpi-v">${money(t.total)}</div><div class="kpi-s">hospedagem ${money(t.hospedagem)} · consumo ${money(t.consumo)}</div></div>
    <div class="kpi"><div class="kpi-k">Ainda a receber</div><div class="kpi-v">${money(aReceber)}</div><div class="kpi-s">faturado menos o que já entrou</div></div>
  </div>
  <div class="subtabs sub2">
    <button class="subtab ${fatTab === "mes" ? "active" : ""}" data-fat-tab="mes">Resumo por mês</button>
    <button class="subtab ${fatTab === "consumo" ? "active" : ""}" data-fat-tab="consumo">Consumo mais vendido</button>
  </div>
  ${fatTab === "mes" ? renderMonthlyTable(m) : renderConsumptionTab()}`;
}

function renderMonthlyTable(m) {
  return `<div class="fin-wrap"><table class="fin-table">
    <thead><tr><th>Mês</th><th class="num">Entrou (recebido)</th><th class="num">Hospedagem</th><th class="num">Consumo</th><th class="num">Total faturado</th></tr></thead>
    <tbody>${m.rows.map(r => `<tr class="${r.previsto ? "previsto" : ""}">
      <td>${monthLabel(r.month)}${r.previsto ? ` <span class="pill pill-gray">previsto</span>` : ""}</td>
      <td class="num">${money(r.recebido)}</td><td class="num">${money(r.hospedagem)}</td><td class="num">${money(r.consumo)}</td><td class="num"><b>${money(r.total)}</b></td>
    </tr>`).join("")}</tbody>
    <tfoot><tr><td>Total de todo o período</td><td class="num">${money(m.totals.recebido)}</td><td class="num">${money(m.totals.hospedagem)}</td><td class="num">${money(m.totals.consumo)}</td><td class="num">${money(m.totals.total)}</td></tr></tfoot>
  </table></div>
  <div class="fin-note"><b>Como ler:</b> "Entrou" é o que foi pago, pelo mês em que o pagamento foi lançado. "Hospedagem" conta cada diária no mês da noite (inclui cama extra e ajustes manuais). "Consumo" conta pelo mês em que foi lançado. "Previsto" são meses que ainda não chegaram, com reservas já feitas.</div>`;
}

function renderConsumptionTab() {
  const months = buildMonthly(state, "").rows.filter(r => r.consumo > 0).map(r => r.month);
  const c = buildConsumption(state, consMonth);
  const items = c.items.sort((a, b) => consSort === "qty" ? (b.qty - a.qty || b.total - a.total) : (b.total - a.total || b.qty - a.qty));
  const max = items.length ? (consSort === "qty" ? items[0].qty : items[0].total) : 1;
  return `<div class="controls-row">
    <div class="field"><select id="consMonth"><option value="">Todo o período</option>${months.map(m => `<option value="${m}" ${consMonth === m ? "selected" : ""}>${monthLabel(m)}</option>`).join("")}</select></div>
    <div class="field"><select id="consSort"><option value="qty" ${consSort === "qty" ? "selected" : ""}>Mais consumidos (quantidade)</option><option value="total" ${consSort === "total" ? "selected" : ""}>Maior valor</option></select></div>
  </div>
  ${items.length ? `<div class="fin-wrap"><table class="fin-table">
    <thead><tr><th>#</th><th>Item</th><th class="num">Quantidade</th><th class="num">Valor</th><th class="bar-col"></th></tr></thead>
    <tbody>${items.map((x, i) => `<tr><td>${i + 1}</td><td>${esc(x.name)}</td><td class="num">${x.qty}</td><td class="num">${money(x.total)}</td>
      <td class="bar-col"><div class="mini-bar"><span style="width:${Math.max(2, Math.round(((consSort === "qty" ? x.qty : x.total) / max) * 100))}%"></span></div></td></tr>`).join("")}</tbody>
    <tfoot><tr><td></td><td>Total do consumo</td><td class="num">${c.totalQty}</td><td class="num">${money(c.totalValue)}</td><td></td></tr></tfoot>
  </table></div>` : `<div class="empty-msg">Nenhum consumo lançado neste período.</div>`}`;
}

function bindFinanceiroEvents() {
  document.querySelectorAll("[data-fin-tab]").forEach(b => { b.onclick = () => { finTab = b.getAttribute("data-fin-tab"); render(); }; });
  document.querySelectorAll("[data-fat-tab]").forEach(b => { b.onclick = () => { fatTab = b.getAttribute("data-fat-tab"); render(); }; });
  const body = document.getElementById("finBody");
  if (finTab === "lancamentos") {
    renderLedgerRows();
    document.getElementById("ledgerSearch").oninput = e => { ledgerFilter.q = e.target.value; renderLedgerRows(); };
    document.getElementById("ledgerMonth").onchange = e => { ledgerFilter.month = e.target.value; renderLedgerRows(); };
    document.getElementById("ledgerMethod").onchange = e => { ledgerFilter.method = e.target.value; renderLedgerRows(); };
    document.getElementById("ledgerOrder").onclick = () => { ledgerFilter.desc = !ledgerFilter.desc; renderLedgerRows(); };
  } else if (fatTab === "consumo") {
    document.getElementById("consMonth").onchange = e => { consMonth = e.target.value; body.innerHTML = renderFaturamentoTab(); bindFinanceiroEvents(); };
    document.getElementById("consSort").onchange = e => { consSort = e.target.value; body.innerHTML = renderFaturamentoTab(); bindFinanceiroEvents(); };
  }
  document.getElementById("btnFinExport").onclick = exportFinanceiroCsv;
}

function exportFinanceiroCsv() {
  const day = new Date().toISOString().slice(0, 10);
  if (finTab === "lancamentos") {
    const rows = filteredLedger();
    downloadCsv(`lancamentos-villaverde-${day}.csv`, [["Check-in", "Check-out", "Hóspede", "Reserva", "Data do lançamento", "Valor", "Forma de pagamento", "Situação"]]
      .concat(rows.map(x => [fmtDateBR(x.checkIn), fmtDateBR(x.checkOut), x.guest, x.code, fmtDateTimeBR(x.ms), brNum(x.amount), x.method, x.estornado ? "Estornado" : ""])));
  } else if (fatTab === "mes") {
    const m = buildMonthly(state, monthOfMs(Date.now()));
    downloadCsv(`faturamento-villaverde-${day}.csv`, [["Mês", "Entrou (recebido)", "Hospedagem", "Consumo", "Total faturado", "Situação"]]
      .concat(m.rows.map(r => [monthLabel(r.month), brNum(r.recebido), brNum(r.hospedagem), brNum(r.consumo), brNum(r.total), r.previsto ? "previsto" : ""]))
      .concat([["Total de todo o período", brNum(m.totals.recebido), brNum(m.totals.hospedagem), brNum(m.totals.consumo), brNum(m.totals.total), ""]]));
  } else {
    const c = buildConsumption(state, consMonth);
    const items = c.items.sort((a, b) => consSort === "qty" ? (b.qty - a.qty || b.total - a.total) : (b.total - a.total || b.qty - a.qty));
    downloadCsv(`consumo-villaverde-${day}.csv`, [["Posição", "Item", "Quantidade", "Valor"]]
      .concat(items.map((x, i) => [i + 1, x.name, x.qty, brNum(x.total)]))
      .concat([["", "Total do consumo", c.totalQty, brNum(c.totalValue)]]));
  }
}

/* ================= Histórico de alterações ================= */
const LOG_COLLECTION = "villaverde_log";
const PENDING_KEY = "pms_villaverde_log_pending";
/* Regras do banco. "primeiro" é a identidade do aparelho que fecha o banco: ele pode se registrar uma única vez. */
const rulesText = primeiro => `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    function liberado() {
      return request.auth != null
        && exists(/databases/$(database)/documents/equipe/$(request.auth.uid));
    }
    function primeiroAparelho() {
      return request.auth != null
        && request.auth.uid == "${primeiro}"
        && !exists(/databases/$(database)/documents/inicio/$(request.auth.uid));
    }
    match /villaverde/state {
      allow read, create, update: if liberado();
      allow delete: if false;
    }
    match /villaverde_log/{entry} {
      allow read, create: if liberado();
      allow update, delete: if false;
    }
    match /equipe/{uid} {
      allow get: if liberado() || (request.auth != null && request.auth.uid == uid);
      allow list, delete: if liberado();
      allow create: if liberado() || (primeiroAparelho() && request.auth.uid == uid);
      allow update: if false;
    }
    match /inicio/{uid} {
      allow create: if primeiroAparelho() && request.auth.uid == uid;
      allow read, update, delete: if false;
    }
    match /pedidos/{uid} {
      allow get, delete: if liberado() || (request.auth != null && request.auth.uid == uid);
      allow list: if liberado();
      allow create: if request.auth != null && request.auth.uid == uid
        && request.resource.data.keys().hasOnly(['nome', 'aparelho', 'em'])
        && request.resource.data.nome is string && request.resource.data.nome.size() <= 40
        && request.resource.data.aparelho is string && request.resource.data.aparelho.size() <= 40
        && request.resource.data.em is string && request.resource.data.em.size() <= 40;
      allow update: if false;
    }
  }
}`;
let logPending = (() => { try { return JSON.parse(localStorage.getItem(PENDING_KEY) || "[]"); } catch (e) { return []; } })();
const savePending = () => { try { localStorage.setItem(PENDING_KEY, JSON.stringify(logPending)); } catch (e) { console.error(e); } };
let logFlushing = false, logFlushTimer = null, logRulesOk = null, warnedRules = false;

let prevSnapshot = null;
function snapshotNow() { prevSnapshot = JSON.parse(JSON.stringify(state)); }
function recordChanges() {
  if (!prevSnapshot) { snapshotNow(); return; }
  const entries = diffState(prevSnapshot, state);
  snapshotNow();
  entries.forEach(logEvent);
}
function observeRemoteRemovals(local, next) {
  removalsOnly(diffState(stripUi(local), stripUi(next))).forEach(e => {
    logEvent({ ...e, summary: e.summary + " (detectado vindo de outro aparelho)", data: { ...(e.data || {}), observed: true } });
  });
}

function logEvent(e) {
  const entry = {
    id: e.id || uid("log"),
    type: e.type,
    summary: e.summary,
    data: e.data ? JSON.parse(JSON.stringify(e.data)) : null,
    user: getUserName() || "Sem identificação",
    device: deviceId(),
    at: new Date().toISOString(),
    ver: APP_VERSION,
  };
  if (logPending.some(x => x.id === entry.id)) return;
  logPending.push(entry);
  savePending();
  scheduleFlush();
  if (currentView === "historico") { renderHistoryRows(); updateHistoryBanner(); }
}
function scheduleFlush(delay = 400) { clearTimeout(logFlushTimer); logFlushTimer = setTimeout(flushLog, delay); }
async function flushLog() {
  if (logFlushing || !cloudEnabled || !cloudFns || !logPending.length) { updateHistoryBanner(); return; }
  logFlushing = true;
  try {
    for (const entry of [...logPending]) {
      const ref = cloudFns.doc(cloudDb, LOG_COLLECTION, entry.id);
      try {
        const existing = await cloudFns.getDoc(ref);
        if (!existing.exists()) await cloudFns.setDoc(ref, { ...entry, ts: cloudFns.serverTimestamp() });
      } catch (err) {
        if (err && err.code === "permission-denied") {
          let exists = false;
          try { exists = (await cloudFns.getDoc(ref)).exists(); } catch (e2) { /* sem acesso */ }
          if (!exists) {
            logRulesOk = false;
            if (!warnedRules) { warnedRules = true; toast("Histórico aguardando liberação no banco — veja a aba Histórico."); }
            break;
          }
        } else { break; }
      }
      logPending = logPending.filter(x => x.id !== entry.id);
      savePending();
      logRulesOk = true;
    }
  } finally {
    logFlushing = false;
    updateHistoryBanner();
    if (logPending.length) scheduleFlush(30000);
  }
}

/* ---------- leitura do histórico (aba Histórico) ---------- */
let histRemote = [], histUnsub = null, histLimit = 300, histError = null;
const histFilter = { q: "", group: "", user: "", onlyDanger: false };

function startHistoryListener() {
  if (histUnsub || !cloudEnabled || !cloudFns) return;
  const q = cloudFns.query(cloudFns.collection(cloudDb, LOG_COLLECTION), cloudFns.orderBy("ts", "desc"), cloudFns.limit(histLimit));
  histUnsub = cloudFns.onSnapshot(q, snap => {
    histError = null;
    histRemote = snap.docs.map(d => ({ ...d.data({ serverTimestamps: "estimate" }), id: d.id }));
    if (currentView === "historico") { renderHistoryRows(); updateHistoryBanner(); }
  }, err => {
    histError = (err && err.code) || "erro";
    if (currentView === "historico") updateHistoryBanner();
  });
}
function stopHistoryListener() { if (histUnsub) { histUnsub(); histUnsub = null; } }

function mergedHistory() {
  const map = new Map();
  histRemote.forEach(e => map.set(e.id, e));
  logPending.forEach(e => { if (!map.has(e.id)) map.set(e.id, { ...e, _pending: true }); });
  return [...map.values()].sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")));
}
function filteredHistory() {
  const q = histFilter.q.trim().toLowerCase();
  return mergedHistory().filter(e =>
    (!histFilter.group || groupOf(e.type) === histFilter.group) &&
    (!histFilter.user || e.user === histFilter.user) &&
    (!histFilter.onlyDanger || isDanger(e.type)) &&
    (!q || (e.summary || "").toLowerCase().includes(q) || (e.user || "").toLowerCase().includes(q)));
}

function renderHistoricoView() {
  return `<div class="page-head">
    <div><div class="page-title">Histórico</div><div class="page-subtitle">Tudo que foi alterado no sistema: quem fez, quando e o quê.</div></div>
    <button class="btn" id="btnExportLog">${icon("download", 14)} Exportar CSV</button>
  </div>
  <div id="histBanner"></div>
  <div class="controls-row">
    <div class="field search-field">${icon("search")}<input type="text" id="histSearch" placeholder="Buscar (quarto, hóspede, valor...)" value="${esc(histFilter.q)}"></div>
    <div class="field"><select id="histGroup"><option value="">Todos os tipos</option>${Object.entries(GROUP_LABEL).map(([k, v]) => `<option value="${k}" ${histFilter.group === k ? "selected" : ""}>${v}</option>`).join("")}</select></div>
    <div class="field"><select id="histUser"></select></div>
    <label class="tag-checkbox"><input type="checkbox" id="histDanger" ${histFilter.onlyDanger ? "checked" : ""}> Só remoções e estornos</label>
    <div class="toolbar-spacer"></div>
    <span class="page-subtitle" id="histCount" style="margin:0;"></span>
  </div>
  <div id="histRows"></div>`;
}

function histRowHtml(e) {
  const g = groupOf(e.type), danger = isDanger(e.type);
  const when = new Date(e.at);
  const d = isNaN(when) ? "" : when.toLocaleDateString("pt-BR") + " " + when.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  const before = e.data && e.data.before;
  let action = "";
  if (/\.remove$/.test(e.type) && before && before.id && ["room", "category", "product", "reservation", "block"].includes(g)) {
    const exists = g === "room" ? getRoom(before.id) : g === "category" ? getCategory(before.id)
      : g === "product" ? state.catalog.find(p => p.id === before.id) : findReservation(before.id);
    action = exists ? `<span class="hist-meta">já existe</span>` : `<button class="btn btn-sm" data-restore-log="${esc(e.id)}">${icon("undo", 12)} Restaurar</button>`;
  }
  return `<div class="hist-row ${danger ? "danger" : ""}">
    <div class="hist-when">${esc(d)}</div>
    <div class="hist-main">
      <span class="pill ${danger ? "pill-amber" : "pill-gray"}">${esc(GROUP_LABEL[g] || g)}</span>
      <span class="hist-sum">${esc(e.summary)}</span>
      <div class="hist-meta">por <b>${esc(e.user || "?")}</b>${e.data && e.data.observed ? " · detectado vindo de outro aparelho" : ""}${e._pending ? " · aguardando envio" : ""}${e.device ? " · " + esc(e.device) : ""}</div>
    </div>
    <div class="hist-act">${action}</div>
  </div>`;
}

function renderHistoryRows() {
  const box = document.getElementById("histRows");
  if (!box) return;
  const sel = document.getElementById("histUser");
  if (sel) {
    const users = [...new Set(mergedHistory().map(e => e.user).filter(Boolean))].sort();
    sel.innerHTML = `<option value="">Todos os usuários</option>` + users.map(u => `<option value="${esc(u)}" ${histFilter.user === u ? "selected" : ""}>${esc(u)}</option>`).join("");
  }
  const all = filteredHistory();
  const cnt = document.getElementById("histCount");
  if (cnt) cnt.textContent = `${all.length} registro(s)`;
  if (!all.length) { box.innerHTML = `<div class="empty-msg">Nenhum registro encontrado.</div>`; return; }
  box.innerHTML = all.slice(0, 500).map(histRowHtml).join("") +
    (histRemote.length >= histLimit ? `<div style="padding:16px 0;"><button class="btn btn-sm" id="btnHistMore">Carregar mais antigos</button></div>` : "");
  box.querySelectorAll("[data-restore-log]").forEach(b => { b.onclick = () => restoreFromLog(b.getAttribute("data-restore-log")); });
  const more = document.getElementById("btnHistMore");
  if (more) more.onclick = () => { histLimit += 300; stopHistoryListener(); startHistoryListener(); };
}

function updateHistoryBanner() {
  const el = document.getElementById("histBanner");
  if (!el) return;
  const n = logPending.length;
  if (logRulesOk === false || histError === "permission-denied") {
    el.innerHTML = `<div class="hist-banner warn"><div><b>O histórico ainda não está liberado no banco de dados.</b> As alterações estão sendo guardadas neste aparelho (${n} aguardando envio) e vão para o banco assim que as regras do Firebase forem atualizadas.</div><button class="btn btn-sm" id="btnShowRules">Ver passo a passo</button></div>`;
    document.getElementById("btnShowRules").onclick = openProtectModal;
  } else if (!cloudEnabled) {
    el.innerHTML = `<div class="hist-banner">Sem conexão com a nuvem — mostrando só os registros deste aparelho (${n}).</div>`;
  } else if (n) {
    el.innerHTML = `<div class="hist-banner">${n} registro(s) sendo enviados...</div>`;
  } else {
    el.innerHTML = "";
  }
}
function bindHistoryEvents() {
  renderHistoryRows();
  updateHistoryBanner();
  document.getElementById("histSearch").oninput = e => { histFilter.q = e.target.value; renderHistoryRows(); };
  document.getElementById("histGroup").onchange = e => { histFilter.group = e.target.value; renderHistoryRows(); };
  document.getElementById("histUser").onchange = e => { histFilter.user = e.target.value; renderHistoryRows(); };
  document.getElementById("histDanger").onchange = e => { histFilter.onlyDanger = e.target.checked; renderHistoryRows(); };
  document.getElementById("btnExportLog").onclick = exportHistoryCsv;
}

function exportHistoryCsv() {
  const safe = v => { v = String(v ?? ""); return /^[=+\-@]/.test(v) ? "'" + v : v; };
  const q = v => `"${safe(v).replace(/"/g, '""')}"`;
  const lines = [["Data/hora", "Usuário", "Tipo", "Descrição", "Aparelho"].map(q).join(";")];
  filteredHistory().forEach(e => lines.push([new Date(e.at).toLocaleString("pt-BR"), e.user, GROUP_LABEL[groupOf(e.type)] || e.type, e.summary, e.device].map(q).join(";")));
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `historico-villaverde-${new Date().toISOString().slice(0, 10)}.csv`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function restoreFromLog(id) {
  const e = mergedHistory().find(x => x.id === id);
  const b = e && e.data && e.data.before;
  if (!b || !b.id) return;
  const g = groupOf(e.type);
  let label = "", apply = null;
  if (g === "room") {
    if (getRoom(b.id)) return toast("Esse quarto já existe.");
    if (!getCategory(b.categoryId)) return toast("A categoria desse quarto não existe mais — restaure a categoria primeiro.");
    label = `o quarto <b>${esc(b.name)}</b>`; apply = () => state.rooms.push(b);
  } else if (g === "category") {
    if (getCategory(b.id)) return toast("Essa categoria já existe.");
    label = `a categoria <b>${esc(b.name)}</b>`; apply = () => state.categories.push(b);
  } else if (g === "product") {
    if (state.catalog.some(p => p.id === b.id)) return toast("Esse produto já existe.");
    label = `o produto <b>${esc(b.name)}</b>`; apply = () => state.catalog.push(b);
  } else if (g === "reservation" || g === "block") {
    if (findReservation(b.id)) return toast("Essa reserva já existe.");
    if (!getRoom(b.roomId)) return toast("O quarto dessa reserva não existe mais — restaure o quarto primeiro.");
    if (!roomIsFree(b.roomId, b.checkIn, b.checkOut)) return toast("O quarto já está ocupado nesse período — não dá para restaurar sem conflito.");
    label = g === "block" ? "o <b>bloqueio</b>" : `a reserva <b>#${esc(b.code)} ${esc(b.guestName)}</b>`; apply = () => state.reservations.push(b);
  } else return;
  confirmModal({
    title: "Restaurar item removido",
    message: `Recolocar ${label} no sistema exatamente como estava antes de ser removido?`,
    confirmText: "Restaurar",
    onConfirm: () => { apply(); saveState(); render(); toast("Item restaurado."); },
  });
}

/* ---------- Catálogo padrão (usado só na primeira instalação) ---------- */
const DEFAULT_CATALOG = [
  { name: "Água sem Gás 500ml", price: 6 },
  { name: "Água com Gás 500ml", price: 7 },
  { name: "Refrigerante Lata", price: 10 },
  { name: "Cerveja Long Neck", price: 12 },
  { name: "Café da Manhã Extra", price: 35 },
  { name: "Taxa de Rolha", price: 30 },
  { name: "Late Check-out", price: 80 },
  { name: "Taxa de Limpeza Extra", price: 50 },
  { name: "Passeio a Cavalo", price: 60 },
  { name: "Massagem Relaxante", price: 120 },
];

/* ================= Utilidades de data ================= */
function toDate(iso) { return new Date(iso + "T00:00:00"); }
function fmtISO(d) { return d.toISOString().slice(0, 10); }
function addDays(iso, n) { const d = toDate(iso); d.setDate(d.getDate() + n); return fmtISO(d); }
function daysBetween(a, b) { return Math.round((toDate(b) - toDate(a)) / 86400000); }
function todayISO() { const d = new Date(), p = n => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; }
function fmtBR(iso) { const [y, m, d] = iso.split("-"); return `${d}/${m}`; }
function fmtBRFull(iso) { const [y, m, d] = iso.split("-"); return `${d}/${m}/${y}`; }
const WEEKDAYS = ["DOM", "SEG", "TER", "QUA", "QUI", "SEX", "SÁB"];
function weekday(iso) { return WEEKDAYS[toDate(iso).getDay()]; }

/* ================= Dinheiro ================= */
function money(v) {
  return (v || 0).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
}
function uid(prefix) {
  return (prefix || "id") + "_" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/* ================= Ícones lineares (estilo Lucide, sem dependência externa) ================= */
const ICON_PATHS = {
  chevronLeft: '<path d="M15 18l-6-6 6-6"/>',
  chevronRight: '<path d="M9 18l6-6-6-6"/>',
  chevronDown: '<path d="M6 9l6 6 6-6"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.35-4.35"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M18 6L6 18M6 6l12 12"/>',
  trash: '<path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/>',
  pencil: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/>',
  printer: '<path d="M6 9V3h12v6"/><rect x="6" y="13" width="12" height="8" rx="1"/><path d="M6 17H4a1 1 0 0 1-1-1v-4a1 1 0 0 1 1-1h16a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-2"/>',
  undo: '<path d="M3 7v6h6"/><path d="M3 13a9 9 0 1 0 3-7.7L3 8"/>',
  arrows: '<path d="M16 3l4 4-4 4"/><path d="M20 7H4"/><path d="M8 21l-4-4 4-4"/><path d="M4 17h16"/>',
  lock: '<rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
  receipt: '<path d="M4 3h16v18l-3-2-2 2-2-2-2 2-2-2-2 2-3-2V3z"/><path d="M8 8h8M8 12h8M8 16h5"/>',
  fileText: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/><path d="M8 13h8M8 17h8M8 9h2"/>',
  download: '<path d="M12 3v12"/><path d="M7 10l5 5 5-5"/><path d="M5 21h14"/>',
};
function icon(name, size) {
  return `<svg class="icon" width="${size || 15}" height="${size || 15}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${ICON_PATHS[name] || ""}</svg>`;
}

/* ================= Estado / Persistência ================= */
let state = null;

/* Quartos da Villa Verde. Cada quarto tem dois tipos:
   - categoryId: tipo atual (vale até 31/12/2026)
   - categoryIdNovo: tipo novo (vale a partir da data de virada, 01/01/2027) */
const CUTOVER_DEFAULT = "2027-01-01";
/* Tipos a partir de janeiro, com os quartos de cada um.
   "antes" é o nome que o sistema usava até 17/12/2026 (só para atualizar quem já tem dados salvos). */
const TIPOS_JANEIRO = [
  { id: "catn_eco", name: "Suíte Econômica Dupla", antes: "Econômico", rooms: "01 02 03 04 05 06 07 08 09 10 11" },
  { id: "catn_std", name: "Suíte Standard Dupla", antes: "Standard", rooms: "28" },
  { id: "catn_terreo", name: "Suíte Térreo Triplo/Quádruplo", antes: "Térreo triplo e quádruplo", rooms: "17 18 19" },
  { id: "catn_master", name: "Suíte Master Térrea", antes: "Master térreo", rooms: "20 22 24 26" },
  { id: "catn_sup", name: "Suíte Master Superior", rooms: "21 23 25 27" },
  { id: "catn_pres", name: "Suíte Master Presidencial", rooms: "14 15 16" },
];
/* Tipos em uso, com os nomes atuais da pousada. Os de janeiro só valem se TROCA_DE_TIPOS for ligada. */
const TIPOS_DEZEMBRO = [
  { id: "cata_cvv", name: "Chalé Villa Verde Standard", rooms: "01 02 03 04 05 06 07 08 09 10 11" },
  { id: "cata_std1", name: "Suíte Standard 1", rooms: "28" },
  { id: "cata_std3", name: "Suíte Standard 3", rooms: "17 18 19" },
  { id: "cata_master", name: "Suíte Master 1 e 2", rooms: "14 15 16" },
  { id: "cata_prata", name: "Chalé Imperial Prata", rooms: "20 22 24 26" },
  { id: "cata_ouro", name: "Chalé Imperial Ouro", rooms: "21 23 25 27" },
];
/* Nomes que o sistema usava em dezembro até 17/12/2026 (só para atualizar dados já salvos). */
const TIPOS_ANTIGOS = {
  cat_eco2: "Econômico duplo", cat_eco3: "Econômico triplo", cat_eco4: "Econômico quádruplo", cat_mhidro: "Master com hidro",
  cat_mdup: "Master duplo", cat_ter3: "Térreo triplo", cat_ter4: "Térreo quádruplo", cat_std3: "Standard triplo",
};
const VERSAO_TIPOS = 3;
function tipoDoQuarto(tipos, roomId) {
  const t = tipos.find(x => x.rooms.split(" ").some(n => "q" + n === roomId));
  return t ? t.id : "";
}
/* Atualiza dados já salvos uma única vez. Só mexe em nomes e quartos que ninguém alterou à mão;
   reservas e hóspedes não são tocados. */
function atualizarTipos(s) {
  if (!s.categories || !s.rooms) return;
  if ((s.versaoTipos || 1) < 2) atualizarTiposJaneiro(s);
  if ((s.versaoTipos || 1) < 3) atualizarTiposDezembro(s);
  s.versaoTipos = Math.max(s.versaoTipos || 1, VERSAO_TIPOS);
}
function atualizarTiposDezembro(s) {
  const intacto = id => s.categories.some(c => c.id === id && c.name === TIPOS_ANTIGOS[id]);
  const trocar = s.rooms.filter(r => intacto(r.categoryId) && tipoDoQuarto(TIPOS_DEZEMBRO, r.id));
  TIPOS_DEZEMBRO.forEach(t => {
    if (!s.categories.some(c => c.id === t.id)) s.categories.push({ id: t.id, name: t.name, phase: "atual" });
  });
  trocar.forEach(r => { r.categoryId = tipoDoQuarto(TIPOS_DEZEMBRO, r.id); });
  // tira os tipos antigos que ficaram sem nenhum quarto
  s.categories = s.categories.filter(c => !(c.id in TIPOS_ANTIGOS && c.name === TIPOS_ANTIGOS[c.id]) || s.rooms.some(r => r.categoryId === c.id));
}
function atualizarTiposJaneiro(s) {
  TIPOS_JANEIRO.forEach(t => {
    const c = s.categories.find(x => x.id === t.id);
    if (c) { if (c.name === t.antes) c.name = t.name; }
    else if (!t.antes) s.categories.push({ id: t.id, name: t.name, phase: "novo" });
  });
  s.rooms.forEach(r => {
    const novo = tipoDoQuarto(TIPOS_JANEIRO, r.id);
    if (!r.categoryIdNovo && novo && s.categories.some(c => c.id === novo)) r.categoryIdNovo = novo;
  });
}
function seedState() {
  const t = todayISO();
  const categories = [
    ...TIPOS_DEZEMBRO.map(c => ({ id: c.id, name: c.name, phase: "atual" })),
    ...TIPOS_JANEIRO.map(c => ({ id: c.id, name: c.name, phase: "novo" })),
  ];
  const list = TIPOS_DEZEMBRO.flatMap(c => c.rooms.split(" ")).sort();
  const rooms = list.map(n => ({ id: "q" + n, name: "Quarto " + n, categoryId: tipoDoQuarto(TIPOS_DEZEMBRO, "q" + n), categoryIdNovo: tipoDoQuarto(TIPOS_JANEIRO, "q" + n), basePrice: 0, extraBedFee: 0 }));
  return {
    property: { name: "Villa Verde" },
    cutover: CUTOVER_DEFAULT,
    versaoTipos: VERSAO_TIPOS,
    categories,
    rooms,
    reservations: [],
    catalog: DEFAULT_CATALOG.map(c => ({ id: uid("prod"), name: c.name, price: c.price })),
    nextCode: 1001,
    range: { start: addDays(t, -1), days: 14 },
    collapsedCats: {},
  };
}

function migrateState(s) {
  if (!s.catalog) s.catalog = DEFAULT_CATALOG.map(c => ({ id: uid("prod"), name: c.name, price: c.price }));
  (s.rooms || []).forEach(r => {
    if (r.basePrice == null) r.basePrice = 400;
    if (r.extraBedFee == null) r.extraBedFee = 80;
  });
  (s.reservations || []).forEach(r => {
    if (r.extraBeds == null) r.extraBeds = 0;
    if (r.manualAdjustment == null) r.manualAdjustment = 0;
    if (r.charges == null) r.charges = [];
    if (r.payments == null) r.payments = [];
    r.payments.forEach(p => { if (p.estornado == null) p.estornado = false; });
  });
  if (!s.range) s.range = { start: addDays(todayISO(), -1), days: 14 };
  if (!s.collapsedCats) s.collapsedCats = {};
  if (!s.property) s.property = { name: "Villa Verde" };
  if (!s.cutover) s.cutover = CUTOVER_DEFAULT;
  (s.categories || []).forEach(c => { if (!c.phase) c.phase = "atual"; });
  (s.rooms || []).forEach(r => { if (r.categoryIdNovo == null) r.categoryIdNovo = ""; });
  atualizarTipos(s);
  return s;
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.rooms) return migrateState(parsed);
    }
  } catch (e) { /* ignore corrupt storage */ }
  return seedState();
}
function saveLocal() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
}
/* Salva e registra no histórico tudo que mudou desde o último estado conhecido. */
function saveState() {
  saveLocal();
  try { recordChanges(); } catch (e) { console.error("histórico:", e); }
  pushToCloud();
}

/* ================= Helpers de domínio ================= */
function getRoom(id) { return state.rooms.find(r => r.id === id); }
function getCategory(id) { return state.categories.find(c => c.id === id); }
function roomsOfCategory(catId) { return state.rooms.filter(r => r.categoryId === catId || r.categoryIdNovo === catId); }
/* Tipos de quarto por período: "atual" até a véspera da virada, "novo" a partir dela. */
const PHASE_LABEL = { atual: "Tipos atuais", novo: "Tipos novos" };
// false: vale sempre o tipo atual. true: religa a troca para os tipos de janeiro na data de virada.
const TROCA_DE_TIPOS = false;
function phaseAt(date) { return TROCA_DE_TIPOS && date && date >= state.cutover ? "novo" : "atual"; }
function categoriesOfPhase(ph) { return state.categories.filter(c => (c.phase || "atual") === ph); }
function roomCatId(room, date) { return phaseAt(date) === "novo" ? room.categoryIdNovo : room.categoryId; }
function roomCategoryAt(room, date) { return room ? getCategory(roomCatId(room, date)) : null; }
function phaseRangeText(ph) {
  return ph === "novo" ? `a partir de ${fmtBRFull(state.cutover)}` : `até ${fmtBRFull(addDays(state.cutover, -1))}`;
}

function reservationStatus(r) {
  if (r.type === "bloqueio") return "bloqueio";
  if (r.checkoutAt) return "saiu";
  if (r.checkinAt) return "em_casa";
  return "reservado";
}
function statusLabel(s) {
  return { reservado: "Reservado", em_casa: "Em casa", saiu: "Check-out feito", bloqueio: "Bloqueado" }[s] || s;
}
function statusPillClass(s) {
  return { reservado: "pill-blue", em_casa: "pill-sage", saiu: "pill-gray", bloqueio: "pill-gray" }[s] || "pill-gray";
}

function reservationNights(r) { return Math.max(1, daysBetween(r.checkIn, r.checkOut)); }
function reservationRoomTotal(r) { return reservationNights(r) * (r.pricePerNight || 0); }
function reservationChargesTotal(r) { return (r.charges || []).reduce((s, c) => s + c.qty * c.price, 0); }
function reservationExtraBedTotal(r) {
  const room = getRoom(r.roomId);
  const fee = room ? (room.extraBedFee || 0) : 0;
  return reservationNights(r) * (r.extraBeds || 0) * fee;
}
function reservationTotal(r) {
  return reservationRoomTotal(r) + reservationChargesTotal(r) + reservationExtraBedTotal(r) + (r.manualAdjustment || 0);
}
function reservationPaid(r) { return (r.payments || []).reduce((s, p) => s + (p.estornado ? 0 : p.amount), 0); }
function reservationBalance(r) { return +(reservationTotal(r) - reservationPaid(r)).toFixed(2); }

function overlaps(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}
function roomIsFree(roomId, checkIn, checkOut, excludeId) {
  return !state.reservations.some(r =>
    r.roomId === roomId && r.id !== excludeId &&
    overlaps(r.checkIn, r.checkOut, checkIn, checkOut)
  );
}
function findReservation(id) { return state.reservations.find(r => r.id === id); }

/* ================= Toast ================= */
let toastTimer = null;
function toast(msg) {
  const el = document.getElementById("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2600);
}

/* ================= Navegação ================= */
let currentView = "mapa";
let searchTerm = "";
let pendingSelection = null; // {roomId, date} — 1º clique da seleção de período no mapa

function setView(view) {
  currentView = view;
  pendingSelection = null;
  if (view === "historico") startHistoryListener(); else stopHistoryListener();
  document.querySelectorAll(".tab").forEach(t => t.classList.toggle("active", t.dataset.view === view));
  render();
}

/* ================= Render raiz ================= */
function render() {
  if (!authed) return;
  document.getElementById("propName").textContent = state.property.name;
  const app = document.getElementById("app");
  if (currentView === "mapa") app.innerHTML = renderMapaView();
  else if (currentView === "emcasa") app.innerHTML = renderEmCasaView();
  else if (currentView === "historico") app.innerHTML = renderHistoricoView();
  else if (currentView === "financeiro") app.innerHTML = renderFinanceiroView();
  else app.innerHTML = renderConfigView();
  bindViewEvents();
  renderPedidos();
  renderDevices();
}

/* ============================================================
   VIEW: MAPA DE QUARTOS
   ============================================================ */
// O mapa mostra somente dezembro de 2026 e janeiro de 2027: a janela de datas fica presa entre estes dois dias.
const VIEW_MIN = "2026-12-01";
const VIEW_MAX = "2027-01-31";
function clampRange() {
  const r = state.range;
  r.days = Math.min(r.days, daysBetween(VIEW_MIN, VIEW_MAX) + 1);
  const lastStart = addDays(VIEW_MAX, -(r.days - 1));
  if (!r.start || r.start < VIEW_MIN) r.start = VIEW_MIN;
  if (r.start > lastStart) r.start = lastStart;
}
function rangeDatesArray() {
  clampRange();
  const arr = [];
  for (let i = 0; i < state.range.days; i++) arr.push(addDays(state.range.start, i));
  return arr;
}

function renderMapaView() {
  const dates = rangeDatesArray();
  const rangeEnd = dates[dates.length - 1];
  const minWidth = 176 + dates.length * 68;

  let html = "";
  html += `<div class="page-head">
    <div>
      <div class="page-title">Reservas</div>
      <div class="page-subtitle">Acompanhe a operação da Villa Verde${TROCA_DE_TIPOS ? ` · ${PHASE_LABEL[phaseAt(dates[0])]} (${phaseRangeText(phaseAt(dates[0]))})` : ""}</div>
    </div>
    <button class="btn btn-primary" id="btnNovaReserva">${icon("plus", 14)} Nova reserva</button>
  </div>`;

  html += `<div class="controls-row">
    <div class="range-nav">
      <button class="btn btn-icon" id="btnPrevWeek" title="Semana anterior" ${state.range.start <= VIEW_MIN ? "disabled" : ""}>${icon("chevronLeft")}</button>
      <div class="range-label">${fmtBRFull(state.range.start)} — ${fmtBRFull(rangeEnd)}</div>
      <button class="btn btn-icon" id="btnNextWeek" title="Próxima semana" ${rangeEnd >= VIEW_MAX ? "disabled" : ""}>${icon("chevronRight")}</button>
    </div>
    <button class="btn btn-sm" id="btnHoje">Hoje</button>
    <div class="field">
      <input type="date" id="jumpDate" value="${state.range.start}" min="${VIEW_MIN}" max="${VIEW_MAX}" />
    </div>
    <div class="field">
      <select id="daysVisible">
        ${[7, 14, 21, 30].map(n => `<option value="${n}" ${n === state.range.days ? "selected" : ""}>${n} dias</option>`).join("")}
      </select>
    </div>
    <div class="toolbar-spacer"></div>
    <div class="field search-field">
      ${icon("search")}
      <input type="text" id="searchGuest" placeholder="Buscar nome, telefone, documento ou nº da reserva" value="${esc(searchTerm)}" autocomplete="off" />
      <div class="search-results hidden" id="searchResults"></div>
    </div>
    <button class="btn btn-sm" id="btnBloqueio">${icon("lock", 13)} Bloquear quarto</button>
  </div>`;

  if (phaseAt(dates[0]) !== phaseAt(rangeEnd)) {
    html += `<div class="selection-banner">A partir de <b>${fmtBRFull(state.cutover)}</b> os quartos passam para os tipos novos. O mapa está agrupado pelos tipos atuais — avance as datas para ver a nova divisão.</div>`;
  }

  if (pendingSelection) {
    const room = getRoom(pendingSelection.roomId);
    html += `<div class="selection-banner">Selecionando período em <b>${room ? esc(room.name) : ""}</b> a partir de <b>${fmtBRFull(pendingSelection.date)}</b> — clique na data final (ou na mesma data para 1 noite).
      <button class="btn btn-sm" id="btnCancelSelection">Cancelar</button>
    </div>`;
  }

  html += `<div class="legend">
    <span><i class="dot" style="background:var(--bar-reservado)"></i> Reservado</span>
    <span><i class="dot" style="background:var(--bar-emcasa)"></i> Em casa</span>
    <span><i class="dot" style="background:var(--bar-saiu)"></i> Check-out</span>
    <span><i class="dot-block"></i> Bloqueado</span>
    <span><i class="dot-pend"></i> Pagamento pendente</span>
  </div>`;

  html += `<div class="map-scroll"><div class="grid-wrap" style="min-width:${minWidth}px">`;

  // header
  html += `<div class="grid-header"><div class="name-col">Acomodação</div><div class="day-track" style="grid-template-columns:repeat(${dates.length},1fr)">`;
  dates.forEach(d => {
    const [, , dnum] = d.split("-");
    html += `<div class="day-cell-h ${d === todayISO() ? "today" : ""}"><span class="wk">${weekday(d)}</span><span class="dnum">${dnum}</span></div>`;
  });
  html += `</div></div>`;

  const mapPhase = phaseAt(dates[0]);
  const mapCats = categoriesOfPhase(mapPhase).slice();
  const semTipo = state.rooms.filter(rm => !getCategory(roomCatId(rm, dates[0])));
  if (semTipo.length) mapCats.push({ id: "__semtipo_" + mapPhase, name: "Sem tipo definido" });
  mapCats.forEach(cat => {
    const rooms = cat.id.startsWith("__semtipo") ? semTipo : state.rooms.filter(rm => roomCatId(rm, dates[0]) === cat.id);
    const collapsed = !!state.collapsedCats[cat.id];
    html += `<div class="cat-section ${collapsed ? "collapsed" : ""}" data-cat="${cat.id}">`;
    html += `<div class="cat-header" data-toggle-cat="${cat.id}"><div class="name-col"><span class="caret">${icon("chevronDown", 12)}</span> ${esc(cat.name)} <span style="color:var(--text-faint);font-weight:500;text-transform:none;letter-spacing:0;">(${rooms.length})</span></div>`;
    html += `<div class="day-track" style="grid-template-columns:repeat(${dates.length},1fr)">`;
    dates.forEach(d => {
      const occ = rooms.filter(rm => state.reservations.some(r => r.roomId === rm.id && r.type !== "bloqueio" && overlaps(r.checkIn, r.checkOut, d, addDays(d, 1)))).length;
      html += `<div class="cat-count">${occ}/${rooms.length}</div>`;
    });
    html += `</div></div>`;

    rooms.forEach(room => {
      html += renderRoomRow(room, dates);
    });
    html += `</div>`;
  });

  html += `</div></div>`;
  return html;
}

function renderRoomRow(room, dates) {
  const n = dates.length;
  const rangeStart = dates[0], rangeEndExcl = addDays(dates[n - 1], 1);
  let html = `<div class="room-row"><div class="name-col"><span class="rn">${esc(room.name)}</span><span class="rc">${money(room.basePrice)}/noite</span></div><div class="row-track-wrap"><div class="day-track" style="grid-template-columns:repeat(${n},1fr)">`;
  dates.forEach(d => {
    const isPendingStart = pendingSelection && pendingSelection.roomId === room.id && pendingSelection.date === d;
    html += `<div class="day-cell ${d === todayISO() ? "today" : ""} ${isPendingStart ? "pending-start" : ""}" data-cell data-room="${room.id}" data-date="${d}"></div>`;
  });
  html += `</div>`;

  const roomReservations = state.reservations.filter(r => r.roomId === room.id && overlaps(r.checkIn, r.checkOut, rangeStart, rangeEndExcl));
  roomReservations.forEach(r => {
    const clippedLeft = r.checkIn < rangeStart;
    const clippedRight = r.checkOut > rangeEndExcl;
    const clipStart = clippedLeft ? rangeStart : r.checkIn;
    const clipEnd = clippedRight ? rangeEndExcl : r.checkOut;
    const startIdx = daysBetween(rangeStart, clipStart);
    const endIdx = daysBetween(rangeStart, clipEnd);
    // a barra começa/termina no meio do dia de check-in/check-out (não na borda),
    // para deixar claro que a entrada e a saída são dias distintos mesmo em 1 noite
    const leftUnits = startIdx + (clippedLeft ? 0 : 0.5);
    const rightUnits = endIdx + (clippedRight ? 0 : 0.5);
    const left = (leftUnits / n) * 100, width = ((rightUnits - leftUnits) / n) * 100;
    const status = reservationStatus(r);
    const pendClass = (status !== "bloqueio" && status !== "saiu" && reservationBalance(r) > 0) ? "bar-pend" : "";
    let matchClass = "";
    if (searchTerm.trim()) matchClass = reservationMatches(r, searchTerm) ? "hl" : "dim";
    const label = r.type === "bloqueio" ? (icon("lock", 11) + " Bloqueado") : esc(r.guestName + " " + (r.guestSurname || ""));
    const draggable = status !== "saiu";
    html += `<div class="bar bar-status-${status} ${pendClass} ${matchClass}" style="left:${left}%;width:calc(${width}% - 4px)" data-open-res="${r.id}" data-tooltip-res="${r.id}" ${draggable ? 'draggable="true"' : ''}>${label}</div>`;
  });

  html += `</div></div>`;
  return html;
}

/* ============================================================
   VIEW: EM CASA (dashboard)
   ============================================================ */
function renderEmCasaView() {
  const t = todayISO();
  const all = state.reservations.filter(r => r.type !== "bloqueio");
  const chegadasHoje = all.filter(r => reservationStatus(r) === "reservado" && r.checkIn === t);
  const emCasa = all.filter(r => reservationStatus(r) === "em_casa");
  const saidasHoje = emCasa.filter(r => r.checkOut === t);
  const saidasRecentes = all.filter(r => reservationStatus(r) === "saiu").sort((a, b) => (b.checkoutAt || "").localeCompare(a.checkoutAt || "")).slice(0, 8);
  const totalRooms = state.rooms.length;
  const occNow = emCasa.length;
  const occPct = totalRooms ? Math.round((occNow / totalRooms) * 100) : 0;

  let html = `<div class="page-head">
    <div>
      <div class="page-title">Hóspedes</div>
      <div class="page-subtitle">Quem está, quem chega e quem sai hoje na Villa Verde.</div>
    </div>
  </div>`;

  html += `<div class="stat-row">
    <div class="stat-card"><div class="num">${occNow}/${totalRooms}</div><div class="lbl">Quartos ocupados</div></div>
    <div class="stat-card"><div class="num">${occPct}%</div><div class="lbl">Ocupação atual</div></div>
    <div class="stat-card"><div class="num">${chegadasHoje.length}</div><div class="lbl">Chegadas hoje</div></div>
    <div class="stat-card"><div class="num">${saidasHoje.length}</div><div class="lbl">Saídas hoje</div></div>
  </div>`;

  html += `<div class="cols3">`;

  // Chegadas hoje
  html += `<div class="panel"><div class="panel-head">Chegadas de hoje <span>${chegadasHoje.length}</span></div><div class="panel-body">`;
  if (!chegadasHoje.length) html += `<div class="empty-msg">Nenhuma chegada prevista para hoje.</div>`;
  chegadasHoje.forEach(r => {
    const room = getRoom(r.roomId);
    html += `<div class="guest-item">
      <div class="guest-info">
        <div class="name">${esc(r.guestName)} ${esc(r.guestSurname)}</div>
        <div class="meta">${room ? esc(room.name) : "-"} · saída ${fmtBRFull(r.checkOut)}</div>
      </div>
      <div style="display:flex;gap:4px;">
        <button class="btn btn-icon" title="Fazer check-in" data-quick-checkin="${r.id}">${icon("check")}</button>
        <button class="btn btn-icon" title="Ver reserva" data-open-res="${r.id}">${icon("chevronRight")}</button>
      </div>
    </div>`;
  });
  html += `</div></div>`;

  // Em casa agora
  html += `<div class="panel"><div class="panel-head">Na casa agora <span>${emCasa.length}</span></div><div class="panel-body">`;
  if (!emCasa.length) html += `<div class="empty-msg">Nenhum hóspede na casa no momento.</div>`;
  emCasa.forEach(r => {
    const room = getRoom(r.roomId);
    const bal = reservationBalance(r);
    html += `<div class="guest-item">
      <div class="guest-info">
        <div class="name">${esc(r.guestName)} ${esc(r.guestSurname)}</div>
        <div class="meta">${room ? esc(room.name) : "-"} · até ${fmtBRFull(r.checkOut)}</div>
      </div>
      <div style="display:flex;align-items:center;gap:6px;">
        ${bal > 0 ? `<span class="pill pill-amber">${money(bal)}</span>` : ""}
        <button class="btn btn-icon" title="Ver reserva" data-open-res="${r.id}">${icon("chevronRight")}</button>
      </div>
    </div>`;
  });
  html += `</div></div>`;

  // Saidas hoje + recentes
  html += `<div class="panel"><div class="panel-head">Saídas de hoje <span>${saidasHoje.length}</span></div><div class="panel-body">`;
  if (!saidasHoje.length) html += `<div class="empty-msg">Nenhuma saída prevista para hoje.</div>`;
  saidasHoje.forEach(r => {
    const room = getRoom(r.roomId);
    const bal = reservationBalance(r);
    html += `<div class="guest-item">
      <div class="guest-info">
        <div class="name">${esc(r.guestName)} ${esc(r.guestSurname)}</div>
        <div class="meta">${room ? esc(room.name) : "-"} · ${bal > 0 ? "saldo " + money(bal) : "quitado"}</div>
      </div>
      <div style="display:flex;gap:4px;">
        <button class="btn btn-icon" title="Conta" data-open-conta="${r.id}">${icon("receipt")}</button>
        <button class="btn btn-icon" title="Fazer check-out" data-quick-checkout="${r.id}">${icon("check")}</button>
      </div>
    </div>`;
  });
  if (saidasRecentes.length) {
    html += `<div style="padding:14px 2px 6px;font-size:10.5px;font-weight:700;color:var(--text-faint);text-transform:uppercase;letter-spacing:.04em;">Check-outs recentes</div>`;
    saidasRecentes.forEach(r => {
      const room = getRoom(r.roomId);
      const bal = reservationBalance(r);
      html += `<div class="guest-item">
        <div class="guest-info">
          <div class="name">${esc(r.guestName)} ${esc(r.guestSurname)}</div>
          <div class="meta">${room ? esc(room.name) : "-"} · saiu ${r.checkoutAt ? fmtBRFull(r.checkoutAt.split("T")[0]) : ""} ${bal > 0 ? "· saldo " + money(bal) : ""}</div>
        </div>
        <div style="display:flex;gap:4px;">
          <button class="btn btn-icon" title="Conta" data-open-conta="${r.id}">${icon("receipt")}</button>
          <button class="btn btn-icon" title="Reverter check-out" data-quick-revert="${r.id}">${icon("undo")}</button>
        </div>
      </div>`;
    });
  }
  html += `</div></div>`;

  html += `</div>`;
  return html;
}

/* ============================================================
   VIEW: CONFIGURAÇÕES
   ============================================================ */
function renderConfigView() {
  let html = `<div class="page-head">
    <div>
      <div class="page-title">Configurações</div>
      <div class="page-subtitle">Propriedade, tipos de quarto, quartos e estoque.</div>
    </div>
  </div>`;

  html += `<div class="section-block">
    <div class="section-block-title">Propriedade</div>
    <div class="controls-row" style="border-bottom:none;padding-bottom:0;">
      <div class="field" style="min-width:280px;">
        <label>Nome</label>
        <input type="text" id="cfgPropName" value="${esc(state.property.name)}" />
      </div>
      <button class="btn btn-primary btn-sm" id="btnSavePropName">Salvar</button>
    </div>
  </div>`;

  html += `<div class="section-block"><div class="section-block-title">Aparelhos liberados</div>
    <div class="section-block-sub">Só estes aparelhos veem as reservas. Pedidos novos aparecem no topo da tela.</div><div id="devicesBox"></div></div>`;

  html += `<div class="config-grid">`;

  // Virada dos tipos de quarto
  if (TROCA_DE_TIPOS) html += `<div class="section-block">
    <div class="section-block-title">Virada dos tipos de quarto</div>
    <div class="section-block-sub">Até a véspera desta data valem os tipos atuais; a partir dela, os tipos novos. Os quartos e as reservas continuam os mesmos.</div>
    <div class="controls-row" style="border-bottom:none;padding-bottom:0;">
      <div class="field"><label>Tipos novos a partir de</label><input type="date" id="cfgCutover" value="${state.cutover}"></div>
    </div>
  </div>`;

  // Tipos (categorias) por período
  const catBlock = ph => {
    let h = `<div class="section-block"><div class="section-block-title">${TROCA_DE_TIPOS ? PHASE_LABEL[ph] : "Tipos de quarto"}</div>${TROCA_DE_TIPOS ? `<div class="section-block-sub">Valem ${phaseRangeText(ph)}.</div>` : ""}<div class="panel-body">`;
    categoriesOfPhase(ph).forEach(c => {
      const n = state.rooms.filter(r => (ph === "novo" ? r.categoryIdNovo : r.categoryId) === c.id).length;
      h += `<div class="cfg-list-item">
        <span>${esc(c.name)} <span style="color:var(--text-faint);">(${n} quartos)</span></span>
        <button class="btn btn-icon" data-del-cat="${c.id}" title="Remover">${icon("trash", 14)}</button>
      </div>`;
    });
    h += `</div><form class="inline-form" data-add-cat="${ph}"><input type="text" name="name" placeholder="Novo tipo (ex: Suíte)" required /><button class="btn btn-sm" type="submit">Adicionar</button></form></div>`;
    return h;
  };
  html += `<div class="config-grid">` + catBlock("atual") + (TROCA_DE_TIPOS ? catBlock("novo") : "") + `</div>`;

  // Quartos — tipo em cada período, preço e taxa de cama extra
  const catOptions = (ph, sel) => (ph === "novo" ? `<option value="">— definir —</option>` : "") +
    categoriesOfPhase(ph).map(c => `<option value="${c.id}" ${c.id === sel ? "selected" : ""}>${esc(c.name)}</option>`).join("");
  html += `<div class="section-block"><div class="section-block-title">Quartos</div><div class="section-block-sub">${TROCA_DE_TIPOS ? `Tipo atual, tipo a partir de ${fmtBRFull(state.cutover)}` : "Tipo"}, diária e taxa de cama extra.</div><div class="panel-body cfg-rooms-grid">`;
  state.rooms.forEach(r => {
    html += `<div class="cfg-room-item">
      <div class="cfg-room-head">
        <span class="rn">${esc(r.name)}</span>
        <button class="btn btn-icon" data-del-room="${r.id}" title="Remover">${icon("trash", 14)}</button>
      </div>
      <div class="cfg-room-prices">
        <div class="field"><label>${TROCA_DE_TIPOS ? "Tipo atual" : "Tipo"}</label><select data-room-cat="${r.id}">${catOptions("atual", r.categoryId)}</select></div>
        ${TROCA_DE_TIPOS ? `<div class="field"><label>Tipo a partir de ${fmtBR(state.cutover)}</label><select data-room-catnovo="${r.id}" class="${r.categoryIdNovo ? "" : "cfg-missing"}">${catOptions("novo", r.categoryIdNovo)}</select></div>` : ""}
        <div class="field"><label>Diária (R$)</label><input type="number" min="0" step="0.01" value="${r.basePrice}" data-room-price="${r.id}"></div>
        <div class="field"><label>Cama extra (R$/noite)</label><input type="number" min="0" step="0.01" value="${r.extraBedFee}" data-room-bedfee="${r.id}"></div>
      </div>
    </div>`;
  });
  html += `</div><form class="inline-form" id="formAddRoom">
    <input type="text" name="name" placeholder="Nome do quarto (ex: Quarto 29)" required />
    <select name="categoryId" title="Tipo atual">${catOptions("atual", "")}</select>
    ${TROCA_DE_TIPOS ? `<select name="categoryIdNovo" title="Tipo a partir de janeiro">${catOptions("novo", "")}</select>` : ""}
    <button class="btn btn-sm" type="submit">Adicionar quarto</button>
  </form></div>`;


  // Estoque / produtos e serviços da Conta
  html += `<div class="section-block"><div class="section-block-title">Estoque</div><div class="section-block-sub">Produtos e serviços disponíveis na Conta do hóspede.</div><div class="panel-body">`;
  state.catalog.forEach(p => {
    html += `<div class="cfg-list-item">
      <input type="text" value="${esc(p.name)}" data-prod-name="${p.id}" style="flex:1;border:1px solid var(--border-strong);border-radius:7px;padding:6px 9px;font-size:12.5px;font-family:var(--font-body);">
      <input type="number" min="0" step="0.01" value="${p.price}" data-prod-price="${p.id}" style="width:100px;border:1px solid var(--border-strong);border-radius:7px;padding:6px 9px;font-size:12.5px;font-family:var(--font-body);">
      <button class="btn btn-icon" data-del-prod="${p.id}" title="Remover">${icon("trash", 14)}</button>
    </div>`;
  });
  html += `</div><form class="inline-form" id="formAddProd">
    <input type="text" name="name" placeholder="Nome do produto/serviço" required />
    <input type="number" name="price" placeholder="Preço (R$)" min="0" step="0.01" required style="max-width:140px;">
    <button class="btn btn-sm" type="submit">Adicionar</button>
  </form></div>`;

  html += `<div class="section-block"><div class="section-block-title">Dados</div>
    <p style="color:var(--text-light);margin:0 0 12px;font-size:12.5px;">Tudo fica salvo no seu navegador, neste computador.</p>
    <button class="btn btn-danger btn-sm" id="btnResetData">${icon("undo", 13)} Restaurar dados de exemplo</button>
  </div>`;

  return html;
}

/* ============================================================
   EVENTOS DA VIEW ATUAL
   ============================================================ */
function bindViewEvents() {
  if (currentView === "historico") bindHistoryEvents();
  if (currentView === "financeiro") bindFinanceiroEvents();
  // Mapa
  const btnPrev = document.getElementById("btnPrevWeek");
  if (btnPrev) btnPrev.onclick = () => { state.range.start = addDays(state.range.start, -7); saveLocal(); render(); };
  const btnNext = document.getElementById("btnNextWeek");
  if (btnNext) btnNext.onclick = () => { state.range.start = addDays(state.range.start, 7); saveLocal(); render(); };
  const btnHoje = document.getElementById("btnHoje");
  if (btnHoje) btnHoje.onclick = () => { state.range.start = addDays(todayISO(), -1); saveLocal(); render(); };
  const jumpDate = document.getElementById("jumpDate");
  if (jumpDate) jumpDate.onchange = (e) => { state.range.start = e.target.value; saveLocal(); render(); };
  const daysVisible = document.getElementById("daysVisible");
  if (daysVisible) daysVisible.onchange = (e) => { state.range.days = +e.target.value; saveLocal(); render(); };
  const searchGuest = document.getElementById("searchGuest");
  if (searchGuest) {
    searchGuest.oninput = (e) => { searchTerm = e.target.value; renderSearchOnly(); };
    searchGuest.onfocus = () => renderSearchResults();
    searchGuest.onkeydown = (e) => { if (e.key === "Escape") { const b = document.getElementById("searchResults"); if (b) b.classList.add("hidden"); } };
  }
  const btnNovaReserva = document.getElementById("btnNovaReserva");
  if (btnNovaReserva) btnNovaReserva.onclick = () => openReservationForm();
  const btnBloqueio = document.getElementById("btnBloqueio");
  if (btnBloqueio) btnBloqueio.onclick = () => openReservationForm(null, true);
  const btnCancelSelection = document.getElementById("btnCancelSelection");
  if (btnCancelSelection) btnCancelSelection.onclick = () => { pendingSelection = null; render(); };

  document.querySelectorAll("[data-toggle-cat]").forEach(el => {
    el.onclick = () => {
      const id = el.getAttribute("data-toggle-cat");
      state.collapsedCats[id] = !state.collapsedCats[id];
      saveLocal(); render();
    };
  });

  // Seleção de período em 2 cliques (dia inicial -> dia final) -> escolher Reserva ou Bloqueio
  document.querySelectorAll("[data-cell]").forEach(el => {
    el.onclick = () => {
      const roomId = el.dataset.room, date = el.dataset.date;
      if (!pendingSelection || pendingSelection.roomId !== roomId) {
        pendingSelection = { roomId, date };
        render();
        return;
      }
      const start = pendingSelection.date, end = date;
      const checkIn = start <= end ? start : end;
      const checkOutBase = start <= end ? end : start;
      const checkOut = addDays(checkOutBase, 1);
      pendingSelection = null;
      openActionChooser({ roomId, checkIn, checkOut });
    };
    // drop target para realocação via arrastar
    el.ondragover = (e) => {
      e.preventDefault();
      if (!el.classList.contains("drop-hover")) clearDropHover();
      el.classList.add("drop-hover");
    };
    el.ondrop = (e) => {
      e.preventDefault();
      clearDropHover();
      const resId = e.dataTransfer.getData("text/plain");
      handleReallocateDrop(resId, el.dataset.room, el.dataset.date);
    };
  });

  document.querySelectorAll("[data-open-res]").forEach(el => {
    el.onclick = (ev) => { ev.stopPropagation(); openDetail(el.getAttribute("data-open-res")); };
    el.ondragstart = (e) => {
      e.dataTransfer.setData("text/plain", el.getAttribute("data-open-res"));
      e.dataTransfer.effectAllowed = "move";
      el.classList.add("dragging");
    };
    el.ondragend = () => { el.classList.remove("dragging"); clearDropHover(); };
  });
  document.querySelectorAll("[data-tooltip-res]").forEach(el => {
    el.addEventListener("mouseenter", (e) => showBarTooltip(el.getAttribute("data-tooltip-res"), e));
    el.addEventListener("mousemove", (e) => positionTooltip(e));
    el.addEventListener("mouseleave", hideBarTooltip);
  });
  document.querySelectorAll("[data-open-conta]").forEach(el => {
    el.onclick = (ev) => { ev.stopPropagation(); openConta(el.getAttribute("data-open-conta")); };
  });
  document.querySelectorAll("[data-quick-checkin]").forEach(el => {
    el.onclick = () => { doCheckin(el.getAttribute("data-quick-checkin")); };
  });
  document.querySelectorAll("[data-quick-checkout]").forEach(el => {
    el.onclick = () => { openConta(el.getAttribute("data-quick-checkout")); };
  });
  document.querySelectorAll("[data-quick-revert]").forEach(el => {
    el.onclick = () => { doRevertCheckout(el.getAttribute("data-quick-revert")); };
  });

  // Config
  const btnSaveProp = document.getElementById("btnSavePropName");
  if (btnSaveProp) btnSaveProp.onclick = () => {
    const v = document.getElementById("cfgPropName").value.trim();
    if (v) { state.property.name = v; saveState(); render(); toast("Nome da propriedade atualizado."); }
  };
  const cutoverEl = document.getElementById("cfgCutover");
  if (cutoverEl) cutoverEl.onchange = () => {
    if (!cutoverEl.value) return;
    state.cutover = cutoverEl.value; saveState(); render(); toast("Data de virada atualizada.");
  };
  document.querySelectorAll("[data-add-cat]").forEach(f => f.onsubmit = (e) => {
    e.preventDefault();
    const name = f.name.value.trim();
    if (!name) return;
    state.categories.push({ id: uid("cat"), name, phase: f.getAttribute("data-add-cat") });
    saveState(); render(); toast("Tipo adicionado.");
  });
  const formAddCat = document.getElementById("formAddCat");
  if (formAddCat) formAddCat.onsubmit = (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    if (!name) return;
    state.categories.push({ id: uid("cat"), name });
    saveState(); render(); toast("Categoria adicionada.");
  };
  const formAddRoom = document.getElementById("formAddRoom");
  if (formAddRoom) formAddRoom.onsubmit = (e) => {
    e.preventDefault();
    const name = e.target.name.value.trim();
    const categoryId = e.target.categoryId.value;
    const categoryIdNovo = e.target.categoryIdNovo ? e.target.categoryIdNovo.value : "";
    if (!name) return;
    if (!categoryId) { toast("Crie um tipo atual antes de adicionar quartos."); return; }
    state.rooms.push({ id: uid("room"), name, categoryId, categoryIdNovo, basePrice: 0, extraBedFee: 0 });
    saveState(); render(); toast("Quarto adicionado.");
  };
  const formAddProd = document.getElementById("formAddProd");
  if (formAddProd) formAddProd.onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const name = fd.get("name").trim();
    const price = +fd.get("price") || 0;
    if (!name) return;
    state.catalog.push({ id: uid("prod"), name, price });
    saveState(); render(); toast("Produto adicionado ao estoque.");
  };
  document.querySelectorAll("[data-room-price]").forEach(el => {
    el.onchange = () => {
      const room = getRoom(el.getAttribute("data-room-price"));
      if (room) { room.basePrice = +el.value || 0; saveState(); toast("Diária atualizada."); }
    };
  });
  document.querySelectorAll("[data-room-cat]").forEach(el => {
    el.onchange = () => {
      const room = getRoom(el.getAttribute("data-room-cat"));
      if (room) { room.categoryId = el.value; saveState(); render(); toast("Tipo atual atualizado."); }
    };
  });
  document.querySelectorAll("[data-room-catnovo]").forEach(el => {
    el.onchange = () => {
      const room = getRoom(el.getAttribute("data-room-catnovo"));
      if (room) { room.categoryIdNovo = el.value; saveState(); render(); toast("Tipo a partir de janeiro atualizado."); }
    };
  });
  document.querySelectorAll("[data-room-bedfee]").forEach(el => {
    el.onchange = () => {
      const room = getRoom(el.getAttribute("data-room-bedfee"));
      if (room) { room.extraBedFee = +el.value || 0; saveState(); toast("Taxa de cama extra atualizada."); }
    };
  });
  document.querySelectorAll("[data-prod-name]").forEach(el => {
    el.onchange = () => {
      const p = state.catalog.find(x => x.id === el.getAttribute("data-prod-name"));
      if (p) { p.name = el.value.trim() || p.name; saveState(); }
    };
  });
  document.querySelectorAll("[data-prod-price]").forEach(el => {
    el.onchange = () => {
      const p = state.catalog.find(x => x.id === el.getAttribute("data-prod-price"));
      if (p) { p.price = +el.value || 0; saveState(); }
    };
  });
  document.querySelectorAll("[data-del-cat]").forEach(el => {
    el.onclick = () => {
      const id = el.getAttribute("data-del-cat");
      if (roomsOfCategory(id).length) { toast("Mude o tipo dos quartos deste tipo antes de removê-lo."); return; }
      confirmModal({
        title: "Remover categoria", message: "Tem certeza que deseja remover esta categoria?", danger: true,
        onConfirm: () => { state.categories = state.categories.filter(c => c.id !== id); saveState(); render(); }
      });
    };
  });
  document.querySelectorAll("[data-del-room]").forEach(el => {
    el.onclick = () => {
      const id = el.getAttribute("data-del-room");
      if (state.reservations.some(r => r.roomId === id)) { toast("Este quarto possui reservas. Remova-as antes."); return; }
      confirmModal({
        title: "Remover quarto", message: "Tem certeza que deseja remover este quarto?", danger: true,
        onConfirm: () => { state.rooms = state.rooms.filter(r => r.id !== id); saveState(); render(); }
      });
    };
  });
  document.querySelectorAll("[data-del-prod]").forEach(el => {
    el.onclick = () => {
      const id = el.getAttribute("data-del-prod");
      confirmModal({
        title: "Remover produto", message: "Remover este item do estoque?", danger: true,
        onConfirm: () => { state.catalog = state.catalog.filter(p => p.id !== id); saveState(); render(); toast("Produto removido."); }
      });
    };
  });
  const btnReset = document.getElementById("btnResetData");
  if (btnReset) btnReset.onclick = () => {
    confirmModal({
      title: "Restaurar dados de exemplo",
      message: "Isso vai apagar todos os dados atuais e recarregar os dados de exemplo. Deseja continuar?",
      danger: true,
      onConfirm: () => { logEvent({ type: "system.reset", summary: "TODOS OS DADOS foram substituídos pelos dados de exemplo (botão Restaurar dados de exemplo)", data: { before: state } }); state = seedState(); saveState(); render(); toast("Dados restaurados."); }
    });
  };
}

// A busca encontra por nome, nº da reserva, telefone, e-mail, documento ou quarto
const onlyDigits = v => String(v || "").replace(/\D/g, "");
const plain = v => String(v || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
function reservationMatches(r, rawTerm) {
  const term = plain(rawTerm.trim());
  if (!term) return false;
  const room = getRoom(r.roomId);
  const text = plain([r.guestName, r.guestSurname, r.guestEmail, room && room.name, r.code].join(" "));
  if (text.includes(term)) return true;
  const digits = onlyDigits(term);
  return digits.length >= 3 && (onlyDigits(r.guestPhone).includes(digits) || onlyDigits(r.guestDocument).includes(digits));
}

// Re-renderiza só as classes de destaque e a lista de resultados, sem perder o foco do campo
function renderSearchOnly() {
  document.querySelectorAll(".bar[data-open-res]").forEach(el => {
    const r = findReservation(el.getAttribute("data-open-res"));
    if (!r) return;
    el.classList.remove("hl", "dim");
    if (searchTerm.trim()) el.classList.add(reservationMatches(r, searchTerm) ? "hl" : "dim");
  });
  renderSearchResults();
}

function renderSearchResults() {
  const box = document.getElementById("searchResults");
  if (!box) return;
  if (!searchTerm.trim()) { box.classList.add("hidden"); box.innerHTML = ""; return; }
  const found = state.reservations.filter(r => r.type !== "bloqueio" && reservationMatches(r, searchTerm))
    .sort((a, b) => b.checkIn.localeCompare(a.checkIn));
  const rows = found.slice(0, 8).map(r => {
    const room = getRoom(r.roomId), st = reservationStatus(r), bal = reservationBalance(r);
    const contact = [r.guestPhone, r.guestEmail, r.guestDocument ? "Doc. " + r.guestDocument : ""].filter(Boolean).map(esc).join(" · ");
    return `<div class="sr-item" data-sr-open="${esc(r.id)}">
      <div class="sr-top"><b>${esc(r.guestName)} ${esc(r.guestSurname)}</b><span class="sr-code">#${esc(r.code)}</span>
        <span class="pill ${statusPillClass(st)}">${statusLabel(st)}</span></div>
      <div class="sr-line">${esc(room ? room.name : "Quarto removido")} · ${fmtBRFull(r.checkIn)} → ${fmtBRFull(r.checkOut)} · ${reservationNights(r)} noite(s)</div>
      <div class="sr-line">${contact || "Sem telefone, e-mail ou documento cadastrado"}</div>
      <div class="sr-line">Total ${money(reservationTotal(r))} · ${bal > 0 ? `<span class="sr-owe">saldo ${money(bal)}</span>` : "quitado"}</div>
    </div>`;
  }).join("");
  box.innerHTML = found.length
    ? rows + (found.length > 8 ? `<div class="sr-more">+ ${found.length - 8} resultado(s). Refine a busca.</div>` : "")
    : `<div class="sr-more">Nenhum hóspede encontrado.</div>`;
  box.classList.remove("hidden");
  box.querySelectorAll("[data-sr-open]").forEach(el => {
    el.onmousedown = (e) => {
      e.preventDefault();
      const r = findReservation(el.getAttribute("data-sr-open"));
      if (!r) return;
      box.classList.add("hidden");
      const last = addDays(state.range.start, state.range.days - 1);
      if (r.checkIn < state.range.start || r.checkIn > last) { state.range.start = addDays(r.checkIn, -1); saveLocal(); render(); }
      openDetail(r.id);
    };
  });
}

/* ============================================================
   TOOLTIP (comentário e valores ao passar o mouse)
   ============================================================ */
function showBarTooltip(id, evt) {
  const r = findReservation(id);
  if (!r) return;
  const tip = document.getElementById("barTooltip");
  const isBlock = r.type === "bloqueio";
  let html = `<div class="tt-title">${isBlock ? "Bloqueio" : esc("#" + r.code + " — " + r.guestName + " " + (r.guestSurname || ""))}</div>`;
  if (r.observations) html += `<div class="tt-obs">"${esc(r.observations)}"</div>`;
  html += `<div class="tt-row"><span class="tt-k">Período</span><span>${fmtBR(r.checkIn)} — ${fmtBR(r.checkOut)}</span></div>`;
  if (!isBlock) {
    html += `<div class="tt-row"><span class="tt-k">Total</span><span>${money(reservationTotal(r))}</span></div>`;
    html += `<div class="tt-row"><span class="tt-k">Pago</span><span>${money(reservationPaid(r))}</span></div>`;
    const bal = reservationBalance(r);
    html += `<div class="tt-row"><span class="tt-k">Saldo</span><span>${bal > 0 ? money(bal) : "quitado"}</span></div>`;
  }
  tip.innerHTML = html;
  tip.classList.remove("hidden");
  positionTooltip(evt);
}
function positionTooltip(evt) {
  const tip = document.getElementById("barTooltip");
  if (tip.classList.contains("hidden")) return;
  const pad = 16;
  let x = evt.clientX + pad, y = evt.clientY + pad;
  const maxX = window.innerWidth - 280, maxY = window.innerHeight - 140;
  if (x > maxX) x = evt.clientX - 280 - 6;
  if (y > maxY) y = evt.clientY - 100;
  tip.style.left = x + "px";
  tip.style.top = y + "px";
}
function hideBarTooltip() {
  document.getElementById("barTooltip").classList.add("hidden");
}

/* ============================================================
   REALOCAÇÃO POR ARRASTAR (drag and drop) COM CONFIRMAÇÃO
   ============================================================ */
function clearDropHover() {
  document.querySelectorAll(".day-cell.drop-hover").forEach(el => el.classList.remove("drop-hover"));
}
document.addEventListener("dragend", clearDropHover);
document.addEventListener("drop", clearDropHover);

function handleReallocateDrop(resId, targetRoomId, targetDate) {
  const r = findReservation(resId);
  if (!r || !targetRoomId || !targetDate) return;
  const nights = reservationNights(r);
  const newCheckIn = targetDate;
  const newCheckOut = addDays(targetDate, nights);
  if (targetRoomId === r.roomId && newCheckIn === r.checkIn) return;
  if (!roomIsFree(targetRoomId, newCheckIn, newCheckOut, r.id)) { toast("Não é possível mover: quarto ocupado nesse período."); return; }
  const room = getRoom(targetRoomId);
  const who = r.type === "bloqueio" ? "o bloqueio" : `a reserva de <b>${esc(r.guestName)} ${esc(r.guestSurname)}</b>`;
  confirmModal({
    title: "Confirmar realocação",
    message: `Mover ${who} para <b>${esc(room.name)}</b>, período de <b>${fmtBRFull(newCheckIn)}</b> até <b>${fmtBRFull(newCheckOut)}</b> (${nights} noite(s))?`,
    confirmText: "Confirmar realocação",
    onConfirm: () => {
      r.roomId = targetRoomId; r.checkIn = newCheckIn; r.checkOut = newCheckOut;
      saveState(); render(); toast("Reserva realocada com sucesso.");
    }
  });
}

/* ============================================================
   MODAL genérico
   ============================================================ */
function showModal(html, sizeClass) {
  pendingSelection = null;
  const overlay = document.getElementById("modalOverlay");
  const content = document.getElementById("modalContent");
  content.className = "modal" + (sizeClass ? " " + sizeClass : "");
  content.innerHTML = html;
  overlay.classList.remove("hidden");
  modalLocked = false;
}
function hideModal() {
  if (modalLocked) return;
  document.getElementById("modalOverlay").classList.add("hidden");
  document.getElementById("modalContent").innerHTML = "";
}
document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-field")) { const b = document.getElementById("searchResults"); if (b) b.classList.add("hidden"); }
  if (e.target.id === "modalOverlay") hideModal();
  if (e.target.closest("[data-close-modal]")) hideModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    if (!document.getElementById("modalOverlay").classList.contains("hidden")) hideModal();
    else if (pendingSelection) { pendingSelection = null; render(); }
  }
});

/* ---------- Modal de confirmação reutilizável ---------- */
function confirmModal(opts) {
  const { title, message, confirmText = "Confirmar", cancelText = "Cancelar", danger = false, onConfirm } = opts;
  const html = `<div class="modal-head"><div><h3>${title}</h3></div><button class="modal-close" data-close-modal>${icon("x", 14)}</button></div>
    <div class="modal-body"><p style="margin:0;font-size:13.5px;line-height:1.6;color:var(--text);">${message}</p></div>
    <div class="modal-foot"><button class="btn" data-close-modal>${cancelText}</button><button class="btn ${danger ? "btn-danger" : "btn-primary"}" id="confirmYesBtn" style="${danger ? "background:var(--red-txt);color:#fff;" : ""}">${confirmText}</button></div>`;
  showModal(html, "narrow");
  document.getElementById("confirmYesBtn").onclick = () => { hideModal(); onConfirm(); };
}

/* ---------- Escolha de ação após selecionar período no mapa ---------- */
function openActionChooser(prefill) {
  const room = getRoom(prefill.roomId);
  const nights = daysBetween(prefill.checkIn, prefill.checkOut);
  const html = `<div class="modal-head">
    <div><h3>O que deseja fazer?</h3><div class="sub">${room ? esc(room.name) : ""} · ${fmtBRFull(prefill.checkIn)} — ${fmtBRFull(prefill.checkOut)} (${nights} noite${nights > 1 ? "s" : ""})</div></div>
    <button class="modal-close" data-close-modal>${icon("x", 14)}</button>
  </div>
  <div class="modal-body">
    <div class="action-choices">
      <div class="action-choice" id="chooseReserva"><div class="lb">Nova reserva</div><div class="ds">Hospedar um novo cliente neste período</div></div>
      <div class="action-choice" id="chooseBloqueio"><div class="lb">Bloqueio / manutenção</div><div class="ds">Deixar o quarto indisponível</div></div>
    </div>
  </div>`;
  showModal(html, "narrow");
  document.getElementById("chooseReserva").onclick = () => { hideModal(); openReservationForm(prefill); };
  document.getElementById("chooseBloqueio").onclick = () => { hideModal(); openReservationForm(prefill, true); };
}

/* ============================================================
   FORMULÁRIO: Nova Reserva / Editar Reserva / Bloqueio
   ============================================================ */
function openReservationForm(prefill, isBlock) {
  const editing = prefill && prefill.id ? prefill : null;
  const data = editing || prefill || {};
  const block = isBlock || (editing && editing.type === "bloqueio");

  const initialRoom = data.roomId ? getRoom(data.roomId) : null;
  const checkIn = data.checkIn || todayISO();
  const catId = data.categoryId || (initialRoom ? roomCatId(initialRoom, checkIn) : "");
  const checkOut = data.checkOut || addDays(checkIn, 1);
  const defaultPrice = data.pricePerNight != null ? data.pricePerNight : (initialRoom ? initialRoom.basePrice : 400);
  const defaultNights = Math.max(1, daysBetween(checkIn, checkOut));

  const title = block ? "Bloquear quarto" : (editing ? `Editar reserva #${editing.code}` : "Nova reserva");

  let html = `<div class="modal-head">
    <div><h3>${title}</h3><div class="sub">${block ? "O quarto ficará indisponível para reservas no período." : "Preencha os dados do hóspede e da hospedagem."}</div></div>
    <button class="modal-close" data-close-modal>${icon("x", 14)}</button>
  </div>
  <form id="resForm">
  <div class="modal-body">`;

  if (!block) {
    html += `<div class="section-title">Hóspede Responsável</div>
    <div class="form-grid">
      <div class="field"><label>Nome *</label><input type="text" name="guestName" required value="${esc(data.guestName || "")}"></div>
      <div class="field"><label>Sobrenome</label><input type="text" name="guestSurname" value="${esc(data.guestSurname || "")}"></div>
      <div class="field"><label>Telefone / WhatsApp</label><input type="text" name="guestPhone" value="${esc(data.guestPhone || "")}"></div>
      <div class="field"><label>E-mail</label><input type="email" name="guestEmail" value="${esc(data.guestEmail || "")}"></div>
      <div class="field"><label>Documento (CPF)</label><input type="text" name="guestDocument" value="${esc(data.guestDocument || "")}"></div>
      <div class="field"><label>Origem / Canal</label>
        <select name="channel">
          ${["Reserva Manual", "Telefone", "WhatsApp", "Site", "Booking.com", "Airbnb", "Indicação"].map(o => `<option ${data.channel === o ? "selected" : ""}>${o}</option>`).join("")}
        </select>
      </div>
    </div>`;
  } else {
    html += `<div class="section-title">Motivo do Bloqueio</div>
    <div class="form-grid"><div class="field span2"><label>Motivo</label><input type="text" name="guestName" value="${esc(data.observations || "Manutenção")}" placeholder="Ex: Manutenção, reforma, uso interno..."></div></div>`;
  }

  html += `<div class="section-title">Período e Acomodação</div>
  <div class="form-grid">
    <div class="field"><label>Check-in *</label><input type="date" name="checkIn" required value="${checkIn}"></div>
    <div class="field"><label>Check-out *</label><input type="date" name="checkOut" required value="${checkOut}"></div>
    <div class="field"><label>Categoria</label>
      <select name="categoryId" id="fCategoryId"></select>
      <small id="fPhaseHint"></small>
    </div>
    <div class="field"><label>Quarto *</label>
      <select name="roomId" id="fRoomId" required></select>
    </div>
    ${!block ? `<div class="field"><label>Adultos</label><input type="number" min="1" name="adults" value="${data.adults || 2}"></div>
    <div class="field"><label>Crianças</label><input type="number" min="0" name="children" value="${data.children || 0}"></div>
    <div class="field"><label>Camas extras</label><input type="number" min="0" name="extraBeds" id="fExtraBeds" value="${data.extraBeds || 0}"><small id="extraBedHint"></small></div>` : ""}
  </div>`;

  if (!block) {
    html += `<div class="section-title">Valores e Pagamento</div>
    <div class="form-grid">
      <div class="field"><label>Valor da diária (R$)</label><input type="number" min="0" step="0.01" name="pricePerNight" id="fPrice" value="${defaultPrice}"><small id="priceHint"></small></div>
      <div class="field"><label>Valor total das diárias (R$)</label><input type="number" min="0" step="0.01" id="fTotal" value="${+(defaultPrice * defaultNights).toFixed(2)}"><small>Preencha aqui para digitar o total em vez da diária</small></div>
      <div class="field"><label>Ajuste manual (R$)</label><input type="number" step="0.01" name="manualAdjustment" value="${data.manualAdjustment || 0}"><small>Negativo = desconto · Positivo = acréscimo</small></div>
      <div class="field"><label>Forma de pagamento</label>
        <select name="paymentMethod">
          ${["Pix", "Dinheiro", "Cartão de Crédito", "Cartão de Débito", "Transferência/Depósito", "Faturado Booking", "Faturado", "Cortesia", "Permuta"].map(o => `<option ${data.paymentMethod === o ? "selected" : ""}>${o}</option>`).join("")}
        </select>
      </div>
      <div class="field"><label>Status do pagamento</label>
        <select name="paymentStatus" id="fPayStatus">
          <option value="pendente" ${data.paymentStatus === "pendente" ? "selected" : ""}>Pendente</option>
          <option value="parcial" ${data.paymentStatus === "parcial" ? "selected" : ""}>Parcial (entrada)</option>
          <option value="pago" ${data.paymentStatus === "pago" ? "selected" : ""}>Pago integralmente</option>
        </select>
      </div>
      ${!editing ? `<div class="field" id="fEntradaWrap"><label>Valor pago agora (R$)</label><input type="number" min="0" step="0.01" name="entrada" value="0"></div>` : ""}
    </div>`;
  }

  html += `<div class="section-title">Observações</div>
  <div class="form-grid"><div class="field span2"><textarea name="observations" rows="3" placeholder="Observações internas sobre a reserva...">${block ? "" : esc(data.observations || "")}</textarea></div></div>`;

  html += `</div>
  <div class="modal-foot">
    <button type="button" class="btn" data-close-modal>Cancelar</button>
    <button type="submit" class="btn btn-primary">${editing ? "Salvar alterações" : (block ? "Bloquear" : "Criar reserva")}</button>
  </div>
  </form>`;

  showModal(html, false);

  let lastPhase = null;
  function refreshCategoryOptions() {
    const ci = document.querySelector('[name="checkIn"]').value;
    const ph = phaseAt(ci);
    const sel = document.getElementById("fCategoryId");
    if (ph === lastPhase) return;
    const keep = lastPhase === null ? catId : "";
    lastPhase = ph;
    sel.innerHTML = `<option value="">Todos os quartos</option>` +
      categoriesOfPhase(ph).map(c => `<option value="${c.id}" ${c.id === keep ? "selected" : ""}>${esc(c.name)}</option>`).join("");
    const hint = document.getElementById("fPhaseHint");
    if (hint) hint.textContent = TROCA_DE_TIPOS ? `${PHASE_LABEL[ph]} (${phaseRangeText(ph)})` : "";
  }
  function refreshRoomOptions(autoFillPrice) {
    refreshCategoryOptions();
    const catSel = document.getElementById("fCategoryId").value;
    const roomSel = document.getElementById("fRoomId");
    const ci = document.querySelector('[name="checkIn"]').value;
    const co = document.querySelector('[name="checkOut"]').value;
    const rooms = catSel ? state.rooms.filter(r => roomCatId(r, ci) === catSel) : state.rooms;
    const preferredRoom = data.roomId;
    roomSel.innerHTML = rooms.map(r => {
      const free = roomIsFree(r.id, ci, co, editing ? editing.id : null);
      const selected = r.id === preferredRoom ? "selected" : "";
      return `<option value="${r.id}" ${selected} ${!free ? "disabled" : ""}>${esc(r.name)}${!free ? " — ocupado no período" : ""}</option>`;
    }).join("");
    syncRoomDependentFields(autoFillPrice);
  }
  function syncRoomDependentFields(autoFillPrice) {
    const roomSel = document.getElementById("fRoomId");
    const room = getRoom(roomSel.value);
    if (!block) {
      const hint = document.getElementById("extraBedHint");
      if (hint) hint.textContent = room ? `Taxa: ${money(room.extraBedFee)} por cama/noite` : "";
      if (autoFillPrice && !editing && room) {
        document.getElementById("fPrice").value = room.basePrice;
        syncTotalFromPrice();
      }
    }
  }
  document.getElementById("fCategoryId").onchange = () => refreshRoomOptions(true);
  document.getElementById("fRoomId").onchange = () => syncRoomDependentFields(true);
  document.querySelector('[name="checkIn"]').onchange = () => { refreshRoomOptions(false); syncTotalFromPrice(); };
  document.querySelector('[name="checkOut"]').onchange = () => { refreshRoomOptions(false); syncTotalFromPrice(); };
  refreshRoomOptions(false);

  function getFormNights() {
    const ci = document.querySelector('[name="checkIn"]').value;
    const co = document.querySelector('[name="checkOut"]').value;
    if (!ci || !co || co <= ci) return 1;
    return Math.max(1, daysBetween(ci, co));
  }
  function syncTotalFromPrice() {
    const fTotal = document.getElementById("fTotal");
    const fPrice = document.getElementById("fPrice");
    if (!fTotal || !fPrice) return;
    const nights = getFormNights();
    fTotal.value = (+fPrice.value * nights).toFixed(2);
    const hint = document.getElementById("priceHint");
    if (hint) hint.textContent = nights > 1 ? `× ${nights} noites` : "";
  }
  function syncPriceFromTotal() {
    const fTotal = document.getElementById("fTotal");
    const fPrice = document.getElementById("fPrice");
    if (!fTotal || !fPrice) return;
    const nights = getFormNights();
    fPrice.value = (+fTotal.value / nights).toFixed(2);
    const hint = document.getElementById("priceHint");
    if (hint) hint.textContent = nights > 1 ? `× ${nights} noites` : "";
  }
  if (!block) {
    document.getElementById("fPrice").oninput = syncTotalFromPrice;
    document.getElementById("fTotal").oninput = syncPriceFromTotal;
    syncTotalFromPrice();
  }

  if (!block) {
    const payStatus = document.getElementById("fPayStatus");
    const entradaWrap = document.getElementById("fEntradaWrap");
    if (entradaWrap) {
      function syncEntrada() { entradaWrap.style.display = payStatus.value === "pendente" ? "none" : ""; }
      payStatus.onchange = syncEntrada; syncEntrada();
    }
  }

  document.getElementById("resForm").onsubmit = (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const roomId = fd.get("roomId");
    const checkInV = fd.get("checkIn");
    const checkOutV = fd.get("checkOut");
    if (!roomId) { toast("Selecione um quarto disponível."); return; }
    if (checkOutV <= checkInV) { toast("A data de check-out deve ser após o check-in."); return; }
    if (!roomIsFree(roomId, checkInV, checkOutV, editing ? editing.id : null)) { toast("Este quarto já está ocupado nesse período."); return; }

    if (block) {
      if (editing) {
        Object.assign(editing, { roomId, checkIn: checkInV, checkOut: checkOutV, observations: fd.get("guestName") || "Bloqueado" });
      } else {
        state.reservations.push({
          id: uid("res"), type: "bloqueio", code: state.nextCode++, roomId,
          guestName: "Manutenção", guestSurname: "", guestPhone: "", guestEmail: "", guestDocument: "",
          checkIn: checkInV, checkOut: checkOutV, adults: 0, children: 0, extraBeds: 0, pricePerNight: 0, manualAdjustment: 0,
          paymentMethod: "-", paymentStatus: "pago", channel: "-", observations: fd.get("guestName") || "Bloqueado",
          charges: [], payments: [], checkinAt: null, checkoutAt: null,
        });
      }
      saveState(); hideModal(); render(); toast(editing ? "Bloqueio atualizado." : "Quarto bloqueado.");
      return;
    }

    const payload = {
      type: "reserva",
      roomId, checkIn: checkInV, checkOut: checkOutV,
      guestName: fd.get("guestName"), guestSurname: fd.get("guestSurname"),
      guestPhone: fd.get("guestPhone"), guestEmail: fd.get("guestEmail"), guestDocument: fd.get("guestDocument"),
      channel: fd.get("channel"),
      adults: +fd.get("adults") || 1, children: +fd.get("children") || 0, extraBeds: +fd.get("extraBeds") || 0,
      pricePerNight: +fd.get("pricePerNight") || 0,
      manualAdjustment: +fd.get("manualAdjustment") || 0,
      paymentMethod: fd.get("paymentMethod"),
      paymentStatus: fd.get("paymentStatus"),
      observations: fd.get("observations"),
    };

    if (editing) {
      Object.assign(editing, payload);
      saveState(); hideModal(); render(); toast("Reserva atualizada.");
      openDetail(editing.id);
    } else {
      const nr = Object.assign({
        id: uid("res"), code: state.nextCode++, charges: [], payments: [], checkinAt: null, checkoutAt: null,
      }, payload);
      const entrada = +fd.get("entrada") || 0;
      if (entrada > 0) {
        nr.payments.push({ id: uid("pay"), amount: entrada, method: payload.paymentMethod, date: todayISO() });
      }
      state.reservations.push(nr);
      saveState(); hideModal(); render(); toast(`Reserva #${nr.code} criada com sucesso.`);
    }
  };
}

/* ============================================================
   DETALHE DA RESERVA
   ============================================================ */
function openDetail(id) {
  const r = findReservation(id);
  if (!r) return;
  const room = getRoom(r.roomId);
  const cat = roomCategoryAt(room, r.checkIn);
  const status = reservationStatus(r);
  const isBlock = r.type === "bloqueio";
  const paid = reservationPaid(r), bal = reservationBalance(r);
  const extraBedTotal = reservationExtraBedTotal(r);

  let html = `<div class="modal-head">
    <div><h3>${isBlock ? "Bloqueio" : esc(r.guestName + " " + (r.guestSurname || ""))}</h3>
    <div class="sub">${isBlock ? "" : "Reserva #" + r.code + " · "}${room ? esc(room.name) : "-"} ${cat ? "· " + esc(cat.name) : ""}</div></div>
    <button class="modal-close" data-close-modal>${icon("x", 14)}</button>
  </div>
  <div class="modal-body">
    <span class="pill ${statusPillClass(status)}">${statusLabel(status)}</span>
    ${!isBlock && bal > 0 ? `<span class="pill pill-amber" style="margin-left:6px;">Saldo a receber: ${money(bal)}</span>` : ""}
    ${!isBlock && bal <= 0 ? `<span class="pill pill-green" style="margin-left:6px;">Pagamento em dia</span>` : ""}

    <div class="detail-grid" style="margin-top:18px;">
      <div class="detail-item"><div class="k">Check-in</div><div class="v">${fmtBRFull(r.checkIn)}${r.checkinAt ? " · feito às " + r.checkinAt.split("T")[1] : ""}</div></div>
      <div class="detail-item"><div class="k">Check-out</div><div class="v">${fmtBRFull(r.checkOut)}${r.checkoutAt ? " · feito às " + r.checkoutAt.split("T")[1] : ""}</div></div>
      <div class="detail-item"><div class="k">Noites</div><div class="v">${reservationNights(r)}</div></div>
      <div class="detail-item"><div class="k">Acomodação</div><div class="v">${room ? esc(room.name) : "-"}</div></div>
      ${!isBlock ? `
      <div class="detail-item"><div class="k">Hóspedes</div><div class="v">${r.adults} adulto(s), ${r.children} criança(s)${r.extraBeds ? `, ${r.extraBeds} cama(s) extra` : ""}</div></div>
      <div class="detail-item"><div class="k">Telefone</div><div class="v">${esc(r.guestPhone || "-")}</div></div>
      <div class="detail-item"><div class="k">E-mail</div><div class="v">${esc(r.guestEmail || "-")}</div></div>
      <div class="detail-item"><div class="k">Documento</div><div class="v">${esc(r.guestDocument || "-")}</div></div>
      <div class="detail-item"><div class="k">Canal</div><div class="v">${esc(r.channel || "-")}</div></div>
      <div class="detail-item"><div class="k">Forma de pagamento</div><div class="v">${esc(r.paymentMethod || "-")}</div></div>
      ` : ""}
    </div>

    ${r.observations ? `<div class="section-title">Observações</div><p style="margin:0;color:var(--text);">${esc(r.observations)}</p>` : ""}

    ${!isBlock ? `<div class="summary-box">
      <div><div class="k">Diárias</div><div class="v">${money(reservationRoomTotal(r))}</div></div>
      <div><div class="k">Consumo</div><div class="v">${money(reservationChargesTotal(r))}</div></div>
      <div><div class="k">Total Pago</div><div class="v pos">${money(paid)}</div></div>
      <div><div class="k">Saldo</div><div class="v ${bal > 0 ? "neg" : "pos"}">${money(bal)}</div></div>
    </div>
    <div class="summary-extra">
      ${extraBedTotal ? `<span>Cama extra: <b>${money(extraBedTotal)}</b></span>` : ""}
      ${r.manualAdjustment ? `<span>Ajuste manual: <b>${money(r.manualAdjustment)}</b></span>` : ""}
      <span>Total geral: <b>${money(reservationTotal(r))}</b></span>
    </div>` : ""}

    <div class="action-row">
      ${!isBlock && status === "reservado" ? `<button class="btn btn-primary" data-act="checkin">${icon("check", 14)} Fazer check-in</button>` : ""}
      ${!isBlock && status === "em_casa" ? `<button class="btn btn-primary" data-act="checkout">${icon("check", 14)} Fazer check-out</button>` : ""}
      ${!isBlock && status === "saiu" ? `<button class="btn btn-primary" data-act="conta">${icon("receipt", 14)} Conta / lançar consumo</button>` : ""}
      ${!isBlock && status !== "saiu" ? `<button class="btn" data-act="conta">${icon("receipt", 14)} Conta</button>` : ""}
      ${!isBlock && status === "em_casa" ? `<button class="btn" data-act="revertcheckin">${icon("undo", 14)} Reverter check-in</button>` : ""}
      ${!isBlock && status === "saiu" ? `<button class="btn" data-act="revert">${icon("undo", 14)} Reverter check-out</button>` : ""}
      <button class="btn" data-act="edit">${icon("pencil", 14)} Editar</button>
      ${!isBlock ? `<button class="btn" data-act="realocar">${icon("arrows", 14)} Realocar</button>` : ""}
      ${!isBlock ? `<button class="btn" data-act="voucher">${icon("fileText", 14)} Gerar voucher</button>` : ""}
      <span class="spacer"></span>
      <button class="btn btn-danger" data-act="remover">${icon("trash", 14)} Remover</button>
    </div>
  </div>`;

  showModal(html, false);

  document.querySelector('[data-act="checkin"]')?.addEventListener("click", () => { doCheckin(r.id); hideModal(); });
  document.querySelector('[data-act="checkout"]')?.addEventListener("click", () => { hideModal(); openConta(r.id); });
  document.querySelector('[data-act="conta"]')?.addEventListener("click", () => { hideModal(); openConta(r.id); });
  document.querySelector('[data-act="revert"]')?.addEventListener("click", () => { doRevertCheckout(r.id); });
  document.querySelector('[data-act="revertcheckin"]')?.addEventListener("click", () => { doRevertCheckin(r.id); });
  document.querySelector('[data-act="edit"]')?.addEventListener("click", () => { hideModal(); openReservationForm(r); });
  document.querySelector('[data-act="realocar"]')?.addEventListener("click", () => { hideModal(); openReservationForm(r); });
  document.querySelector('[data-act="voucher"]')?.addEventListener("click", () => { hideModal(); openVoucher(r.id); });
  document.querySelector('[data-act="remover"]')?.addEventListener("click", () => {
    confirmModal({
      title: "Remover",
      message: `Remover ${isBlock ? "este bloqueio" : "a reserva #" + r.code} permanentemente? Esta ação não pode ser desfeita.`,
      danger: true,
      onConfirm: () => {
        state.reservations = state.reservations.filter(x => x.id !== r.id);
        saveState(); render(); toast("Removido.");
      }
    });
  });
}

function doCheckin(id) {
  const r = findReservation(id);
  if (!r) return;
  r.checkinAt = todayISO() + "T" + new Date().toTimeString().slice(0, 5);
  saveState(); render(); toast(`Check-in de ${r.guestName} realizado.`);
}
function doRevertCheckin(id) {
  const r = findReservation(id);
  if (!r) return;
  confirmModal({
    title: "Reverter check-in",
    message: `Desfazer o check-in de <b>${esc(r.guestName)} ${esc(r.guestSurname)}</b>? O status voltará para "Reservado".`,
    confirmText: "Reverter check-in",
    onConfirm: () => {
      r.checkinAt = null;
      saveState(); render(); toast(`Check-in de ${r.guestName} revertido.`);
    }
  });
}
function doRevertCheckout(id) {
  const r = findReservation(id);
  if (!r) return;
  confirmModal({
    title: "Reverter check-out",
    message: `Reabrir a estadia de <b>${esc(r.guestName)} ${esc(r.guestSurname)}</b>? O status voltará para "Em Casa".`,
    confirmText: "Reverter check-out",
    onConfirm: () => {
      r.checkoutAt = null;
      saveState(); render(); toast(`Check-out de ${r.guestName} revertido.`);
    }
  });
}

/* ============================================================
   VOUCHER DE RESERVA
   ============================================================ */
function voucherRulesHtml() {
  return `
    <p style="margin-top:0;">É com grande alegria que confirmamos a sua reserva na Pousada Villa Verde. Estamos ansiosos para recebê-los e proporcionar uma estadia confortável, tranquila e memorável na Serra do Cipó.</p>

    <div class="voucher-alert">ATENÇÃO: É obrigatório apresentar documentos de todos os hóspedes no momento do check-in. Em caso de crianças desacompanhadas dos pais, favor apresentar a autorização dos pais ou responsáveis.</div>

    <p>Para garantir que sua experiência seja ainda mais agradável, solicitamos, por gentileza, que nos informe com antecedência caso haja alguma alergia ou restrição alimentar por intolerância ou deficiência, para que possamos atendê-lo da melhor forma possível no café da manhã.</p>

    <p>A seguir, apresentamos as regras de funcionamento e informações importantes, elaboradas para assegurar o bem-estar e a boa convivência de todos os hóspedes.</p>

    <div class="voucher-h3">Regras de Funcionamento Pousada Villa Verde</div>

    <div class="voucher-h4">Café da Manhã</div>
    <ul>
      <li>Servido no estilo buffet self-service, no salão das 08:00 às 10:00.</li>
      <li>Não é permitido comparecer sem camisa ou apenas com roupas de banho.</li>
      <li>Não é permitido levar utensílios para as suítes ou para a área da piscina.</li>
    </ul>

    <div class="voucher-h4">Frigobar</div>
    <ul>
      <li>O frigobar encontra-se vazio; solicite o abastecimento na recepção.</li>
      <li>Tudo o que for consumido da pousada será cobrado no check-out. Fique à vontade para abastecer com suas próprias bebidas e snacks, se preferir!</li>
    </ul>

    <div class="voucher-h4">Check-in e Check-out</div>
    <ul>
      <li>Check-in a partir das 14:00 (avise a recepção caso vá chegar após as 22h).</li>
      <li>Check-out até as 12:00. Após esse horário, há cobrança por hora excedente (consulte na recepção). Sujeito a multa em caso de atrasos.</li>
      <li>Entregue as chaves na recepção para conferência.</li>
    </ul>

    <div class="voucher-h4">Silêncio</div>
    <ul>
      <li>Mantenha a tranquilidade, especialmente após as 22:00.</li>
      <li>Silêncio absoluto entre as 22:00 e as 08:00.</li>
      <li>Proibido som nas áreas da pousada.</li>
    </ul>

    <div class="voucher-h4">Proibições</div>
    <ul>
      <li>Não utilizar churrasqueiras elétricas, grill, air fryer ou panelas elétricas nas suítes.</li>
      <li>Fumar apenas nas áreas externas, sujeito à multa.</li>
      <li>Não aceitamos pets; não é permitida a entrada de animais de qualquer porte.</li>
      <li>Proibido fazer churrasco na Pousada.</li>
      <li>Por motivos de segurança, e em conformidade com recomendações do Corpo de Bombeiros e normas de prevenção de acidentes, não é permitida a hospedagem de menores de 18 anos, em qualquer idade, nas suítes equipadas com hidromassagem.</li>
    </ul>

    <div class="voucher-h4">Manutenção</div>
    <ul>
      <li>A manutenção é feita diariamente, mediante solicitação na recepção até as 12:00h.</li>
      <li>A troca de roupa de cama é feita na terceira diária (solicite se desejar antes).</li>
      <li>Organize os objetos pessoais e não deixe toalhas no chão.</li>
    </ul>

    <div class="voucher-h4">Segurança e Economia</div>
    <ul>
      <li>A pousada não se responsabiliza por objetos pessoais deixados nas áreas comuns ou suítes.</li>
      <li>Verifique se a TV, o ar-condicionado (ou o ventilador, no quarto sem ar-condicionado) e as luzes estão desligados, e se as torneiras estão bem fechadas ao sair.</li>
    </ul>

    <p>Toalhas e roupas de cama manchadas ou danificadas serão cobradas:</p>
    <table class="voucher-price">
      <thead><tr><th>Item</th><th>Valor</th></tr></thead>
      <tbody>
        <tr><td>Toalha de banho</td><td>R$ 35,00</td></tr>
        <tr><td>Toalha de rosto</td><td>R$ 20,00</td></tr>
        <tr><td>Lençol/virol casal</td><td>R$ 80,00</td></tr>
        <tr><td>Lençol/virol solteiro</td><td>R$ 60,00</td></tr>
        <tr><td>Fronha</td><td>R$ 15,00</td></tr>
        <tr><td>Edredom/manta</td><td>R$ 180,00</td></tr>
        <tr><td>Chave e chaveiro danificados ou perdidos</td><td>R$ 25,00</td></tr>
      </tbody>
    </table>
    <div class="voucher-note">(valores de referência — confirme ou ajuste conforme a política da Villa Verde)</div>

    <div class="voucher-h4">Horários de Funcionamento</div>
    <ul>
      <li>Café da manhã: 08:00 às 10:00.</li>
      <li>Restaurante: sexta a domingo e feriados, das 11:00 às 19:00.</li>
      <li>Piscina aquecida (área comum): 09:00 às 21:00.</li>
      <li>Sauna: 17:00 às 20:00 (gentileza solicitar na recepção).</li>
      <li>Não usar bronzeador, cremes de cabelo ou descolorantes antes de entrar na piscina.</li>
      <li>Proibido copos/objetos de vidro e alimentos na área da piscina.</li>
    </ul>

    <div class="voucher-h4">Wi-Fi</div>
    <div class="voucher-wifi">Senha: <b>(definir)</b></div>

    <div class="voucher-h3">Políticas de Cancelamento e Reagendamento</div>

    <div class="voucher-h4">Política de Cancelamento</div>
    <p>Cancelamentos com reembolso integral são permitidos até 7 dias após a efetivação da reserva, conforme o Art. 49 do Código de Defesa do Consumidor. Após esse prazo, não haverá reembolso nem concessão de créditos.</p>
    <p>Para reservas feitas com menos de 7 dias de antecedência, porém com no mínimo 24 horas desde a realização, concedemos 50% de estorno do valor da hospedagem. Caso o sinal pago não seja equivalente a 50% do valor total, o sinal fica retido e não cobraremos o restante.</p>
    <p>Reservas feitas com menos de 24 horas de antecedência do horário de check-in não são reembolsáveis, e o pagamento fica retido.</p>
    <p>Em caso de no-show (não comparecimento sem aviso prévio), o valor pago não será devolvido. Casos de força maior (doença grave, falecimento, desastres naturais) poderão ser analisados mediante comprovação documental.</p>
    <p>Após a realização do check-in e o início da hospedagem, qualquer solicitação de cancelamento das diárias remanescentes será tratada apenas como cancelamento da reserva. Nesses casos, não haverá concessão de reembolso, crédito para utilização futura, reagendamento ou qualquer outra forma de compensação financeira, independentemente do motivo da solicitação.</p>

    <div class="voucher-h4">Política de Reagendamento</div>
    <p>Reagendamentos são permitidos sem custo, com aviso prévio de ao menos 7 dias da data original do check-in. Com menos de 7 dias de antecedência, será cobrada uma taxa de R$ 150, válida para remarcação em até 90 dias.</p>
    <p>O reagendamento será realizado com base na tarifa vigente para a nova data escolhida. Caso a reserva original tenha sido realizada com cupom de desconto, promoção ou tarifa promocional, essas condições não serão mantidas na remarcação. Será aplicado o valor vigente no período da nova reserva.</p>
    <p>O reagendamento não reinicia nem altera a política de cancelamento da reserva. O prazo para cancelamento permanece vinculado à data da compra original, não sendo concedido um novo período de 7 dias em razão da remarcação.</p>
    <p>Caso o hóspede não possa comparecer na data remarcada ou entrar em contato para um novo reagendamento, a reserva será considerada no-show, sem direito a novo reagendamento, concessão de créditos, reembolso ou qualquer outra compensação.</p>
    <p>Caso a tarifa vigente da nova data seja inferior ao valor originalmente pago pela reserva, não haverá devolução da diferença. O valor já pago será considerado integralmente utilizado para a reserva remarcada, não gerando direito a reembolso, crédito ou saldo para utilização futura.</p>
    <p>A acomodação reservada está sujeita a alteração pela pousada, conforme necessidade operacional e disponibilidade, desde que a nova acomodação seja compatível com a quantidade de hóspedes da reserva e mantenha padrão equivalente ou superior ao contratado.</p>
    <p>Reservas realizadas para um número de hóspedes inferior à capacidade máxima da acomodação não garantem a permanência naquela categoria específica, não sendo devida qualquer compensação, desconto, crédito ou reembolso em razão dessa alteração.</p>
    <p>Somente uma remarcação será permitida por reserva.</p>

    <div class="voucher-declaration">Ao confirmar a reserva, o cliente declara estar ciente e de acordo com estas políticas.</div>
  `;
}

function openVoucher(id) {
  const r = findReservation(id);
  if (!r || r.type === "bloqueio") return;
  const room = getRoom(r.roomId);
  const cat = roomCategoryAt(room, r.checkIn);

  const html = `<div class="modal-head">
    <div><h3>Voucher de Reserva</h3><div class="sub">${esc(state.property.name)} · Reserva #${r.code}</div></div>
    <button class="modal-close" data-close-modal>${icon("x", 14)}</button>
  </div>
  <div class="modal-body">
    <div class="voucher-doc">
      <img src="Logo.png" alt="Villa Verde" class="voucher-logo">
      <p style="margin-top:0;">Prezado(a) <b>${esc(r.guestName)} ${esc(r.guestSurname || "")}</b>,</p>

      <div class="detail-grid" style="margin:14px 0 18px;">
        <div class="detail-item"><div class="k">Reserva</div><div class="v">#${r.code}</div></div>
        <div class="detail-item"><div class="k">Acomodação</div><div class="v">${room ? esc(room.name) : "-"} ${cat ? "· " + esc(cat.name) : ""}</div></div>
        <div class="detail-item"><div class="k">Check-in</div><div class="v">${fmtBRFull(r.checkIn)} · a partir das 14:00</div></div>
        <div class="detail-item"><div class="k">Check-out</div><div class="v">${fmtBRFull(r.checkOut)} · até as 12:00</div></div>
        <div class="detail-item"><div class="k">Hóspedes</div><div class="v">${r.adults} adulto(s), ${r.children} criança(s)</div></div>
        <div class="detail-item"><div class="k">Valor total</div><div class="v">${money(reservationTotal(r))}</div></div>
      </div>

      ${voucherRulesHtml()}
    </div>
  </div>
  <div class="modal-foot">
    <div class="left">
      <button class="btn btn-icon" id="btnImprimirVoucher" title="Imprimir">${icon("printer", 15)}</button>
      <button class="btn btn-primary" id="btnBaixarVoucher">${icon("download", 14)} Baixar PDF</button>
    </div>
    <button class="btn" data-close-modal>Fechar</button>
  </div>`;

  showModal(html, "wide");
  document.getElementById("btnImprimirVoucher").onclick = () => window.print();
  document.getElementById("btnBaixarVoucher").onclick = (e) => {
    const el = document.querySelector(".voucher-doc");
    if (!el || typeof window.html2pdf !== "function") {
      toast("Gerador de PDF indisponível no momento — tente Imprimir > Salvar como PDF.");
      return;
    }
    const btn = e.currentTarget;
    const originalLabel = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = "Gerando PDF...";
    const guestSlug = (r.guestName + "-" + (r.guestSurname || "")).trim().replace(/\s+/g, "-");
    const filename = `Voucher-VillaVerde-${r.code}-${guestSlug}.pdf`;
    // corrige espaço em branco no início do PDF causado pela posição de rolagem da página
    const scrollX = window.scrollX, scrollY = window.scrollY;
    window.scrollTo(0, 0);
    window.html2pdf()
      .set({
        margin: [12, 12, 16, 12],
        filename,
        image: { type: "jpeg", quality: 0.98 },
        html2canvas: { scale: 2, useCORS: true, backgroundColor: "#ffffff", scrollX: 0, scrollY: 0 },
        jsPDF: { unit: "mm", format: "a4", orientation: "portrait" },
        pagebreak: { mode: ["css"] },
      })
      .from(el)
      .save()
      .then(() => { btn.disabled = false; btn.innerHTML = originalLabel; window.scrollTo(scrollX, scrollY); })
      .catch(() => {
        btn.disabled = false; btn.innerHTML = originalLabel;
        window.scrollTo(scrollX, scrollY);
        toast("Não foi possível gerar o PDF. Tente Imprimir > Salvar como PDF.");
      });
  };
}

/* ============================================================
   CONTA (consumo / fechamento) — pode ser usada antes ou depois do check-out
   ============================================================ */
function openConta(id) {
  const r = findReservation(id);
  if (!r || r.type === "bloqueio") return;

  function bodyHtml() {
    const room = getRoom(r.roomId);
    const status = reservationStatus(r);
    const total = reservationTotal(r), paid = reservationPaid(r), bal = reservationBalance(r);
    const extraBedTotal = reservationExtraBedTotal(r);
    let h = `<div class="modal-head">
      <div><h3>Conta — ${esc(r.guestName)} ${esc(r.guestSurname || "")}</h3><div class="sub">${room ? esc(room.name) : "-"} · Reserva #${r.code} ${status === "saiu" ? "· já com check-out feito" : ""}</div></div>
      <button class="modal-close" data-close-modal>${icon("x", 14)}</button>
    </div>
    <div class="modal-body">
      ${status === "saiu" ? `<div class="pill pill-gray" style="margin-bottom:14px;">Hóspede já fez check-out — você ainda pode lançar consumo e registrar pagamentos.</div>` : ""}
      <div class="section-title">Adicionar item rápido</div>
      <div class="catalog">
        ${state.catalog.map(c => `<div class="catalog-item" data-add-catalog="${c.id}"><div class="nm">${esc(c.name)}</div><div class="pr">${money(c.price)}</div></div>`).join("")}
      </div>

      <form id="formCustomCharge" style="display:flex;gap:8px;align-items:flex-end;margin-bottom:16px;">
        <div class="field" style="flex:2;"><label>Item avulso</label><input type="text" name="name" placeholder="Descrição do item"></div>
        <div class="field" style="flex:1;"><label>Qtd</label><input type="number" name="qty" value="1" min="1"></div>
        <div class="field" style="flex:1;"><label>Preço (R$)</label><input type="number" name="price" step="0.01" min="0" value="0"></div>
        <button type="submit" class="btn btn-sm">Adicionar</button>
      </form>

      <div class="section-title">Itens da Conta</div>
      <table class="charges">
        <thead><tr><th>Item</th><th>Qtd</th><th>Preço</th><th>Subtotal</th><th></th></tr></thead>
        <tbody>
          <tr><td>Diárias (${reservationNights(r)} noite(s) × ${money(r.pricePerNight)})</td><td>-</td><td>-</td><td>${money(reservationRoomTotal(r))}</td><td></td></tr>
          ${extraBedTotal ? `<tr><td>Cama extra (${r.extraBeds} × ${reservationNights(r)} noite(s))</td><td>-</td><td>-</td><td>${money(extraBedTotal)}</td><td></td></tr>` : ""}
          ${r.manualAdjustment ? `<tr><td>Ajuste manual</td><td>-</td><td>-</td><td>${money(r.manualAdjustment)}</td><td></td></tr>` : ""}
          ${(r.charges || []).map(c => `<tr>
            <td>${esc(c.name)}</td>
            <td><div class="qty-ctrl"><button type="button" data-dec="${c.id}">−</button>${c.qty}<button type="button" data-inc="${c.id}">+</button></div></td>
            <td>${money(c.price)}</td><td>${money(c.qty * c.price)}</td>
            <td><button type="button" class="btn btn-icon" data-del-charge="${c.id}">${icon("x", 12)}</button></td>
          </tr>`).join("")}
        </tbody>
      </table>

      <div class="summary-box">
        <div><div class="k">Total Geral</div><div class="v">${money(total)}</div></div>
        <div><div class="k">Total Pago</div><div class="v pos">${money(paid)}</div></div>
        <div><div class="k">Saldo a Receber</div><div class="v ${bal > 0 ? "neg" : "pos"}">${money(bal)}</div></div>
        <div><div class="k">Status</div><div class="v">${bal <= 0 ? "Quitado" : "Pendente"}</div></div>
      </div>

      <div class="section-title">Pagamentos Registrados</div>
      ${(r.payments || []).length ? `<table class="charges">
        <thead><tr><th>Data</th><th>Forma</th><th>Valor</th><th>Status</th><th></th></tr></thead>
        <tbody>
          ${[...r.payments].reverse().map(p => `<tr style="${p.estornado ? "opacity:.55;" : ""}">
            <td>${fmtBRFull(p.date)}</td>
            <td>${esc(p.method)}</td>
            <td style="${p.estornado ? "text-decoration:line-through;" : ""}">${money(p.amount)}</td>
            <td>${p.estornado ? `<span class="pill pill-gray">Estornado</span>` : `<span class="pill pill-green">Válido</span>`}</td>
            <td>${!p.estornado ? `<button type="button" class="btn btn-sm" data-estornar-pay="${p.id}">${icon("undo", 12)} Estornar</button>` : ""}</td>
          </tr>`).join("")}
        </tbody>
      </table>` : `<p style="color:var(--text-light);font-size:12.5px;margin:0 0 4px;">Nenhum pagamento registrado ainda.</p>`}

      <div class="section-title">Registrar Pagamento</div>
      <form id="formPayment" style="display:flex;gap:8px;align-items:flex-end;">
        <div class="field" style="flex:1;"><label>Valor (R$)</label><input type="number" name="amount" step="0.01" min="0" value="${bal > 0 ? bal.toFixed(2) : ""}"></div>
        <div class="field" style="flex:1;"><label>Forma de pagamento</label>
          <select name="method">${["Pix", "Dinheiro", "Cartão de Crédito", "Cartão de Débito", "Transferência/Depósito", "Faturado Booking"].map(o => `<option>${o}</option>`).join("")}</select>
        </div>
        <button type="submit" class="btn btn-primary btn-sm">Registrar Pagamento</button>
      </form>
    </div>
    <div class="modal-foot">
      <div class="left">
        <button class="btn btn-icon" id="btnImprimirConta" title="Imprimir">${icon("printer", 15)}</button>
        ${status === "saiu" ? `<button class="btn btn-icon" id="btnRevertHere" title="Reverter check-out">${icon("undo", 15)}</button>` : ""}
      </div>
      <button class="btn" data-close-modal>Fechar</button>
      ${status === "em_casa" ? `<button class="btn btn-primary" id="btnFecharConta">Fechar conta e efetuar check-out</button>` : ""}
    </div>`;
    return h;
  }

  function mount() {
    showModal(bodyHtml(), true);

    document.querySelectorAll("[data-add-catalog]").forEach(el => {
      el.onclick = () => {
        const item = state.catalog.find(p => p.id === el.getAttribute("data-add-catalog"));
        if (!item) return;
        const existing = r.charges.find(c => c.name === item.name && c.price === item.price);
        if (existing) existing.qty += 1;
        else r.charges.push({ id: uid("ch"), name: item.name, qty: 1, price: item.price });
        saveState(); mount();
      };
    });
    document.querySelectorAll("[data-inc]").forEach(el => {
      el.onclick = () => { const c = r.charges.find(x => x.id === el.getAttribute("data-inc")); if (c) c.qty++; saveState(); mount(); };
    });
    document.querySelectorAll("[data-dec]").forEach(el => {
      el.onclick = () => {
        const c = r.charges.find(x => x.id === el.getAttribute("data-dec"));
        if (c) { c.qty--; if (c.qty <= 0) r.charges = r.charges.filter(x => x.id !== c.id); }
        saveState(); mount();
      };
    });
    document.querySelectorAll("[data-del-charge]").forEach(el => {
      el.onclick = () => { r.charges = r.charges.filter(x => x.id !== el.getAttribute("data-del-charge")); saveState(); mount(); };
    });
    document.getElementById("formCustomCharge").onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const name = fd.get("name").trim();
      const qty = +fd.get("qty") || 1;
      const price = +fd.get("price") || 0;
      if (!name) { toast("Informe a descrição do item."); return; }
      r.charges.push({ id: uid("ch"), name, qty, price });
      saveState(); mount();
    };
    document.getElementById("formPayment").onsubmit = (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const amount = +fd.get("amount") || 0;
      if (amount <= 0) { toast("Informe um valor válido."); return; }
      r.payments.push({ id: uid("pay"), amount, method: fd.get("method"), date: todayISO(), estornado: false });
      if (reservationBalance(r) <= 0) r.paymentStatus = "pago"; else r.paymentStatus = "parcial";
      saveState(); mount(); toast("Pagamento registrado.");
    };
    document.querySelectorAll("[data-estornar-pay]").forEach(el => {
      el.onclick = () => {
        const pay = (r.payments || []).find(p => p.id === el.getAttribute("data-estornar-pay"));
        if (!pay) return;
        confirmModal({
          title: "Estornar pagamento",
          message: `Estornar o pagamento de <b>${money(pay.amount)}</b> (${esc(pay.method)}, ${fmtBRFull(pay.date)})? Ele fica registrado como estornado no histórico, mas deixa de contar no total pago.`,
          confirmText: "Estornar pagamento",
          danger: true,
          onConfirm: () => {
            pay.estornado = true;
            pay.estornadoEm = todayISO() + "T" + new Date().toTimeString().slice(0, 5);
            if (reservationBalance(r) > 0) r.paymentStatus = reservationPaid(r) > 0 ? "parcial" : "pendente";
            saveState(); mount(); toast("Pagamento estornado.");
          }
        });
      };
    });
    document.getElementById("btnImprimirConta").onclick = () => window.print();
    const btnFechar = document.getElementById("btnFecharConta");
    if (btnFechar) btnFechar.onclick = () => {
      const bal = reservationBalance(r);
      const doCheckout = () => {
        r.checkoutAt = todayISO() + "T" + new Date().toTimeString().slice(0, 5);
        saveState(); hideModal(); render(); toast(`Check-out de ${r.guestName} concluído.`);
      };
      if (bal > 0) {
        confirmModal({
          title: "Saldo em aberto",
          message: `Ainda há um saldo de <b>${money(bal)}</b> em aberto. Deseja efetuar o check-out mesmo assim?`,
          confirmText: "Efetuar check-out mesmo assim", danger: true,
          onConfirm: doCheckout
        });
      } else doCheckout();
    };
    const btnRevertHere = document.getElementById("btnRevertHere");
    if (btnRevertHere) btnRevertHere.onclick = () => {
      confirmModal({
        title: "Reverter check-out",
        message: `Reabrir a estadia de <b>${esc(r.guestName)} ${esc(r.guestSurname)}</b>?`,
        confirmText: "Reverter check-out",
        onConfirm: () => { r.checkoutAt = null; saveState(); mount(); toast("Check-out revertido."); }
      });
    };
  }

  mount();
}

/* ============================================================
   INIT
   ============================================================ */
function init() {
  state = loadState();
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  snapshotNow();

  document.querySelectorAll(".tab").forEach(t => {
    t.addEventListener("click", () => setView(t.dataset.view));
  });
  const chip = document.getElementById("userChip");
  if (chip) chip.addEventListener("click", () => openNameModal(false));
  updateUserChip();

  showGate("Villa Verde", "<p>Abrindo as reservas...</p>");
  initCloudSync();
  if (logPending.length) scheduleFlush(2000);
}

document.addEventListener("DOMContentLoaded", init);
