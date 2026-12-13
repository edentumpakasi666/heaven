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
let name = '';
try { name = localStorage.getItem('heaven-name') || ''; } catch { }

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

function parseId(u) {
  try {
    const x = new URL(u.trim());
    if (x.hostname === 'youtu.be') return x.pathname.slice(1, 12);
    if (x.searchParams.get('v')) return x.searchParams.get('v').slice(0, 11);
    const m = x.pathname.match(/\/(embed|shorts|live)\/([\w-]{11})/);
    return m ? m[2] : null;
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
  last = { videoId: last.videoId, playing, currentTime, updatedAt: serverNow() };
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
  }
}

setInterval(() => {
  if (!ready || !joined || !last || isSyncing) return;
  if (userSeeked()) publish('seek');
  else sample();
}, 1000);

// ---------- Socket ----------
socket.on('state', apply);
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
$('#loadForm').onsubmit = (e) => {
  e.preventDefault();
  const id = parseId($('#url').value);
  if (!id) { $('#err').textContent = 'Link YouTube tidak dikenali. Contoh: https://youtu.be/xxxxxxxxxxx'; return; }
  socket.emit('load', { videoId: id });
  $('#url').value = '';
};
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
  try { localStorage.setItem('heaven-name', name); } catch { }
  joined = true;
  if (socket.connected) clockP.then(sendJoin); // kalau belum connect, handler 'connect' yang join
};