const room = location.pathname.split('/')[2];
const $ = (s) => document.querySelector(s);
const socket = io();

const DRIFT_LIMIT = 0.4;   // detik. Selisih lebih dari ini dikoreksi dengan seekTo.
const MAX_CORRECTIONS = 3; // batas koreksi beruntun, supaya tidak "mengejar" terus saat buffering berat.

let player = null, ready = false, joined = false, joinedFor = null;
let last = null;           // state room terakhir dari server: { videoId, playing, currentTime, updatedAt }
let pending = null;        // state yang datang sebelum player siap
let isSyncing = false;     // true = perubahan player ini dari sinkronisasi, jangan di-emit ke server
let syncTimer;
let corrections = 0, lastCorrectionAt = 0;
let lastT = 0, lastTAt = Date.now(), lastPlaying = false; // sampel posisi lokal, untuk mendeteksi seek manual
let queueState = { queue: [], index: 0 };
let name = '';
try { name = localStorage.getItem('heaven-name') || ''; } catch {}

// ---------- Jam server ----------
// updatedAt dibuat dari Date.now() milik server. Kalau jam HP/laptop berbeda beberapa ratus ms,
// rumus targetTime ikut meleset. Jadi kita taksir selisih jam (offset) dan pakai serverNow().
let offset = 0; // serverTime - clientTime
const serverNow = () => Date.now() + offset;

function pingClock() {
  return new Promise((resolve) => {
    const t0 = Date.now();
    socket.timeout(3000).emit('clock', (err, ts) => {
      if (err) return resolve(null);
      const t1 = Date.now(), rtt = t1 - t0;
      resolve({ rtt, off: ts + rtt / 2 - t1 });
    });
  });
}
async function syncClock(n = 5) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const s = await pingClock();
    if (s && (!best || s.rtt < best.rtt)) best = s; // ambil sampel dengan RTT terkecil
  }
  if (best) offset = best.off;
}
setInterval(() => { if (socket.connected) syncClock(3); }, 60000);

// targetTime = currentTime + ((now - updatedAt) / 1000), hanya bertambah kalau sedang playing.
function targetOf(s) {
  return s.playing ? s.currentTime + (serverNow() - s.updatedAt) / 1000 : s.currentTime;
}

const lock = (ms = 1500) => {
  isSyncing = true;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => (isSyncing = false), ms);
};

// Mengenali link video dan/atau playlist. Playlist "Mix" (RD...) bersifat dinamis, jadi diabaikan.
function parseInput(u) {
  try {
    const x = new URL(u.trim());
    let videoId = null;
    if (x.hostname === 'youtu.be') videoId = x.pathname.slice(1, 12);
    else if (x.searchParams.get('v')) videoId = x.searchParams.get('v').slice(0, 11);
    else { const m = x.pathname.match(/\/(embed|shorts|live)\/([\w-]{11})/); if (m) videoId = m[2]; }
    let list = x.searchParams.get('list');
    if (list && /^RD/.test(list)) list = null;
    if (!videoId && !list) return null;
    return { videoId, list };
  } catch { return null; }
}

// ---------- YouTube ----------
window.onYouTubeIframeAPIReady = () => {
  player = new YT.Player('player', {
    width: '100%', height: '100%',
    playerVars: { playsinline: 1, rel: 0, modestbranding: 1 },
    events: {
      onReady: () => { ready = true; if (pending) apply(pending); },
      onStateChange: onState,
      onError: () => { $('#err').textContent = 'Video ini tidak bisa diputar di sini (embed dimatikan pemiliknya). Coba link lain.'; },
    },
  });
};

function sample() {
  lastT = player.getCurrentTime();
  lastTAt = Date.now();
  lastPlaying = player.getPlayerState() === 1;
}
// Seek manual = posisi lompat jauh dari yang diharapkan sejak sampel terakhir.
function userSeeked() {
  const expect = lastT + (lastPlaying ? (Date.now() - lastTAt) / 1000 : 0);
  return Math.abs(player.getCurrentTime() - expect) > 2;
}

// Koreksi internal. Selalu lewat isSyncing, jadi seekTo ini TIDAK akan di-emit balik ke server.
function syncSeek(t) {
  lock();
  player.seekTo(Math.max(0, t), true);
  lastT = t; lastTAt = Date.now(); lastPlaying = false;
}

// Dipanggil saat player benar-benar PLAYING (buffering selesai): hitung ulang targetTime
// dari updatedAt terakhir, lalu seek kalau melenceng lebih dari DRIFT_LIMIT.
function correctDrift() {
  if (!last || !last.playing) return;
  if (Date.now() - lastCorrectionAt > 5000) corrections = 0;
  const target = targetOf(last);
  const diff = Math.abs(player.getCurrentTime() - target);
  if (diff <= DRIFT_LIMIT) { corrections = 0; return; }
  if (corrections >= MAX_CORRECTIONS) return;
  corrections++;
  lastCorrectionAt = Date.now();
  syncSeek(target);
}

function apply(s) {
  if (!ready) { pending = s; return; }
  pending = null;
  if (!s.videoId) return;
  last = s;
  corrections = 0;
  $('#empty').classList.add('hide');
  $('#err').textContent = '';
  lock();
  const target = targetOf(s);
  const cur = player.getVideoData && player.getVideoData().video_id;
  if (cur !== s.videoId) {
    s.playing ? player.loadVideoById(s.videoId, target) : player.cueVideoById(s.videoId, target);
  } else {
    if (Math.abs(player.getCurrentTime() - target) > DRIFT_LIMIT) player.seekTo(Math.max(0, target), true);
    s.playing ? player.playVideo() : player.pauseVideo();
  }
  lastT = target; lastTAt = Date.now(); lastPlaying = false;
}

// Kirim aksi lokal ke server, sekaligus perbarui `last` supaya koreksi drift memakai acuan terbaru.
function publish(action) {
  const currentTime = player.getCurrentTime();
  const playing = action === 'seek' ? last.playing : action === 'play';
  last = { videoId: last.videoId, playing, currentTime, updatedAt: serverNow(), index: last.index };
  corrections = 0;
  socket.emit(action, { currentTime });
  sample();
}

function onState(e) {
  if (!ready || !last) return;
  if (e.data === YT.PlayerState.PLAYING) {
    if (!isSyncing && joined) {
      if (userSeeked()) { publish('seek'); return; }
      if (!last.playing) { publish('play'); return; }
    }
    correctDrift(); // berlaku untuk semua PLAYING, termasuk setelah buffering
    sample();
  } else if (e.data === YT.PlayerState.PAUSED) {
    if (!isSyncing && joined && last.playing) publish('pause');
  } else if (e.data === YT.PlayerState.ENDED) {
    // Lagu habis: semua client minta 'next', server hanya memproses yang pertama.
    if (joined && queueState.index + 1 < queueState.queue.length) socket.emit('next', { from: last.index });
  }
}

setInterval(() => {
  if (!ready || !joined || !last || isSyncing) return;
  if (userSeeked()) publish('seek');
  else sample();
}, 1000);

// ---------- Socket ----------
socket.on('state', apply);
socket.on('queue', (q) => { queueState = q; renderQueue(); });
socket.on('presence', (n) => ($('#count').textContent = n + ' di room'));
socket.on('history', (list) => { $('#log').innerHTML = ''; list.forEach(addMsg); });
socket.on('chat', addMsg);
socket.on('system', (t) => addLine('sys', t));

function sendJoin() {
  if (joinedFor === socket.id) return; // cegah join ganda di koneksi yang sama
  joinedFor = socket.id;
  socket.emit('join', { room, name });
}
let clockP = Promise.resolve();
socket.on('connect', () => {
  clockP = syncClock().then(() => { if (joined) sendJoin(); }); // join (termasuk saat reconnect) setelah jam disinkronkan
});

function addLine(cls, text, who) {
  const d = document.createElement('div');
  d.className = cls;
  if (who) { const b = document.createElement('b'); b.textContent = who + ' '; d.append(b); }
  d.append(document.createTextNode(text));
  const log = $('#log');
  log.append(d);
  log.scrollTop = log.scrollHeight;
}
function addMsg(m) { addLine('m', m.text, m.name); }

// ---------- UI ----------
// ---------- Playlist & antrean ----------
// Playlist dibaca lewat player pembantu (resmi, via IFrame API) yang tampil sebentar selama memuat.
function resolvePlaylist(list) {
  return new Promise((resolve, reject) => {
    const box = $('#resolver');
    box.innerHTML = '<div id="resolverPlayer"></div>';
    box.hidden = false;
    let done = false, rp;
    const finish = (fn, v) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      try { rp.destroy(); } catch {}
      box.hidden = true;
      fn(v);
    };
    const to = setTimeout(() => finish(reject), 12000);
    rp = new YT.Player('resolverPlayer', {
      width: 200, height: 200,
      events: {
        onReady: () => rp.cuePlaylist({ listType: 'playlist', list }),
        onStateChange: () => {
          const ids = rp.getPlaylist && rp.getPlaylist();
          if (ids && ids.length) finish(resolve, ids.slice(0, 200));
        },
        onError: () => finish(reject),
      },
    });
  });
}

async function submitUrl(mode) {
  const p = parseInput($('#url').value);
  if (!p) { $('#err').textContent = 'Link YouTube tidak dikenali. Contoh: https://youtu.be/xxxxxxxxxxx'; return; }
  let ids, start = 0;
  if (p.list) {
    if (!(window.YT && YT.Player)) { $('#err').textContent = 'Player YouTube belum siap, coba lagi sebentar.'; return; }
    $('#err').textContent = 'Memuat playlist...';
    try { ids = await resolvePlaylist(p.list); }
    catch { $('#err').textContent = 'Playlist tidak bisa dimuat. Pastikan statusnya publik atau tidak publik (bukan privat).'; return; }
    if (p.videoId && ids.includes(p.videoId)) start = ids.indexOf(p.videoId);
  } else ids = [p.videoId];
  $('#err').textContent = '';
  if (mode === 'add') socket.emit('queue:add', { ids });
  else socket.emit('load', { ids, start });
  $('#url').value = '';
}
$('#loadForm').onsubmit = (e) => { e.preventDefault(); submitUrl('play'); };
$('#addBtn').onclick = () => submitUrl('add');
$('#prevBtn').onclick = () => socket.emit('prev');
$('#nextBtn').onclick = () => socket.emit('next', { from: queueState.index });
$('#clearBtn').onclick = () => socket.emit('queue:clear');

// Judul diambil best-effort lewat noembed.com. Kalau gagal, tampil "Lagu N".
const titles = new Map();
let titleJobs = 0;
async function fillTitles() {
  const need = [...new Set(queueState.queue)].filter((id) => !titles.has(id));
  const worker = async () => {
    while (need.length) {
      const id = need.shift();
      titles.set(id, null);
      try {
        const r = await fetch('https://noembed.com/embed?url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id));
        const t = (await r.json()).title;
        if (t) { titles.set(id, t); document.querySelectorAll(`[data-id="${id}"] .t`).forEach((el) => (el.textContent = t)); }
      } catch {}
    }
  };
  if (titleJobs) return;
  titleJobs = 4;
  await Promise.all([worker(), worker(), worker(), worker()]);
  titleJobs = 0;
}

function renderQueue() {
  const { queue, index } = queueState;
  $('#qCount').textContent = queue.length ? ` (${queue.length})` : '';
  const ol = $('#queue');
  ol.innerHTML = '';
  queue.forEach((id, i) => {
    const li = document.createElement('li');
    li.dataset.id = id;
    if (i === index) li.className = 'cur';
    const b = document.createElement('button');
    b.type = 'button';
    if (i === index) b.setAttribute('aria-current', 'true');
    const img = document.createElement('img');
    img.src = `https://i.ytimg.com/vi/${id}/default.jpg`; img.alt = ''; img.loading = 'lazy';
    const t = document.createElement('span');
    t.className = 't';
    t.textContent = titles.get(id) || `Lagu ${i + 1}`;
    b.append(img, t);
    b.onclick = () => socket.emit('queue:jump', { index: i });
    li.append(b);
    ol.append(li);
  });
  const cur = ol.querySelector('.cur');
  if (cur) cur.scrollIntoView({ block: 'nearest' });
  fillTitles();
}

$('#chatForm').onsubmit = (e) => {
  e.preventDefault();
  const text = $('#msg').value.trim();
  if (text) socket.emit('chat', { text });
  $('#msg').value = '';
};
$('#copy').onclick = async () => {
  try { await navigator.clipboard.writeText(location.href); $('#copy').textContent = 'Tersalin'; }
  catch { prompt('Salin link ini:', location.href); }
  setTimeout(() => ($('#copy').textContent = 'Salin link room'), 1500);
};

// Dialog nama = juga klik pertama user, jadi browser mengizinkan autoplay.
const dlg = $('#nameDlg');
$('#nameInput').value = name;
dlg.showModal();
$('#nameForm').onsubmit = () => {
  name = $('#nameInput').value.trim().slice(0, 24) || 'anon';
  try { localStorage.setItem('heaven-name', name); } catch {}
  joined = true;
  if (socket.connected) clockP.then(sendJoin); // kalau belum connect, handler 'connect' yang join
};
