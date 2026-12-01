/* ============================================================
   VibeGram — минимализм. Голосовые, видеокружки, звонки.
   Auth/DB/Realtime/Storage: Supabase.
   ============================================================ */
'use strict';

/* ---------- Supabase ---------- */
const SUPABASE_URL = 'https://fkluqwkxxmohfxdrajjw.supabase.co';
const SUPABASE_KEY = 'sb_publishable_2wA7JouVCJs-TC7YZM4ciA_qfPS5qJJ';
const VAPID_PUBLIC_KEY = 'BBNEnG022-TdiZuWDXq3kw2RExJXjAtnzLPVoIHXmzSPGfxcEEFJlA_NKSZgrqwiA5Eb40LhEUBRyFxzlGNfQC0';
const sb = window.supabase ? window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY) : null;

/* ---------- Supabase data layer ---------- */
const SB = {
  profile: null,
  profilesById: new Map(),
  profilesByUname: new Map(),
  chats: [],
  messagesByChat: new Map(),
  channel: null,
  callChannel: null,
  ready: false,
};

function sbUrlPublic(bucket, path) {
  if (!path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  const { data } = sb.storage.from(bucket).getPublicUrl(path);
  return data?.publicUrl || null;
}

function mapProfile(row) {
  if (!row) return null;
  const p = {
    id: row.id,
    uname: row.uname,
    name: row.name || row.uname,
    bio: row.bio || '',
    avatar: row.avatar_url || null,
    balance: Number(row.balance || 0),
    email: '',
    verified: true,
    priv: { ...PRIV_DEF, ...(row.priv || {}) },
    donateId: row.donate_id || row.id,
    created: row.created_at ? +new Date(row.created_at) : Date.now(),
  };
  SB.profilesById.set(p.id, p);
  SB.profilesByUname.set((p.uname || '').toLowerCase(), p);
  return p;
}

function getProfileById(id) { return SB.profilesById.get(id) || null; }
function getProfileByUname(uname) { return SB.profilesByUname.get(String(uname || '').toLowerCase()) || null; }

function mapChat(row, members = [], lastSeen = {}) {
  return {
    id: row.id,
    type: row.type,
    title: row.title || '',
    uname: row.uname || '',
    bio: row.bio || '',
    avatar: row.avatar_url || null,
    owner: row.owner_id || null,
    ownerUname: getProfileById(row.owner_id)?.uname || null,
    members,
    lastSeen,
    created: row.created_at ? +new Date(row.created_at) : Date.now(),
    updated: row.updated_at ? +new Date(row.updated_at) : Date.now(),
  };
}

function mapMessage(row) {
  return {
    id: row.id,
    chatId: row.chat_id,
    from: getProfileById(row.sender_id)?.uname || 'unknown',
    senderId: row.sender_id,
    kind: row.kind || 'text',
    text: row.text || '',
    media: row.media_url ? { url: row.media_url, dur: row.media_dur || 0, kind: row.kind } : null,
    tokens: row.tokens || 0,
    ts: row.created_at ? +new Date(row.created_at) : Date.now(),
    system: row.kind === 'system',
  };
}

function cacheMessages(chatId, rows) {
  const msgs = (rows || []).map(mapMessage).sort((a, b) => a.ts - b.ts);
  SB.messagesByChat.set(chatId, msgs);
  return msgs;
}

function upsertMessage(row) {
  const msg = mapMessage(row);
  const arr = SB.messagesByChat.get(msg.chatId) || [];
  const i = arr.findIndex(m => m.id === msg.id);
  if (i >= 0) arr[i] = msg; else arr.push(msg);
  arr.sort((a, b) => a.ts - b.ts);
  SB.messagesByChat.set(msg.chatId, arr);
  return msg;
}

async function sbEnsureProfile() {
  const { data, error } = await sb.rpc('ensure_profile');
  if (error) throw error;
  SB.profile = mapProfile(data);
  SB.authUserId = SB.profile.id;
  try { SB.profile.email = (await sb.auth.getUser()).data?.user?.email || SB.profile.email || ''; } catch {}
  return SB.profile;
}

async function sbLoadChats() {
  const uidMe = sbUserId();
  const { data: memberships, error: mErr } = await sb
    .from('chat_members')
    .select('chat_id, role, last_seen_at')
    .eq('user_id', uidMe);
  if (mErr) throw mErr;
  const chatIds = [...new Set((memberships || []).map(m => m.chat_id))];
  if (!chatIds.length) { SB.chats = []; return SB.chats; }

  const { data: chats, error: cErr } = await sb.from('chats').select('*').in('id', chatIds);
  if (cErr) throw cErr;
  const { data: allMembers, error: amErr } = await sb.from('chat_members').select('chat_id,user_id,last_seen_at,role').in('chat_id', chatIds);
  if (amErr) throw amErr;

  const userIds = [...new Set((allMembers || []).map(m => m.user_id))];
  await sbLoadProfilesByIds(userIds);

  const membersByChat = new Map();
  const lastSeenByChat = new Map();
  for (const m of (allMembers || [])) {
    const arr = membersByChat.get(m.chat_id) || [];
    const prof = getProfileById(m.user_id);
    if (prof) arr.push(prof.uname);
    membersByChat.set(m.chat_id, arr);
    const ls = lastSeenByChat.get(m.chat_id) || {};
    if (prof) ls[prof.uname] = m.last_seen_at ? +new Date(m.last_seen_at) : 0;
    lastSeenByChat.set(m.chat_id, ls);
  }

  SB.chats = (chats || []).map(c => mapChat(c, membersByChat.get(c.id) || [], lastSeenByChat.get(c.id) || {}));
  return SB.chats;
}

async function sbLoadProfilesByIds(ids) {
  const missing = [...new Set(ids.filter(Boolean))].filter(id => !SB.profilesById.has(id));
  if (!missing.length) return;
  const { data, error } = await sb.from('profiles').select('*').in('id', missing);
  if (error) throw error;
  for (const row of (data || [])) mapProfile(row);
}

async function sbLoadMessages(chatId, limit = 80) {
  const { data, error } = await sb.from('messages').select('*').eq('chat_id', chatId).order('created_at', { ascending: false }).limit(limit);
  if (error) throw error;
  const rows = (data || []).slice().reverse();
  const senderIds = [...new Set(rows.map(r => r.sender_id).filter(Boolean))];
  await sbLoadProfilesByIds(senderIds);
  return cacheMessages(chatId, rows);
}

function sbUserId() { return SB.profile?.id || SB.authUserId || null; }

/* ---------- утилиты ---------- */
const $ = (s, r = document) => r.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
const hashStr = s => { let h = 5381; for (const c of s) h = ((h * 33) ^ c.charCodeAt(0)) >>> 0; return 'h' + h.toString(36); };

function fmtTime(ts) { const d = new Date(ts); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
function fmtDur(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
const MONTHS = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
function sameDay(a, b) { return a.toDateString() === b.toDateString(); }
function fmtDay(ts) {
  const d = new Date(ts), now = new Date();
  if (sameDay(d, now)) return 'Сегодня';
  const y = new Date(now); y.setDate(now.getDate() - 1);
  if (sameDay(d, y)) return 'Вчера';
  return d.getDate() + ' ' + MONTHS[d.getMonth()];
}
function fmtListTime(ts) {
  const d = new Date(ts), now = new Date();
  if (sameDay(d, now)) return fmtTime(ts);
  return String(d.getDate()).padStart(2, '0') + '.' + String(d.getMonth() + 1).padStart(2, '0');
}
function plural(n, one, few, many) {
  const m10 = n % 10, m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}

/* ---------- иконки ---------- */
const ICON = (name, size = 20) => {
  const P = {
    menu: '<path d="M3 6h18M3 12h18M3 18h18"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M16.5 16.5 21 21"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    send: '<path d="M22 2 11 13M22 2l-7 20-4-9-9-4 20-7z"/>',
    back: '<path d="M19 12H5M12 19l-7-7 7-7"/>',
    close: '<path d="M18 6 6 18M6 6l12 12"/>',
    chev: '<path d="M9 18l6-6-6-6"/>',
    moon: '<path d="M21 12.8A9 9 0 1 1 11.2 3 7 7 0 0 0 21 12.8z"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    gear: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.1a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 4.6 14a1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 11 4.6V4a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>',
    users: '<path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M23 21v-2a4 4 0 0 0-3-3.9M16 3.1a4 4 0 0 1 0 7.8"/>',
    mega: '<path d="M3 11l18-5v12L3 14v-3z"/><path d="M11.6 16.8a3 3 0 1 1-5.8-1.6"/>',
    edit: '<path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.5 2.5a2.1 2.1 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>',
    logout: '<path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><path d="M16 17l5-5-5-5M21 12H9"/>',
    lock: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    cam: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
    spark: '<path d="M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5L12 2z"/>',
    palette: '<circle cx="12" cy="12" r="10"/><circle cx="8.5" cy="10.5" r="1"/><circle cx="12" cy="7.5" r="1"/><circle cx="15.5" cy="10.5" r="1"/><circle cx="11" cy="15" r="1"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
    phone: '<path d="M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1 19.5 19.5 0 0 1-6-6A19.8 19.8 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7c.1 1 .4 2 .7 2.8a2 2 0 0 1-.5 2.1L8 9.9a16 16 0 0 0 6 6l1.3-1.3a2 2 0 0 1 2.1-.5c.9.3 1.9.6 2.8.7a2 2 0 0 1 1.8 2z"/>',
    video: '<path d="M23 7l-7 5 7 5V7z"/><rect x="1" y="5" width="15" height="14" rx="2"/>',
    mic: '<path d="M12 2a3 3 0 0 1 3 3v6a3 3 0 0 1-6 0V5a3 3 0 0 1 3-3z"/><path d="M19 10v1a7 7 0 0 1-14 0v-1M12 18v4M8 22h8"/>',
    micoff: '<path d="M1 1l22 22"/><path d="M9 9v2a3 3 0 0 0 4.6 2.6M15 9.3V5a3 3 0 0 0-5.9-.7"/><path d="M19 10v1a7 7 0 0 1-10.5 6.1M5 11v-1"/>',
    trash: '<path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    chat: '<path d="M21 11.5a8.4 8.4 0 0 1-9 8.4 8.6 8.6 0 0 1-3.8-.9L3 21l2-4.2A8.4 8.4 0 1 1 21 11.5z"/>',
    clip: '<path d="M21.4 11.05l-9.19 9.19a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>',
    copy: '<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
    image: '<rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    phoneoff: '<path d="M10.7 5.4 13 3M22 16.9v3a2 2 0 0 1-2.2 2 19.8 19.8 0 0 1-8.6-3.1M5.2 12.9A19.5 19.5 0 0 1 2.1 4.2 2 2 0 0 1 4.1 2h3a2 2 0 0 1 2 1.7M1 1l22 22"/>',
  };
  if (name === 'play') return `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path fill="currentColor" d="M7 4.5 20 12 7 19.5v-15z"/></svg>`;
  if (name === 'pause') return `<svg width="${size}" height="${size}" viewBox="0 0 24 24"><path fill="currentColor" d="M6.5 4.5h4v15h-4zM13.5 4.5h4v15h-4z"/></svg>`;
  return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${P[name] || ''}</svg>`;
};

/* ---------- аватары: однотонные спокойные тона ---------- */
const PALETTE = ['#35536e', '#4a4262', '#6e3a4a', '#2f5d55', '#6b5130', '#3e5d35', '#5d3a5e', '#2f4f6b', '#57432e', '#31545e'];
const solidColor = s => { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return PALETTE[h % PALETTE.length]; };
const initials = n => String(n || '?').trim().split(/\s+/).slice(0, 2).map(w => w[0]).join('').toUpperCase();

function avatarHTML(name, avatar, cls = 'a48') {
  if (avatar) return `<div class="avatar ${cls}" style="background-image:url('${avatar}')"></div>`;
  return `<div class="avatar ${cls}" style="background:${solidColor(name)}">${esc(initials(name))}</div>`;
}

function compressImage(file, maxSide = 160, quality = .85) {
  return new Promise((res, rej) => {
    const img = new Image();
    img.onload = () => {
      const k = Math.min(1, maxSide / Math.max(img.width, img.height));
      const w = Math.max(1, Math.round(img.width * k));
      const h = Math.max(1, Math.round(img.height * k));
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d').drawImage(img, 0, 0, w, h);
      res({ data: c.toDataURL('image/jpeg', quality), w, h });
    };
    img.onerror = rej;
    img.src = URL.createObjectURL(file);
  });
}

/* ---------- email-проверка, приватность, донаты ---------- */
const genCode = () => String(Math.floor(100000 + Math.random() * 900000));
const validEmail = e => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(String(e || '').trim());
const DONATE_BASE = 'https://vibegram.vercel.app/donate';
const PRIV_DEF = { write: 'all', call: 'all', donate: 'all', showBalance: true };
const privOf = u => ({ ...PRIV_DEF, ...((u && u.priv) || {}) });
const donateURL = u => `${DONATE_BASE}?u=${encodeURIComponent(u.uname)}&id=${encodeURIComponent(u.donateId || 'x')}`;

// «контакт» = есть общий чат (кроме текущего) или другой диалог
function isContact(otherUname, exceptChat) {
  return db.chats.some(c =>
    c !== exceptChat &&
    c.members.includes(state.session) &&
    c.members.includes(otherUname) &&
    (c.type !== 'dm' || (c.members.includes(state.session) && c.members.includes(otherUname))));
}

function linkify(t) {
  let h = esc(t);
  h = h.replace(/https:\/\/vibegram\.vercel\.app\/donate\?u=([A-Za-z0-9_]+)&amp;id=([A-Za-z0-9]+)/g,
    (m, un) => `<a class="donate-chip" data-act="open-donate" data-uname="${un}">${ICON('spark', 12)} Поддержать @${un}</a>`);
  h = h.replace(/https?:\/\/[^\s<]+/g, m => `<a href="${m}" target="_blank" rel="noopener">${m}</a>`);
  return h;
}

function countUp(el) {
  const target = Math.max(0, parseInt(el.dataset.target, 10) || 0);
  if (typeof requestAnimationFrame !== 'function') { el.textContent = target.toLocaleString('ru-RU'); return; }
  const t0 = Date.now(), dur = 700;
  const step = () => {
    const p = Math.min(1, (Date.now() - t0) / dur);
    const eased = 1 - Math.pow(1 - p, 3);
    el.textContent = Math.round(target * eased).toLocaleString('ru-RU');
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- медиа ---------- */
async function getMedia(c) {
  try { return await navigator.mediaDevices.getUserMedia(c); } catch { return null; }
}
function pickMime(list) {
  try { return list.find(t => MediaRecorder.isTypeSupported(t)) || ''; } catch { return ''; }
}
function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

/* ---------- хранилище / кэш ---------- */
const SES_KEY = 'vibegram_session', PREF_KEY = 'vibegram_prefs';
let db, prefs, state;

function saveDB() { /* данные хранятся в Supabase */ }
function loadDB() {
  db = { users: {}, chats: [], seeded: true };
  try { prefs = JSON.parse(localStorage.getItem(PREF_KEY)) || null; } catch { prefs = null; }
  prefs = { theme: (prefs && prefs.theme) === 'dark' ? 'dark' : 'light' };
}
function savePrefs() { localStorage.setItem(PREF_KEY, JSON.stringify(prefs)); }
function applyPrefs() { document.documentElement.dataset.theme = prefs.theme; }

const BOT = 'VibeGram';
function seed() { db.seeded = true; }

/* ---------- Supabase <-> in-memory bridge ---------- */
function sbMyId() { return SB.profile?.id || null; }
function sbMyUname() { return SB.profile?.uname || state.session || null; }

function upsertUserCache(p) {
  if (!p) return null;
  const u = {
    id: p.id,
    uname: p.uname,
    name: p.name || p.uname,
    bio: p.bio || '',
    avatar: p.avatar || null,
    balance: Number(p.balance || 0),
    email: p.email || '',
    verified: true,
    priv: { ...PRIV_DEF, ...(p.priv || {}) },
    donateId: p.donateId || p.id,
    created: p.created || Date.now(),
  };
  db.users[u.uname] = u;
  return u;
}

function syncProfileToCache() {
  if (SB.profile) upsertUserCache(SB.profile);
}

function chatFromSB(row, members, lastSeen) {
  const c = mapChat(row, members, lastSeen);
  c.owner = c.ownerUname || c.owner;
  c._sbId = row.id;
  c.members = members;
  c.lastSeen = lastSeen || {};
  c.messages = SB.messagesByChat.get(row.id) || [];
  return c;
}

function upsertChatCache(c) {
  const i = db.chats.findIndex(x => x.id === c.id);
  if (i >= 0) db.chats[i] = c; else db.chats.push(c);
  return c;
}

function getCachedChat(chatId) { return db.chats.find(c => c.id === chatId); }

function normalizeMsg(m) {
  if (!m) return m;
  if (m.kind === 'system') m.system = true;
  if (m.system === true && !m.text) m.text = '';
  return m;
}

async function refreshAllFromSupabase() {
  if (!sb) return;
  await sbEnsureProfile();
  syncProfileToCache();
  await sbLoadChats();
  db.chats = [];
  for (const c of SB.chats) {
    const cached = chatFromSB({ id: c.id, type: c.type, title: c.title, uname: c.uname, bio: c.bio, avatar_url: c.avatar, owner_id: SB.profilesById.get([...SB.profilesById.values()].find(p => p.uname === c.owner)?.id || '')?.id || c.owner, created_at: new Date(c.created).toISOString(), updated_at: new Date(c.updated).toISOString() }, c.members, c.lastSeen);
    // fix owner id mapping
    const ownerProf = getProfileByUname(c.ownerUname || c.owner);
    cached.owner = ownerProf?.uname || c.ownerUname || c.owner;
    cached._sbId = c.id;
    cached.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
    upsertChatCache(cached);
  }
  // load latest messages for each chat in background-lite sequence
  for (const c of db.chats) {
    try {
      const msgs = await sbLoadMessages(c.id, 60);
      c.messages = msgs.map(normalizeMsg);
    } catch (e) { console.warn('load messages failed', c.id, e); }
  }
  state.session = sbMyUname();
  localStorage.setItem(SES_KEY, state.session || '');
  return db;
}

async function ensureChatMessages(chatId) {
  const c = getCachedChat(chatId);
  if (!c) return;
  try {
    const msgs = await sbLoadMessages(chatId, 120);
    c.messages = msgs.map(normalizeMsg);
  } catch (e) { console.warn('ensureChatMessages', e); }
}

/* ---------- Realtime ---------- */
function stopRealtime() {
  if (SB.channel) { try { sb.removeChannel(SB.channel); } catch {} SB.channel = null; }
  if (SB.callChannel) { try { sb.removeChannel(SB.callChannel); } catch {} SB.callChannel = null; }
}

function handleCallSignal(signal) { window.__vgHandleCallSignal?.(signal); }

function startRealtime() {
  if (!sb || !sbMyId()) return;
  stopRealtime();
  const myId = sbMyId();

  SB.channel = sb.channel('vg-' + myId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'messages' }, async (payload) => {
      const row = payload.new;
      if (!row?.chat_id) return;
      await sbLoadProfilesByIds([row.sender_id].filter(Boolean));
      const msg = upsertMessage(row);
      const c = getCachedChat(row.chat_id);
      if (c) {
        c.messages = (SB.messagesByChat.get(row.chat_id) || []).map(normalizeMsg);
        c.updated = Math.max(c.updated || 0, msg.ts);
        if (state.route.view === 'chat' && state.route.id === c.id) {
          (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
          sb.from('chat_members').update({ last_seen_at: new Date().toISOString() }).eq('chat_id', c.id).eq('user_id', myId).then(() => {});
        }
        render();
        scrollChatToBottom();
      } else {
        // chat not in cache - refresh
        try { await refreshAllFromSupabase(); render(); } catch {}
      }
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chat_members', filter: `user_id=eq.${myId}` }, async () => {
      try { await refreshAllFromSupabase(); render(); } catch (e) { console.warn('realtime member refresh', e); }
    })
    .on('postgres_changes', { event: '*', schema: 'public', table: 'chats' }, async (payload) => {
      const row = payload.new || payload.old;
      if (!row?.id) return;
      if (getCachedChat(row.id)) {
        try { await refreshAllFromSupabase(); render(); } catch {}
      }
    })
    .subscribe((status) => { console.log('Realtime', status); });

  SB.callChannel = sb.channel('vg-calls-' + myId)
    .on('postgres_changes', { event: 'INSERT', schema: 'public', table: 'call_signals', filter: `to_user_id=eq.${myId}` }, (payload) => {
      handleCallSignal(payload.new);
    })
    .subscribe();
}

function scrollChatToBottom() {
  const box = $('#messages');
  if (box) box.scrollTop = box.scrollHeight;
}

/* ---------- Web Push ---------- */
function urlBase64ToUint8Array(base64String) {
  const padding = '='.repeat((4 - base64String.length % 4) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; ++i) out[i] = raw.charCodeAt(i);
  return out;
}

async function ensurePush() {
  try {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !sb || !sbMyId()) return;
    const reg = await navigator.serviceWorker.register('/sw.js');
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') return;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY),
      });
    }
    const json = sub.toJSON();
    await sb.from('push_subscriptions').upsert({
      user_id: sbMyId(),
      endpoint: json.endpoint,
      p256dh: json.keys?.p256dh || '',
      auth: json.keys?.auth || '',
      user_agent: navigator.userAgent,
      updated_at: new Date().toISOString(),
    }, { onConflict: 'endpoint' });
  } catch (e) {
    console.warn('push setup failed', e);
  }
}

/* ---------- доступ к данным ---------- */
const me = () => db.users[state.session] || (SB.profile ? upsertUserCache(SB.profile) : null);
const getChat = id => db.chats.find(c => c.id === id);
const displayName = uname => db.users[uname]?.name || uname;
const isMember = (c, u) => (c.members || []).includes(u);
function findMsg(mid) {
  for (const c of db.chats) { const m = (c.messages || []).find(x => x.id === mid); if (m) return m; }
  return null;
}

function chatTitle(c) {
  if (c.type === 'dm') return displayName((c.members || []).find(x => x !== state.session));
  return c.title;
}
function chatAvatarData(c) {
  if (c.type === 'dm') {
    const other = (c.members || []).find(x => x !== state.session);
    const u = db.users[other];
    return { name: displayName(other), avatar: u?.avatar || null };
  }
  return { name: c.title, avatar: c.avatar };
}
function chatMeta(c) {
  if (c.type === 'channel') return `${(c.members||[]).length} ${plural((c.members||[]).length, 'подписчик', 'подписчика', 'подписчиков')}`;
  if (c.type === 'group') return `${(c.members||[]).length} ${plural((c.members||[]).length, 'участник', 'участника', 'участников')}`;
  return '';
}
function lastTs(c) { return c.messages?.length ? c.messages[c.messages.length - 1].ts : (c.created || 0); }
function lastMsg(c) { return c.messages?.length ? c.messages[c.messages.length - 1] : null; }
function unreadCount(c) {
  const seen = (c.lastSeen || {})[state.session] || 0;
  return (c.messages || []).filter(m => m.ts > seen && m.from !== state.session && !m.system).length;
}
function msgPreview(m) {
  if (!m) return '';
  if (m.system) return m.system;
  if (m.media?.kind === 'voice') return '🎤 Голосовое сообщение';
  if (m.media?.kind === 'circle') return '⭕ Видеосообщение';
  if (m.media?.kind === 'video' || m.media?.kind === 'videofile') return '🎬 Видео';
  if (m.media?.kind === 'image') return '🖼 Фото';
  return m.text;
}
function previewHTML(c) {
  const m = lastMsg(c);
  if (!m) return c.type === 'channel' ? esc(chatMeta(c)) : '<span style="opacity:.7">Нет сообщений</span>';
  const who = (c.type === 'group' || c.type === 'channel') && m.from !== state.session ? esc(displayName(m.from)) + ': ' : (m.from === state.session ? 'Вы: ' : '');
  return esc(who + msgPreview(m));
}
async function dmFor(otherUname) {
  let c = db.chats.find(x => x.type === 'dm' && x.members.includes(state.session) && x.members.includes(otherUname));
  if (c) return c;
  if (!sb) return null;
  const { data: chatId, error } = await sb.rpc('get_or_create_dm', { other_uname: otherUname });
  if (error) throw error;
  await refreshAllFromSupabase();
  c = db.chats.find(x => x.id === chatId) || db.chats.find(x => x.type === 'dm' && x.members.includes(state.session) && x.members.includes(otherUname));
  return c || null;
}
function uniqueUname(base, ignore = null) {
  let u = base, i = 1;
  const taken = s => db.users[s] || db.chats.some(c => c.uname === s && (ignore === null || c.id !== ignore));
  while (taken(u)) u = base + (++i);
  return u;
}

/* ---------- состояние ---------- */
state = {
  session: null,
  route: { view: 'chats' },
  settingsTab: 'root',
  query: '',
  filter: 'all',
  authTab: 'login',
  authErr: '',
  draft: {},
  typing: null,
  drawer: false,
  rec: null,     // идёт запись голоса {chatId}
  circle: null,  // запись кружка
  call: null,    // звонок
  pendingVerify: null, // {uname, email, name}
  authLoading: false,
  donate: null,  // {uname, sel}
};

/* ---------- toast ---------- */
function toast(msg) {
  const t = document.createElement('div');
  t.className = 'toast';
  t.textContent = msg;
  $('#toast-root').appendChild(t);
  setTimeout(() => { t.classList.add('bye'); setTimeout(() => t.remove(), 300); }, 2400);
}

/* ============================================================
   АВТОРИЗАЦИЯ
   ============================================================ */
function authHTML() {
  const t = state.authTab;
  if (t === 'verify') {
    return `
    <div class="auth">
      <div class="auth-blob b1"></div><div class="auth-blob b2"></div>
      <button class="auth-theme" data-act="toggle-theme" title="Тема">${ICON(prefs.theme === 'dark' ? 'sun' : 'moon')}</button>
      <form class="auth-card" data-form="verify" autocomplete="off">
        <div class="auth-logo">${ICON('check', 40)}</div>
        <h1>Подтвердите email</h1>
        <p class="sub">Мы отправили код подтверждения на <b>${esc(state.pendingVerify?.email || '')}</b>.<br><span style="font-size:12.5px;opacity:.75">Введите код из письма, чтобы завершить регистрацию.</span></p>
        <div class="field"><label>Код из письма</label>
          <input class="input verify-code-input" name="code" inputmode="numeric" maxlength="8" placeholder="6 цифр" required></div>
        <div class="err">${esc(state.authErr)}</div>
        <button class="btn block" type="submit" ${state.authLoading ? 'disabled' : ''}>${state.authLoading ? 'Проверяем...' : 'Подтвердить и войти'}</button>
        <button class="btn ghost block" type="button" data-act="resend-code" ${state.authLoading ? 'disabled' : ''}>Отправить код снова</button>
        <button class="btn ghost block" type="button" data-act="auth-tab" data-tab="login">Назад ко входу</button>
      </form>
    </div>`;
  }
  return `
  <div class="auth">
    <div class="auth-blob b1"></div><div class="auth-blob b2"></div>
    <button class="auth-theme" data-act="toggle-theme" title="Тема">${ICON(prefs.theme === 'dark' ? 'sun' : 'moon')}</button>
    <form class="auth-card" data-form="auth" autocomplete="off">
      <div class="auth-logo">V</div>
      <h1>VibeGram</h1>
      <p class="sub">${t === 'login' ? 'Войдите, чтобы продолжить общение' : 'Регистрация по email — за 15 секунд'}</p>
      <div class="tabs">
        <div class="tab-ind ${t === 'register' ? 'right' : ''}"></div>
        <button type="button" class="${t === 'login' ? 'on' : ''}" data-act="auth-tab" data-tab="login">Вход</button>
        <button type="button" class="${t === 'register' ? 'on' : ''}" data-act="auth-tab" data-tab="register">Регистрация</button>
      </div>
      ${t === 'register' ? `
        <div class="field"><label>Имя</label><input class="input" name="name" maxlength="40" placeholder="Как вас зовут?" required></div>
        <div class="field"><label>Юзернейм</label><input class="input" name="uname" maxlength="32" placeholder="например, ivan_2026" autocapitalize="none" required></div>
        <div class="field"><label>Email</label><input class="input" name="email" type="email" placeholder="you@mail.com" autocapitalize="none" required></div>
      ` : `
        <div class="field"><label>Email</label><input class="input" name="email" type="email" placeholder="you@mail.com" autocapitalize="none" required></div>
      `}
      <div class="field"><label>Пароль</label><input class="input" name="pass" type="password" placeholder="Минимум 6 символов" required></div>
      <div class="err">${esc(state.authErr)}</div>
      <button class="btn block" type="submit" ${state.authLoading ? 'disabled' : ''}>${state.authLoading ? 'Подождите...' : (t === 'login' ? 'Войти' : 'Создать аккаунт')}</button>
    </form>
  </div>`;
}

function sbErrorMessage(err) {
  const msg = String(err?.message || err || 'Ошибка');
  if (/invalid login credentials/i.test(msg)) return 'Неверный email или пароль';
  if (/email not confirmed/i.test(msg)) return 'Email не подтверждён. Введите код из письма.';
  if (/user already registered/i.test(msg)) return 'На этот email уже зарегистрирован аккаунт';
  if (/token has expired|otp expired/i.test(msg)) return 'Код истёк. Зарегистрируйтесь ещё раз или запросите новый код.';
  if (/invalid token|token.*invalid|otp.*invalid/i.test(msg)) return 'Неверный код подтверждения';
  if (/email rate limit/i.test(msg)) return 'Слишком много попыток. Подождите немного и попробуйте снова.';
  if (/password/i.test(msg) && /least/i.test(msg)) return 'Пароль должен быть не короче 6 символов';
  return msg;
}

function ensureLocalUser({ uname, name, email, supabaseId }) {
  let u = (supabaseId && Object.values(db.users).find(x => x.supabaseId === supabaseId)) || null;
  if (!u) u = db.users[uname] || null;

  if (u && u.uname !== uname) {
    uname = u.uname;
  } else if (!u && db.users[uname] && db.users[uname].supabaseId && supabaseId && db.users[uname].supabaseId !== supabaseId) {
    uname = uniqueUname(uname);
  }

  if (!u) {
    u = {
      uname,
      name: name || uname,
      bio: '',
      avatar: null,
      pass: '',
      balance: 100,
      email: email || '',
      verified: true,
      priv: { ...PRIV_DEF },
      donateId: uid(),
      created: Date.now(),
      supabaseId: supabaseId || '',
    };
    db.users[uname] = u;
  } else {
    u.email = email || u.email;
    u.name = u.name || name || uname;
    u.verified = true;
    if (supabaseId) u.supabaseId = supabaseId;
    if (!db.users[u.uname]) db.users[u.uname] = u;
  }

  const ch = db.chats.find(c => c.uname === 'vibegram');
  if (ch && !ch.members.includes(u.uname)) ch.members.push(u.uname);

  const hasDM = db.chats.some(c => c.type === 'dm' && c.members.includes(u.uname) && c.members.includes(BOT));
  if (!hasDM) {
    db.chats.push({
      id: uid(), type: 'dm', title: '', uname: '', bio: '', avatar: null,
      owner: BOT, members: [u.uname, BOT],
      messages: [{
        id: uid(), from: BOT, ts: Date.now(),
        text: `Привет, ${u.name}! Email подтверждён — добро пожаловать в VibeGram 🎉\n\nЗдесь можно:\n• создавать группы и каналы (кнопка ＋ слева)\n• искать людей, группы и каналы (поиск)\n• записывать голосовые 🎤 и видеокружки ⭕\n• отправлять фото и видео 📎\n• звонить 📞 прямо из чата\n• донатить через баланс ✦\n\nПриятного общения!`,
      }],
      lastSeen: {}, created: Date.now(),
    });
  }

  saveDB();
  return u;
}

async function finishSupabaseLogin(user, meta = {}) {
  SB.authUserId = user?.id || SB.authUserId;
  state.authLoading = true;
  state.authErr = '';
  try {
    await refreshAllFromSupabase();
    state.pendingVerify = null;
    state.authTab = 'login';
    state.authErr = '';
    state.authLoading = false;
    state.session = sbMyUname();
    localStorage.setItem(SES_KEY, state.session || '');
    startRealtime();
    ensurePush().catch(() => {});
    render();
    handleDonateLink();
  } catch (e) {
    console.error('finishSupabaseLogin', e);
    // fallback to minimal local profile so UI is not stuck
    const email = String(user?.email || meta.email || '').toLowerCase();
    const md = { ...(user?.user_metadata || {}), ...meta };
    let uname = String(md.uname || '').trim() || (email.split('@')[0] || 'user').replace(/[^A-Za-z0-9_]/g, '_').slice(0, 20) || 'user';
    uname = uniqueUname(uname);
    const name = String(md.name || uname).trim() || uname;
    ensureLocalUser({ uname, name, email, supabaseId: user?.id });
    state.authLoading = false;
    state.pendingVerify = null;
    login(uname);
    toast('Не удалось загрузить данные из Supabase. Проверьте SQL-схему и политики.');
  }
}

async function doAuthSubmit(form) {
  if (!sb) { state.authErr = 'Supabase не подключён. Проверьте интернет и настройки.'; render(); return; }
  const fd = new FormData(form);
  const pass = String(fd.get('pass') || '');
  const fail = m => { state.authErr = m; state.authLoading = false; render(); };

  if (pass.length < 6) return fail('Пароль должен быть не короче 6 символов');

  state.authLoading = true;
  state.authErr = '';
  render();

  try {
    if (state.authTab === 'login') {
      const email = String(fd.get('email') || '').trim().toLowerCase();
      if (!validEmail(email)) return fail('Введите корректный email');

      const { data, error } = await sb.auth.signInWithPassword({ email, password: pass });
      if (error) {
        if (/email not confirmed/i.test(error.message || '')) {
          state.authLoading = false;
          state.authErr = '';
          state.pendingVerify = { email, uname: '', name: '' };
          state.authTab = 'verify';
          render();
          toast('Email не подтверждён. Введите код из письма.');
          return;
        }
        return fail(sbErrorMessage(error));
      }
      state.authLoading = false;
      await finishSupabaseLogin(data.user, { email });
      toast('Вход выполнен');
    } else {
      const uname = String(fd.get('uname') || '').trim();
      const email = String(fd.get('email') || '').trim().toLowerCase();
      const name = String(fd.get('name') || '').trim() || uname;

      if (!/^[A-Za-z0-9_]{3,32}$/.test(uname)) return fail('Юзернейм: 3–32 знака, латиница, цифры и «_»');
      if (!validEmail(email)) return fail('Введите корректный email');
      if (db.users[uname]) return fail('Юзернейм уже занят');

      const { data, error } = await sb.auth.signUp({
        email,
        password: pass,
        options: { data: { uname, name } },
      });
      if (error) return fail(sbErrorMessage(error));

      if (data.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
        return fail('На этот email уже зарегистрирован аккаунт');
      }

      if (data.session?.user) {
        state.authLoading = false;
        await finishSupabaseLogin(data.session.user, { uname, name, email });
        toast('Аккаунт создан');
        return;
      }

      state.authLoading = false;
      state.authErr = '';
      state.pendingVerify = { uname, email, name };
      state.authTab = 'verify';
      render();
      toast('Код подтверждения отправлен на email');
    }
  } catch (e) {
    fail(sbErrorMessage(e));
  }
}

async function doVerifySubmit(form) {
  if (!sb) { state.authErr = 'Supabase не подключён.'; render(); return; }
  const code = String(new FormData(form).get('code') || '').trim();
  const pv = state.pendingVerify;
  if (!pv?.email) { state.authTab = 'login'; state.authErr = ''; render(); return; }
  if (!code) { state.authErr = 'Введите код из письма'; render(); return; }

  state.authLoading = true;
  state.authErr = '';
  render();

  try {
    const { data, error } = await sb.auth.verifyOtp({
      email: pv.email,
      token: code,
      type: 'signup',
    });
    if (error) {
      state.authLoading = false;
      state.authErr = sbErrorMessage(error);
      render();
      return;
    }
    state.authLoading = false;
    await finishSupabaseLogin(data.user, pv);
    toast('Email подтверждён');
  } catch (e) {
    state.authLoading = false;
    state.authErr = sbErrorMessage(e);
    render();
  }
}

async function resendVerifyCode() {
  if (!sb) { state.authErr = 'Supabase не подключён.'; render(); return; }
  const email = state.pendingVerify?.email;
  if (!email) { state.authErr = 'Сначала укажите email.'; render(); return; }
  state.authLoading = true;
  state.authErr = '';
  render();
  try {
    const { error } = await sb.auth.resend({ type: 'signup', email });
    state.authLoading = false;
    if (error) { state.authErr = sbErrorMessage(error); render(); return; }
    state.authErr = '';
    render();
    toast('Код отправлен повторно');
  } catch (e) {
    state.authLoading = false;
    state.authErr = sbErrorMessage(e);
    render();
  }
}
function login(uname) {
  state.session = uname;
  localStorage.setItem(SES_KEY, uname);
  state.route = { view: 'chats' };
  state.query = ''; state.filter = 'all';
  render();
}
async function logout() {
  stopRealtime();
  SB.profile = null; SB.authUserId = null; SB.ready = false;
  SB.profilesById.clear(); SB.profilesByUname.clear();
  SB.messagesByChat.clear(); SB.chats = [];
  db = { users: {}, chats: [], seeded: true };
  state.session = null;
  localStorage.removeItem(SES_KEY);
  state.route = { view: 'chats' };
  try { if (sb) await sb.auth.signOut(); } catch {}
  render();
}

/* ============================================================
   СПИСОК ЧАТОВ
   ============================================================ */
function matchQ(c, q) {
  return (c.title || '').toLowerCase().includes(q) || (c.uname || '').toLowerCase().includes(q) || (c.bio || '').toLowerCase().includes(q);
}
function visibleChats() {
  const q = state.query.trim().toLowerCase();
  const f = state.filter;
  if (q) {
    const chats = db.chats.filter(c => c.uname && matchQ(c, q))
      .filter(c => f === 'all' || f === (c.type === 'channel' ? 'channels' : 'groups'));
    const users = Object.values(db.users).filter(u => !u.bot && u.uname !== state.session)
      .filter(u => f === 'all' || f === 'users')
      .filter(u => u.name.toLowerCase().includes(q) || u.uname.toLowerCase().includes(q) || (u.bio || '').toLowerCase().includes(q));
    return { chats, users };
  }
  let chats = db.chats.filter(c => isMember(c, state.session));
  if (f === 'chats') chats = chats.filter(c => c.type === 'dm');
  if (f === 'channels') chats = chats.filter(c => c.type === 'channel');
  if (f === 'groups') chats = chats.filter(c => c.type === 'group');
  if (f === 'users') {
    const users = Object.values(db.users).filter(u => !u.bot && u.uname !== state.session);
    return { chats: [], users };
  }
  return { chats: chats.sort((a, b) => lastTs(b) - lastTs(a)), users: [] };
}

let __searchSeq = 0;
async function sbSearchRemote(q) {
  q = String(q || '').trim();
  if (!q || !sb) return;
  const seq = ++__searchSeq;
  try {
    const like = `%${q}%`;
    const [{ data: profs }, { data: chats }] = await Promise.all([
      sb.from('profiles').select('*').or(`uname.ilike.${like},name.ilike.${like},bio.ilike.${like}`).limit(20),
      sb.from('chats').select('*').in('type', ['group', 'channel']).or(`uname.ilike.${like},title.ilike.${like},bio.ilike.${like}`).limit(20),
    ]);
    if (seq !== __searchSeq) return;
    for (const p of (profs || [])) upsertUserCache(mapProfile(p));
    for (const row of (chats || [])) {
      if (!getCachedChat(row.id)) {
        upsertChatCache({
          id: row.id, type: row.type, title: row.title || '', uname: row.uname || '', bio: row.bio || '',
          avatar: row.avatar_url || null, owner: getProfileById(row.owner_id)?.uname || row.owner_id,
          members: [], lastSeen: {}, created: row.created_at ? +new Date(row.created_at) : Date.now(),
          updated: row.updated_at ? +new Date(row.updated_at) : Date.now(), messages: [], _sbId: row.id,
        });
      }
    }
    if (state.query.trim() === q) {
      const list = $('#chatList');
      if (list) list.innerHTML = listHTML();
    }
  } catch (e) { console.warn('search', e); }
}

function chatItemHTML(c, active, idx) {
  const a = chatAvatarData(c);
  const m = lastMsg(c);
  const n = unreadCount(c);
  return `
  <button class="chat-item ${active ? 'on' : ''}" data-act="open-chat" data-id="${c.id}" style="animation-delay:${Math.min(idx, 10) * 25}ms">
    ${avatarHTML(a.name, a.avatar, 'a48')}
    <div class="ci-body">
      <div class="ci-top"><span class="ci-name">${esc(chatTitle(c))}</span>${m ? `<span class="ci-time">${fmtListTime(m.ts)}</span>` : ''}</div>
      <div class="ci-bottom"><span class="ci-prev">${previewHTML(c)}</span>${n ? `<span class="badge">${n}</span>` : ''}</div>
    </div>
  </button>`;
}
function userItemHTML(u, idx) {
  return `
  <button class="chat-item" data-act="open-user" data-user="${esc(u.uname)}" style="animation-delay:${Math.min(idx, 10) * 25}ms">
    ${avatarHTML(u.name, u.avatar, 'a48')}
    <div class="ci-body">
      <div class="ci-top"><span class="ci-name">${esc(u.name)}</span></div>
      <div class="ci-bottom"><span class="ci-prev">@${esc(u.uname)}${u.bio ? ' · ' + esc(u.bio) : ''}</span></div>
    </div>
  </button>`;
}

function listHTML() {
  const { chats, users } = visibleChats();
  const activeId = state.route.view === 'chat' ? state.route.id : null;
  if (!chats.length && !users.length) {
    return `<div class="empty" style="flex:1"><div class="emoji">🔍</div><div>Ничего не найдено.<br>Попробуйте другой запрос.</div></div>`;
  }
  let html = '';
  if (chats.length) {
    if (state.query.trim()) html += `<div class="section-label">Каналы и группы</div>`;
    html += chats.map((c, i) => chatItemHTML(c, c.id === activeId, i)).join('');
  }
  if (users.length) {
    html += `<div class="section-label">${state.query.trim() ? 'Пользователи' : 'Люди'}</div>`;
    html += users.map((u, i) => userItemHTML(u, i)).join('');
  }
  return html;
}

/* ============================================================
   ЧАТ
   ============================================================ */
function waveBars(mid, dur) {
  let h = 0; for (const c of mid) h = (h * 33 + c.charCodeAt(0)) >>> 0;
  const n = Math.max(10, Math.min(30, Math.round(dur * 2)));
  let out = '';
  for (let i = 0; i < n; i++) { h = (h * 1103515245 + 12345) >>> 0; out += `<i style="height:${5 + (h % 18)}px"></i>`; }
  return out;
}

function bubbleBody(m, c) {
  if (m.media?.kind === 'voice') {
    return `
      <div class="voice" id="vp-${m.id}">
        <button class="voice-play" data-act="play-voice" data-mid="${m.id}">${ICON('play', 16)}</button>
        <div class="wave">${waveBars(m.id, m.media.dur)}</div>
        <span class="dur">${fmtDur(m.media.dur)}</span>
      </div>`;
  }
  if (m.media?.kind === 'image') {
    return `<img class="msg-media" src="${(m.media.url || m.media.data || '')}" alt="фото" data-act="view-media" data-mid="${m.id}">`;
  }
  if (m.media?.kind === 'video' || m.media?.kind === 'videofile') {
    return `<video class="msg-media msg-video" src="${(m.media.url || m.media.data || '')}" controls playsinline preload="metadata"></video>`;
  }
  return `<span class="text">${linkify(m.text || '')}</span>`;
}

function bubblesHTML(c) {
  let html = '', lastDay = '';
  for (const m of c.messages) {
    if (m.system || m.kind === 'system') { html += `<div class="sys-note"><span>${esc(m.text || (typeof m.system === 'string' ? m.system : ''))}</span></div>`; continue; }
    const day = new Date(m.ts).toDateString();
    if (day !== lastDay) { lastDay = day; html += `<div class="day-sep"><span>${fmtDay(m.ts)}</span></div>`; }
    const out = m.from === state.session;
    const author = !out && (c.type === 'group');
    if (m.media?.kind === 'circle') {
      html += `
      <div class="msg-row ${out ? 'out' : ''}">
        <div class="circle-video" id="cv-${m.id}" data-act="play-video" data-mid="${m.id}">
          <video id="v-${m.id}" playsinline preload="none"></video>
          <div class="circle-play">${ICON('play', 26)}</div>
          <span class="circle-dur">${fmtDur(m.media.dur)}</span>
        </div>
      </div>`;
      continue;
    }
    html += `
      <div class="msg-row ${out ? 'out' : ''}">
        <div class="bubble">
          ${author ? `<div class="author">${esc(displayName(m.from))}</div>` : ''}
          ${bubbleBody(m, c)}
          <span class="meta">${fmtTime(m.ts)}${m.tokens ? ` <span class="tokens-chip">${ICON('spark', 11)} ${m.tokens}</span>` : ''}</span>
        </div>
      </div>`;
  }
  if (state.typing === c.id) {
    html += `<div class="msg-row"><div class="bubble"><div class="typing"><i></i><i></i><i></i></div></div></div>`;
  }
  return html;
}

function canWrite(c) {
  if (!isMember(c, state.session)) return false;
  if (c.type === 'channel') return c.owner === state.session;
  return true;
}

function chatViewHTML() {
  const c = getChat(state.route.id);
  if (!c) return `<section class="chat-view"><div class="chat"><div class="empty"><div class="emoji">🤷</div>Чат не найден</div></div></section>`;
  const a = chatAvatarData(c);
  const isOwner = c.owner === state.session;
  const member = isMember(c, state.session);
  const subtitle = c.type === 'dm' ? `<span>был(а) недавно</span>` : `<span>${chatMeta(c)}</span>`;
  const callBtns = c.type !== 'channel' ? `
    <button class="icon-btn" data-act="start-call" data-id="${c.id}" data-v="0" title="Аудиозвонок">${ICON('phone')}</button>
    <button class="icon-btn" data-act="start-call" data-id="${c.id}" data-v="1" title="Видеозвонок">${ICON('video')}</button>` : '';

  let bottom = '';
  if ((c.type === 'channel' || c.type === 'group') && !member) {
    bottom = `<div class="channel-cta"><button class="btn" data-act="join-channel" data-id="${c.id}">${c.type === 'channel' ? 'Вступить в канал' : 'Вступить в группу'}</button></div>`;
  } else if (!canWrite(c)) {
    bottom = `<div class="channel-cta"><span class="muted">Писать может только администратор</span></div>`;
  } else if (state.rec && state.rec.chatId === c.id) {
    bottom = `
    <div class="composer">
      <div class="rec-bar">
        <span class="rec-dot"></span>
        <span class="rec-time" id="recTime">0:00</span>
        <span class="rec-hint">Идёт запись…</span>
        <button class="icon-btn" data-act="cancel-voice" title="Отменить">${ICON('trash')}</button>
        <button class="send-btn" data-act="send-voice" data-id="${c.id}" title="Отправить">${ICON('send', 19)}</button>
      </div>
    </div>`;
  } else {
    bottom = `
    <div class="composer">
      <button class="icon-btn" data-act="attach" data-id="${c.id}" title="Фото или видео">${ICON('clip')}</button>
      <button class="icon-btn" data-act="open-circle" data-id="${c.id}" title="Видеокружок">${ICON('cam')}</button>
      <div class="composer-box">
        <textarea id="msgInput" rows="1" placeholder="Сообщение…">${esc(state.draft[c.id] || '')}</textarea>
        <button class="icon-btn" data-act="start-voice" data-id="${c.id}" title="Голосовое сообщение">${ICON('mic')}</button>
      </div>
      <button class="send-btn" data-act="send" data-id="${c.id}" title="Отправить">${ICON('send', 19)}</button>
    </div>`;
  }

  return `
  <section class="chat-view">
    <div class="chat">
      <div class="chat-header">
        <button class="icon-btn back-mobile" data-act="go-chats">${ICON('back')}</button>
        ${avatarHTML(a.name, a.avatar, 'a42')}
        <div class="who" data-act="${(c.type === 'group' || c.type === 'channel') && isOwner ? 'edit-chat' : 'chat-info'}" data-id="${c.id}">
          <h2>${esc(chatTitle(c))}</h2><p>${subtitle}</p>
        </div>
        ${callBtns}
        ${(c.type === 'group' || c.type === 'channel') && isOwner ? `<button class="icon-btn" data-act="edit-chat" data-id="${c.id}" title="Настройки чата">${ICON('gear')}</button>` : ''}
      </div>
      <div class="messages" id="messages">${bubblesHTML(c)}</div>
      ${bottom}
    </div>
  </section>`;
}

/* ---------- приватность: реальная проверка по настройкам получателя ---------- */
function dmOther(c) { return c.members.find(x => x !== state.session); }
function checkWritePrivacy(c) {
  if (c.type !== 'dm') return true;
  const other = dmOther(c);
  const tu = db.users[other];
  if (tu && !tu.bot && privOf(tu).write === 'contacts' && !isContact(other, c)) {
    toast('@' + other + ': разрешил писать только контактам');
    return false;
  }
  return true;
}
function checkCallPrivacy(c) {
  if (c.type !== 'dm') return true;
  const other = dmOther(c);
  const tu = db.users[other];
  if (tu && !tu.bot && privOf(tu).call === 'contacts' && !isContact(other, c)) {
    toast('@' + other + ': принимает звонки только от контактов');
    return false;
  }
  return true;
}

/* ---------- отправка и бот ---------- */
async function sendMessage(id) {
  const c = getChat(id);
  const inp = $('#msgInput');
  if (!c || !inp) return;
  const text = inp.value.trim();
  if (!text) return;
  if (!checkWritePrivacy(c)) return;
  inp.value = '';
  inp.style.height = 'auto';
  delete state.draft[id];

  if (!sb) return;
  try {
    const { data, error } = await sb.from('messages').insert({
      chat_id: c.id,
      sender_id: sbMyId(),
      kind: 'text',
      text,
    }).select('*').single();
    if (error) throw error;
    await sbLoadProfilesByIds([data.sender_id]);
    upsertMessage(data);
    c.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
    (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
    sb.from('chat_members').update({ last_seen_at: new Date().toISOString() }).eq('chat_id', c.id).eq('user_id', sbMyId()).then(() => {});
    render();
    scrollChatToBottom();
  } catch (e) {
    console.error('sendMessage', e);
    toast('Не удалось отправить сообщение');
    inp.value = text;
    render();
  }
}
const BOT_REPLIES = [];
function botReply() {}

/* ---------- воспроизведение голосовых ---------- */
let player = null, playingId = null;
function stopVoiceUI() {
  const el = playingId && document.getElementById('vp-' + playingId);
  if (el) { el.classList.remove('played'); const b = el.querySelector('.voice-play'); if (b) b.innerHTML = ICON('play', 16); }
  playingId = null;
}
function playVoice(mid) {
  const m = findMsg(mid);
  if (!m || !m.media) return;
  const box = document.getElementById('vp-' + mid);
  if (playingId === mid && player && !player.paused) { player.pause(); stopVoiceUI(); return; }
  if (player) { player.pause(); }
  stopVoiceUI();
  player = player || new Audio();
  player.src = (m.media.url || m.media.data || '');
  playingId = mid;
  if (box) {
    box.classList.add('played');
    box.querySelector('.voice-play').innerHTML = ICON('pause', 16);
  }
  player.onended = stopVoiceUI;
  player.play().catch(() => { toast('Не удалось воспроизвести'); stopVoiceUI(); });
}
function dataURLToBlob(dataURL) {
  const [h, b64] = dataURL.split(',');
  const mime = /:(.*?);/.exec(h)?.[1] || 'application/octet-stream';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

async function sbUpload(bucket, file, pathPrefix = '') {
  const ext = (file.name?.split('.').pop() || 'bin').toLowerCase().replace(/[^a-z0-9]/g, '') || 'bin';
  const path = `${pathPrefix}${sbMyId() || 'anon'}/${Date.now()}-${Math.random().toString(36).slice(2,8)}.${ext}`;
  const { error } = await sb.storage.from(bucket).upload(path, file, { upsert: false, contentType: file.type || undefined });
  if (error) throw error;
  const { data } = sb.storage.from(bucket).getPublicUrl(path);
  return data.publicUrl;
}

async function addMedia(id, file) {
  if (!file) return;
  const c = getChat(id);
  if (!c) return;
  if (!checkWritePrivacy(c)) return;
  const isImg = /^image\//.test(file.type);
  const isVid = /^video\//.test(file.type);
  if (!isImg && !isVid) return toast('Можно отправлять фото и видео');
  try {
    let uploadFile = file;
    let kind = isImg ? 'image' : 'video';
    if (isImg) {
      const r = await compressImage(file, 1280, .85);
      uploadFile = new File([dataURLToBlob(r.data)], (file.name || 'image').replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
    } else {
      if (file.size > 20_000_000) return toast('Видео слишком большое. Максимальный размер — 20 МБ.');
    }

    if (!sb) return;
    const bucket = 'media';
    const url = await sbUpload(bucket, uploadFile, 'chat/');
    const { data, error } = await sb.from('messages').insert({
      chat_id: c.id,
      sender_id: sbMyId(),
      kind,
      text: '',
      media_url: url,
    }).select('*').single();
    if (error) throw error;
    await sbLoadProfilesByIds([data.sender_id]);
    upsertMessage(data);
    c.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
    (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
    render();
    scrollChatToBottom();
  } catch (e) { console.error(e); toast('Не удалось отправить файл'); }
}

function openMediaViewer(mid) {
  const m = findMsg(mid);
  if (!m || !m.media) return;
  const body = m.media.kind === 'image'
    ? `<img class="viewer-media" src="${(m.media.url || m.media.data || '')}" alt="">`
    : `<video class="viewer-media" src="${(m.media.url || m.media.data || '')}" controls autoplay playsinline></video>`;
  openModal(`
    <div class="modal-head"><h3>${m.media.kind === 'image' ? 'Фото' : 'Видео'}</h3>
      <button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>${body}`);
}

function playCircle(mid) {  const m = findMsg(mid);
  if (!m || !m.media) return;
  const wrap = document.getElementById('cv-' + mid);
  const v = document.getElementById('v-' + mid);
  if (!wrap || !v) return;
  if (!v.src) v.src = (m.media.url || m.media.data || '');
  if (!wrap.classList.contains('playing')) {
    wrap.classList.add('playing');
    v.currentTime = 0;
    v.play().catch(() => { wrap.classList.remove('playing'); toast('Не удалось воспроизвести'); });
    v.onended = () => wrap.classList.remove('playing');
  } else {
    v.pause();
    wrap.classList.remove('playing');
  }
}

/* ---------- запись голоса ---------- */
let voiceRec = null;
async function startVoice(id) {
  if (voiceRec) return;
  const c0 = getChat(id);
  if (!c0 || !checkWritePrivacy(c0)) return;
  const stream = await getMedia({ audio: { channelCount: 1, echoCancellation: true } });
  if (!stream) return toast('Нет доступа к микрофону');
  if (typeof MediaRecorder === 'undefined') { stream.getTracks().forEach(t => t.stop()); return toast('Браузер не поддерживает запись'); }
  const mime = pickMime(['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus', 'audio/mp4']);
  const rec = new MediaRecorder(stream, mime ? { mimeType: mime, audioBitsPerSecond: 16000 } : { audioBitsPerSecond: 16000 });
  const chunks = [];
  const start = Date.now();
  voiceRec = { rec, chunks, stream, start, cancel: false, timer: null };
  rec.ondataavailable = e => { if (e.data && e.data.size) chunks.push(e.data); };
  rec.onstop = async () => {
    stream.getTracks().forEach(t => t.stop());
    clearInterval(voiceRec.timer);
    const dur = (Date.now() - start) / 1000;
    const cancel = voiceRec.cancel;
    voiceRec = null;
    state.rec = null;
    if (cancel) { render(); return; }
    if (dur < 0.7 || !chunks.length) { render(); return toast('Слишком короткое сообщение'); }
    const blob = new Blob(chunks, { type: mime || 'audio/webm' });
    const c = getChat(id);
    if (!c || !sb) { render(); return; }
    try {
      const ext = (mime || 'audio/webm').includes('ogg') ? 'ogg' : (mime || '').includes('mp4') ? 'm4a' : 'webm';
      const file = new File([blob], `voice-${Date.now()}.${ext}`, { type: mime || 'audio/webm' });
      const url = await sbUpload('voice', file, 'chat/');
      const { data: row, error } = await sb.from('messages').insert({
        chat_id: c.id, sender_id: sbMyId(), kind: 'voice', text: '', media_url: url, media_dur: dur
      }).select('*').single();
      if (error) throw error;
      await sbLoadProfilesByIds([row.sender_id]);
      upsertMessage(row);
      c.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
      (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
      render(); scrollChatToBottom();
    } catch (e) { console.error(e); toast('Не удалось отправить голосовое'); render(); }
  };
  rec.start(250);
  state.rec = { chatId: id };
  render();
  voiceRec.timer = setInterval(() => {
    const el = document.getElementById('recTime');
    if (!el) return;
    el.textContent = fmtDur((Date.now() - start) / 1000);
    if ((Date.now() - start) / 1000 > 120) cancelOrStopVoice(false);
  }, 250);
}
function cancelOrStopVoice(cancel) {
  if (!voiceRec) return;
  voiceRec.cancel = cancel;
  try { voiceRec.rec.stop(); } catch { voiceRec = null; state.rec = null; render(); }
}

/* ---------- видеокружок ---------- */
async function openCircle(id) {
  if (state.circle) return;
  const stream = await getMedia({
    video: { width: { ideal: 320 }, height: { ideal: 320 }, frameRate: { ideal: 24 }, facingMode: 'user' },
    audio: true,
  });
  if (!stream) return toast('Нет доступа к камере');
  state.circle = { chatId: id, stream, phase: 'idle', rec: null, chunks: [], start: 0, data: null, dur: 0, timer: null };
  renderCircleModal();
}
function circleHtml() {
  const st = state.circle;
  return `
  <div class="modal-head"><h3>Видеокружок</h3>
    <button class="icon-btn" data-act="circle-cancel">${ICON('close')}</button></div>
  <div class="circle-stage ${st.phase === 'rec' ? 'rec' : ''}" id="circStage"><video id="circPrev" autoplay playsinline muted></video></div>
  ${st.phase === 'rec' ? `<div class="circle-timer" id="circTimer">0:00 / 0:15</div>` : ''}
  ${st.phase === 'stop' ? `<div class="circle-timer" style="color:var(--text-2)">${fmtDur(st.dur)}</div>` : ''}
  <div class="circle-controls">
    ${st.phase === 'idle' ? `<button class="circle-rec-btn" data-act="circle-record"><i></i></button>` : ''}
    ${st.phase === 'rec' ? `<button class="circle-rec-btn rec" data-act="circle-stop"><i></i></button>` : ''}
    ${st.phase === 'stop' ? `<button class="btn" data-act="circle-send">Отправить</button>` : ''}
  </div>`;
}
function renderCircleModal() {
  openModal(circleHtml(), root => {
    const v = root.querySelector('#circPrev');
    if (v && state.circle) v.srcObject = state.circle.stream;
  });
}
function circleRecord() {
  const st = state.circle;
  if (!st || st.phase !== 'idle') return;
  const mime = pickMime(['video/webm;codecs=vp8', 'video/webm;codecs=vp9', 'video/webm', 'video/mp4']);
  const rec = new MediaRecorder(st.stream, mime ? { mimeType: mime, videoBitsPerSecond: 250000, audioBitsPerSecond: 32000 } : {});
  st.rec = rec; st.chunks = []; st.phase = 'rec'; st.start = Date.now();
  rec.ondataavailable = e => { if (e.data && e.data.size) st.chunks.push(e.data); };
  rec.onstop = async () => {
    clearInterval(st.timer);
    st.dur = (Date.now() - st.start) / 1000;
    if (st.dur < 0.6) { st.phase = 'idle'; renderCircleModal(); return toast('Слишком короткий кружок'); }
    const blob = new Blob(st.chunks, { type: mime || 'video/webm' });
    st.data = await blobToDataURL(blob);
    st.phase = 'stop';
    renderCircleModal();
  };
  rec.start(300);
  st.timer = setInterval(() => {
    const el = document.getElementById('circTimer');
    const s = (Date.now() - st.start) / 1000;
    if (el) el.textContent = fmtDur(s) + ' / 0:15';
    if (s >= 15) circleStop();
  }, 200);
  renderCircleModal();
}
function circleStop() {
  const st = state.circle;
  if (!st || st.phase !== 'rec') return;
  try { st.rec.stop(); } catch { st.phase = 'idle'; renderCircleModal(); }
}
async function circleSend() {
  const st = state.circle;
  if (!st || st.phase !== 'stop') return;
  const c = getChat(st.chatId);
  if (!c || !checkWritePrivacy(c) || !sb) { circleCancel(); return; }
  try {
    const blob = dataURLToBlob(st.data);
    const ext = (blob.type || '').includes('mp4') ? 'mp4' : 'webm';
    const file = new File([blob], `circle-${Date.now()}.${ext}`, { type: blob.type || 'video/webm' });
    const url = await sbUpload('circles', file, 'chat/');
    const { data: row, error } = await sb.from('messages').insert({
      chat_id: c.id, sender_id: sbMyId(), kind: 'circle', text: '', media_url: url, media_dur: st.dur
    }).select('*').single();
    if (error) throw error;
    await sbLoadProfilesByIds([row.sender_id]);
    upsertMessage(row);
    c.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
    (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
  } catch (e) { console.error(e); toast('Не удалось отправить кружок'); }
  st.stream.getTracks().forEach(t => t.stop());
  state.circle = null;
  closeModal();
  render();
  scrollChatToBottom();
}
function circleCancel() {
  const st = state.circle;
  if (!st) return;
  clearInterval(st.timer);
  try { if (st.rec && st.rec.state !== 'inactive') st.rec.stop(); } catch {}
  st.stream.getTracks().forEach(t => t.stop());
  state.circle = null;
  closeModal();
}

/* ---------- звонки (с микрофоном/камерой) ---------- */
const RTC_CONFIG = {
  iceServers: [
    { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
    // Для стабильных звонков через NAT добавьте TURN:
    // { urls: 'turn:YOUR_TURN_SERVER:3478', username: '...', credential: '...' }
  ],
};

async function sendCallSignal(toUserId, kind, payload) {
  if (!sb) return;
  await sb.from('call_signals').insert({
    chat_id: state.call?.chatId, from_user_id: sbMyId(), to_user_id: toUserId, kind, payload
  });
}

function cleanupCall(logSystem = true) {
  const st = state.call;
  if (!st) return;
  clearInterval(st.tick);
  try { st.pc?.close(); } catch {}
  st.localStream?.getTracks().forEach(t => t.stop());
  const secs = st.connected ? Math.floor((Date.now() - st.startedAt) / 1000) : 0;
  const chatId = st.chatId; const video = st.video;
  state.call = null;
  if (logSystem && secs >= 1) {
    const c = getChat(chatId);
    if (c && sb) {
      sb.from('messages').insert({
        chat_id: chatId, sender_id: sbMyId(), kind: 'system',
        text: `📞 ${video ? 'Видеозвонок' : 'Звонок'} завершён · ${fmtDur(secs)}`
      }).then(() => { ensureChatMessages(chatId).then(() => render()); });
    }
  }
  render();
}

async function startCall(id, video) {
  if (state.call) return;
  const c = getChat(id);
  if (!c) return;
  if (!checkCallPrivacy(c)) return;
  const otherUname = c.type === 'dm' ? (c.members || []).find(x => x !== state.session) : null;
  const other = otherUname ? db.users[otherUname] : null;
  if (!other?.id) return toast('Не удалось определить собеседника');

  const localStream = await getMedia(video
    ? { audio: true, video: { width: { ideal: 640 }, height: { ideal: 480 } } }
    : { audio: true });
  if (!localStream) return toast('Нет доступа к микрофону/камере');

  const pc = new RTCPeerConnection(RTC_CONFIG);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));

  state.call = {
    chatId: id, otherId: other.id, otherUname, video: !!video,
    incoming: false, connected: false, pc, localStream, remoteStream: null,
    muted: false, camOff: !video, secs: 0, startedAt: 0, tick: null,
  };

  pc.ontrack = (e) => {
    if (!state.call) return;
    state.call.remoteStream = e.streams[0] || state.call.remoteStream || new MediaStream([e.track]);
    render();
    bindCallMedia();
  };
  pc.onicecandidate = (e) => { if (e.candidate) sendCallSignal(other.id, 'ice', e.candidate.toJSON()); };
  pc.onconnectionstatechange = () => {
    if (!state.call) return;
    if (pc.connectionState === 'connected') {
      if (!state.call.connected) {
        state.call.connected = true;
        state.call.startedAt = Date.now();
        state.call.tick = setInterval(() => { if (state.call) { state.call.secs = Math.floor((Date.now() - state.call.startedAt) / 1000); const el = document.getElementById('callStatus'); if (el) el.textContent = 'Идёт звонок · ' + fmtDur(state.call.secs); } }, 500);
        render(); bindCallMedia();
      }
    }
    if (['failed','disconnected','closed'].includes(pc.connectionState)) endCall(true);
  };

  render(); bindCallMedia();
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await sendCallSignal(other.id, 'offer', { sdp: offer.sdp, type: offer.type, video: !!video });
  } catch (e) { console.error(e); toast('Не удалось начать звонок'); cleanupCall(false); }
}

async function handleCallSignal(signal) {
  if (!signal || signal.from_user_id === sbMyId()) return;
  const kind = signal.kind;
  const payload = signal.payload || {};
  const from = getProfileById(signal.from_user_id);

  if (kind === 'offer') {
    if (state.call) { await sendCallSignal(signal.from_user_id, 'busy', {}); return; }
    const chatId = signal.chat_id;
    const c = getChat(chatId);
    if (c && !checkCallPrivacy(c)) { await sendCallSignal(signal.from_user_id, 'reject', {}); return; }
    state.call = {
      chatId, otherId: signal.from_user_id, otherUname: from?.uname || 'user',
      video: !!payload.video, incoming: true, connected: false,
      pc: null, localStream: null, remoteStream: null,
      muted: false, camOff: !payload.video, secs: 0, startedAt: 0, tick: null,
      offer: payload,
    };
    render();
    return;
  }

  const st = state.call;
  if (!st || st.otherId !== signal.from_user_id) return;

  if (kind === 'answer') {
    try { await st.pc.setRemoteDescription(new RTCSessionDescription(payload)); } catch (e) { console.error(e); }
  } else if (kind === 'ice') {
    try { await st.pc?.addIceCandidate(new RTCIceCandidate(payload)); } catch {}
  } else if (kind === 'hangup' || kind === 'reject' || kind === 'busy') {
    const msg = kind === 'busy' ? 'Пользователь занят' : kind === 'reject' ? 'Звонок отклонён' : 'Звонок завершён';
    cleanupCall(false);
    toast(msg);
  }
}
window.__vgHandleCallSignal = handleCallSignal;

async function acceptIncomingCall() {
  const st = state.call;
  if (!st?.incoming) return;
  const localStream = await getMedia(st.video
    ? { audio: true, video: { width: { ideal: 640 }, height: { ideal: 480 } } }
    : { audio: true });
  if (!localStream) { await sendCallSignal(st.otherId, 'reject', {}); cleanupCall(false); return; }
  const pc = new RTCPeerConnection(RTC_CONFIG);
  localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
  st.pc = pc; st.localStream = localStream; st.incoming = false;
  pc.ontrack = (e) => { if (!state.call) return; state.call.remoteStream = e.streams[0] || state.call.remoteStream || new MediaStream([e.track]); render(); bindCallMedia(); };
  pc.onicecandidate = (e) => { if (e.candidate) sendCallSignal(st.otherId, 'ice', e.candidate.toJSON()); };
  pc.onconnectionstatechange = () => {
    if (!state.call) return;
    if (pc.connectionState === 'connected' && !state.call.connected) {
      state.call.connected = true; state.call.startedAt = Date.now();
      state.call.tick = setInterval(() => { if (state.call) { state.call.secs = Math.floor((Date.now() - state.call.startedAt) / 1000); const el = document.getElementById('callStatus'); if (el) el.textContent = 'Идёт звонок · ' + fmtDur(state.call.secs); } }, 500);
      render(); bindCallMedia();
    }
    if (['failed','disconnected','closed'].includes(pc.connectionState)) endCall(true);
  };
  try {
    await pc.setRemoteDescription(new RTCSessionDescription(st.offer));
    const answer = await pc.createAnswer();
    await pc.setLocalDescription(answer);
    await sendCallSignal(st.otherId, 'answer', { sdp: answer.sdp, type: answer.type });
    render(); bindCallMedia();
  } catch (e) { console.error(e); endCall(); }
}

function bindCallMedia() {
  const st = state.call; if (!st) return;
  const self = document.getElementById('callSelf');
  if (self && st.localStream) self.srcObject = st.localStream;
  const remote = document.getElementById('callRemote');
  if (remote && st.remoteStream) remote.srcObject = st.remoteStream;
}

function callToggleMute() {
  const st = state.call; if (!st) return;
  st.muted = !st.muted;
  st.localStream?.getAudioTracks().forEach(t => (t.enabled = !st.muted));
  render(); bindCallMedia();
}
function callToggleCam() {
  const st = state.call; if (!st || !st.video) return;
  st.camOff = !st.camOff;
  st.localStream?.getVideoTracks().forEach(t => (t.enabled = !st.camOff));
  render(); bindCallMedia();
}
function endCall(remote = false) {
  const st = state.call; if (!st) return;
  try { if (!remote && st.otherId) sendCallSignal(st.otherId, 'hangup', {}); } catch {}
  cleanupCall(true);
}
function callHTML() {
  const st = state.call; if (!st) return '';
  const c = getChat(st.chatId);
  const otherUname = st.otherUname || (c ? (c.members || []).find(x => x !== state.session) : null);
  const u = db.users[otherUname] || { name: otherUname || 'Звонок', avatar: null, uname: otherUname || '' };
  const status = st.incoming ? `Входящий ${st.video ? 'видеозвонок' : 'звонок'}…` : st.connected ? 'Идёт звонок · ' + fmtDur(st.secs) : 'Вызов…';
  return `
  <div class="call-screen">
    ${st.remoteStream ? `<video id="callRemote" autoplay playsinline style="position:absolute;inset:0;width:100%;height:100%;object-fit:cover;background:#000"></video>` : ''}
    ${st.localStream && st.video ? `<div class="call-self"><video id="callSelf" autoplay playsinline muted></video></div>` : ''}
    ${!st.remoteStream ? `<div class="call-avatar">${avatarHTML(u.name, u.avatar, 'a120')}</div>` : ''}
    <div class="call-name" style="${st.remoteStream ? 'position:relative;z-index:2' : ''}">${esc(u.name)}</div>
    <div class="call-status" id="callStatus" style="${st.remoteStream ? 'position:relative;z-index:2' : ''}">${status}</div>
    <div class="call-controls" style="${st.remoteStream ? 'position:relative;z-index:2' : ''}">
      ${st.incoming ? `
        <button class="call-btn end" data-act="call-end" title="Отклонить">${ICON('phoneoff', 22)}</button>
        <button class="call-btn active" data-act="call-accept" title="Принять">${ICON('phone', 22)}</button>
      ` : `
        <button class="call-btn ${st.muted ? 'active' : ''}" data-act="call-mute" title="Микрофон">${ICON(st.muted ? 'micoff' : 'mic', 22)}</button>
        ${st.video ? `<button class="call-btn ${!st.camOff ? 'active' : ''}" data-act="call-cam" title="Камера">${ICON('video', 22)}</button>` : ''}
        <button class="call-btn end" data-act="call-end" title="Завершить">${ICON('phoneoff', 22)}</button>
      `}
    </div>
  </div>`;
}

/* ============================================================
   НАСТРОЙКИ
   ============================================================ */
function settingsHTML() {
  const u = me();
  const sub = (label, back) => `<button class="sub-back" data-act="${back}">${ICON('back', 16)}${label}</button>`;

  if (state.settingsTab === 'root') {
    return `
    <div class="settings"><div class="settings-inner">
      <h2>Настройки</h2>
      <div class="profile-card">
        ${avatarHTML(u.name, u.avatar, 'a48')}
        <div><div class="pn">${esc(u.name)}</div><div class="pu">@${esc(u.uname)}</div>${u.bio ? `<div class="pb">${esc(u.bio)}</div>` : ''}</div>
      </div>
      <div class="group-card">
        <button class="row-item" data-act="go-balance">${ICON('spark')}<span class="grow">Баланс</span><span class="hint">${u.balance.toLocaleString('ru-RU')} ✦</span><span class="chev">${ICON('chev', 18)}</span></button>
        <button class="row-item" data-act="go-privacy">${ICON('lock')}<span class="grow">Конфиденциальность</span><span class="chev">${ICON('chev', 18)}</span></button>
        <button class="row-item" data-act="go-appearance">${ICON('palette')}<span class="grow">Оформление</span><span class="hint">${prefs.theme === 'dark' ? 'Тёмная' : 'Светлая'}</span></button>
        <button class="row-item" data-act="about">${ICON('info')}<span class="grow">О VibeGram</span><span class="hint">v1.2</span></button>
      </div>
      <div class="group-card">
        <button class="row-item danger" data-act="logout">${ICON('logout')}<span class="grow">Выйти</span></button>
      </div>
    </div></div>`;
  }

  if (state.settingsTab === 'privacy') {
    const p = privOf(u);
    const rrow = (on, label, k, v, hint) => `
      <button class="row-item ${on ? 'on' : ''}" data-act="set-priv" data-k="${k}" data-v="${v}">
        <span class="row-check"></span>
        <span class="grow">${label}</span>
        ${hint ? `<span class="hint">${hint}</span>` : ''}
      </button>`;
    return `
    <div class="settings"><div class="settings-inner">
      ${sub('Назад', 'go-root')}
      <h2>Конфиденциальность</h2>
      <div class="group-card">
        <button class="row-item" data-act="go-profile-edit">${ICON('user')}<span class="grow">Изменить профиль</span><span class="hint">аватар, имя, юзернейм, описание</span><span class="chev">${ICON('chev', 18)}</span></button>
        <button class="row-item" data-act="go-balance">${ICON('spark')}<span class="grow">Баланс</span><span class="hint">${u.balance.toLocaleString('ru-RU')} ✦</span><span class="chev">${ICON('chev', 18)}</span></button>
      </div>
      <div class="group-card">
        <div class="section-label" style="padding:12px 18px 4px">Кто может мне писать</div>
        ${rrow(p.write === 'all', 'Все', 'write', 'all')}
        ${rrow(p.write === 'contacts', 'Только контакты', 'write', 'contacts', 'общие чаты/диалоги')}
      </div>
      <div class="group-card">
        <div class="section-label" style="padding:12px 18px 4px">Кто может мне звонить</div>
        ${rrow(p.call === 'all', 'Все', 'call', 'all')}
        ${rrow(p.call === 'contacts', 'Только контакты', 'call', 'contacts')}
      </div>
      <div class="group-card">
        <div class="section-label" style="padding:12px 18px 4px">Донаты и профиль</div>
        ${rrow(p.donate !== 'off', 'Принимать донаты по ссылке', 'donate', p.donate === 'off' ? 'all' : 'off')}
        ${rrow(p.showBalance, 'Показывать мой баланс в профиле', 'showBalance', p.showBalance ? '0' : '1')}
      </div>
    </div></div>`;
  }

  if (state.settingsTab === 'profile') {
    return `
    <div class="settings"><div class="settings-inner">
      ${sub('Назад', 'go-privacy')}
      <h2>Изменить профиль</h2>
      <form data-form="profile" autocomplete="off">
        <label class="avatar-edit" title="Сменить аватар" style="display:block">
          ${avatarHTML(u.name, u.avatar, 'a120')}
          <span class="cam">${ICON('cam', 16)}</span>
          <input type="file" accept="image/*" hidden data-avatar="user">
        </label>
        <button type="button" class="btn ghost block" data-act="clear-avatar" style="margin-bottom:18px">Удалить аватар</button>
        <div class="field"><label>Имя</label><input class="input" name="name" maxlength="40" value="${esc(u.name)}" required></div>
        <div class="field"><label>Юзернейм</label><input class="input" name="uname" maxlength="32" value="${esc(u.uname)}" autocapitalize="none" required></div>
        <div class="field"><label>Описание</label><textarea class="input" name="bio" rows="3" maxlength="160" placeholder="Пара слов о себе">${esc(u.bio || '')}</textarea></div>
        <button class="btn block" type="submit">Сохранить</button>
      </form>

      <div class="group-card" style="margin-top:22px">
        <button class="row-item" data-act="go-balance">${ICON('spark')}<span class="grow">Баланс</span><span class="hint">${u.balance.toLocaleString('ru-RU')} ✦ · донат-ссылка</span><span class="chev">${ICON('chev', 18)}</span></button>
      </div>
    </div></div>`;
  }

  if (state.settingsTab === 'balance') {
    const url = donateURL(u);
    return `
    <div class="settings"><div class="settings-inner">
      ${sub('Назад', 'go-root')}
      <h2>Баланс</h2>
      <div class="group-card balance-card glow-card">
        <div class="float-stars"><span class="fs1">✦</span><span class="fs2">✦</span><span class="fs3">✦</span></div>
        <div style="color:var(--text-2);font-size:13px;font-weight:700;text-transform:uppercase;letter-spacing:.6px">Мой баланс</div>
        <div class="balance-amount"><span class="countup" data-target="${u.balance}">0</span> ${ICON('spark', 26)}</div>
        <div class="balance-note">Токены ✦ — внутренняя валюта VibeGram. Используйте их, чтобы поддерживать других пользователей.</div>
      </div>
      <div class="group-card" style="padding:18px">
        <div style="font-weight:700;margin-bottom:4px">Поддержать меня ✦</div>
        <div class="balance-note" style="margin-bottom:10px">Отправь ссылку — и любой пользователь сможет задонатить тебе токены.</div>
        <input class="input" readonly value="${esc(url)}" data-act="select-self">
        <div style="display:flex;gap:8px;margin-top:10px">
          <button class="btn ghost" style="flex:1" data-act="copy-donate-link">${ICON('copy', 16)} Копировать</button>
          <button class="btn" style="flex:1" data-act="send-donate-link">${ICON('send', 16)} Отправить в чат</button>
        </div>
        ${privOf(u).donate === 'off' ? '<div class="balance-note" style="margin-top:10px;margin-bottom:0">⚠️ Донаты отключены: включи в Конфиденциальности.</div>' : ''}
      </div>
    </div></div>`;
  }

  if (state.settingsTab === 'appearance') {
    const r = (on, label, act, v) => `
      <button class="row-item ${on ? 'on' : ''}" data-act="${act}" data-v="${v}">
        <span class="row-check"></span>
        <span class="grow">${label}</span>
      </button>`;
    return `
    <div class="settings"><div class="settings-inner">
      ${sub('Назад', 'go-root')}
      <h2>Оформление</h2>
      <div class="group-card">
        <div class="section-label" style="padding:12px 18px 4px">Тема</div>
        ${r(prefs.theme === 'light', 'Светлая', 'set-theme', 'light')}
        ${r(prefs.theme === 'dark', 'Тёмная', 'set-theme', 'dark')}
      </div>
    </div></div>`;
  }
  return '';
}

/* ============================================================
   ДРАВЕР / МОДАЛКИ
   ============================================================ */
function drawerHTML() {
  if (!state.drawer) return '';
  const u = me();
  return `
  <div class="backdrop" data-act="close-drawer"></div>
  <aside class="drawer">
    <div class="drawer-head">
      ${avatarHTML(u.name, u.avatar, 'a48')}
      <div class="name">${esc(u.name)}</div>
      <div class="uname">@${esc(u.uname)}</div>
      <div class="bal">${ICON('spark', 15)} ${u.balance.toLocaleString('ru-RU')} токенов</div>
    </div>
    <nav>
      <button class="drawer-item" data-act="go-chats">${ICON('chat')} Мои чаты</button>
      <button class="drawer-item" data-act="new-group">${ICON('users')} Новая группа</button>
      <button class="drawer-item" data-act="new-channel">${ICON('mega')} Новый канал</button>
      <button class="drawer-item" data-act="go-settings">${ICON('gear')} Настройки</button>
      <button class="drawer-item" data-act="toggle-theme">${ICON(prefs.theme === 'dark' ? 'sun' : 'moon')} ${prefs.theme === 'dark' ? 'Светлая тема' : 'Тёмная тема'}</button>
      <button class="drawer-item danger" data-act="logout">${ICON('logout')} Выйти</button>
    </nav>
  </aside>`;
}

function openModal(html, onMount) {
  closeModal();
  const root = $('#modal-root');
  root.innerHTML = `<div class="modal-backdrop" data-close="1"><div class="modal-panel">${html}</div></div>`;
  root.querySelector('.modal-backdrop').addEventListener('mousedown', e => { if (e.target.dataset.close) closeModal(); });
  document.addEventListener('keydown', escClose);
  if (onMount) onMount(root);
}
function escClose(e) { if (e.key === 'Escape') { if (state.circle) circleCancel(); else closeModal(); } }
function closeModal() { $('#modal-root').innerHTML = ''; document.removeEventListener('keydown', escClose); }

function createChatModal(type) {
  const t = type === 'channel' ? 'channel' : 'group';
  openModal(`
    <div class="modal-head"><h3>${t === 'channel' ? 'Новый канал' : 'Новая группа'}</h3>
      <button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>
    <form data-form="create-chat">
      <input type="hidden" name="type" value="${t}">
      <label class="avatar-edit" title="Аватар" style="display:block">
        <div id="prevAvatar">${avatarHTML('Новый чат', null, 'a120')}</div>
        <span class="cam">${ICON('cam', 16)}</span>
        <input type="file" accept="image/*" hidden data-avatar="chat">
      </label>
      <div class="field"><label>${t === 'channel' ? 'Название канала' : 'Название группы'}</label>
        <input class="input" name="title" maxlength="60" placeholder="${t === 'channel' ? 'Мой канал' : 'Моя группа'}" required></div>
      <div class="field"><label>Юзернейм (публичная ссылка)</label>
        <input class="input" name="uname" maxlength="32" placeholder="my_channel" autocapitalize="none"></div>
      <div class="field"><label>Описание</label>
        <textarea class="input" name="bio" rows="3" maxlength="200" placeholder="О чём этот ${t === 'channel' ? 'канал' : 'чат'}?"></textarea></div>
      <button class="btn block" type="submit">Создать</button>
    </form>`);
}

async function saveCreateChat(form) {
  const fd = new FormData(form);
  const title = String(fd.get('title') || '').trim();
  if (!title) return;
  const type = fd.get('type') === 'channel' ? 'channel' : 'group';
  const base = String(fd.get('uname') || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '') || (type === 'channel' ? 'channel' : 'group');
  const uname = uniqueUname(base);
  const bio = String(fd.get('bio') || '').trim();
  try {
    let avatar_url = null;
    if (form._avatar) {
      const blob = dataURLToBlob(form._avatar);
      const file = new File([blob], 'avatar.jpg', { type: blob.type || 'image/jpeg' });
      avatar_url = await sbUpload('avatars', file, 'chat/');
    }
    const { data: chat, error } = await sb.from('chats').insert({
      type, title, uname, bio, avatar_url, owner_id: sbMyId()
    }).select('*').single();
    if (error) throw error;
    const { error: mErr } = await sb.from('chat_members').insert({ chat_id: chat.id, user_id: sbMyId(), role: 'owner' });
    if (mErr) throw mErr;
    await refreshAllFromSupabase();
    closeModal();
    state.route = { view: 'chat', id: chat.id };
    render();
    toast(type === 'channel' ? 'Канал создан' : 'Группа создана');
  } catch (e) { console.error(e); toast('Не удалось создать чат: ' + (e.message || 'ошибка')); }
}

function editChatModal(id) {
  const c = getChat(id);
  if (!c) return;
  openModal(`
    <div class="modal-head"><h3>Настройки чата</h3>
      <button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>
    <form data-form="edit-chat" data-id="${c.id}">
      <label class="avatar-edit" title="Аватар" style="display:block">
        <div id="prevAvatar">${avatarHTML(c.title, c.avatar, 'a120')}</div>
        <span class="cam">${ICON('cam', 16)}</span>
        <input type="file" accept="image/*" hidden data-avatar="chat">
      </label>
      <button type="button" class="btn ghost block" data-act="clear-chat-avatar" style="margin-bottom:14px">Удалить аватар</button>
      <div class="field"><label>Название</label><input class="input" name="title" maxlength="60" value="${esc(c.title)}" required></div>
      <div class="field"><label>Юзернейм</label><input class="input" name="uname" maxlength="32" value="${esc(c.uname)}" autocapitalize="none"></div>
      <div class="field"><label>Описание</label><textarea class="input" name="bio" rows="3" maxlength="200">${esc(c.bio || '')}</textarea></div>
      <button class="btn block" type="submit">Сохранить</button>
    </form>`);
}

async function saveEditChat(form) {
  const c = getChat(form.dataset.id);
  if (!c) return closeModal();
  const fd = new FormData(form);
  const title = String(fd.get('title') || '').trim();
  const base = String(fd.get('uname') || '').trim().toLowerCase().replace(/[^a-z0-9_]/g, '');
  const bio = String(fd.get('bio') || '').trim();
  try {
    const patch = { bio };
    if (title) patch.title = title;
    if (base) patch.uname = uniqueUname(base, c.id);
    if (form._avatar !== undefined) {
      if (form._avatar === null) patch.avatar_url = null;
      else {
        const blob = dataURLToBlob(form._avatar);
        const file = new File([blob], 'avatar.jpg', { type: blob.type || 'image/jpeg' });
        patch.avatar_url = await sbUpload('avatars', file, 'chat/');
      }
    }
    const { error } = await sb.from('chats').update(patch).eq('id', c.id);
    if (error) throw error;
    await refreshAllFromSupabase();
    closeModal(); render();
    toast('Изменения сохранены');
  } catch (e) { console.error(e); toast('Не удалось сохранить: ' + (e.message || 'ошибка')); }
}

function chatInfoModal(c) {
  const a = chatAvatarData(c);
  let extra = '';
  if (c.type === 'dm') {
    const other = dmOther(c);
    const u = db.users[other];
    if (u && !u.bot) {
      extra = `
        ${privOf(u).showBalance ? `
        <div class="profile-tokens">
          <span class="countup" data-target="${u.balance}">0</span> ${ICON('spark', 16)} токенов
        </div>` : `<div class="profile-tokens" style="color:var(--text-2)">баланс скрыт</div>`}
        ${u.bio ? `<div style="color:var(--text-2);font-size:14px;margin-top:8px">${esc(u.bio)}</div>` : ''}
        <button class="btn" style="margin-top:14px" data-act="open-donate" data-uname="${esc(u.uname)}">${ICON('spark', 16)} Задонатить</button>`;
    }
  }
  openModal(`
    <div class="modal-head"><h3>Информация</h3><button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>
    <div style="text-align:center;padding:4px 0 10px">
      ${avatarHTML(a.name, a.avatar, 'a120')}
      <div style="font-weight:700;font-size:17px;margin-top:12px">${esc(chatTitle(c))}</div>
      ${c.uname ? `<div style="color:var(--accent);font-size:14px">@${esc(c.uname)}</div>` : ''}
      ${c.type !== 'dm' && c.bio ? `<div style="color:var(--text-2);font-size:14px;margin-top:8px">${esc(c.bio)}</div>` : ''}
      ${c.type !== 'dm' ? `<div style="color:var(--text-2);font-size:13.5px;margin-top:10px">${chatMeta(c)}</div>` : ''}
      ${extra}
    </div>`, root => root.querySelectorAll('.countup').forEach(countUp));
}

/* ============================================================
   ДОНАТЫ ✦
   ============================================================ */
async function openDonate(uname) {
  if (!state.session) return;
  state.donate = null;
  let u = db.users[uname];
  if (!u && sb) {
    try {
      const { data } = await sb.from('profiles').select('*').ilike('uname', uname).maybeSingle();
      if (data) u = upsertUserCache(mapProfile(data));
    } catch {}
  }
  if (!u) return toast('Пользователь не найден');
  if (privOf(u).donate === 'off') return toast('@' + uname + ' закрыл донаты');
  if (uname === state.session) return toast('Себе донатить нельзя 🙂');
  state.donate = { uname, sel: 50 };
  renderDonateModal();
}
function renderDonateModal() {
  const st = state.donate;
  if (!st) return;
  const u = db.users[st.uname];
  const packs = [10, 50, 100, 250, 500, 1000];
  openModal(`
    <div class="modal-head"><h3>Поддержать ✦</h3>
      <button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>
    <div style="text-align:center;padding:0 0 12px">
      ${avatarHTML(u.name, u.avatar, 'a120')}
      <div style="font-weight:700;font-size:17px;margin-top:10px">${esc(u.name)}</div>
      <div style="color:var(--accent);font-size:14px">@${esc(u.uname)}</div>
    </div>
    <div class="pack-grid">
      ${packs.map(n => `<button class="pack ${st.sel === n ? 'sel' : ''}" data-act="pick-pack" data-n="${n}"><div class="star">${ICON('spark', 18)}</div><div class="pt">${n}</div></button>`).join('')}
    </div>
    <div class="balance-note" style="margin-bottom:10px">Ваш баланс: ${me().balance.toLocaleString('ru-RU')} ✦</div>
    <button class="btn block" data-act="do-donate">${ICON('spark', 16)} Задонатить ${st.sel} ✦</button>`, root => root.querySelectorAll('.countup').forEach(countUp));
}
async function doDonate() {
  const st = state.donate;
  if (!st) return;
  const u = db.users[st.uname];
  const n = st.sel;
  if (!u) return closeModal();
  if (me().balance < n) return toast('Недостаточно токенов');
  try {
    const { error } = await sb.rpc('donate_tokens', { to_uname: st.uname, amount: n, p_chat_id: null });
    if (error) throw error;
    await refreshAllFromSupabase();
    const panel = $('#modal-root .modal-panel');
    if (panel) {
      panel.innerHTML = `
        <div class="donate-success">
          <div class="donate-check">${ICON('check', 34)}</div>
          <div style="font-weight:800;font-size:18px">−${n} ✦ отправлено</div>
          <div class="balance-note" style="margin-top:6px">@${esc(u.uname)} скажет тебе спасибо 💜</div>
          <div class="burst">
            <span style="--bx:-46px;--by:-52px">✦</span>
            <span style="--bx:42px;--by:-64px">✦</span>
            <span style="--bx:64px;--by:-12px">✦</span>
            <span style="--bx:-60px;--by:6px">✦</span>
            <span style="--bx:12px;--by:-88px">✦</span>
          </div>
        </div>`;
    }
    setTimeout(() => { closeModal(); state.donate = null; render(); }, 1500);
  } catch (e) {
    console.error(e);
    toast('Не удалось отправить донат');
  }
}
function openSendLinkModal() {
  const chats = db.chats.filter(c => isMember(c, state.session)).sort((a, b) => lastTs(b) - lastTs(a));
  openModal(`
    <div class="modal-head"><h3>Отправить ссылку в чат</h3>
      <button class="icon-btn" data-act="close-modal">${ICON('close')}</button></div>
    ${chats.length ? chats.map(c => {
      const a = chatAvatarData(c);
      return `<button class="row-item" data-act="send-link-chat" data-id="${c.id}" style="width:100%">
        ${avatarHTML(a.name, a.avatar, 'a36')}<span class="grow">${esc(chatTitle(c))}</span><span class="chev">${ICON('chev', 18)}</span></button>`;
    }).join('') : '<div class="balance-note">Пока нет чатов — создай группу или найди людей в поиске.</div>'}`);
}
async function sendLinkToChat(id) {
  const c = getChat(id);
  if (!c) return closeModal();
  if (!checkWritePrivacy(c)) return;
  try {
    const { data, error } = await sb.from('messages').insert({
      chat_id: c.id, sender_id: sbMyId(), kind: 'text', text: `Поддержите меня ✦ ${donateURL(me())}`
    }).select('*').single();
    if (error) throw error;
    await sbLoadProfilesByIds([data.sender_id]);
    upsertMessage(data);
    c.messages = (SB.messagesByChat.get(c.id) || []).map(normalizeMsg);
    (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
    closeModal();
    state.route = { view: 'chat', id };
    render(); scrollChatToBottom();
    toast('Ссылка отправлена');
  } catch (e) { console.error(e); toast('Не удалось отправить ссылку'); }
}

/* ============================================================
   ГЛАВНЫЙ РЕНДЕР
   ============================================================ */
function render() {
  const app = $('#app');
  if (!state.session) {
    document.body.removeAttribute('data-view');
    app.innerHTML = authHTML();
    bindAuth();
    return;
  }
  document.body.dataset.view = state.route.view;
  app.innerHTML = `
    <div class="app">
      <aside class="sidebar">
        <div class="side-head">
          <button class="icon-btn" data-act="open-drawer" title="Меню">${ICON('menu')}</button>
          <div class="side-title">VibeGram</div>
          <button class="icon-btn" data-act="toggle-theme" title="Сменить тему">${ICON(prefs.theme === 'dark' ? 'sun' : 'moon')}</button>
          <button class="icon-btn" data-act="new-group" title="Создать">${ICON('plus')}</button>
        </div>
        <div class="search-wrap">${ICON('search', 16)}
          <input class="search-input" id="searchInput" placeholder="Поиск каналов, групп и людей" value="${esc(state.query)}">
        </div>
        <div class="filters">
          ${[['all', 'Все'], ['chats', 'Чаты'], ['channels', 'Каналы'], ['groups', 'Группы'], ['users', 'Люди']]
            .map(([v, l]) => `<button class="chip ${state.filter === v ? 'on' : ''}" data-act="filter" data-f="${v}">${l}</button>`).join('')}
        </div>
        <div class="chat-list" id="chatList">${listHTML()}</div>
      </aside>
      ${state.route.view === 'settings' ? `<section class="chat-view">${settingsHTML()}</section>` :
        state.route.view === 'chat' ? chatViewHTML() :
        `<section class="chat-view"><div class="chat"><div class="empty"><div class="emoji">🕊️</div>
          <div>Выберите чат слева или создайте новый<br><button class="btn ghost" style="margin-top:12px" data-act="new-group">${ICON('users', 16)} Создать группу или канал</button></div>
        </div></div></section>`}
    </div>
    ${drawerHTML()}
    ${callHTML()}`;
  bindApp();
}

/* ---------- привязка после рендера ---------- */
function bindAuth() {
  // submit обрабатывается делегатом на document — вешать на форму не нужно,
  // иначе doAuthSubmit вызывается дважды
}

function bindApp() {
  const search = $('#searchInput');
  if (search) {
    search.addEventListener('input', () => {
      state.query = search.value;
      $('#chatList').innerHTML = listHTML();
      clearTimeout(window.__vgSearchT);
      window.__vgSearchT = setTimeout(() => { sbSearchRemote(state.query).catch(() => {}); }, 300);
    });
  }
  const inp = $('#msgInput');
  if (inp) {
    const c = getChat(state.route.id);
    if (c) { const box = $('#messages'); if (box) box.scrollTop = box.scrollHeight; }
    const id = c ? c.id : null;
    inp.addEventListener('input', () => {
      inp.style.height = 'auto';
      inp.style.height = Math.min(inp.scrollHeight, 140) + 'px';
      if (id) state.draft[id] = inp.value;
    });
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMessage(id); }
    });
    inp.focus();
    inp.style.height = 'auto';
    inp.style.height = Math.min(inp.scrollHeight, 140) + 'px';
  }
  document.querySelectorAll('input[type=file][data-avatar]').forEach(fi => {
    fi.addEventListener('change', async () => {
      const f = fi.files[0];
      if (!f) return;
      const dataUrl = (await compressImage(f, 160, .85)).data;
      if (fi.dataset.avatar === 'user') {
        try {
          const blob = dataURLToBlob(dataUrl);
          const file = new File([blob], 'avatar.jpg', { type: 'image/jpeg' });
          const url = await sbUpload('avatars', file, 'user/');
          const { error } = await sb.from('profiles').update({ avatar_url: url }).eq('id', sbMyId());
          if (error) throw error;
          await refreshAllFromSupabase();
          render();
          toast('Аватар обновлён');
        } catch (e) { console.error(e); toast('Не удалось обновить аватар'); }
      } else {
        const form = fi.closest('form');
        form._avatar = dataUrl;
        const prev = form.querySelector('#prevAvatar');
        if (prev) prev.innerHTML = avatarHTML('Аватар', dataUrl, 'a120');
      }
    });
  });
  if (state.call) bindCallMedia();
  document.querySelectorAll('.countup').forEach(countUp);
}

/* ---------- глобальные обработчики ---------- */
document.addEventListener('click', e => {
  const t = e.target.closest('[data-act]');
  if (!t) return;
  const a = t.dataset.act, id = t.dataset.id;
  switch (a) {
    case 'auth-tab': state.authTab = t.dataset.tab; state.authErr = ''; state.authLoading = false; render(); break;
    case 'resend-code': resendVerifyCode(); break;
    case 'toggle-theme': prefs.theme = prefs.theme === 'dark' ? 'light' : 'dark'; savePrefs(); applyPrefs(); render(); break;
    case 'open-drawer': state.drawer = true; render(); break;
    case 'close-drawer': state.drawer = false; render(); break;
    case 'go-chats': state.drawer = false; state.route = { view: 'chats' }; render(); break;
    case 'go-settings': state.drawer = false; state.settingsTab = 'root'; state.route = { view: 'settings' }; render(); break;
    case 'go-root': state.settingsTab = 'root'; render(); break;
    case 'go-privacy': state.settingsTab = 'privacy'; render(); break;
    case 'go-profile-edit': state.settingsTab = 'profile'; render(); break;
    case 'go-balance': state.settingsTab = 'balance'; render(); break;
    case 'set-priv': { const k = t.dataset.k, v = t.dataset.v; me().priv[k] = (v === '1' ? true : v === '0' ? false : v); saveDB(); render(); break; }
    case 'attach': {
      const inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = 'image/*,video/*';
      inp.onchange = () => addMedia(id, inp.files[0]);
      inp.click();
      break;
    }
    case 'view-media': openMediaViewer(t.dataset.mid); break;
    case 'select-self': { const i = t.closest('input'); if (i) { i.focus(); i.select(); } break; }
    case 'copy-donate-link': {
      const url = donateURL(me());
      const ok = () => toast('Ссылка скопирована');
      const fb = () => {
        const i = document.createElement('textarea');
        i.value = url; document.body.appendChild(i); i.select();
        try { document.execCommand('copy'); ok(); } catch { toast('Скопируй ссылку вручную'); }
        i.remove();
      };
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(url).then(ok).catch(fb);
        else fb();
      } catch { fb(); }
      break;
    }
    case 'send-donate-link': openSendLinkModal(); break;
    case 'send-link-chat': sendLinkToChat(id); break;
    case 'pick-pack': if (state.donate) { state.donate.sel = parseInt(t.dataset.n, 10) || 50; renderDonateModal(); } break;
    case 'do-donate': doDonate(); break;
    case 'open-donate': openDonate(t.dataset.uname); break;
    case 'go-appearance': state.settingsTab = 'appearance'; render(); break;
    case 'about': toast('VibeGram — минималистичный мессенджер для общения.'); break;
    case 'soon': toast('Скоро!'); break;
    case 'open-chat': {
      state.drawer = false; state.route = { view: 'chat', id };
      const c = getChat(id);
      if (c) { (c.lastSeen = c.lastSeen || {})[state.session] = Date.now(); }
      render();
      (async () => {
        if (c && sb) {
          await ensureChatMessages(c.id);
          sb.from('chat_members').update({ last_seen_at: new Date().toISOString() }).eq('chat_id', c.id).eq('user_id', sbMyId()).then(() => {});
          render(); scrollChatToBottom();
        } else { scrollChatToBottom(); }
      })();
      break;
    }
    case 'open-user': {
      const other = t.dataset.user; state.drawer = false;
      (async () => {
        try {
          const c = await dmFor(other);
          if (!c) return toast('Не удалось открыть чат');
          (c.lastSeen = c.lastSeen || {})[state.session] = Date.now();
          state.route = { view: 'chat', id: c.id };
          render();
          await ensureChatMessages(c.id);
          render(); scrollChatToBottom();
        } catch (e) { console.error(e); toast('Не удалось открыть чат'); }
      })();
      break;
    }
    case 'filter': state.filter = t.dataset.f; render(); break;
    case 'send': sendMessage(id); break;
    case 'new-group': state.drawer = false; createChatModal('group'); break;
    case 'new-channel': state.drawer = false; createChatModal('channel'); break;
    case 'close-modal': closeModal(); break;
    case 'edit-chat': editChatModal(id); break;
    case 'chat-info': { const c = getChat(id); if (c) chatInfoModal(c); break; }
    case 'join-channel': {
      const c = getChat(id);
      if (!c || isMember(c, state.session)) break;
      (async () => {
        try {
          const { error } = await sb.from('chat_members').insert({ chat_id: c.id, user_id: sbMyId(), role: 'member' });
          if (error) throw error;
          await refreshAllFromSupabase();
          state.route = { view: 'chat', id: c.id };
          render();
          toast('Вы подписались на канал');
        } catch (e) { console.error(e); toast('Не удалось вступить в канал'); }
      })();
      break;
    }
    case 'clear-avatar': {
      (async () => {
        try { await sb.from('profiles').update({ avatar_url: null }).eq('id', sbMyId()); await refreshAllFromSupabase(); render(); toast('Аватар удалён'); }
        catch (e) { console.error(e); toast('Не удалось удалить аватар'); }
      })();
      break;
    }
    case 'clear-chat-avatar': { const f = t.closest('form'); f._avatar = null; const prev = f.querySelector('#prevAvatar'); const c = getChat(f.dataset.id); if (prev && c) prev.innerHTML = avatarHTML(c.title, null, 'a120'); break; }
    case 'set-theme': prefs.theme = t.dataset.v; savePrefs(); applyPrefs(); render(); break;
    case 'play-voice': playVoice(t.dataset.mid); break;
    case 'play-video': playCircle(t.dataset.mid); break;
    case 'start-voice': startVoice(id); break;
    case 'cancel-voice': cancelOrStopVoice(true); break;
    case 'send-voice': cancelOrStopVoice(false); break;
    case 'open-circle': openCircle(id); break;
    case 'circle-record': circleRecord(); break;
    case 'circle-stop': circleStop(); break;
    case 'circle-send': circleSend(); break;
    case 'circle-cancel': circleCancel(); break;
    case 'start-call': startCall(id, t.dataset.v === '1'); break;
    case 'call-mute': callToggleMute(); break;
    case 'call-cam': callToggleCam(); break;
    case 'call-accept': acceptIncomingCall(); break;
    case 'call-end': endCall(); break;
    case 'logout': state.drawer = false; logout(); break;
  }
});

document.addEventListener('submit', e => {
  const f = e.target.closest('form[data-form]');
  if (!f) return;
  e.preventDefault();
  const kind = f.dataset.form;
  if (kind === 'auth') doAuthSubmit(f);
  if (kind === 'verify') doVerifySubmit(f);
  if (kind === 'create-chat') saveCreateChat(f);
  if (kind === 'edit-chat') saveEditChat(f);
  if (kind === 'profile') saveProfile(f);
});

async function saveProfile(form) {
  const fd = new FormData(form);
  const u = me();
  if (!u) return;
  const name = String(fd.get('name') || '').trim();
  const newUname = String(fd.get('uname') || '').trim();
  const bio = String(fd.get('bio') || '').trim();
  if (!name) return toast('Имя не может быть пустым');
  if (!/^[A-Za-z0-9_]{3,32}$/.test(newUname)) return toast('Юзернейм: 3–32 знака, латиница, цифры и «_»');
  try {
    const { error } = await sb.from('profiles').update({ name, uname: newUname, bio }).eq('id', sbMyId());
    if (error) {
      if (/duplicate|unique/i.test(error.message || '')) return toast('Такой юзернейм уже занят');
      throw error;
    }
    await refreshAllFromSupabase();
    render();
    toast('Профиль сохранён');
  } catch (e) { console.error(e); toast('Не удалось сохранить профиль'); }
}

/* ---------- старт ---------- */
loadDB();
seed();
applyPrefs();

function handleDonateLink() {
  try {
    const sp = new URLSearchParams(location.search);
    const du = sp.get('u');
    if (du && state.session) setTimeout(() => openDonate(du), 400);
  } catch { /* no url */ }
}

async function initAuth() {
  if (sb) {
    try {
      const { data } = await sb.auth.getSession();
      const user = data?.session?.user;
      if (user) {
        await finishSupabaseLogin(user);
        return;
      }
    } catch (e) {
      console.warn('Supabase session restore failed', e);
    }
  }
  const saved = localStorage.getItem(SES_KEY);
  state.session = (saved && db.users[saved] && !db.users[saved].bot) ? saved : null;
  if (!state.session && saved) localStorage.removeItem(SES_KEY);
  render();
  handleDonateLink();
}

initAuth();
