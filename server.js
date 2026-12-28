import 'dotenv/config';
import express from 'express';
import http from 'http';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Server } from 'socket.io';
import { TikTokLiveConnection, WebcastEvent, ControlEvent } from 'tiktok-live-connector';
import wordlists from 'wordlist-english';
import secretWords from './words/secretWords.js';
import extraWords from './words/extraWords.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT) || 3000;
const ROUND_SECONDS = Number(process.env.ROUND_SECONDS) || 210;
const VOTE_SECONDS = Number(process.env.VOTE_SECONDS) || 15; // chat picks the team goal before each round
// reaching the team goal earns extra time: the first figure for its first tier, the second for its second...
const TIER_SECONDS = (process.env.TIER_SECONDS || '30,60').split(',').map(Number);
const BONUS_MULTIPLIER = 2; // ...in which every word is worth this much more
const MVP_POINTS = 1000; // for whoever did the most towards a goal that was reached
// a player whose first word comes later than this into the round can help the goal but not hurt it
const JOIN_SECONDS = Number(process.env.JOIN_SECONDS) || 60;
const HEARTBEAT_SECONDS = Number(process.env.HEARTBEAT_SECONDS) || 30; // Heartbeat: longest a player may go without a word
const HEARTBEAT_TIERS = [25, 50]; // ...and the words each tier takes
const RED_GOLD_TIERS = [35, 60]; // Banned and Golden Letter: words each tier takes
const BANNED_SHARE = 0.45; // the red letter is in about this share of the board's common words, the gold one in the rest
const BIG_WORD = 7; // Go Big: letters that make a word big...
const BIG_TIERS = [[10, 3], [15, 5]]; // ...each tier takes this many big words, or this many players with one...
const BIG_WORDS_ON_BOARD = 32; // ...and how many common ones its board must hold
const TOP_WORDS = 10; // Top 10 Hunt: how many of the board's best words are in play...
const TOP_TIERS = [[4, TOP_WORDS], [3, 5]]; // ...and each tier takes [this many, of the best this many]
const SEVEN_TIERS = [12, 20]; // Lucky Sevens: 7-letter words each tier takes...
const SEVENS_ON_BOARD = 22; // ...and how many common ones its board must hold
const LETTER_TIERS = [18, 30]; // Letter Hunt: words starting with the letter each tier takes...
const LETTER_WORDS_ON_BOARD = 30; // ...and how many common ones its board must hold
const SWEEP_WORDS_PER_TILE = 3; // Board Sweep: common words every tile must be in, so that all of them can be used
const LIGHTS_OUT_AT = 20; // Lights Out: seconds in when the letters vanish and words start counting
const DARK_WORDS = 35; // Lights Out: words found in the dark for its second tier
const SNOWBALL_TIERS = [5, 10]; // Snowball: words built on another player's that each tier takes
const OFFERED_GOALS = 4; // how many goals chat gets to choose between each time
const MISSED_SECONDS = 9; // results page: the missed words first...
const PODIUM_SECONDS = 10; // ...then the winners podium (about 3s to animate in, 7s to look at)...
const ALLTIME_SECONDS = 9; // ...then the all-time leaderboard...
const MVPS_SECONDS = 9; // ...and last the most-often MVPs
const RESULTS_SECONDS = MISSED_SECONDS + PODIUM_SECONDS + ALLTIME_SECONDS + MVPS_SECONDS;
const RETRY_SECONDS = Number(process.env.RETRY_SECONDS) || 30; // how often to look for the LIVE until it is up
const MIN_WORDS = 30;
const BOARD_CANDIDATES = 8; // boards built ahead of each round, ranked by their long common words...
const BOARD_PICKS = 3; // ...and one of this many best is played, at random
const SUFFIX_COOLDOWN = 8; // rounds with other suffixes before a suffix can be played again
const CLIMB_STEPS = 100; // tile tweaks tried per board: higher gives more words but a longer pause
const SUFFIX_WEIGHT = 25; // extra words that each long word ending on the suffix is worth while tweaking
const SUFFIX_WORD_LEN = 6; // shortest word that earns SUFFIX_WEIGHT
const PLANTED_SUFFIX_LEN = 8; // shortest suffix word laid on the board
const PATH_CHOICES = 25; // paths built for each planted word, to keep the hardest one to follow
const BRIDGE_TILES = 6; // single letters added to connect the planted words into more long words
const BRIDGE_LEN = 8; // a bridge is scored on words from BIG_WORD to this many letters
const MAX_REPEAT = 5;
const MIN_LEN = 4;
const MAX_LEN = 13;
const RADIUS = 3;
const TILE_COUNT = 3 * RADIUS * (RADIUS + 1) + 1;
const MOST_TILES = Math.ceil(0.75 * TILE_COUNT); // the tiles Board Sweep's and Lights Out's first tiers take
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
  [...secretWords, ...extraWords].forEach(insertWord); // what the numbered lists leave out
  // a planted word has to be one players can claim
  const claimable = (word) => [...word].reduce((node, ch) => node?.children.get(ch), root)?.isWord;
  COMPOUNDS = COMPOUNDS.filter(claimable);
  SUFFIX_WORDS = SUFFIXES.map((suffix) => ({
    suffix,
    words: [...common].filter((w) => /^[a-pr-z]+$/.test(w) && w.length >= PLANTED_SUFFIX_LEN && w.length <= MAX_LEN
      && w.includes(suffix) && claimable(w)),
  })).filter((s) => s.words.length);
  console.log(`Loaded ${count + secretWords.length + extraWords.length} words into trie`);
}

// words most people know (SCOWL frequency levels up to 35). The missed list and the team goals' board
// checks stick to these; any word in the trie can still be claimed.
const wordsAtLevels = (levels) => new Set(['english', 'english/american', 'english/british']
  .flatMap((dialect) => levels.flatMap((level) => wordlists[`${dialect}/${level}`])));
const common = wordsAtLevels([10, 20, 35]);
for (const word of secretWords) common.delete(word);
const secrets = new Set(secretWords); // the overlay gives a claim of one its own routine
const bigWords = (words) => words.filter((w) => w.length >= BIG_WORD && common.has(w)).length;

// Compound words, found by splitting everyday words into two everyday words. A part that is really an
// affix or fragment doesn't count. Parts come from levels 10 and 20: level 35 parts make many more false compounds.
const NOT_PARTS = new Set(('able ably ally ant ate age ance ancy ion ions ive ism ist ity ful fully ing ings less ness ' +
  'ment ments ship hood ward wards ways wise dom est ers ies led ted ten den der tin ton per par pro con dis mis ' +
  'non pre sub for red bed all ration action rating').split(' '));
const everyday = wordsAtLevels([10, 20]);
const isPart = (part) => part.length >= 3 && everyday.has(part) && !NOT_PARTS.has(part);
// no q: the board spells it with a "qu" tile, which a planted word can't use
let COMPOUNDS = [...common].filter((word) => /^[a-pr-z]{7,13}$/.test(word) && [...word].some((_, i) => {
  const second = word.slice(i);
  return isPart(word.slice(0, i)) && isPart(second) && !/(ing|ings|ed|ers|ly)$/.test(second);
}));

// ---------- Board ----------
const DIRS = [[1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1]];
const key = (q, r) => `${q},${r}`;
// how many tiles apart two tiles are
const steps = (a, b) => Math.max(Math.abs(a.q - b.q), Math.abs(a.r - b.r), Math.abs(a.q + a.r - b.q - b.r));

const VOWEL_W = { a: 6, e: 13, i: 8, o: 6, u: 3.5 };
const CONS_W = {
  b: 2, c: 3, d: 4, f: 1.5, g: 4, h: 2, j: 0.5, k: 1.7, l: 5, m: 4, n: 7, p: 4,
  qu: 0.5, r: 8, s: 8, t: 8, v: 1, w: 1.5, x: 0.4, y: 1.5, z: 0.4,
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

// Each board gets a long word with a common suffix anywhere in it and a compound word, each laid along a
// connected path of tiles (the two may share tiles), and one two-letter tile, which sits inside those words
// if it can.
const SUFFIXES = ['ally', 'ness', 'less', 'berry', 'tive', 'woman', 'women', 'ively', 'ence', 'ancy', 'tions', 'ment', 'ings', 'lly', 'iest', 'graphy',  'iers', 'ture', 'man', 'some', 'able', 'ist', 'ish', 'ship', 'tic', 'tor'];
const MULTI_TILES = ['er', 'ed', 're', 'un', 'on', 'an', 'ce', 'ch', 'ie', 'nt', 'co', 'in', 'll', 'ss', 'ea', 'al', 'ly'];
const randomItem = (arr) => arr[Math.floor(Math.random() * arr.length)];
// shuffles in place (Fisher-Yates) and returns the same array
function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}
let SUFFIX_WORDS = []; // { suffix, words }, filled once the word lists are loaded
let recentSuffixes = []; // those of the rounds just played, newest first

// a word as the tiles that spell it, using the two-letter tile for one occurrence of pair
function tileParts(word, pair) {
  const i = pair ? word.indexOf(pair) : -1;
  return i < 0 ? [...word] : [...word.slice(0, i), pair, ...word.slice(i + 2)];
}

// how easy a path is to follow: one for each move along the wall, and one for each time a move goes the same
// way as either of the two moves before it
function easiness(path) {
  const onWall = (c) => steps(c, { q: 0, r: 0 }) === RADIUS;
  const moves = path.slice(1).map((c, i) => key(c.q - path[i].q, c.r - path[i].r));
  return moves.reduce((n, move, i) => n + (onWall(path[i]) && onWall(path[i + 1]))
    + (move === moves[i - 1]) + (move === moves[i - 2]), 0);
}

// Lays parts (one per tile) along a random path over cells. It may cross an earlier planted word on a matching
// tile. So that the word can't be read straight off the board, the path keeps doubling back: no four tiles in
// a row head one way, in a line or a zig-zag. Of the paths built, the hardest to follow is kept.
function plantWord(letters, cells, parts) {
  const onBoard = new Set(cells.map((c) => key(c.q, c.r)));
  const placed = new Set(letters.values());
  // there is only one two-letter tile, so once it is down a path has to go through it to use it
  const fits = (c, i) => {
    const have = letters.get(key(c.q, c.r));
    return have ? have === parts[i] : parts[i].length === 1 || !placed.has(parts[i]);
  };
  let best;
  let least = Infinity;
  let built = 0;
  for (let tries = 0; tries < 200 && built < PATH_CHOICES; tries++) {
    const path = [];
    let options = cells.filter((c) => fits(c, 0));
    while (options.length) {
      const last = randomItem(options);
      path.push(last);
      if (path.length === parts.length) break;
      options = DIRS
        .map(([dq, dr]) => ({ q: last.q + dq, r: last.r + dr }))
        .filter((c) => onBoard.has(key(c.q, c.r)) && !path.some((p) => p.q === c.q && p.r === c.r)
          && (path.length < 3 || steps(c, path[path.length - 3]) < 3) && fits(c, path.length));
    }
    if (path.length === parts.length) {
      built++;
      const score = easiness(path);
      if (score < least) [best, least] = [path, score];
    }
  }
  best?.forEach((c, i) => letters.set(key(c.q, c.r), parts[i]));
  return best;
}

// lays the suffix word, the compound and the two-letter tile; null if the words could not both be fitted
function plantBoard(coords) {
  // a suffix played lately sits out, as does one that contains it or is part of it (-ally and -lly)
  const fresh = SUFFIX_WORDS.filter(({ suffix }) =>
    !recentSuffixes.some((r) => r.includes(suffix) || suffix.includes(r)));
  const { suffix, words } = randomItem(fresh.length ? fresh : SUFFIX_WORDS);
  const long = randomItem(words);
  const compound = randomItem(COMPOUNDS);
  if (long === compound) return null;
  // a two-letter tile both words can use, else one either can
  const both = MULTI_TILES.filter((m) => long.includes(m) && compound.includes(m));
  const either = MULTI_TILES.filter((m) => long.includes(m) || compound.includes(m));
  const pair = randomItem(both.length ? both : either);

  const letters = new Map();
  const parts = tileParts(long, pair);
  const path = plantWord(letters, coords, parts);
  // failing a path through the two-letter tile, the compound spells that pair with single letters
  const compoundPath = path
    && (plantWord(letters, coords, tileParts(compound, pair)) || plantWord(letters, coords, [...compound]));
  if (!compoundPath) return null;
  if (![...letters.values()].some((l) => l.length > 1)) {
    const spot = randomItem(coords.filter((c) => !letters.has(key(c.q, c.r))));
    letters.set(key(spot.q, spot.r), randomItem(MULTI_TILES));
  }
  // the tiles that spell the suffix, where it last appears in the word
  const tileOf = parts.flatMap((part, i) => Array(part.length).fill(i)); // tile index of each letter
  const start = long.lastIndexOf(suffix);
  const tail = path.slice(tileOf[start], tileOf[start + suffix.length - 1] + 1);
  return { letters, path, compoundPath, tail, long, suffix, compound };
}

// a path for the console, as "tile row.position": rows count from the top, positions from the left, both from 1
const describePath = (letters, path) => path
  .map((c) => `${letters.get(key(c.q, c.r))} ${c.r + RADIUS + 1}.${c.q - Math.max(-RADIUS, -RADIUS - c.r) + 1}`)
  .join(' > ');

// A bridge is an empty tile where one letter would connect letters already down into new common 7 and 8
// letter words. The one completing the most is filled, then the tiles are scanned again, so bridges can
// build on each other. Returns the letters it laid and the words each one completed.
function layBridges(letters, cells) {
  const laid = [];
  for (let i = 0; i < BRIDGE_TILES; i++) {
    const spots = new Map(); // "q,r,letter" -> { q, r, letter, words it would complete }
    const tiles = cells.map((c) => ({ ...c, letter: letters.get(key(c.q, c.r)) }));
    const have = solve(tiles, BRIDGE_LEN, (spot, word) => {
      if (word.length < BIG_WORD || !common.has(word)) return;
      const id = `${spot.q},${spot.r},${spot.letter}`;
      if (!spots.has(id)) spots.set(id, { ...spot, words: new Set() });
      spots.get(id).words.add(word);
    });
    const used = [...letters.values()];
    let best = [];
    let most = 1;
    for (const spot of spots.values()) {
      const gain = [...spot.words].filter((w) => !have.has(w)).length; // words already spelled don't count
      if (gain < most || used.filter((l) => l === spot.letter).length >= MAX_REPEAT) continue;
      if (gain > most) best = [];
      best.push(spot);
      most = gain;
    }
    if (!best.length) break;
    const { q, r, letter, words } = randomItem(best); // ties at random, for variety
    letters.set(key(q, r), letter);
    laid.push({ letter, words: [...words].filter((w) => !have.has(w)) });
  }
  return laid;
}

function buildBoard() {
  const coords = [];
  for (let q = -RADIUS; q <= RADIUS; q++) {
    for (let r = -RADIUS; r <= RADIUS; r++) {
      if (Math.abs(q + r) <= RADIUS) coords.push({ q, r });
    }
  }
  let planted;
  do planted = plantBoard(coords);
  while (!planted);
  const { letters, path, compoundPath, tail, long, suffix, compound } = planted;
  const bridges = layBridges(letters, coords); // bridge tiles count as planted from here on
  // for the console: what was deliberately put on this board
  const placed = [
    `suffix word: ${long} (${suffix}): ${describePath(letters, path)}`,
    `compound: ${compound}: ${describePath(letters, compoundPath)}`,
    `two-letter tile: ${[...letters.values()].find((l) => l.length > 1)}`,
    ...bridges.map(({ letter, words }) => `bridge ${letter}: ${words.join(', ')}`),
  ];

  // planted tiles count toward the 12 vowel target
  const vowelTarget = 12 + Math.floor(Math.random() * 3);
  let vowels = 0;
  for (const l of letters.values()) if (/[aeiou]/.test(l)) vowels++;
  const rest = coords.filter((c) => !letters.has(key(c.q, c.r)));
  const vowelCount = Math.max(0, vowelTarget - vowels);
  const fill = shuffle(rest.map((_, i) => (i < vowelCount ? pick(VOWEL_W) : pick(CONS_W))));
  rest.forEach((c, i) => letters.set(key(c.q, c.r), fill[i]));
  const board = coords.map((c) => ({ q: c.q, r: c.r, letter: letters.get(key(c.q, c.r)) }));

  // only unplanted tiles change, so the suffix, two-letter tile and bridges survive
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

  // for the console: the finished board's other words that share the suffix, longest first
  const solutions = solve(board);
  const others = [...solutions.keys()].filter((w) => w !== long).sort((a, b) => b.length - a.length);
  const sharing = others.filter((w) => endsOn(solutions.get(w), tail));
  const elsewhere = others.filter((w) => w.endsWith(suffix) && !sharing.includes(w));
  placed.splice(1, 0, // under the suffix word's line
    `on its suffix tiles (${sharing.length}): ${sharing.join(', ')}`,
    `-${suffix} on other tiles (${elsewhere.length}): ${elsewhere.join(', ')}`);
  return { tiles: board, placed, solutions, suffix };
}

// whether a word's path finishes on the suffix tiles
const endsOn = (path, tail) => tail.every((c, i) => {
  const p = path[path.length - tail.length + i];
  return p?.q === c.q && p?.r === c.r;
});

// what the tweaks try to raise: every word counts 1, long words ending on the suffix tiles count extra
function rate(board, tail) {
  let total = 0;
  for (const [word, path] of solve(board)) {
    total += word.length >= SUFFIX_WORD_LEN && endsOn(path, tail) ? 1 + SUFFIX_WEIGHT : 1;
  }
  return total;
}

const bonusCount = (path) => path.filter((c) => c.bonus).length;
// longer words pay more per letter: 10, then 12 from 7 letters, then 15 from 10; bonus tiles multiply
const wordPoints = (word, path) =>
  word.length * (word.length >= 10 ? 15 : word.length >= 7 ? 12 : 10) * (1 + bonusCount(path));

// Every word on the tiles, with its path. With onBridge given, tiles may be empty: a path may fill one of them
// with any letter, and the words made that way go to onBridge instead.
function solve(tiles, maxLen = MAX_LEN, onBridge) {
  const map = new Map(tiles.map((t) => [key(t.q, t.r), t]));
  const found = new Map(); // word -> path
  const visited = new Set();
  const pathStack = [];
  let letters = '';
  let spot = null; // the empty tile filled on the current path

  function dfs(tile, node) {
    if (!tile.letter) {
      if (spot) return; // one empty tile per path
      for (const letter of node.children.keys()) {
        if (letter === 'q') continue; // the board only has "qu" tiles
        spot = { q: tile.q, r: tile.r, letter };
        dfs({ ...tile, letter }, node);
      }
      spot = null;
      return;
    }
    let next = node;
    for (const ch of tile.letter) {
      next = next.children.get(ch); // a Qu tile walks two trie steps
      if (!next) return;
    }
    const k = key(tile.q, tile.r);
    visited.add(k);
    pathStack.push({ q: tile.q, r: tile.r, bonus: tile.bonus });
    letters += tile.letter;
    if (next.isWord) {
      if (spot) onBridge(spot, letters);
      // a word spelled more than one way keeps the path through the most bonus tiles
      else if (!found.has(letters) || bonusCount(pathStack) > bonusCount(found.get(letters))) {
        found.set(letters, pathStack.slice());
      }
    }
    if (pathStack.length < maxLen) {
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
// ranked by stat (points unless told otherwise; a tie goes to more points), leaving out anyone with none
function top(board, n = 10, stat = 'points') {
  return Object.entries(board)
    .map(([id, s]) => ({ id, ...s }))
    .filter((s) => s[stat] > 0)
    .sort((a, b) => b[stat] - a[stat] || b.points - a.points)
    .slice(0, n);
}
// test players (see /say below) never touch the saved leaderboards
const isTest = (id) => id.startsWith('test-');
// points (and words) for a player, on this round's board and the saved ones
function addPoints(user, points, words) {
  const rs = roundScores.get(user.id) || { ...user, points: 0, words: 0 };
  rs.points += points;
  rs.words += words;
  roundScores.set(user.id, rs);

  if (isTest(user.id)) return;
  const { scores, allTime } = boards();
  for (const board of [scores, allTime]) {
    const stats = entry(board, user);
    stats.points += points;
    stats.words += words;
  }
  saveLeaderboard();
}

// ---------- Game state ----------
const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));

let state = 'idle'; // playing | results | countdown (chat is voting on the next goal)
let candidates = []; // boards built ahead for the next round
let tiles = [];
let solutions = new Map();
let claimed = new Map();
let roundScores = new Map();
let timeLeft = 0;
let tick = null;
let lastRoundEnd = null;
let resultsAt = 0; // lets an overlay that reloads mid-results join at the right point
let countdownLeft = 0;
let offered = []; // the goals chat can vote on this time
let votes = new Map(); // player id -> index into offered
let goal = null; // the team goal chat voted for
let banked = 0; // tiers of it already reached, which the team keeps whatever happens next
let banned = ''; // the letter Banned Letter forbids on this board
let golden = ''; // the letter Golden Letter wants in words on this board
let starter = ''; // the letter Letter Hunt wants words to start with on this board
let topWords = []; // the highest scoring common words on this board, best first
let bonus = false; // the goal was reached and the double-points time is running
let bonusSeconds = 0; // how long that time is
let mvp = null;

// ---------- Team goals ----------
// Chat votes for one before each round, out of a random few. Each tests something different (pace,
// restraint, aim, skill, hunting, length, first letter, coverage, memory, building) and none has players
// take turns. Every goal has two tiers, each worth more bonus time (TIER_SECONDS). The second only counts
// once the first is done, and a tier reached is kept whatever happens later. Where a goal has owes, a tier
// also needs everyone on the team to have added something to it. The team is whoever found a word within
// JOIN_SECONDS of words opening; anyone later can only help.
// credit() is what one word adds (seen is scratch space for one pass over the round's claims, oldest
// first, and late marks a word from outside the team); whoever adds the most is the MVP. judge() reads
// the finished pass: why the goal is lost, what the bar should say right now, or the progress when it isn't
// just the credit added up. A goal whose tiers count different things returns steps, a [have, need] for
// each, and anything else it returns goes to the overlay.
// tiers is what each one takes: a count (of words, unless unit says otherwise) or, where judge() works out the
// steps, words for the vote screen. task says how to do a goal, on the vote screen, which shows the tiers
// under it. brief names it in the board's frame, which has little room, so brief, owes and judge's words leave
// out the target and anything another of them already says.

// adds a word's tiles to seen.used and returns how many of them are new
function markTiles(path, seen) {
  seen.used ||= new Set();
  return path.filter((c) => !seen.used.has(key(c.q, c.r)) && seen.used.add(key(c.q, c.r))).length;
}

// the first letters that enough of these words share to carry Letter Hunt
function starters(words) {
  const counts = {};
  for (const [first] of words) counts[first] = (counts[first] || 0) + 1;
  return Object.keys(counts).filter((letter) => counts[letter] >= LETTER_WORDS_ON_BOARD);
}

const GOALS = [
  // PACE: once you're in, you can't stop
  { name: 'HEARTBEAT', task: `Keep finding words. Nobody can go ${HEARTBEAT_SECONDS}s without one.`, tiers: HEARTBEAT_TIERS,
    brief: `Words, nobody quiet ${HEARTBEAT_SECONDS}s`,
    credit: ({ id, nickname, at, late }, seen) => {
      if (late) return 1; // the word counts, and its finder can't go quiet on the team
      seen.players ||= new Map(); // player id -> their latest word
      const last = seen.players.get(id);
      // came back too late: remember whoever stopped first (the oldest last word)
      if (last && at - last.at > HEARTBEAT_SECONDS && !(seen.dead?.at < last.at)) seen.dead = last;
      seen.players.set(id, { nickname, at });
      return 1;
    },
    judge: ({ players = new Map(), dead }, { now }) => {
      const [quietest] = [dead, ...players.values()].filter(Boolean).sort((a, b) => a.at - b.at);
      const left = quietest && HEARTBEAT_SECONDS - (now - quietest.at);
      if (dead || left < 0) return { failed: `${quietest.nickname} went quiet` };
      return { note: left <= 15 && `${quietest.nickname}: ${left}s left!` };
    } },
  // RESTRAINT: words with the red letter don't count
  { name: 'BANNED LETTER', task: 'Find words without the red letter. Everyone adds one.', tiers: RED_GOLD_TIERS, owes: 'a word',
    get brief() { return `Words without ${banned.toUpperCase()}`; },
    credit: ({ word }) => (word.includes(banned) ? 0 : 1),
    judge: () => ({ banned }) }, // the overlay turns the tiles holding it red
  // AIM: only words with the gold letter count
  { name: 'GOLDEN LETTER', task: 'Find words with the gold letter. Everyone adds one.', tiers: RED_GOLD_TIERS, owes: 'a word',
    get brief() { return `Words with ${golden.toUpperCase()}`; },
    credit: ({ word }) => (word.includes(golden) ? 1 : 0),
    // the overlay turns the tiles holding it gold
    judge: () => ({ gold: tiles.filter((t) => t.letter.includes(golden)).map((t) => key(t.q, t.r)) }) },
  // SKILL: long words, from as many players as possible
  { name: 'GO BIG', task: `Find words of ${BIG_WORD}+ letters. The more players, the better.`,
    tiers: BIG_TIERS.map(([words, players]) => `${words} words or ${players} players`),
    brief: `${BIG_WORD}+ letter words`,
    fits: (words) => bigWords(words) >= BIG_WORDS_ON_BOARD,
    credit: ({ word, id }, seen) => {
      if (word.length < BIG_WORD) return 0;
      (seen.finders ||= new Set()).add(id);
      return 1;
    },
    // either way does a tier: that many big words, or that many players with one
    judge: ({ finders = new Set() }, { total }) => {
      const steps = BIG_TIERS.map(([words, players]) =>
        (finders.size >= players ? [players, players] : [total, words]));
      const next = BIG_TIERS[steps.findIndex(([have, need]) => have < need)];
      return { steps, note: next && `${finders.size}/${next[1]} players or` }; // the word count follows
    } },
  // HUNT: the board's best words
  { name: 'TOP 10 HUNT', task: 'Find the best words hidden on the board.',
    tiers: TOP_TIERS.map(([n, of]) => `${n} of the top ${of}`),
    brief: `Best ${TOP_WORDS} words`,
    credit: ({ word }, seen) => {
      if (!topWords.includes(word)) return 0;
      (seen.found ||= new Set()).add(word);
      return 1;
    },
    judge: ({ found = new Set() }) => {
      const steps = TOP_TIERS.map(([n, of]) => [topWords.slice(0, of).filter((w) => found.has(w)).length, n]);
      const [, of] = TOP_TIERS.at(steps.findIndex(([have, need]) => have < need)); // the last once all are done
      // no letters are given away: only how long the words still to find are (the range, while more than 3 are)
      const left = topWords.slice(0, of).filter((w) => !found.has(w)).map((w) => w.length);
      const range = [...new Set([Math.min(...left), Math.max(...left)])].join('-'); // one figure if they match
      const lengths = left.length > 3 ? range : left.join(', ');
      return { steps, task: `Best ${of} words`, note: left.length > 0 && `${lengths} letters` };
    } },
  // LENGTH: exactly one size, so shorter and longer finds are no help
  { name: 'LUCKY SEVENS', task: 'Find words of exactly 7 letters. Everyone adds one.', tiers: SEVEN_TIERS, owes: 'a seven',
    brief: '7-letter words',
    fits: (words) => words.filter((w) => w.length === 7 && common.has(w)).length >= SEVENS_ON_BOARD,
    credit: ({ word }) => (word.length === 7 ? 1 : 0) },
  // FIRST LETTER: only words that start with this board's letter count
  { name: 'LETTER HUNT', task: 'Find words starting with the same letter. Everyone adds one.', tiers: LETTER_TIERS,
    get owes() { return `${'aefhilmnorsx'.includes(starter) ? 'an' : 'a'} ${starter.toUpperCase()} word`; },
    get brief() { return `Words starting with ${starter.toUpperCase()}`; },
    fits: (words) => starters(words.filter((w) => common.has(w))).length > 0,
    credit: ({ word }) => (word[0] === starter ? 1 : 0) },
  // COVERAGE: between them the words have to pass through the whole board
  { name: 'BOARD SWEEP', task: 'Work together to use the tiles on the board.', tiers: [MOST_TILES, TILE_COUNT], unit: 'tiles',
    brief: 'Tiles used',
    // every tile has to be in a few common words, or the board might never be used up
    fits: (words, paths) => {
      const reach = new Map(); // tile -> how many common words pass through it
      for (const word of words.filter((w) => common.has(w))) {
        for (const c of paths.get(word)) reach.set(key(c.q, c.r), (reach.get(key(c.q, c.r)) || 0) + 1);
      }
      return reach.size === TILE_COUNT && [...reach.values()].every((n) => n >= SWEEP_WORDS_PER_TILE);
    },
    credit: ({ path }, seen) => markTiles(path, seen),
    judge: ({ used = new Set() }) => ({ gold: [...used] }) }, // the overlay turns these tiles gold
  // MEMORY: the letters vanish, and words found in the dark bring back the tiles they use
  { name: 'LIGHTS OUT', task: 'Memorise the board, then find words in the dark. 3+ each.',
    tiers: ['75% of tiles', `${DARK_WORDS} words`], min: 3, owes: 'more',
    brief: 'Words in the dark, 3 each',
    opens: LIGHTS_OUT_AT, // no word is accepted before this
    credit: ({ path, at }, seen) => {
      if (at < LIGHTS_OUT_AT) return 0; // only another goal's round has words this early
      markTiles(path, seen);
      return 1;
    },
    // the first tier counts the tiles brought back, the second the words
    judge: ({ used = new Set() }, { total, now }) => ({
      steps: [[used.size, MOST_TILES], [total, DARK_WORDS]],
      ...(used.size < MOST_TILES && { task: 'Tiles lit, 3 words each' }), // replaces brief in the frame
      ...(now < LIGHTS_OUT_AT
        ? { note: `Words open in ${LIGHTS_OUT_AT - now}s`, prepare: true } // the overlay puts up a warning
        : { dark: true, revealed: [...used] }),
    }) },
  // BUILDING: a word counts when it has another player's earlier word inside it
  { name: 'SNOWBALL', task: "Make words that contain another player's word. Everyone adds one.", tiers: SNOWBALL_TIERS, owes: 'a snowball',
    brief: "Build on others' words",
    credit: ({ word, id }, seen) => {
      seen.found ||= [];
      const built = seen.found.some((f) => f.id !== id && word.includes(f.word));
      seen.found.push({ word, id });
      return built ? 1 : 0;
    } },
];

// TikTok names run long, and the goal bar only has room for the start of one
const short = (name) => ([...name].length > 11 ? `${[...name].slice(0, 10).join('')}…` : name);

// where the round's claims leave a goal: the tiers reached, how far along the next one is, each player's
// share, and whether it is lost. locked is the tiers already won, which nothing takes away again.
function goalStatus({ credit, judge, owes, tiers, min = 1, opens = 0 }, locked = 0) {
  const seen = {};
  const shares = new Map();
  const team = new Set(); // the players in early enough to hold the goal back
  let total = 0;
  for (const claim of claimed.values()) {
    if (claim.at < opens + JOIN_SECONDS) team.add(claim.id);
    const n = credit({ ...claim, nickname: short(claim.nickname), late: !team.has(claim.id) }, seen);
    total += n;
    shares.set(claim.id, (shares.get(claim.id) || 0) + n);
  }
  const { progress = total, steps = tiers.map((n) => [progress, n]), failed, note, ...extra } =
    judge?.(seen, { total, now: ROUND_SECONDS - timeLeft }) || {};
  // everyone on the team has to have added something (min of it, where a goal asks for more)
  const owing = !owes ? [] : [...roundScores.values()]
    .filter((p) => team.has(p.id) && !(shares.get(p.id) >= min))
    .map((p) => short(p.nickname));
  const waiting = !owing.length ? ''
    : owing.length === 1 ? `${owing[0]} owes ${owes}`
    : `${owing[0]} +${owing.length - 1} owe ${owes}`;
  const next = steps.findIndex(([have, need]) => have < need); // the first tier still short of its count
  const passed = next < 0 ? steps.length : next;
  // the tiers won: those passed now with nothing holding them up, and any locked in earlier
  const reached = Math.max(locked, failed || owing.length ? 0 : passed);
  // a failure after a tier is locked in only ends the chase for the next one: the tier won stays on show
  const over = Boolean(failed) && reached > 0;
  const [have, need] = steps[over ? reached - 1 : Math.min(passed, steps.length - 1)];
  return {
    ...extra,
    shares,
    progress: over ? need : have,
    target: need,
    failed: over ? undefined : failed,
    reached,
    won: TIER_SECONDS[reached - 1], // the bonus time secured so far
    // once a count is passed, who is still holding it up matters most; with every tier won, nothing is left to say
    note: reached === steps.length ? '' : over ? failed : (passed && waiting) || note || waiting,
    met: reached > 0,
  };
}

// the active goal's status. A tier it reaches stays reached, so this runs on every claim and tick
function activeStatus() {
  const status = goalStatus(goal, banked);
  banked = status.reached;
  return status;
}

// the letter in closest to this share of these words
function pickLetter(words, share) {
  const off = (letter) => Math.abs(words.filter((w) => w.includes(letter)).length / words.length - share);
  return [...'abcdefghijklmnopqrstuvwxyz'].reduce((best, letter) => (off(letter) < off(best) ? letter : best));
}

// what the overlay shows about this round's goal (nothing while voting, or when nobody voted)
const goalView = () => {
  if (!goal) return null;
  if (bonus) return { met: true, mvp };
  const { shares, ...status } = activeStatus();
  return { task: goal.brief, ...status };
};

const voteView = () => ({
  seconds: countdownLeft,
  goals: offered.map(({ name, task, tiers, unit = 'words' }, i) => ({
    name,
    task,
    targets: tiers.map((n) => (typeof n === 'number' ? `${n} ${unit}` : n)),
    votes: [...votes.values()].filter((v) => v === i).length,
  })),
});

// a vote is a comment that is just a goal's number; a player's first vote counts
function castVote(id, comment) {
  const choice = Number(comment.replace(/\W/g, '')) - 1;
  if (!offered[choice] || votes.has(id)) return;
  votes.set(id, choice);
  io.emit('votes', voteView());
}

// most votes wins and a tie is settled at random; if nobody votes, the round is played without a goal
function votedGoal() {
  const counts = voteView().goals.map((g) => g.votes);
  const best = Math.max(...counts);
  return best ? randomItem(offered.filter((_, i) => counts[i] === best)) : null;
}

// the player credited with the most towards the goal; a tie goes to more points this round
function payMvp() {
  const { shares } = goalStatus(goal);
  const best = [...roundScores.values()]
    .sort((a, b) => shares.get(b.id) - shares.get(a.id) || b.points - a.points)[0];
  if (!isTest(best.id)) {
    const stats = entry(boards().allTime, best);
    stats.mvps = (stats.mvps || 0) + 1;
  }
  addPoints(best, MVP_POINTS, 0); // saves the leaderboard too
  mvp = { nickname: best.nickname, brief: short(best.nickname), avatar: best.avatar, points: MVP_POINTS };
  console.log(`Goal reached! MVP: ${best.nickname}`);
}

// ---------- Rounds ----------
// the saved top 10s the overlay's leaderboard shows during a round
const standings = () => ({ leaderboard: top(boards().scores), allTime: top(boards().allTime) });

function boardPayload() {
  return {
    tiles,
    totalWords: solutions.size,
    foundWords: claimed.size,
    timeLeft,
    roundSeconds: bonus ? bonusSeconds : ROUND_SECONDS,
    ...standings(),
    goal: goalView(),
  };
}

function newBoard() {
  const board = buildBoard();
  return { ...board, big: bigWords([...board.solutions.keys()]) };
}

// builds the boards the next round picks from, one a second so chat and sockets are handled in between
function buildCandidates() {
  candidates = [];
  const timer = setInterval(() => {
    candidates.push(newBoard());
    if (candidates.length >= BOARD_CANDIDATES) clearInterval(timer);
  }, 1000);
}

// chat picks the next goal by typing its number; the round starts when the countdown ends
function startVote() {
  state = 'countdown';
  goal = null;
  bonus = false;
  votes = new Map();
  // a fresh handful of goals each time (for testing, TEST_GOAL pins one as number 1)
  const pinned = process.env.TEST_MODE ? GOALS[process.env.TEST_GOAL - 1] : undefined;
  offered = [pinned, ...shuffle(GOALS.filter((g) => g !== pinned))].filter(Boolean).slice(0, OFFERED_GOALS);
  countdownLeft = VOTE_SECONDS;
  io.emit('countdown', voteView());
  const cd = setInterval(() => {
    countdownLeft--;
    if (countdownLeft > 0) {
      io.emit('countdown', voteView());
    } else {
      clearInterval(cd);
      startRound(votedGoal());
    }
  }, 1000);
}

function runClock(seconds) {
  timeLeft = seconds;
  clearInterval(tick);
  tick = setInterval(() => {
    timeLeft--;
    io.emit('timer', { timeLeft, goal: goalView() }); // Heartbeat can run out between words
    if (timeLeft <= 0) {
      clearInterval(tick);
      if (bonus) endRound();
      else finishMain();
    }
  }, 1000);
}

function startRound(chosen) {
  // some goals also need the board to be able to carry them
  const usable = ({ solutions: found }) =>
    found.size >= MIN_WORDS && chosen?.fits?.([...found.keys()], found) !== false;
  // of the boards built ahead that will do, one of the few with the most long common words
  let board = randomItem(candidates.filter(usable).sort((a, b) => b.big - a.big).slice(0, BOARD_PICKS));
  let attempts = candidates.length;
  while (!board) { // none will do: build until one does, or settle for the 500th
    const next = newBoard();
    attempts++;
    if (usable(next) || attempts >= 500) board = next;
  }
  ({ tiles, solutions } = board);
  recentSuffixes = [board.suffix, ...recentSuffixes].slice(0, SUFFIX_COOLDOWN);
  claimed = new Map();
  roundScores = new Map();
  goal = chosen;
  banked = 0;
  const usual = [...solutions.keys()].filter((w) => common.has(w));
  banned = pickLetter(usual, BANNED_SHARE);
  golden = pickLetter(usual, 1 - BANNED_SHARE);
  starter = randomItem(starters(usual)) || 's';
  topWords = usual
    .sort((a, b) => wordPoints(b, solutions.get(b)) - wordPoints(a, solutions.get(a)))
    .slice(0, TOP_WORDS);
  state = 'playing';
  console.log(`New round: ${goal?.name ?? 'no goal'}, ${solutions.size} words, ${board.big} common `
    + `${BIG_WORD}+ letter (${attempts} boards tried)`);
  for (const line of board.placed) console.log(`  ${line}`);
  runClock(ROUND_SECONDS);
  io.emit('board', boardPayload());
}

// the main clock has run out: a reached goal earns double-points time, otherwise the round is over
function finishMain() {
  // every goal's numbers, voted for or not, to help tune the targets
  console.log(`Goal progress: ${GOALS.map((g) => {
    const { progress, target, reached } = goalStatus(g);
    return `${g.name} ${progress}/${target}${reached ? ` (tier ${reached})` : ''}`;
  }).join(', ')}`);
  const status = goal && activeStatus();
  if (!status?.met) return endRound();
  bonus = true;
  bonusSeconds = status.won;
  payMvp();
  runClock(bonusSeconds);
  io.emit('bonus', { seconds: bonusSeconds, goal: goalView(), ...standings() });
}

function endRound() {
  state = 'results';
  const topScorers = [...roundScores.values()].sort((a, b) => b.points - a.points).slice(0, 5);
  const missed = [...solutions.keys()]
    .filter((w) => !claimed.has(w) && common.has(w))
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
    mvps: top(boards().allTime, 10, 'mvps'),
    duration: RESULTS_SECONDS,
    missedSeconds: MISSED_SECONDS,
    podiumSeconds: PODIUM_SECONDS,
    alltimeSeconds: ALLTIME_SECONDS,
  };
  resultsAt = Date.now();
  io.emit('roundEnd', lastRoundEnd);
  buildCandidates(); // the results screens leave plenty of time for the next round's boards
  setTimeout(startVote, RESULTS_SECONDS * 1000);
}

function handleComment({ userId, uniqueId, nickname, profilePictureUrl, comment }) {
  if (typeof comment !== 'string') return;
  const id = String(userId || uniqueId || nickname);
  if (state === 'countdown') return castVote(id, comment);
  if (state !== 'playing') return;
  const user = { id, uniqueId, nickname: nickname || uniqueId, avatar: profilePictureUrl || '' };
  // every word in the message counts, in the order typed (an apostrophe doesn't split one)
  for (const word of comment.toLowerCase().replace(/['’]/g, '').split(/[^a-z]+/)) claimWord(user, word);
}

function claimWord(user, typed) {
  // a goal can keep words shut for the start of the round (the bonus time never does)
  if (!bonus && ROUND_SECONDS - timeLeft < goal?.opens) return;
  // a word typed backwards counts as the word it spells the right way round, except a secret word
  const word = solutions.has(typed) ? typed : [...typed].reverse().join('');
  if (!solutions.has(word) || claimed.has(word) || (word !== typed && secrets.has(word))) return;

  const path = solutions.get(word);
  const boost = bonus ? BONUS_MULTIPLIER : 1;
  const multiplier = (1 + bonusCount(path)) * boost;
  const points = wordPoints(word, path) * boost;
  const at = ROUND_SECONDS - timeLeft; // seconds into the round, for the goals that care about timing
  claimed.set(word, { word, id: user.id, points, nickname: user.nickname, avatar: user.avatar, path, at });
  addPoints(user, points, 1);

  io.emit('wordClaimed', {
    word,
    points,
    multiplier,
    nickname: user.nickname,
    avatar: user.avatar,
    path,
    foundWords: claimed.size,
    totalWords: solutions.size,
    secret: secrets.has(word),
    ...standings(),
    goal: goalView(),
  });
}

// Local testing only (run with TEST_MODE=1):
//   /say?word=planet&nick=Mia   claim one word as a fake player
//   /say?auto=40                claim 40 random unclaimed words, one every 0.3s
//   /say?auto=1&secret=1        ...picking only from the secret words on this board
if (process.env.TEST_MODE) {
  const fakeNames = ['Mia', 'andre', 'sam_plays', 'Jo', 'luna.k', 'WordWizard99', 'Kai'];
  app.get('/say', (req, res) => {
    const words = req.query.auto
      ? [...solutions.keys()].filter((w) => !claimed.has(w) && (!req.query.secret || secrets.has(w)))
        .sort(() => Math.random() - 0.5).slice(0, Number(req.query.auto))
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
    countdown: state === 'countdown' ? voteView() : null,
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
  buildCandidates(); // the first round has no results screens before it
  startVote();
});
