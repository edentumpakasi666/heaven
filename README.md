# Heaven

Dengerin musik bareng secara real-time lewat embed YouTube. Tanpa akun.

## Jalanin lokal
    npm install
    npm start        # http://localhost:3000

Buka di dua tab/browser, bikin room, salin link, lalu putar lagu.

## Struktur
    server.js         Express + Socket.IO, state room di memori
    public/index.html Landing: bikin / gabung room
    public/room.html  Halaman room (player, chat, panduan HP)
    public/room.js    Sinkronisasi YouTube IFrame API + chat
    public/style.css  Dua tema: riso (terang) dan malam
    public/theme.js   Toggle tema

## Deploy
Render / Railway / Fly.io (Node, `npm start`). Pakai 1 instance saja, karena state room ada di memori.
Free tier yang tidur akan menghapus room, jadi aman untuk testing inner circle.
