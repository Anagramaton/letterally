import 'dotenv/config';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const ROUND_SECONDS = Number(process.env.ROUND_SECONDS) || 240;
const MISSED_SECONDS = 9; // results page: the missed words first...
const PODIUM_SECONDS = 10; // ...then the winners podium (about 3s to animate in, 7s to look at)...
const ALLTIME_SECONDS = 9; // ...and last the all-time leaderboard
const RESULTS_SECONDS = MISSED_SECONDS + PODIUM_SECONDS + ALLTIME_SECONDS;
const COUNTDOWN_SECONDS = 3;
const RETRY_SECONDS = Number(process.env.RETRY_SECONDS) || 30; // how often to look for the LIVE until it is up
const MIN_WORDS = 30;
const CLIMB_STEPS = 100; // tile tweaks tried per board: higher gives more words but a longer pause
const SUFFIX_WEIGHT = 25; // extra words that each long word ending on the suffix is worth while tweaking
const SUFFIX_WORD_LEN = 6; // shortest word that earns SUFFIX_WEIGHT
const MAX_REPEAT = 5;
const MIN_LEN = 4;
const MAX_LEN = 13;
const RADIUS = 3;
const DATA_DIR = path.join(__dirname, 'data');
const LEADERBOARD_FILE = path.join(DATA_DIR, 'leaderboard.json');

// ---------- Trie ----------
class TrieNode {
  constructor() {
    this.children = new Map();
    this.isWord = false;
  }
}
const root = new TrieNode();
function insertWord(word) {
  let node = root;
  for (const ch of word) {
    let next = node.children.get(ch);
    if (!next) {
      next = new TrieNode();
      node.children.set(ch, next);
    }
    node = next;
  }
  node.isWord = true;
}

async function loadWords() {
  let count = 0;
  for (let n = MIN_LEN; n <= MAX_LEN; n++) {
    try {
      const mod = await import(`./words/wordList_${n}.js`);
      for (const w of mod.default) {
        const word = String(w).toLowerCase().trim();
        if (/^[a-z]+$/.test(word) && word.length >= MIN_LEN && word.length <= MAX_LEN) {
          insertWord(word);
          count++;
        }
      }
    } catch (err) {
      console.error(`Failed to load wordList_${n}.js:`, err.message);
    }
  }
  console.log(`Loaded ${count} words into trie`);
}

// ---------- Board ----------
const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
const key = (q, r) => `${q},${r}`;

const VOWEL_W = { a: 6, e: 12, i: 8, o: 6, u: 3.5 };
const CONS_W = {
  b: 2, c: 3, d: 5, f: 1.5, g: 4, h: 2, j: 0.5, k: 1.7, l: 5, m: 4, n: 7, p: 4,
  qu: 0.5, r: 7, s: 8, t: 8, v: 1, w: 1.5, x: 0.4, y: 2.5, z: 0.4,
};

function pick(weights) {
  const entries = Object.entries(weights);
  let total = 0;
  for (const [, w] of entries) total += w;
  let x = Math.random() * total;
  for (const [l, w] of entries) {
    x -= w;
    if (x <= 0) return l;
  }
  return entries[0][0];
}

// Each board gets one common suffix laid along a connected path of tiles and one two-letter tile.
const SUFFIXES = ['ally', 'ness', 'less', 'berry', 'tive', 'woman', 'women', 'ively', 'ence', 'ancy', 'tion', 'ment', 'ing', 'lly', 'iest', 'graphy',  'ier', 'ture', 'man', 'some', 'able', 'ist', 'ish', 'ship', 'tic', 'tor'];
const MULTI_TILES = ['er', 'ed', 're', 'un', 'on', 'an', 'ce', 'ch', 'ck', 'nt', 'co', 'in', 'll', 'ss', 'oo', 'al', 'ly'];
const randomItem = (arr) => arr[Math.floor(Math.random() * arr.length)];

// steps out from the centre tile
const ringOf = ({ q, r }) => Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r));

function plantSuffix(letters, coords, suffix) {
  // starts on or beside the centre and stays off the outer ring, so stems can lead into it from most sides
  const onBoard = new Set(coords.filter((c) => ringOf(c) < RADIUS).map((c) => key(c.q, c.r)));
  const starts = coords.filter((c) => ringOf(c) <= 1);
  for (let tries = 0; tries < 40; tries++) {
    const path = [randomItem(starts)];
    while (path.length < suffix.length) {
      const last = path[path.length - 1];
      const options = DIRS
        .map(([dq, dr]) => ({ q: last.q + dq, r: last.r + dr }))
        .filter((c) => onBoard.has(key(c.q, c.r)) && !path.some((p) => p.q === c.q && p.r === c.r));
      if (!options.length) break;
      path.push(randomItem(options));
    }
    if (path.length === suffix.length) {
      path.forEach((c, i) => letters.set(key(c.q, c.r), suffix[i]));
      return path;
    }
  }
}

function buildBoard() {
  const coords = [];
  for (let q = -RADIUS; q <= RADIUS; q++) {
    for (let r = -RADIUS; r <= RADIUS; r++) {
      if (Math.abs(q + r) <= RADIUS) coords.push({ q, r });
    }
  }
  const letters = new Map();
  const tail = plantSuffix(letters, coords, randomItem(SUFFIXES));
  const free = coords.filter((c) => !letters.has(key(c.q, c.r)));
  const spot = randomItem(free);
  letters.set(key(spot.q, spot.r), randomItem(MULTI_TILES));

  // planted tiles count toward the 12 vowel target
  const vowelTarget = 12 + Math.floor(Math.random() * 3);
  let vowels = 0;
  for (const l of letters.values()) if (/[aeiou]/.test(l)) vowels++;
  const rest = coords.filter((c) => !letters.has(key(c.q, c.r)));
  const vowelCount = Math.max(0, vowelTarget - vowels);
  const fill = rest.map((_, i) => (i < vowelCount ? pick(VOWEL_W) : pick(CONS_W)));
  for (let i = fill.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [fill[i], fill[j]] = [fill[j], fill[i]];
  }
  rest.forEach((c, i) => letters.set(key(c.q, c.r), fill[i]));
  const board = coords.map((c) => ({ q: c.q, r: c.r, letter: letters.get(key(c.q, c.r)) }));

  // only unplanted tiles change, so the suffix and two-letter tile survive
  const open = new Set(rest.map((c) => key(c.q, c.r)));
  const loose = board.filter((t) => open.has(key(t.q, t.r)));
  let best = rate(board, tail);
  for (let i = 0; i < CLIMB_STEPS; i++) {
    const a = randomItem(loose);
    const b = randomItem(loose);
    const before = [a.letter, b.letter];
    if (Math.random() < 0.5) {
      [a.letter, b.letter] = [b.letter, a.letter]; // swap two tiles
    } else {
      // vowel for vowel, consonant for consonant, so the vowel target holds
      const l = pick(/[aeiou]/.test(a.letter) ? VOWEL_W : CONS_W);
      if (board.filter((t) => t.letter === l).length < MAX_REPEAT) a.letter = l;
    }
    const n = rate(board, tail);
    if (n >= best) best = n;
    else [a.letter, b.letter] = before;
  }

  // two random bonus tiles: a word through one scores double, through both triple
  const first = randomItem(board);
  first.bonus = 1;
  randomItem(board.filter((t) => t !== first)).bonus = 2;
  return board;
}

// what the tweaks try to raise: every word counts 1, long words ending on the suffix tiles count extra
function rate(board, tail) {
  let total = 0;
  for (const [word, path] of solve(board)) {
    const endsOnSuffix = word.length >= SUFFIX_WORD_LEN && tail?.every((c, i) => {
      const p = path[path.length - tail.length + i];
      return p?.q === c.q && p?.r === c.r;
    });
    total += endsOnSuffix ? 1 + SUFFIX_WEIGHT : 1;
  }
  return total;
}

const bonusCount = (path) => path.filter((c) => c.bonus).length;

function solve(tiles) {
  const map = new Map(tiles.map((t) => [key(t.q, t.r), t]));
  const found = new Map(); // word -> path
  const visited = new Set();
  const pathStack = [];
  let letters = '';

  function dfs(tile, node) {
    let next = node;
    for (const ch of tile.letter) {
      next = next.children.get(ch); // a Qu tile walks two trie steps
      if (!next) return;
    }
    const k = key(tile.q, tile.r);
    visited.add(k);
    pathStack.push({ q: tile.q, r: tile.r, bonus: tile.bonus });
    letters += tile.letter;
    // a word spelled more than one way keeps the path through the most bonus tiles
    if (next.isWord && (!found.has(letters) || bonusCount(pathStack) > bonusCount(found.get(letters)))) {
      found.set(letters, pathStack.slice());
    }
    if (pathStack.length < MAX_LEN) {
      for (const [dq, dr] of DIRS) {
        const nb = map.get(key(tile.q + dq, tile.r + dr));
        if (nb && !visited.has(key(nb.q, nb.r))) dfs(nb, next);
      }
    }
    letters = letters.slice(0, -tile.letter.length);
    pathStack.pop();
    visited.delete(k);
  }

  for (const t of tiles) dfs(t, root);
  return found;
}

// ---------- Leaderboard ----------
// YYYY-MM-DD in this computer's time zone, so the daily board resets at local midnight (not midnight UTC)
const today = () => {
  const now = new Date();
  return new Date(now - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
};
// one file holds both boards: scores (today only) and allTime (never reset)
let leaderboard = loadLeaderboard();
function loadLeaderboard() {
  try {
    const data = JSON.parse(fs.readFileSync(LEADERBOARD_FILE, 'utf8'));
    // a file saved before all-time stats existed: start the totals from the scores it has
    data.allTime ||= structuredClone(data.scores || {});
    return data;
  } catch {}
  return { date: today(), scores: {}, allTime: {} };
}
function saveLeaderboard() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // written beside the real file then swapped in, so a crash mid-save can't wipe the all-time totals
    fs.writeFileSync(`${LEADERBOARD_FILE}.tmp`, JSON.stringify(leaderboard, null, 2));
    fs.renameSync(`${LEADERBOARD_FILE}.tmp`, LEADERBOARD_FILE);
  } catch (err) {
    console.error('Could not save leaderboard:', err.message);
  }
}
// the saved boards, with today's scores cleared once the date has changed
function boards() {
  if (leaderboard.date !== today()) leaderboard = { ...leaderboard, date: today(), scores: {} };
  return leaderboard;
}
// a player's entry on one board, created on first sight, with their latest name and picture
function entry(board, { id, nickname, avatar }) {
  board[id] ||= { points: 0, words: 0 };
  return Object.assign(board[id], { nickname, avatar });
}
function top(board, n = 10) {
  return Object.entries(board)
    .map(([id, s]) => ({ id, ...s }))
    .sort((a, b) => b.points - a.points)
    .slice(0, n);
}
// test players (see /say below) never touch the saved leaderboards
const isTest = (id) => id.startsWith('test-');

// ---------- Game state ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));

let state = 'idle'; // playing | results | countdown
let tiles = [];
let solutions = new Map();
let claimed = new Map();
let roundScores = new Map();
let timeLeft = 0;
let tick = null;
let lastRoundEnd = null;
let resultsAt = 0; // lets an overlay that reloads mid-results join at the right point
let countdownLeft = 0;

function boardPayload() {
  return {
    tiles,
    totalWords: solutions.size,
    foundWords: claimed.size,
    timeLeft,
    roundSeconds: ROUND_SECONDS,
    leaderboard: top(boards().scores),
  };
}

function startRound() {
  let attempts = 0;
  do {
    tiles = buildBoard();
    solutions = solve(tiles);
    attempts++;
  } while (solutions.size < MIN_WORDS && attempts < 500);
  claimed = new Map();
  roundScores = new Map();
  timeLeft = ROUND_SECONDS;
  state = 'playing';
  console.log(`New round: ${solutions.size} words (${attempts} boards tried)`);
  io.emit('board', boardPayload());

  clearInterval(tick);
  tick = setInterval(() => {
    timeLeft--;
    io.emit('timer', { timeLeft });
    if (timeLeft <= 0) {
      clearInterval(tick);
      endRound();
    }
  }, 1000);
}

function endRound() {
  state = 'results';
  const topScorers = [...roundScores.values()].sort((a, b) => b.points - a.points).slice(0, 5);
  const missed = [...solutions.keys()]
    .filter((w) => !claimed.has(w))
    .sort((a, b) => b.length - a.length || a.localeCompare(b))
    .slice(0, 80)
    .map((word) => ({ word, path: solutions.get(word) }));
  // whoever takes 1st on the podium wins the game (a tie goes to whoever scored first)
  const winner = topScorers[0];
  if (winner && !isTest(winner.id)) {
    const stats = entry(boards().allTime, winner);
    stats.wins = (stats.wins || 0) + 1;
    saveLeaderboard();
  }
  lastRoundEnd = {
    topScorers,
    missed,
    allTime: top(boards().allTime),
    duration: RESULTS_SECONDS,
    missedSeconds: MISSED_SECONDS,
    podiumSeconds: PODIUM_SECONDS,
  };
  resultsAt = Date.now();
  io.emit('roundEnd', lastRoundEnd);
  setTimeout(() => {
    state = 'countdown';
    let n = COUNTDOWN_SECONDS;
    countdownLeft = n;
    io.emit('countdown', { seconds: n });
    const cd = setInterval(() => {
      n--;
      countdownLeft = n;
      if (n > 0) {
        io.emit('countdown', { seconds: n });
      } else {
        clearInterval(cd);
        startRound();
      }
    }, 1000);
  }, RESULTS_SECONDS * 1000);
}

function handleComment({ userId, uniqueId, nickname, profilePictureUrl, comment }) {
  if (state !== 'playing' || typeof comment !== 'string') return;
  const word = comment.toLowerCase().replace(/[^a-z]/g, '');
  if (!solutions.has(word) || claimed.has(word)) return;

  const id = String(userId || uniqueId || nickname);
  const multiplier = 1 + bonusCount(solutions.get(word));
  // longer words pay more per letter: 10, then 12 from 7 letters, then 15 from 10
  const perLetter = word.length >= 10 ? 15 : word.length >= 7 ? 12 : 10;
  const points = word.length * perLetter * multiplier;
  const user = { id, uniqueId, nickname: nickname || uniqueId, avatar: profilePictureUrl || '' };
  claimed.set(word, { word, points, nickname: user.nickname, avatar: user.avatar, path: solutions.get(word) });
  const rs = roundScores.get(id) || { ...user, points: 0, words: 0 };
  rs.points += points;
  rs.words++;
  roundScores.set(id, rs);

  if (!isTest(id)) {
    const { scores, allTime } = boards();
    for (const board of [scores, allTime]) {
      const stats = entry(board, user);
      stats.points += points;
      stats.words++;
    }
    saveLeaderboard();
  }

  io.emit('wordClaimed', {
    word,
    points,
    multiplier,
    nickname: user.nickname,
    avatar: user.avatar,
    path: solutions.get(word),
    foundWords: claimed.size,
    totalWords: solutions.size,
    leaderboard: top(boards().scores),
  });
}

// Local testing only (run with TEST_MODE=1):
//   /say?word=planet&nick=Mia   claim one word as a fake player
//   /say?auto=40                claim 40 random unclaimed words, one every 0.3s
if (process.env.TEST_MODE) {
  const fakeNames = ['Mia', 'andre', 'sam_plays', 'Jo', 'luna.k', 'WordWizard99', 'Kai'];
  app.get('/say', (req, res) => {
    const words = req.query.auto
      ? [...solutions.keys()].filter((w) => !claimed.has(w)).sort(() => Math.random() - 0.5).slice(0, Number(req.query.auto))
      : [String(req.query.word || '')];
    words.forEach((word, i) => {
      const nickname = req.query.nick || fakeNames[Math.floor(Math.random() * fakeNames.length)];
      setTimeout(() => handleComment({ userId: `test-${nickname}`, nickname, comment: word }), i * 300);
    });
    res.send(`${words.length} word(s) queued (state=${state})`);
  });
}

io.on('connection', (socket) => {
  socket.emit('syncState', {
    state,
    ...boardPayload(),
    claimed: [...claimed.values()],
    roundEnd: state === 'results' ? { ...lastRoundEnd, elapsed: (Date.now() - resultsAt) / 1000 } : null,
    countdown: state === 'countdown' ? countdownLeft : null,
  });
});

// ---------- TikTok ----------
function connectTikTok() {
  const username = process.env.TIKTOK_USERNAME;
  if (!username) {
    console.warn('TIKTOK_USERNAME not set; running offline');
    return;
  }
  try {
    const options = {};
    if (process.env.EULER_API_KEY) options.signApiKey = process.env.EULER_API_KEY;
    const conn = new TikTokLiveConnection(username, options);
    conn.on(WebcastEvent.CHAT, (d) => {
      const u = d.user || {};
      const pic = u.avatarThumb || u.avatarMedium || u.avatarLarge;
      const comment = d.comment ?? d.content ?? '';
      if (process.env.DEBUG_CHAT) console.log(`[chat] ${u.nickname || u.uniqueId}: ${comment} (state=${state})`);
      handleComment({
        userId: u.userId ?? u.idStr,
        uniqueId: u.uniqueId ?? u.displayId,
        nickname: u.nickname,
        profilePictureUrl: pic?.urlList?.[0] || pic?.urls?.[0] || u.profilePictureUrl || '',
        comment,
      });
    });
    // keeps trying until the LIVE is up, so the game can be started before going LIVE,
    // and goes back to trying when the connection drops or the LIVE ends
    let retry = null;
    const connectIn = (ms) => {
      clearTimeout(retry);
      retry = setTimeout(connect, ms);
    };
    const connect = () => {
      if (conn.isConnected || conn.isConnecting) return;
      conn.connect()
        .then((s) => console.log(`Connected to TikTok room ${s.roomId}`))
        .catch((e) => {
          // a rate limit says how long to hold off
          const wait = Math.max(RETRY_SECONDS * 1000, e?.retryAfter || 0);
          console.warn(`Not connected to @${username} yet: ${e?.message || e} (trying again in ${Math.round(wait / 1000)}s)`);
          connectIn(wait);
        });
    };
    conn.on(ControlEvent.DISCONNECTED, () => {
      console.warn('TikTok disconnected');
      connectIn(5000);
    });
    // failed attempts are already reported above; this is for trouble while connected
    conn.on(ControlEvent.ERROR, (e) => {
      if (conn.isConnected) console.error('TikTok error:', e?.info || e?.exception?.message || e?.message || e);
    });
    connect();
  } catch (e) {
    console.error('TikTok setup failed (running offline):', e?.message || e);
  }
}

// ---------- Start ----------
await loadWords();
server.listen(PORT, () => {
  console.log(`Server on http://localhost:${PORT}`);
  connectTikTok();
  startRound();
});
