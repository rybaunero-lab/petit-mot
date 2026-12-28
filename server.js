// GUESS ROYALE : serveur du jeu. Aucune dépendance, il suffit de Node 18 ou plus.
// Lancer : node server.js   puis ouvrir http://localhost:3000
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const YT_KEY = process.env.YOUTUBE_API_KEY || ''; // facultatif : active la recherche YouTube dans le jeu

// ---------- Réglages du jeu (durées en secondes) ----------
const ROUNDS = 3;        // nombre de manches
const MAX_PLAYERS = 12;
const T_WRITE = 240;     // écrire ses contextes (un par manche)
const T_PICK = 210;      // chercher sa musique
const T_INTRO = 5;       // lire le contexte avant que le son parte
const T_PLAY = 30;       // durée de l'extrait
const T_VOTE = 10;       // temps pour noter après l'extrait
const T_REVEAL = 8;      // résultat de la musique
const T_SCORES = 12;     // classement entre deux manches
const SPEED = Number(process.env.SPEED) || 1; // pour les tests

// Contextes de secours si un joueur n'écrit rien à temps
const FALLBACK = [
  "Le son qui passe quand tu rentres seul dans le dernier métro",
  "La musique que tu mets pour faire le ménage à fond un dimanche",
  "Le son de ton entrée si tu étais catcheur",
  "Tu viens d'envoyer un message à ton ex, quel son se lance ?",
  "Autoroute, trois heures du matin, tout le monde dort sauf toi",
  "Le morceau que tu assumes pas mais que tu connais par cœur",
  "Dernier son de la soirée, les lumières se rallument",
  "La musique du générique de fin de ton été",
  "Le son qui te met en retard parce que tu veux l'écouter en entier",
  "Barbecue chez ton oncle, il te tend le câble",
  "Ce qui passe dans ta tête quand la prof t'interroge",
  "Le son pour convaincre tout le monde de rester une heure de plus",
];

const rooms = new Map();
const rnd = n => crypto.randomInt(n);
const shuffle = a => { for (let i = a.length - 1; i > 0; i--) { const j = rnd(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const clean = (s, max) => String(s ?? '').replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);

function newCode() {
  const L = 'ABCDEFGHJKLMNPRSTUVWXYZ';
  let c;
  do c = Array.from({ length: 4 }, () => L[rnd(L.length)]).join(''); while (rooms.has(c));
  return c;
}

const online = r => r.players.filter(p => p.streams.size > 0);
const byId = (r, id) => r.players.find(p => p.id === id);

// ---------- Ce que chaque joueur a le droit de voir ----------
// L'auteur d'un contexte n'est jamais envoyé aux autres joueurs.
function view(r, me) {
  const v = {
    code: r.code, yt: !!YT_KEY, phase: r.phase, round: r.round, rounds: ROUNDS,
    now: Date.now(), endsAt: r.endsAt, me: me.id, host: r.host,
    players: r.players.map(p => ({
      id: p.id, name: p.name, score: p.score, on: p.streams.size > 0, pic: !!p.pic,
      playing: r.active.includes(p.id), ready: isReady(r, p),
    })),
  };
  const mine = r.entries.find(e => e.picker === me.id);
  if (r.phase === 'write') {
    v.myNotes = r.notes[me.id] || r.drafts[me.id] || Array(ROUNDS).fill('');
    v.targets = r.targets[me.id] || [];
  }
  if (r.phase === 'pick' && mine) { v.note = mine.note; v.mySong = mine.song; }
  if (r.phase === 'listen' || r.phase === 'reveal') {
    const e = r.queue[r.turn];
    v.turn = r.turn + 1; v.turns = r.queue.length;
    v.note = e.note; v.song = e.song;
    v.playAt = r.playAt; v.playMs = r.playLen * 1000;
    v.minePick = e.picker === me.id;
    v.myVote = e.votes[me.id] || 0;
    if (r.phase === 'reveal') {
      v.avg = e.avg; v.votes = Object.values(e.votes).sort((a, b) => b - a);
      v.picker = e.pickerName; v.pickerId = e.picker;
    }
  }
  if (r.phase === 'scores' || r.phase === 'final') {
    v.recap = r.entries.map(e => ({ note: e.note, song: e.song, avg: e.avg, picker: e.pickerName, pickerId: e.picker }));
  }
  if (r.phase === 'final') v.best = r.best;
  return v;
}

function isReady(r, p) {
  if (r.phase === 'write') return !!r.notes[p.id];
  if (r.phase === 'pick') return !!r.entries.find(e => e.picker === p.id)?.song;
  if (r.phase === 'listen') { const e = r.queue[r.turn]; return !!e.votes[p.id]; }
  return false;
}

const send = (r, p) => { const d = `data: ${JSON.stringify(view(r, p))}\n\n`; for (const s of p.streams) s.write(d); };
const broadcast = r => { r.touched = Date.now(); for (const p of r.players) if (p.streams.size) send(r, p); };

// ---------- Déroulé de la partie ----------
function setPhase(r, phase, seconds, next) {
  clearTimeout(r.timer);
  r.phase = phase;
  const ms = seconds * 1000 / SPEED;
  r.endsAt = seconds ? Date.now() + ms : 0;
  r.next = next;
  if (seconds) r.timer = setTimeout(next, ms);
}

function startGame(r) {
  r.active = online(r).map(p => p.id);
  r.notes = {}; r.drafts = {}; r.spare = shuffle([...FALLBACK]);
  // Les joueurs sont en cercle et le décalage grandit à chaque manche : chacun écrit à
  // une personne différente à chaque fois (dès 4 joueurs), et tout le monde est servi.
  const ring = shuffle([...r.active]), n = ring.length;
  r.targets = Object.fromEntries(ring.map((id, i) =>
    [id, Array.from({ length: ROUNDS }, (_, k) => ring[(i + 1 + k % (n - 1)) % n])]));
  setPhase(r, 'write', T_WRITE, () => startRound(r));
  broadcast(r);
}

function startRound(r) {
  r.round++;
  r.active = online(r).map(p => p.id);
  if (r.active.length < 2) return toLobby(r);
  r.queue = []; r.turn = 0;
  const given = {}, orphans = [];
  for (const [writer, to] of Object.entries(r.targets)) {
    const text = (r.notes[writer] || r.drafts[writer] || [])[r.round - 1];
    if (!text) continue;
    if (r.active.includes(to[r.round - 1])) given[to[r.round - 1]] = text;
    else orphans.push({ writer, text }); // son destinataire est parti
  }
  r.entries = shuffle([...r.active]).map(id => {
    let note = given[id];
    if (!note) {
      const j = orphans.findIndex(o => o.writer !== id);
      note = j >= 0 ? orphans.splice(j, 1)[0].text : r.spare.pop() || FALLBACK[rnd(FALLBACK.length)];
    }
    return { picker: id, pickerName: byId(r, id)?.name || '?', note, song: null, votes: {}, avg: 0 };
  });
  setPhase(r, 'pick', T_PICK, () => startListen(r));
  broadcast(r);
}

function startListen(r) {
  r.queue = shuffle(r.entries.filter(e => e.song));
  r.turn = 0;
  if (!r.queue.length) return endRound(r);
  playTurn(r);
}

function playTurn(r) {
  // Un extrait iTunes ou Deezer dure 30 s : s'il démarre plus loin, il est plus court.
  const s = r.queue[r.turn].song;
  r.playLen = s.yt ? T_PLAY : Math.min(T_PLAY, 30 - s.start);
  r.playAt = Date.now() + T_INTRO * 1000 / SPEED;
  setPhase(r, 'listen', T_INTRO + r.playLen + T_VOTE, () => reveal(r));
  broadcast(r);
}

function reveal(r) {
  const e = r.queue[r.turn];
  const v = Object.values(e.votes);
  e.avg = v.length ? Math.round(v.reduce((a, b) => a + b, 0) / v.length * 10) / 10 : 0;
  const p = byId(r, e.picker);
  if (p) p.score = Math.round((p.score + e.avg) * 10) / 10;
  if (v.length && (!r.best || e.avg > r.best.avg)) r.best = { note: e.note, song: e.song, avg: e.avg, picker: e.pickerName, pickerId: e.picker };
  setPhase(r, 'reveal', T_REVEAL, () => {
    r.turn++;
    if (r.turn < r.queue.length) playTurn(r); else endRound(r);
  });
  broadcast(r);
}

function endRound(r) {
  if (r.round >= ROUNDS) setPhase(r, 'final', 0, null);
  else setPhase(r, 'scores', T_SCORES, () => startRound(r));
  broadcast(r);
}

function toLobby(r) {
  setPhase(r, 'lobby', 0, null);
  Object.assign(r, { round: 0, active: [], notes: {}, drafts: {}, targets: {}, entries: [], queue: [], turn: 0, best: null });
  r.players = r.players.filter(p => p.streams.size > 0);
  for (const p of r.players) p.score = 0;
  broadcast(r);
}

// Si tout le monde a fini, on n'attend pas la fin du chrono.
function maybeAdvance(r) {
  const here = online(r);
  if (!here.length) return;
  const act = here.filter(p => r.active.includes(p.id));
  if (r.phase === 'write' && act.length && act.every(p => isReady(r, p))) return startRound(r);
  if (r.phase === 'pick' && act.length && act.every(p => isReady(r, p))) return startListen(r);
  if (r.phase === 'listen') {
    const voters = here.filter(p => p.id !== r.queue[r.turn].picker);
    if (!voters.length || !voters.every(p => isReady(r, p))) return;
    const left = r.playAt + r.playLen * 1000 / SPEED - Date.now(); // on laisse l'extrait finir
    if (left <= 0) return reveal(r);
    clearTimeout(r.timer);
    r.endsAt = Date.now() + left;
    r.timer = setTimeout(() => reveal(r), left);
  }
}

// ---------- Actions des joueurs ----------
const AUDIO = /^(audio-ssl\.itunes\.apple\.com|[\w-]+\.itunes\.apple\.com|[\w.-]+\.mzstatic\.com|[\w.-]+\.dzcdn\.net)$/;
function okUrl(u) {
  try { const x = new URL(u); return x.protocol === 'https:' && AUDIO.test(x.hostname) ? x.href : ''; } catch { return ''; }
}

const okYt = s => typeof s === 'string' && /^[\w-]{11}$/.test(s) ? s : '';

function okPic(s) {
  const m = /^data:image\/jpeg;base64,([A-Za-z0-9+\/]+=*)$/.exec(typeof s === 'string' && s.length < 60000 ? s : '');
  const b = m && Buffer.from(m[1], 'base64');
  return b && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff ? b : null;
}

function join(r, name, pic) {
  if (r.players.length >= MAX_PLAYERS) return { error: `Ce salon est plein (${MAX_PLAYERS} joueurs max).` };
  let n = name, i = 2;
  while (r.players.some(p => p.name.toLowerCase() === n.toLowerCase())) n = `${name} ${i++}`;
  const p = { id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(16).toString('hex'), name: n, pic: okPic(pic), score: 0, streams: new Set() };
  r.players.push(p);
  if (!r.host) r.host = p.id;
  broadcast(r);
  return { code: r.code, key: p.key };
}

function action(b) {
  const name = clean(b.name, 16);
  if (b.do === 'create' || b.do === 'join') {
    if (!name) return { error: 'Choisis un pseudo.' };
    if (b.do === 'join') {
      const r = rooms.get(clean(b.code, 4).toUpperCase());
      return r ? join(r, name, b.pic) : { error: "Ce salon n'existe pas. Vérifie le code." };
    }
    if (rooms.size >= 500) return { error: 'Trop de salons ouverts, réessaie dans quelques minutes.' };
    const r = { code: newCode(), players: [], touched: Date.now() };
    rooms.set(r.code, r);
    toLobby(r);
    return join(r, name, b.pic);
  }
  const r = rooms.get(String(b.code || ''));
  const p = r?.players.find(x => x.key === b.key);
  if (!p) return { error: "Ce salon n'existe plus.", gone: true };

  if (b.do === 'start') {
    if (p.id !== r.host) return { error: "Seul l'hôte peut lancer la partie." };
    if (r.phase !== 'lobby') return {};
    if (online(r).length < 2) return { error: 'Il faut être au moins 2.' };
    startGame(r);
  } else if (b.do === 'again') {
    if (p.id === r.host && r.phase === 'final') toLobby(r);
  } else if (b.do === 'leave') {
    for (const s of p.streams) s.end();
    p.streams.clear();
    if (r.phase === 'lobby') r.players = r.players.filter(x => x !== p);
    gone(r, p);
  } else if (b.do === 'note') {
    if (r.phase !== 'write' || !r.active.includes(p.id)) return { error: "C'est trop tard pour ces contextes." };
    const t = Array.from({ length: ROUNDS }, (_, i) => clean(b.texts?.[i], 140));
    // Brouillon : gardé au cas où le chrono finit avant l'envoi
    if (b.draft) { if (!r.notes[p.id]) r.drafts[p.id] = t; return { ok: true }; }
    if (t.some(x => x.length < 3)) return { error: `Il faut remplir les ${ROUNDS} contextes.` };
    r.notes[p.id] = t;
    broadcast(r); maybeAdvance(r);
  } else if (b.do === 'song') {
    const e = r.phase === 'pick' && r.entries.find(x => x.picker === p.id);
    if (!e) return { error: "C'est trop tard pour cette musique." };
    const s = b.song || {}, yt = okYt(s.yt), url = yt ? '' : okUrl(s.url);
    if (!yt && !url) return { error: "Cet extrait n'est pas lisible, choisis-en un autre." };
    e.song = {
      title: clean(s.title, 90) || 'Sans titre', artist: clean(s.artist, 90), url, yt,
      cover: yt ? `https://i.ytimg.com/vi/${yt}/mqdefault.jpg` : okUrl(s.cover),
      start: Math.floor(Math.min(yt ? 36000 : 20, Math.max(0, Number(s.start) || 0))),
    };
    broadcast(r); maybeAdvance(r);
  } else if (b.do === 'vote') {
    const e = r.phase === 'listen' && r.queue[r.turn];
    const n = Number(b.n);
    // « turn » évite qu'un vote parti en retard compte pour la musique suivante
    if (!e || b.turn !== r.turn + 1 || b.round !== r.round) return { error: 'Le vote est fermé.' };
    if (e.picker === p.id) return { error: "C'est ta musique, tu ne peux pas la noter." };
    if (![1, 2, 3, 4, 5].includes(n)) return { error: 'Note entre 1 et 5.' };
    if (Date.now() < r.playAt) return { error: 'Attends que le son démarre.' };
    e.votes[p.id] = n;
    maybeAdvance(r);
    broadcast(r);
  } else return { error: 'Action inconnue.' };
  return { ok: true };
}

function gone(r, p) {
  if (r.host === p.id) { const h = online(r)[0]; if (h) r.host = h.id; }
  broadcast(r);
  maybeAdvance(r);
}

// ---------- HTTP ----------
const PAGE = path.join(__dirname, 'index.html');

// ---------- YouTube ----------
const ytCache = new Map();
const plain = s => String(s).replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

async function youtube(q) {
  if (!rooms.get(q.get('code') || '')?.players.some(p => p.key === q.get('key'))) return { error: "Ce salon n'existe plus." };
  const id = okYt(q.get('id')), term = clean(q.get('q'), 80).toLowerCase(), k = id ? 'id ' + id : 'q ' + term;
  if (!id && (!YT_KEY || !term)) return { error: "La recherche YouTube n'est pas activée." };
  if (ytCache.has(k)) return ytCache.get(k);
  let out;
  if (id) {
    const r = await fetch('https://www.youtube.com/oembed?format=json&url=' + encodeURIComponent('https://www.youtube.com/watch?v=' + id), { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return { error: "Cette vidéo n'est pas disponible." };
    const j = await r.json();
    out = { title: j.title, artist: j.author_name };
  } else {
    const r = await fetch('https://www.googleapis.com/youtube/v3/search?' + new URLSearchParams({
      part: 'snippet', type: 'video', videoEmbeddable: 'true', maxResults: '25', regionCode: 'FR', q: term, key: YT_KEY,
    }), { signal: AbortSignal.timeout(6000) });
    if (!r.ok) { console.error('YouTube', r.status); return { error: 'La recherche YouTube est épuisée pour aujourd\'hui. Colle un lien à la place.' }; }
    out = { list: ((await r.json()).items || []).filter(x => okYt(x.id?.videoId)).map(x => ({ yt: x.id.videoId, title: plain(x.snippet.title), artist: plain(x.snippet.channelTitle) })) };
  }
  if (ytCache.size > 1000) ytCache.clear();
  ytCache.set(k, out);
  return out;
}

function stream(req, res, q) {
  const r = rooms.get(q.get('code') || '');
  const p = r?.players.find(x => x.key === q.get('key'));
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no', Connection: 'keep-alive' });
  if (!p) return res.end('event: gone\ndata: 1\n\n');
  p.streams.add(res);
  if (!byId(r, r.host)?.streams.size) r.host = p.id;
  broadcast(r);
  req.on('close', () => {
    if (!p.streams.delete(res) || p.streams.size) return;
    // Petit délai : un rechargement de page ne compte pas comme un départ.
    setTimeout(() => {
      if (p.streams.size) return;
      if (r.phase === 'lobby') r.players = r.players.filter(x => x !== p);
      gone(r, p);
    }, 8000);
  });
}

http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/api/stream') return stream(req, res, url.searchParams);
  if (url.pathname === '/api/do' && req.method === 'POST') {
    let body = '';
    req.on('data', c => { body += c; if (body.length > 90000) req.destroy(); });
    req.on('end', () => {
      let out;
      try { out = action(JSON.parse(body) || {}); } catch (e) { console.error(e); out = { error: 'Requête illisible.' }; }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url.pathname === '/api/yt') {
    youtube(url.searchParams).catch(() => ({ error: 'YouTube ne répond pas, réessaie.' })).then(out => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
    return;
  }
  if (url.pathname === '/api/pic') {
    const pic = rooms.get(url.searchParams.get('room') || '')?.players.find(p => p.id === url.searchParams.get('id'))?.pic;
    res.writeHead(pic ? 200 : 404, { 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' });
    return res.end(pic || undefined);
  }
  if (url.pathname === '/api/ping') { res.writeHead(204); return res.end(); }
  if (url.pathname === '/') {
    return fs.readFile(PAGE, (err, d) => {
      res.writeHead(err ? 500 : 200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache', 'Referrer-Policy': 'strict-origin-when-cross-origin' });
      res.end(err ? 'index.html introuvable à côté de server.js' : d);
    });
  }
  res.writeHead(404); res.end();
}).listen(PORT, () => console.log(`GUESS ROYALE tourne sur http://localhost:${PORT}`));

setInterval(() => { for (const r of rooms.values()) for (const p of r.players) for (const s of p.streams) s.write(': ok\n\n'); }, 20000);
setInterval(() => {
  for (const [c, r] of rooms) if (!online(r).length && Date.now() - r.touched > 20 * 60000) { clearTimeout(r.timer); rooms.delete(c); }
}, 60000);
