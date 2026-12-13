const path = require('path');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PUB = path.join(__dirname, 'public');
const ID_RE = /^[a-z0-9]{4,12}$/;
const YT_RE = /^[\w-]{11}$/;

app.use(express.static(PUB));

// State room disimpan di memori. Cukup untuk MVP (1 instance server).
const rooms = new Map();
function getRoom(id) {
  if (!rooms.has(id)) rooms.set(id, { videoId: null, playing: false, currentTime: 0, updatedAt: Date.now(), chat: [], touched: Date.now() });
  const r = rooms.get(id);
  r.touched = Date.now();
  return r;
}
// Server tidak lagi menghitung posisi "sekarang". Server hanya mengirim state mentah
// (currentTime + updatedAt), lalu tiap client menghitung targetTime-nya sendiri.
const snapshot = (r, action = 'sync') => ({
  action,
  videoId: r.videoId,
  playing: r.playing,
  currentTime: r.currentTime,
  updatedAt: r.updatedAt,
});
// Setiap play / pause / seek / ganti video wajib lewat sini supaya updatedAt selalu diperbarui.
const setState = (r, patch) => Object.assign(r, patch, { updatedAt: Date.now() });
const num = (v) => (Number.isFinite(+v) && +v >= 0 ? +v : 0);

app.get('/api/new', (_req, res) => {
  const id = crypto.randomBytes(3).toString('hex');
  getRoom(id);
  res.json({ id });
});
app.get('/r/:id', (req, res) => {
  if (!ID_RE.test(req.params.id)) return res.redirect('/');
  res.sendFile(path.join(PUB, 'room.html'));
});

io.on('connection', (socket) => {
  const presence = () => {
    const n = io.sockets.adapter.rooms.get(socket.data.room)?.size || 0;
    io.to(socket.data.room).emit('presence', n);
  };

  socket.on('join', ({ room, name }) => {
    if (!ID_RE.test(room)) return;
    socket.data.room = room;
    socket.data.name = String(name || 'anon').slice(0, 24);
    socket.join(room);
    const r = getRoom(room);
    socket.emit('state', snapshot(r, 'join'));
    socket.emit('history', r.chat);
    io.to(room).emit('system', `${socket.data.name} masuk`);
    presence();
  });

  const guard = (fn) => (data = {}) => {
    if (!socket.data.room) return;
    fn(getRoom(socket.data.room), data);
  };
  const relay = (r, action) => socket.to(socket.data.room).emit('state', snapshot(r, action));

  // Sinkronisasi jam: client memanggil ini beberapa kali untuk menaksir selisih jamnya dengan server.
  socket.on('clock', (ack) => { if (typeof ack === 'function') ack(Date.now()); });

  socket.on('load', guard((r, { videoId }) => {
    if (!YT_RE.test(videoId || '')) return;
    setState(r, { videoId, playing: true, currentTime: 0 });
    io.to(socket.data.room).emit('state', snapshot(r, 'load'));
    io.to(socket.data.room).emit('system', `${socket.data.name} ganti lagu`);
  }));
  socket.on('play', guard((r, { currentTime }) => { setState(r, { playing: true, currentTime: num(currentTime) }); relay(r, 'play'); }));
  socket.on('pause', guard((r, { currentTime }) => { setState(r, { playing: false, currentTime: num(currentTime) }); relay(r, 'pause'); }));
  socket.on('seek', guard((r, { currentTime }) => { setState(r, { currentTime: num(currentTime) }); relay(r, 'seek'); }));

  socket.on('chat', guard((r, { text }) => {
    const t = String(text || '').trim().slice(0, 300);
    if (!t) return;
    const msg = { name: socket.data.name, text: t, ts: Date.now() };
    r.chat.push(msg);
    if (r.chat.length > 50) r.chat.shift();
    io.to(socket.data.room).emit('chat', msg);
  }));

  socket.on('disconnect', () => { if (socket.data.room) presence(); });
});

// Bersihkan room yang sudah 6 jam tidak dipakai.
setInterval(() => {
  for (const [id, r] of rooms) if (Date.now() - r.touched > 6 * 3600e3 && !io.sockets.adapter.rooms.get(id)) rooms.delete(id);
}, 15 * 60e3);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Heaven jalan di http://localhost:${PORT}`));