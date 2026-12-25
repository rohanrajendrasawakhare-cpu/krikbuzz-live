// Krikbuzz Live — client. Vanilla ES modules, no build step.
// Responsibilities: auth, a resilient WebSocket with reconnect-replay, and
// rendering the scoreboard, feed, predictions, leaderboard, chat and Ask.

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));
const MATCH_ID = 'demo';

// ------------------------------------------------------------------ state
const store = {
  token: localStorage.getItem('kb_token') || null,
  user: JSON.parse(localStorage.getItem('kb_user') || 'null'),
  lastSeq: 0,            // highest ball seq we have applied (drives reconnect replay)
  snapshot: null,
  openPrediction: null,  // {innings, over} currently open, or null
  myPrediction: null,    // {innings, over, bucket} the fan picked this window
};

// ------------------------------------------------------------------ api
async function api(path, { method = 'GET', body, auth = false } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (auth && store.token) headers.Authorization = `Bearer ${store.token}`;
  const res = await fetch(`/api${path}`, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || res.statusText), { status: res.status, data });
  return data;
}

function isAuthed() { return !!store.token; }

function setSession(token, user) {
  store.token = token; store.user = user;
  localStorage.setItem('kb_token', token);
  localStorage.setItem('kb_user', JSON.stringify(user));
  renderUser();
}
function clearSession() {
  store.token = null; store.user = null;
  localStorage.removeItem('kb_token'); localStorage.removeItem('kb_user');
  renderUser();
}

// ------------------------------------------------------------------ toast
let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 3000);
}

// ================================================================== BOOT
async function boot() {
  renderUser();
  wireTabs();
  wireAuthModal();
  wireChat();
  wireAsk();
  wirePredict();
  registerServiceWorker();

  try {
    const snap = await api(`/matches/${MATCH_ID}`);
    applySnapshot(snap);
    // Seed the feed with the most recent balls, then go live from the tip so a
    // fresh client doesn't replay the whole match history.
    const from = Math.max(0, (snap.latestSeq || 0) - 40);
    const { balls } = await api(`/matches/${MATCH_ID}/balls?since=${from}`);
    balls.forEach((b) => renderBall(b, false));
    store.lastSeq = snap.latestSeq || 0;
    trimFeed();
  } catch (e) {
    $('#sb-match').textContent = 'Could not load match';
    toast('Failed to load match data. Retrying…');
    setTimeout(boot, 3000);
    return;
  }
  loadLeaderboard();
  loadChat();
  connectWS();
}

// ================================================================== WEBSOCKET
let ws, wsRetry = 0, wsTimer;
function connectWS() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // Reconnect using the last seq we applied — the server replays everything we
  // missed, in order, before resuming live. This is the M3 reconnect contract.
  const url = `${proto}://${location.host}/ws?matchId=${MATCH_ID}&since=${store.lastSeq}`;
  setConn('connecting', 'connecting…');
  ws = new WebSocket(url);

  ws.onopen = () => { wsRetry = 0; setConn('live', 'live'); };
  ws.onclose = () => { setConn('down', 'reconnecting…'); scheduleReconnect(); };
  ws.onerror = () => { try { ws.close(); } catch {} };
  ws.onmessage = (ev) => {
    let msg; try { msg = JSON.parse(ev.data); } catch { return; }
    handleMessage(msg);
  };
}
function scheduleReconnect() {
  clearTimeout(wsTimer);
  const delay = Math.min(1000 * 2 ** wsRetry, 10000); // capped exponential backoff
  wsRetry += 1;
  wsTimer = setTimeout(connectWS, delay);
}
function setConn(cls, text) {
  const el = $('#conn'); el.className = `conn ${cls}`;
  $('#conn-text').textContent = text;
}

function handleMessage(msg) {
  switch (msg.type) {
    case 'snapshot': applySnapshot(msg); break;
    case 'ready': break; // replay complete, live resumes
    case 'ball':
      if (msg.seq <= store.lastSeq) return; // de-dupe across reconnects
      store.lastSeq = msg.seq;
      applyScore(msg.score, msg);
      renderBall(msg, true);
      trimFeed();
      maybeNotifyWicket(msg);
      break;
    case 'commentary': patchCommentary(msg.seq, msg.commentary); break;
    case 'over': handleOver(msg); break;
    case 'leaderboard': renderLeaderboard(msg.entries); break;
    case 'chat': renderChatMessage(msg); break;
    case 'innings':
      if (msg.event === 'start') { clearFeedForNewInnings(msg); }
      break;
    case 'summary': showSummary(msg); break;
    case 'match':
      if (msg.event === 'end') toast(`🏆 ${msg.result}`);
      break;
  }
}

// ================================================================== SCOREBOARD
function applySnapshot(snap) {
  store.snapshot = snap;
  $('#sb-match').textContent = snap.name || 'Match';
  $('#sb-innings').textContent = snap.innings ? `Innings ${snap.innings} · ${snap.battingTeam} batting` : '';
  const badge = $('#sb-status');
  badge.textContent = snap.status === 'completed' ? 'Result' : 'LIVE';
  badge.className = 'badge' + (snap.status === 'completed' ? ' completed' : '');
  if (snap.score) applyScore(snap.score, snap);
  if (snap.striker) $('#sb-batter').textContent = `🏏 ${snap.striker}`;
  if (snap.bowler) $('#sb-bowler').textContent = `🎯 ${snap.bowler}`;
  // target
  const tw = $('#sb-target-wrap');
  if (snap.target) { tw.hidden = false; $('#sb-target').textContent = snap.target; } else { tw.hidden = true; }
  // prediction window present in snapshot
  if (snap.openPrediction) openPredictionWindow(snap.openPrediction, null);
  else closePredictionWindow();
}
function applyScore(score, ctx) {
  if (!score) return;
  $('#sb-runs').textContent = score.runs;
  $('#sb-wkts').textContent = score.wickets;
  $('#sb-overs').textContent = score.overs;
  $('#sb-rr').textContent = Number(score.runRate).toFixed(2);
  if (ctx && ctx.innings) $('#sb-innings').textContent = `Innings ${ctx.innings} · ${ctx.battingTeam || store.snapshot?.battingTeam || ''} batting`;
  if (ctx && ctx.batter) $('#sb-batter').textContent = `🏏 ${ctx.batter}`;
  if (ctx && ctx.bowler) $('#sb-bowler').textContent = `🎯 ${ctx.bowler}`;
}

// ================================================================== FEED
function renderBall(b, prepend) {
  $('#feed-empty').hidden = true;
  const li = document.createElement('li');
  li.className = 'ball';
  li.dataset.seq = b.seq;
  let cls = '', label = b.runs;
  if (b.wicket) { cls = 'wkt'; label = 'W'; }
  else if (b.extrasType) { cls = 'extra'; label = b.extrasType === 'wide' ? 'wd' : 'nb'; }
  else if (b.runs === 6) { cls = 'r6'; }
  else if (b.runs === 4) { cls = 'r4'; }
  if (cls) li.classList.add(cls);
  const over = `${b.over}.${b.ballInOver}`;
  li.innerHTML = `
    <span class="pill">${label}</span>
    <div class="ball-body">
      <div class="ball-meta">Ov ${over} · ${escapeHtml(b.bowler)} to ${escapeHtml(b.batter)}</div>
      <div class="ball-comm" data-comm>${escapeHtml(b.commentary)}</div>
    </div>`;
  const feed = $('#feed');
  if (prepend) feed.prepend(li); else feed.append(li);
}
function patchCommentary(seq, text) {
  const li = $(`#feed .ball[data-seq="${seq}"]`);
  if (li) li.querySelector('[data-comm]').textContent = text;
}
function trimFeed() {
  const feed = $('#feed');
  while (feed.children.length > 60) feed.lastElementChild.remove();
}
function clearFeedForNewInnings(msg) {
  const note = document.createElement('li');
  note.className = 'ball';
  note.innerHTML = `<span class="pill">⟳</span><div class="ball-body"><div class="ball-comm">Innings ${msg.innings} begins — ${escapeHtml(msg.battingTeam)} batting.</div></div>`;
  $('#feed').prepend(note);
}

// ================================================================== PREDICTIONS
function wirePredict() {
  $$('.bucket').forEach((btn) => btn.addEventListener('click', () => submitPrediction(btn.dataset.bucket)));
}
function handleOver(msg) {
  if (msg.event === 'open') {
    store.myPrediction = null;
    openPredictionWindow({ innings: msg.innings, over: msg.over }, msg.windowMs);
  } else if (msg.event === 'lock') {
    closePredictionWindow();
  } else if (msg.event === 'result') {
    showOverResult(msg);
  }
}
let countdownTimer;
function openPredictionWindow(open, windowMs) {
  store.openPrediction = open;
  $('#predict-state').textContent = 'Open';
  $('#predict-state').className = 'badge';
  $('#predict-msg').textContent = '';
  $('#predict-msg').className = 'predict-msg';
  $$('.bucket').forEach((b) => { b.disabled = false; b.classList.remove('picked', 'correct'); });
  $('#predict-head h2').textContent = `Predict over ${open.over} (innings ${open.innings})`;

  clearInterval(countdownTimer);
  if (windowMs) {
    const end = Date.now() + windowMs;
    $('#predict-countdown').hidden = false;
    const tick = () => {
      const secs = Math.max(0, Math.ceil((end - Date.now()) / 1000));
      $('#predict-secs').textContent = secs;
      if (secs <= 0) clearInterval(countdownTimer);
    };
    tick(); countdownTimer = setInterval(tick, 250);
  } else {
    $('#predict-countdown').hidden = true;
  }
}
function closePredictionWindow() {
  store.openPrediction = null;
  clearInterval(countdownTimer);
  $('#predict-countdown').hidden = true;
  $('#predict-state').textContent = 'Locked';
  $$('.bucket').forEach((b) => { b.disabled = true; });
}
async function submitPrediction(bucket) {
  if (!isAuthed()) { openAuth(); return; }
  if (!store.openPrediction) { setPredictMsg('Predictions are locked right now.', 'err'); return; }
  const { innings, over } = store.openPrediction;
  try {
    await api(`/matches/${MATCH_ID}/predictions`, { method: 'POST', auth: true, body: { innings, over, bucket } });
    store.myPrediction = { innings, over, bucket };
    $$('.bucket').forEach((b) => b.classList.toggle('picked', b.dataset.bucket === bucket));
    setPredictMsg(`Locked in: ${bucket} runs for over ${over}. Good luck!`, 'ok');
  } catch (e) {
    if (e.status === 409) setPredictMsg('You already predicted this over.', 'err');
    else if (e.status === 423) setPredictMsg('Too late — this over just started.', 'err');
    else setPredictMsg(e.message || 'Could not submit prediction.', 'err');
  }
}
function setPredictMsg(text, kind) {
  const el = $('#predict-msg'); el.textContent = text; el.className = `predict-msg ${kind || ''}`;
}
function showOverResult(msg) {
  const box = $('#last-over'); box.hidden = false;
  let line = `Over ${msg.over}: ${msg.runs} runs (${msg.bucketLabel}).`;
  if (store.myPrediction && store.myPrediction.over === msg.over) {
    const mine = store.myPrediction.bucket;
    const correct = mine === msg.bucketLabel;
    line += correct ? ` ✅ Your "${mine}" was spot on — 10 pts!` : ` You picked "${mine}".`;
    $$('.bucket').forEach((b) => b.classList.toggle('correct', b.dataset.bucket === msg.bucketLabel));
  }
  box.textContent = line;
}

// ================================================================== LEADERBOARD
async function loadLeaderboard() {
  try { const { leaderboard } = await api(`/matches/${MATCH_ID}/leaderboard`); renderLeaderboard(leaderboard); } catch {}
}
function renderLeaderboard(entries) {
  const body = $('#board-body');
  $('#board-empty').hidden = entries && entries.length > 0;
  body.innerHTML = '';
  (entries || []).forEach((e, i) => {
    const tr = document.createElement('tr');
    if (store.user && e.userId === store.user.id) tr.className = 'me';
    tr.innerHTML = `<td>${i + 1}</td><td>${escapeHtml(e.name)}</td><td>${e.points}</td><td>${e.exact}</td>`;
    body.append(tr);
  });
}

// ================================================================== CHAT
function wireChat() {
  $('#chat-form').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!isAuthed()) { openAuth(); return; }
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;
    try {
      await api(`/matches/${MATCH_ID}/chat`, { method: 'POST', auth: true, body: { text } });
      input.value = '';
      $('#chat-msg').textContent = '';
    } catch (e) {
      const el = $('#chat-msg'); el.className = 'predict-msg err';
      if (e.status === 422) el.textContent = '🚫 Message blocked by moderation.';
      else if (e.status === 429) el.textContent = '⏳ Slow down — 5 messages per 10 seconds.';
      else el.textContent = e.message || 'Could not send message.';
    }
  });
}
async function loadChat() {
  try { const { messages } = await api(`/matches/${MATCH_ID}/chat?since=0`); messages.forEach(renderChatMessage); } catch {}
}
function renderChatMessage(m) {
  $('#chat-empty').hidden = true;
  const li = document.createElement('li');
  li.innerHTML = `<span class="who">${escapeHtml(m.name)}</span>${escapeHtml(m.text)}`;
  const chat = $('#chat');
  chat.append(li);
  while (chat.children.length > 100) chat.firstElementChild.remove();
  chat.scrollTop = chat.scrollHeight;
}

// ================================================================== ASK
function wireAsk() {
  $('#ask-form').addEventListener('submit', (ev) => { ev.preventDefault(); doAsk($('#ask-input').value.trim()); });
  $$('.chip').forEach((c) => c.addEventListener('click', () => { $('#ask-input').value = c.textContent; doAsk(c.textContent); }));
}
async function doAsk(question) {
  if (!question) return;
  if (!isAuthed()) { openAuth(); return; }
  const box = $('#ask-answer');
  box.classList.add('loading'); box.textContent = '';
  try {
    const { answer } = await api(`/matches/${MATCH_ID}/ask`, { method: 'POST', auth: true, body: { question } });
    box.classList.remove('loading'); box.textContent = answer;
  } catch (e) {
    box.classList.remove('loading'); box.textContent = e.message || 'Could not get an answer.';
  }
}

// ================================================================== SUMMARY
function showSummary(msg) {
  toast(`Innings ${msg.innings} summary posted in the feed`);
  const li = document.createElement('li');
  li.className = 'ball';
  const bullets = msg.highlights.map((h) => `• ${escapeHtml(h)}`).join('<br>');
  li.innerHTML = `<span class="pill">📋</span><div class="ball-body"><div class="ball-meta">Innings ${msg.innings} summary</div><div class="ball-comm">${bullets}</div></div>`;
  $('#feed').prepend(li);
}

// ================================================================== NOTIFICATIONS (bonus)
function maybeNotifyWicket(b) {
  if (!b.wicket) return;
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  if (document.visibilityState === 'visible') return; // only notify when backgrounded
  try {
    new Notification('Wicket! 🏏', { body: `${b.wicketType} — ${b.batter} is out. ${b.score.runs}/${b.score.wickets}`, tag: 'kb-wicket' });
  } catch {}
}
function requestNotifications() {
  if ('Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission().catch(() => {});
  }
}

// ================================================================== TABS
function wireTabs() {
  const tabs = $$('.tab');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => selectTab(tab));
    tab.addEventListener('keydown', (e) => {
      const i = tabs.indexOf(tab);
      if (e.key === 'ArrowRight') { e.preventDefault(); tabs[(i + 1) % tabs.length].focus(); }
      if (e.key === 'ArrowLeft') { e.preventDefault(); tabs[(i - 1 + tabs.length) % tabs.length].focus(); }
    });
  });
}
function selectTab(tab) {
  $$('.tab').forEach((t) => {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    $(`#${t.getAttribute('aria-controls')}`).hidden = !on;
  });
  if (tab.id === 'tab-board') loadLeaderboard();
}

// ================================================================== AUTH UI
function renderUser() {
  const box = $('#user-box');
  const banner = $('#auth-banner');
  if (store.user) {
    box.hidden = false; banner.hidden = true;
    $('#user-name').textContent = store.user.name + (store.user.role === 'admin' ? ' (admin)' : '');
  } else {
    box.hidden = true; banner.hidden = false;
  }
}
let authMode = 'login';
function wireAuthModal() {
  $('#open-auth').addEventListener('click', openAuth);
  $('#auth-close').addEventListener('click', closeAuth);
  $('#auth-modal').addEventListener('click', (e) => { if (e.target.id === 'auth-modal') closeAuth(); });
  $('#logout-btn').addEventListener('click', () => { clearSession(); toast('Logged out'); });
  $('#seg-login').addEventListener('click', () => setAuthMode('login'));
  $('#seg-signup').addEventListener('click', () => setAuthMode('signup'));
  $('#auth-form').addEventListener('submit', submitAuth);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#auth-modal').hidden) closeAuth(); });
}
function openAuth() { $('#auth-modal').hidden = false; $('#auth-email').focus(); }
function closeAuth() { $('#auth-modal').hidden = true; $('#auth-error').textContent = ''; }
function setAuthMode(mode) {
  authMode = mode;
  $('#seg-login').classList.toggle('active', mode === 'login');
  $('#seg-signup').classList.toggle('active', mode === 'signup');
  $('#seg-login').setAttribute('aria-selected', String(mode === 'login'));
  $('#seg-signup').setAttribute('aria-selected', String(mode === 'signup'));
  $('#name-field').hidden = mode !== 'signup';
  $('#auth-submit').textContent = mode === 'login' ? 'Log in' : 'Create account';
}
async function submitAuth(ev) {
  ev.preventDefault();
  const email = $('#auth-email').value.trim();
  const password = $('#auth-password').value;
  const name = $('#auth-name').value.trim();
  const err = $('#auth-error'); err.textContent = '';
  try {
    const path = authMode === 'login' ? '/auth/login' : '/auth/signup';
    const body = authMode === 'login' ? { email, password } : { email, password, name };
    const { token, user } = await api(path, { method: 'POST', body });
    setSession(token, user);
    closeAuth();
    toast(`Welcome, ${user.name}!`);
    renderLeaderboard($('#board-body').children.length ? undefined : []); // refresh "me" highlight lazily
    loadLeaderboard();
    requestNotifications();
  } catch (e) {
    err.textContent = e.message || 'Authentication failed';
  }
}

// ================================================================== PWA
function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  }
}

// ------------------------------------------------------------------ util
function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

boot();
