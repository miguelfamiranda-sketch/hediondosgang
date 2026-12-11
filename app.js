'use strict';
/* HEDIONDOSGANG — chat, call, tela e soundboard direto no navegador (P2P via PeerJS). */

const $ = s => document.querySelector(s);
const GANG = (decodeURIComponent(location.hash.slice(1)) || 'hediondosgang').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'hediondosgang';
const PREFIX = 'hediondosgang-v1-' + GANG + '-';
const HOST_ID = PREFIX + 'host';
const CHANNELS = ['geral', 'memes', 'rpg', 'zoeira'];
const MAX_HISTORY = 400;
const MAX_IMG = 3 * 1024 * 1024;
const MAX_SOUND = 3 * 1024 * 1024;
const MAX_AVATAR = 3 * 1024 * 1024;

const state = {
  me: { id: null, name: '', avatar: '' },
  peer: null, hostPeer: null, isHost: false, hostConn: null,
  clients: new Map(),   // só o anfitrião: peerId -> conexão
  members: {},          // id -> {id,name,inCall,sharing,micOn}
  avatars: {},          // id -> dataURL
  history: [], sounds: {},
  channel: 'geral', unread: {}, side: 'members',
  inCall: false, micOn: true, localStream: null, voiceCalls: new Map(),
  screenStream: null, screenCalls: new Map(),
  vol: Number(localStorage.getItem('hg-vol') ?? 0.8),
};

/* ---------- utilidades ---------- */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const fmtTime = t => new Date(t).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
const cleanName = n => String(n ?? '').trim().slice(0, 24) || 'sem nome';
const safeImg = s => (typeof s === 'string' && /^data:image\/(png|gif|jpe?g|webp|svg\+xml)[;,]/i.test(s)) ? s : '';
const safeAudio = s => (typeof s === 'string' && /^data:audio\//i.test(s)) ? s : '';
function hash(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) | 0; return Math.abs(h); }
function defaultAvatar(name) {
  const colors = ['#9dff3a', '#ff2bd6', '#2be4ff', '#ffb12b', '#ff4d5e', '#a78bfa'];
  const letter = esc((cleanName(name)[0] || '?').toUpperCase());
  return 'data:image/svg+xml,' + encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="${colors[hash(name) % colors.length]}"/><text x="32" y="43" font-family="Arial Black,Arial" font-weight="900" font-size="30" text-anchor="middle" fill="#0d0b10">${letter}</text></svg>`);
}
function avatarOf(id, name) {
  const a = id === state.me.id ? state.me.avatar : state.avatars[id];
  return safeImg(a) || defaultAvatar(name);
}
function readFile(file) {
  return new Promise((res, rej) => { const r = new FileReader(); r.onload = () => res(r.result); r.onerror = rej; r.readAsDataURL(file); });
}
let toastTimer;
function toast(text) {
  const t = $('#toast'); t.textContent = text; t.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove('show'), 2800);
}
function connected() { return state.isHost || !!(state.hostConn && state.hostConn.open); }
function setStatus(text, ok) { const el = $('#connStatus'); el.textContent = text; el.classList.toggle('ok', !!ok); updateMePanel(); }

/* ---------- banco local (IndexedDB) ---------- */
const DB = {
  p: null,
  open() {
    if (!this.p) this.p = new Promise((res, rej) => {
      const r = indexedDB.open('hediondosgang', 1);
      r.onupgradeneeded = () => { r.result.createObjectStore('sounds', { keyPath: 'id' }); r.result.createObjectStore('kv'); };
      r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
    });
    return this.p;
  },
  async tx(store, mode, fn) {
    try {
      const d = await this.open();
      return await new Promise(res => {
        const t = d.transaction(store, mode); const q = fn(t.objectStore(store));
        t.oncomplete = () => res(q && q.result); t.onerror = () => res(undefined);
      });
    } catch { return undefined; }
  },
  allSounds() { return this.tx('sounds', 'readonly', s => s.getAll()); },
  putSound(x) { return this.tx('sounds', 'readwrite', s => s.put(x)); },
  delSound(id) { return this.tx('sounds', 'readwrite', s => s.delete(id)); },
  get(k) { return this.tx('kv', 'readonly', s => s.get(k)); },
  set(k, v) { return this.tx('kv', 'readwrite', s => s.put(v, k)); },
};
let saveTimer;
function saveHistory() { clearTimeout(saveTimer); saveTimer = setTimeout(() => DB.set('history-' + GANG, state.history), 800); }

/* ---------- conexão (PeerJS) ---------- */
function selfInfo() {
  return { id: state.me.id, name: state.me.name, inCall: state.inCall, micOn: state.micOn, sharing: !!state.screenStream };
}

function connect() {
  setStatus('conectando…');
  let myId = sessionStorage.getItem('hg-id');
  if (!myId || !myId.startsWith(PREFIX)) { myId = PREFIX + 'u' + uid(); sessionStorage.setItem('hg-id', myId); }
  const peer = new Peer(myId);
  state.peer = peer;
  peer.on('open', id => { state.me.id = id; state.avatars[id] = state.me.avatar; tryBecomeHost(); });
  peer.on('call', onIncomingCall);
  peer.on('disconnected', () => { if (!peer.destroyed) { setStatus('reconectando…'); setTimeout(() => !peer.destroyed && peer.reconnect(), 1500); } });
  peer.on('error', err => {
    if (err.type === 'unavailable-id') { sessionStorage.removeItem('hg-id'); peer.destroy(); connect(); return; }
    if (err.type === 'peer-unavailable') { if (!connected()) scheduleHostRetry(); return; }
    if (err.type === 'network' || err.type === 'server-error' || err.type === 'socket-error') { setStatus('sem internet / servidor fora'); return; }
    console.warn('peer error', err);
  });
}

function tryBecomeHost() {
  const hp = new Peer(HOST_ID);
  let settled = false;
  hp.on('open', () => { settled = true; becomeHost(hp); });
  hp.on('error', err => {
    if (settled) { console.warn('host error', err); return; }
    settled = true; hp.destroy();
    if (err.type === 'unavailable-id') joinHost(); else setTimeout(tryBecomeHost, 2500);
  });
}

function becomeHost(hp) {
  state.hostPeer = hp; state.isHost = true; state.hostConn = null; state.clients = new Map();
  state.members = { [state.me.id]: selfInfo() };
  hp.on('connection', conn => {
    conn.on('data', d => hostReceive(conn, d));
    conn.on('close', () => hostDrop(conn));
    conn.on('error', () => hostDrop(conn));
  });
  hp.on('disconnected', () => { if (!hp.destroyed) hp.reconnect(); });
  setStatus('online', true);
  onMembersChanged(); renderAll();
}

let retryTimer = null;
function scheduleHostRetry() {
  if (retryTimer || state.isHost) return;
  retryTimer = setTimeout(() => { retryTimer = null; if (!connected()) tryBecomeHost(); }, 600 + Math.random() * 2000);
}

function joinHost() {
  const conn = state.peer.connect(HOST_ID, { reliable: true });
  state.hostConn = conn;
  const timer = setTimeout(() => { if (!conn.open) { conn.close(); scheduleHostRetry(); } }, 8000);
  conn.on('open', () => {
    clearTimeout(timer);
    setStatus('online', true);
    conn.send({ type: 'hello', member: selfInfo(), avatar: state.me.avatar, sounds: Object.keys(state.sounds) });
  });
  conn.on('data', clientReceive);
  conn.on('close', () => { if (state.hostConn === conn) { state.hostConn = null; setStatus('reconectando…'); scheduleHostRetry(); } });
  conn.on('error', () => {});
}

function broadcast(d, exceptId) {
  for (const [id, c] of state.clients) if (id !== exceptId && c.open) { try { c.send(d); } catch {} }
}

/* enviar um evento pra todo mundo (incluindo eu) */
function emit(d) {
  if (!connected()) { toast('Ainda conectando… tenta de novo em um segundo.'); return false; }
  handleEvent(d);
  if (state.isHost) broadcast(d); else state.hostConn.send(d);
  return true;
}

function sendProfile(withAvatar) {
  const member = selfInfo();
  if (state.isHost) {
    state.members[member.id] = member;
    if (withAvatar) { state.avatars[member.id] = state.me.avatar; broadcast({ type: 'avatar', id: member.id, data: state.me.avatar }); }
    broadcastMembers();
  } else if (state.hostConn && state.hostConn.open) {
    state.hostConn.send({ type: 'profile', member, avatar: withAvatar ? state.me.avatar : undefined });
  }
}

/* ----- lado do anfitrião ----- */
function hostReceive(conn, d) {
  if (!d || typeof d !== 'object') return;
  const id = conn.peer;
  switch (d.type) {
    case 'hello': {
      const old = state.clients.get(id); if (old && old !== conn) old.close();
      state.clients.set(id, conn);
      state.members[id] = { ...sanitizeMember(d.member), id };
      if (safeImg(d.avatar)) { state.avatars[id] = d.avatar; broadcast({ type: 'avatar', id, data: d.avatar }, id); }
      const theirSounds = Array.isArray(d.sounds) ? d.sounds : [];
      const avatars = {}; for (const mid of Object.keys(state.members)) if (state.avatars[mid]) avatars[mid] = state.avatars[mid];
      conn.send({ type: 'state', members: state.members, avatars, history: state.history,
        sounds: Object.values(state.sounds).filter(s => !theirSounds.includes(s.id)) });
      const lack = theirSounds.filter(sid => !state.sounds[sid]);
      if (lack.length) conn.send({ type: 'need-sounds', ids: lack });
      broadcastMembers();
      break;
    }
    case 'profile':
      state.members[id] = { ...sanitizeMember(d.member), id };
      if (safeImg(d.avatar)) { state.avatars[id] = d.avatar; broadcast({ type: 'avatar', id, data: d.avatar }, id); renderAll(); }
      broadcastMembers();
      break;
    case 'msg': case 'sound-add': case 'sound-del': case 'play':
      if (d.type === 'msg' && d.msg) d.msg.from = id;
      handleEvent(d); broadcast(d, id);
      break;
  }
}
function hostDrop(conn) {
  if (state.clients.get(conn.peer) !== conn) return;
  state.clients.delete(conn.peer); delete state.members[conn.peer];
  broadcastMembers();
}
function broadcastMembers() { broadcast({ type: 'members', members: state.members }); onMembersChanged(); }
function sanitizeMember(m) {
  m = m || {};
  return { id: String(m.id || ''), name: cleanName(m.name), inCall: !!m.inCall, micOn: m.micOn !== false, sharing: !!m.sharing };
}

/* ----- lado do cliente ----- */
function clientReceive(d) {
  if (!d || typeof d !== 'object') return;
  switch (d.type) {
    case 'state':
      state.members = d.members || {};
      Object.assign(state.avatars, d.avatars || {});
      mergeHistory(d.history);
      (d.sounds || []).forEach(s => addSound(s, true));
      renderAll(); onMembersChanged();
      break;
    case 'members': state.members = d.members || {}; onMembersChanged(); break;
    case 'avatar': state.avatars[d.id] = d.data; renderAll(); break;
    case 'need-sounds':
      (d.ids || []).forEach(id => state.sounds[id] && state.hostConn.send({ type: 'sound-add', sound: state.sounds[id] }));
      break;
    default: handleEvent(d);
  }
}

/* ----- eventos comuns ----- */
function handleEvent(d) {
  switch (d.type) {
    case 'msg': addMessage(d.msg); break;
    case 'sound-add': addSound(d.sound); break;
    case 'sound-del': removeSound(d.id); break;
    case 'play': playSound(d.id, d.by); break;
  }
}

/* ---------- mensagens ---------- */
function validMsg(m) { return m && typeof m === 'object' && typeof m.id === 'string' && CHANNELS.includes(m.ch); }
function addMessage(m) {
  if (!validMsg(m) || state.history.some(x => x.id === m.id)) return;
  m.name = cleanName(m.name); m.text = String(m.text || '').slice(0, 2000); m.t = Number(m.t) || Date.now();
  state.history.push(m);
  if (state.history.length > MAX_HISTORY) state.history.splice(0, state.history.length - MAX_HISTORY);
  saveHistory();
  if (m.ch === state.channel) appendMessage(m);
  else { state.unread[m.ch] = (state.unread[m.ch] || 0) + 1; renderChannels(); }
  if (document.hidden && m.from !== state.me.id) { unseen++; document.title = `(${unseen}) HEDIONDOSGANG`; }
}
let unseen = 0;
document.addEventListener('visibilitychange', () => { if (!document.hidden) { unseen = 0; document.title = 'HEDIONDOSGANG'; } });

function mergeHistory(list) {
  const ids = new Set(state.history.map(m => m.id));
  for (const m of list || []) if (validMsg(m) && !ids.has(m.id)) { state.history.push(m); ids.add(m.id); }
  state.history.sort((a, b) => a.t - b.t);
  if (state.history.length > MAX_HISTORY) state.history.splice(0, state.history.length - MAX_HISTORY);
  saveHistory();
}

function sendMessage(text, img) {
  text = (text || '').trim();
  if (!text && !img) return;
  emit({ type: 'msg', msg: { id: uid(), ch: state.channel, from: state.me.id, name: state.me.name, text, img: img || '', t: Date.now() } });
}

function formatText(t) {
  if (!t) return '';
  const re = /https?:\/\/[^\s<>"]+/g; let out = '', last = 0, imgs = '', m;
  while ((m = re.exec(t))) {
    const u = m[0];
    out += esc(t.slice(last, m.index)) + `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(u)}</a>`;
    if (/\.(gif|png|jpe?g|webp)(\?\S*)?$/i.test(u) || /(media\d*\.giphy\.com|media\.tenor\.com|i\.imgur\.com)/i.test(u))
      imgs += `<img class="chat-img" src="${esc(u)}" alt="" loading="lazy">`;
    last = m.index + u.length;
  }
  out += esc(t.slice(last));
  return `<p>${out}</p>${imgs}`;
}
function msgEl(m, prev) {
  const compact = prev && prev.from === m.from && m.t - prev.t < 5 * 60e3;
  const el = document.createElement('div');
  el.className = 'msg' + (compact ? ' compact' : '');
  const img = safeImg(m.img);
  el.innerHTML = (compact ? '' :
    `<img class="avatar" src="${esc(avatarOf(m.from, m.name))}" alt=""><div class="msg-head"><strong>${esc(m.name)}</strong><time>${fmtTime(m.t)}</time></div>`) +
    `<div class="msg-body">${formatText(m.text)}${img ? `<img class="chat-img" src="${esc(img)}" alt="imagem">` : ''}</div>`;
  return el;
}
function renderMessages() {
  const box = $('#messages'); box.innerHTML = '';
  const list = state.history.filter(m => m.ch === state.channel);
  if (!list.length) { box.innerHTML = `<div class="empty">Ninguém falou nada em #${esc(state.channel)} ainda. Seja hediondo primeiro.</div>`; return; }
  let prev = null; for (const m of list) { box.appendChild(msgEl(m, prev)); prev = m; }
  box.scrollTop = box.scrollHeight;
}
function appendMessage(m) {
  const box = $('#messages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
  box.querySelector('.empty')?.remove();
  const list = state.history.filter(x => x.ch === m.ch);
  box.appendChild(msgEl(m, list[list.length - 2]));
  if (nearBottom || m.from === state.me.id) box.scrollTop = box.scrollHeight;
}

/* ---------- call de voz ---------- */
async function joinCall() {
  if (state.inCall) return;
  if (!connected()) { toast('Espera conectar primeiro.'); return; }
  try {
    state.localStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch { toast('Não deu pra usar o microfone. Libera a permissão no navegador.'); return; }
  state.inCall = true; state.micOn = true;
  watchLevel(state.me.id, state.localStream);
  for (const m of Object.values(state.members)) if (m.inCall && m.id !== state.me.id) callVoice(m.id);
  sendProfile(); updateMePanel(); playSound('b-moeda');
}
function leaveCall() {
  for (const [id, c] of state.voiceCalls) { c.close(); detachAudio(id); }
  state.voiceCalls.clear();
  state.localStream?.getTracks().forEach(t => t.stop());
  state.localStream = null; state.inCall = false; unwatchLevel(state.me.id);
  sendProfile(); updateMePanel();
}
function toggleMic() {
  if (!state.localStream) return;
  state.micOn = !state.micOn;
  state.localStream.getAudioTracks().forEach(t => t.enabled = state.micOn);
  sendProfile(); updateMePanel();
}
function callVoice(id) {
  if (state.voiceCalls.has(id)) return;
  const call = state.peer.call(id, state.localStream, { metadata: { kind: 'voice' } });
  if (!call) return;
  call._out = true; setupVoiceCall(call);
}
function setupVoiceCall(call) {
  state.voiceCalls.set(call.peer, call);
  call.on('stream', s => attachAudio(call.peer, s));
  const end = () => { if (state.voiceCalls.get(call.peer) === call) { state.voiceCalls.delete(call.peer); detachAudio(call.peer); } };
  call.on('close', end); call.on('error', end);
}
function onIncomingCall(call) {
  const kind = call.metadata && call.metadata.kind;
  if (kind === 'voice') {
    if (!state.inCall) { call.close(); return; }
    const existing = state.voiceCalls.get(call.peer);
    if (existing) {
      // os dois ligaram ao mesmo tempo: fica a ligação de quem tem o menor id
      if (existing._out && state.me.id < call.peer) { call.close(); return; }
      state.voiceCalls.delete(call.peer); existing.close();
    }
    call.answer(state.localStream); setupVoiceCall(call);
  } else if (kind === 'screen') {
    call.answer();
    call.on('stream', s => addScreenTile(call.peer, s, false));
    call.on('close', () => removeScreenTile(call.peer));
  } else call.close();
}
function attachAudio(id, stream) {
  detachAudio(id);
  const a = document.createElement('audio');
  a.autoplay = true; a.dataset.id = id; a.srcObject = stream;
  $('#audios').appendChild(a); a.play().catch(() => {});
  watchLevel(id, stream);
}
function detachAudio(id) {
  document.querySelectorAll('#audios audio').forEach(a => { if (a.dataset.id === id) { a.srcObject = null; a.remove(); } });
  unwatchLevel(id);
}

/* indicador de quem tá falando */
const meters = new Map();
function watchLevel(id, stream) {
  unwatchLevel(id);
  try {
    const src = ac().createMediaStreamSource(stream); const an = ac().createAnalyser();
    an.fftSize = 512; src.connect(an); meters.set(id, { src, an });
  } catch {}
}
function unwatchLevel(id) { const m = meters.get(id); if (m) { try { m.src.disconnect(); } catch {} meters.delete(id); } markSpeaking(id, false); }
function markSpeaking(id, on) { document.querySelectorAll('[data-speak]').forEach(e => { if (e.dataset.speak === id) e.classList.toggle('speaking', on); }); }
const levelBuf = new Uint8Array(512);
setInterval(() => {
  for (const [id, { an }] of meters) {
    an.getByteTimeDomainData(levelBuf);
    let s = 0; for (const v of levelBuf) { const x = (v - 128) / 128; s += x * x; }
    const muted = id === state.me.id ? !state.micOn : state.members[id] && state.members[id].micOn === false;
    markSpeaking(id, !muted && Math.sqrt(s / levelBuf.length) > 0.035);
  }
}, 150);

/* ---------- compartilhar tela ---------- */
async function toggleScreen() {
  if (state.screenStream) { stopScreen(); return; }
  if (!navigator.mediaDevices?.getDisplayMedia) { toast('Esse navegador não deixa compartilhar a tela (no celular geralmente não dá).'); return; }
  try { state.screenStream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }); }
  catch { return; }
  state.screenStream.getVideoTracks()[0].addEventListener('ended', stopScreen);
  addScreenTile(state.me.id, state.screenStream, true);
  sendProfile(); shareToMembers(); updateMePanel();
}
function stopScreen() {
  if (!state.screenStream) return;
  state.screenStream.getTracks().forEach(t => t.stop());
  state.screenStream = null;
  for (const c of state.screenCalls.values()) c.close();
  state.screenCalls.clear();
  removeScreenTile(state.me.id);
  sendProfile(); updateMePanel();
}
function shareToMembers() {
  if (!state.screenStream) return;
  for (const id of Object.keys(state.members)) {
    if (id === state.me.id || state.screenCalls.has(id)) continue;
    const call = state.peer.call(id, state.screenStream, { metadata: { kind: 'screen' } });
    if (!call) continue;
    state.screenCalls.set(id, call);
    const end = () => { if (state.screenCalls.get(id) === call) state.screenCalls.delete(id); };
    call.on('close', end); call.on('error', end);
  }
  for (const [id, c] of state.screenCalls) if (!state.members[id]) { c.close(); state.screenCalls.delete(id); }
}
function addScreenTile(id, stream, mine) {
  removeScreenTile(id);
  const box = $('#screens'); box.hidden = false;
  const t = document.createElement('div'); t.className = 'screen-tile'; t.dataset.id = id;
  const v = document.createElement('video'); v.autoplay = true; v.playsInline = true; v.muted = !!mine; v.srcObject = stream;
  const name = mine ? 'Sua tela' : 'Tela de ' + ((state.members[id] && state.members[id].name) || 'alguém');
  t.append(v);
  t.insertAdjacentHTML('beforeend', `<div class="screen-label">🖥️ ${esc(name)}</div><button class="screen-full" title="Tela cheia">⛶</button>`);
  t.querySelector('.screen-full').onclick = () => (document.fullscreenElement ? document.exitFullscreen() : t.requestFullscreen?.());
  box.append(t); v.play().catch(() => {});
}
function removeScreenTile(id) {
  document.querySelectorAll('.screen-tile').forEach(t => { if (t.dataset.id === id) { t.querySelector('video').srcObject = null; t.remove(); } });
  if (!document.querySelector('.screen-tile')) $('#screens').hidden = true;
}

function onMembersChanged() {
  const ms = state.members;
  for (const [id, c] of state.voiceCalls) if (!ms[id] || !ms[id].inCall) { state.voiceCalls.delete(id); c.close(); detachAudio(id); }
  document.querySelectorAll('.screen-tile').forEach(t => {
    const id = t.dataset.id; if (id !== state.me.id && (!ms[id] || !ms[id].sharing)) removeScreenTile(id);
  });
  shareToMembers();
  renderMembers(); updateMePanel();
}

/* ---------- soundboard ---------- */
let actx = null, master = null; const playing = new Set();
function ac() { if (!actx) actx = new (window.AudioContext || window.webkitAudioContext)(); return actx; }
function sfxOut() { if (!master) { master = ac().createGain(); master.connect(ac().destination); } master.gain.value = state.vol; return master; }
function osc(type, f0, f1, start, dur, vol = 0.3) {
  const c = ac(), t = c.currentTime + start, o = c.createOscillator(), g = c.createGain();
  o.type = type; o.frequency.setValueAtTime(f0, t); if (f1) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  o.connect(g).connect(sfxOut()); o.start(t); o.stop(t + dur + 0.05);
}
function noise(start, dur, vol, type, f0, f1) {
  const c = ac(), t = c.currentTime + start, len = Math.floor(c.sampleRate * dur);
  const b = c.createBuffer(1, len, c.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
  const s = c.createBufferSource(), f = c.createBiquadFilter(), g = c.createGain();
  s.buffer = b; f.type = type; f.frequency.setValueAtTime(f0, t); if (f1) f.frequency.exponentialRampToValueAtTime(f1, t + dur);
  g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  s.connect(f).connect(g).connect(sfxOut()); s.start(t);
}
const BUILTIN = {
  'b-buzina': ['📯 Buzina', () => [440, 554, 659].forEach(f => osc('sawtooth', f, f * 0.97, 0, 1.1, 0.12))],
  'b-boing': ['🌀 Boing', () => { osc('sine', 160, 900, 0, 0.08, 0.4); osc('sine', 900, 110, 0.08, 0.6, 0.4); }],
  'b-explosao': ['💥 Explosão', () => { noise(0, 1.8, 0.9, 'lowpass', 1200, 60); osc('sine', 90, 30, 0, 1, 0.6); }],
  'b-badumtss': ['🥁 Ba dum tss', () => { osc('sine', 140, 50, 0, 0.22, 0.7); osc('sine', 140, 50, 0.25, 0.25, 0.7); noise(0.55, 0.9, 0.35, 'highpass', 6000); }],
  'b-sirene': ['🚨 Sirene', () => { for (let i = 0; i < 4; i++) osc('square', 650, 950, i * 0.4, 0.4, 0.08); }],
  'b-moeda': ['🪙 Moeda', () => { osc('square', 988, 0, 0, 0.08, 0.12); osc('square', 1319, 0, 0.08, 0.4, 0.12); }],
  'b-grilos': ['🦗 Grilos', () => { for (let i = 0; i < 6; i++) { osc('sine', 4400, 0, i * 0.28, 0.05, 0.08); osc('sine', 4400, 0, i * 0.28 + 0.07, 0.05, 0.08); } }],
  'b-errou': ['❌ Errou', () => { osc('sawtooth', 300, 0, 0, 0.25, 0.15); osc('sawtooth', 220, 0, 0.28, 0.5, 0.15); }],
};
function soundName(id) { return BUILTIN[id] ? BUILTIN[id][0] : (state.sounds[id] ? state.sounds[id].name : 'um som'); }
function playSound(id, who) {
  if (actx && actx.state === 'suspended') actx.resume();
  if (BUILTIN[id]) BUILTIN[id][1]();
  else {
    const s = state.sounds[id]; if (!s) return;
    const a = new Audio(s.data); a.volume = state.vol; playing.add(a);
    a.onended = () => playing.delete(a); a.play().catch(() => {});
  }
  document.querySelectorAll('[data-play]').forEach(b => {
    if (b.dataset.play === id) { b.classList.add('flash'); setTimeout(() => b.classList.remove('flash'), 400); }
  });
  if (who && who !== state.me.name) toast(`🔊 ${who} tocou ${soundName(id)}`);
}
function stopAllSounds() {
  if (master) { master.disconnect(); master = null; }
  for (const a of playing) a.pause(); playing.clear();
}
function addSound(s, quiet) {
  if (!s || typeof s.id !== 'string' || !safeAudio(s.data) || state.sounds[s.id]) return;
  const snd = { id: s.id, name: cleanName(s.name), data: s.data, by: cleanName(s.by), t: Number(s.t) || Date.now() };
  state.sounds[snd.id] = snd; DB.putSound(snd); renderSounds();
  if (!quiet && snd.by !== state.me.name) toast(`➕ ${snd.by} adicionou o som "${snd.name}"`);
}
function removeSound(id) {
  if (!state.sounds[id]) return;
  delete state.sounds[id]; DB.delSound(id); renderSounds();
}
async function uploadSounds(files) {
  if (!connected()) { toast('Espera conectar primeiro.'); return; }
  for (const f of files) {
    if (f.size > MAX_SOUND) { toast(`"${f.name}" é grande demais (máx. 3 MB). Corta o áudio.`); continue; }
    const data = await readFile(f);
    if (!safeAudio(data)) { toast(`"${f.name}" não é um áudio.`); continue; }
    emit({ type: 'sound-add', sound: { id: 's' + uid(), name: f.name.replace(/\.[^.]+$/, ''), data, by: state.me.name, t: Date.now() } });
  }
}

/* ---------- renderização ---------- */
function renderChannels() {
  $('#channelList').innerHTML = CHANNELS.map(c =>
    `<li><button class="channel ${c === state.channel ? 'active' : ''}" data-ch="${c}"># ${c}${state.unread[c] ? `<span class="badge">${state.unread[c]}</span>` : ''}</button></li>`).join('');
}
function renderMembers() {
  const ms = Object.values(state.members).sort((a, b) => a.name.localeCompare(b.name));
  $('#onlineCount').textContent = ms.length;
  $('#memberList').innerHTML = ms.map(m => `<li class="member"><span class="av-wrap" data-speak="${esc(m.id)}"><img class="avatar" src="${esc(avatarOf(m.id, m.name))}" alt=""></span>
    <span class="m-name">${esc(m.name)}${m.id === state.me.id ? ' <em>(você)</em>' : ''}</span>
    <span>${m.inCall ? (m.micOn === false ? '🔇' : '🎧') : ''}${m.sharing ? '🖥️' : ''}</span></li>`).join('');
  $('#callList').innerHTML = ms.filter(m => m.inCall).map(m =>
    `<li data-speak="${esc(m.id)}"><img class="avatar sm" src="${esc(avatarOf(m.id, m.name))}" alt="">${esc(m.name)}${m.micOn === false ? ' 🔇' : ''}${m.sharing ? ' <span class="live">AO VIVO</span>' : ''}</li>`).join('');
}
function renderSounds() {
  const q = $('#soundSearch').value.trim().toLowerCase();
  const all = [...Object.entries(BUILTIN).map(([id, [name]]) => ({ id, name, builtin: true })),
               ...Object.values(state.sounds).sort((a, b) => a.t - b.t)];
  $('#soundCount').textContent = all.length;
  $('#soundGrid').innerHTML = all.filter(s => !q || s.name.toLowerCase().includes(q)).map(s =>
    `<div class="sound"><button class="sound-play" data-play="${esc(s.id)}" title="${esc(s.name)}${s.by ? ' — por ' + esc(s.by) : ''}">${esc(s.name)}</button>${s.builtin ? '' : `<button class="sound-del" data-del="${esc(s.id)}" title="Apagar som">×</button>`}</div>`).join('');
}
function updateMePanel() {
  $('#meName').textContent = state.me.name;
  $('#meAvatar').src = avatarOf(state.me.id, state.me.name);
  $('#meState').textContent = state.inCall ? (state.micOn ? 'na call' : 'na call (mutado)') : 'fora da call';
  $('#micBtn').disabled = !state.inCall; $('#leaveBtn').disabled = !state.inCall;
  $('#micBtn').classList.toggle('off', state.inCall && !state.micOn);
  $('#screenBtn').disabled = !connected(); $('#screenBtn').classList.toggle('on', !!state.screenStream);
  $('#voiceChannel').classList.toggle('active', state.inCall);
  $('#serverIcon').classList.toggle('calling', Object.values(state.members).some(m => m.inCall));
  $('#meAvatar').parentElement.dataset.speak = state.me.id || '';
}
function renderAll() { renderChannels(); renderMembers(); renderMessages(); renderSounds(); updateMePanel(); }
function setChannel(c) {
  state.channel = c; state.unread[c] = 0;
  $('#channelTitle').textContent = '# ' + c; $('#msgInput').placeholder = 'Mandar mensagem em #' + c;
  renderChannels(); renderMessages(); $('#sidebar').classList.remove('open');
}
function showSide(which) {
  const side = $('#side'), narrow = matchMedia('(max-width:1000px)').matches;
  if (narrow && side.classList.contains('open') && state.side === which) { side.classList.remove('open'); return; }
  state.side = which;
  $('#membersPanel').hidden = which !== 'members'; $('#soundPanel').hidden = which !== 'sounds';
  $('#membersBtn').classList.toggle('on', which === 'members'); $('#soundBtn').classList.toggle('on', which === 'sounds');
  if (narrow) side.classList.add('open');
}

/* ---------- tela de entrada ---------- */
let pendingAvatar = null;
function openLogin() {
  $('#nameInput').value = state.me.name;
  pendingAvatar = state.me.avatar;
  $('#loginAvatar').src = safeImg(pendingAvatar) || defaultAvatar(state.me.name || '?');
  $('#enterBtn').textContent = state.peer ? 'Salvar' : 'Entrar na gang';
  $('#login').hidden = false; $('#nameInput').focus();
}
async function submitLogin() {
  const name = $('#nameInput').value.trim();
  if (!name) { $('#loginError').textContent = 'Coloca um nome aí, chefe.'; return; }
  $('#loginError').textContent = '';
  const avatarChanged = pendingAvatar !== state.me.avatar;
  state.me.name = cleanName(name); state.me.avatar = pendingAvatar || '';
  localStorage.setItem('hg-name', state.me.name);
  DB.set('avatar', state.me.avatar);
  if (state.me.id) state.avatars[state.me.id] = state.me.avatar;
  ac().resume?.();
  $('#login').hidden = true; $('#app').hidden = false;
  if (!state.peer) { renderAll(); connect(); }
  else { sendProfile(avatarChanged); renderAll(); }
}

/* ---------- eventos da interface ---------- */
$('#avatarInput').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  if (f.size > MAX_AVATAR) { $('#loginError').textContent = 'Foto grande demais (máx. 3 MB).'; return; }
  const data = await readFile(f);
  if (!safeImg(data)) { $('#loginError').textContent = 'Isso não é uma imagem.'; return; }
  pendingAvatar = data; $('#loginAvatar').src = data; $('#loginError').textContent = '';
});
$('#nameInput').addEventListener('input', () => { if (!pendingAvatar) $('#loginAvatar').src = defaultAvatar($('#nameInput').value || '?'); });
$('#nameInput').addEventListener('keydown', e => { if (e.key === 'Enter') submitLogin(); });
$('#enterBtn').addEventListener('click', submitLogin);
$('#editBtn').addEventListener('click', openLogin);

$('#channelList').addEventListener('click', e => { const b = e.target.closest('[data-ch]'); if (b) setChannel(b.dataset.ch); });
$('#composer').addEventListener('submit', e => { e.preventDefault(); const i = $('#msgInput'); sendMessage(i.value); i.value = ''; });
async function sendImageFile(f) {
  if (!f || !f.type.startsWith('image/')) return;
  if (f.size > MAX_IMG) { toast('Imagem grande demais (máx. 3 MB).'); return; }
  sendMessage('', await readFile(f));
}
$('#fileInput').addEventListener('change', e => { sendImageFile(e.target.files[0]); e.target.value = ''; });
$('#msgInput').addEventListener('paste', e => {
  const item = [...(e.clipboardData?.items || [])].find(i => i.type.startsWith('image/'));
  if (item) { e.preventDefault(); sendImageFile(item.getAsFile()); }
});
$('#messages').addEventListener('click', e => { if (e.target.classList.contains('chat-img')) e.target.classList.toggle('zoom'); });

$('#voiceChannel').addEventListener('click', () => state.inCall ? null : joinCall());
$('#micBtn').addEventListener('click', toggleMic);
$('#leaveBtn').addEventListener('click', leaveCall);
$('#screenBtn').addEventListener('click', toggleScreen);
$('#menuBtn').addEventListener('click', () => $('#sidebar').classList.toggle('open'));
$('#membersBtn').addEventListener('click', () => showSide('members'));
$('#soundBtn').addEventListener('click', () => showSide('sounds'));

$('#soundGrid').addEventListener('click', e => {
  const p = e.target.closest('[data-play]');
  if (p) { emit({ type: 'play', id: p.dataset.play, by: state.me.name }); return; }
  const d = e.target.closest('[data-del]');
  if (d && confirm(`Apagar o som "${soundName(d.dataset.del)}" pra todo mundo?`)) emit({ type: 'sound-del', id: d.dataset.del });
});
$('#soundInput').addEventListener('change', e => { uploadSounds([...e.target.files]); e.target.value = ''; });
$('#soundSearch').addEventListener('input', renderSounds);
$('#stopSounds').addEventListener('click', stopAllSounds);
$('#sfxVol').value = state.vol;
$('#sfxVol').addEventListener('input', e => {
  state.vol = Number(e.target.value); localStorage.setItem('hg-vol', state.vol);
  if (master) master.gain.value = state.vol; for (const a of playing) a.volume = state.vol;
});
window.addEventListener('beforeunload', () => { state.hostPeer?.destroy(); state.peer?.destroy(); });

/* ---------- início ---------- */
(async function init() {
  if (typeof Peer === 'undefined') { $('#loginError').textContent = 'Não carregou a biblioteca de conexão. Confere a internet e recarrega.'; }
  state.me.name = localStorage.getItem('hg-name') || '';
  state.me.avatar = (await DB.get('avatar')) || '';
  state.history = (await DB.get('history-' + GANG)) || [];
  for (const s of (await DB.allSounds()) || []) state.sounds[s.id] = s;
  openLogin();
})();
