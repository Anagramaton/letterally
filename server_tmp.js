// Test copy: the real server and overlay, played by fake players. No TikTok connection,
// short rounds, and fake players never touch the saved leaderboards.
//   node server_tmp.js            then open http://localhost:3001
//   TEST_GOAL=1..4 (env var)      every fake vote picks that goal (default: random)
//   ROUND_SECONDS=120 (env var)   for longer rounds, e.g. so the Top 10 Hunt can be reached
process.env.TEST_MODE = '1';
process.env.TIKTOK_USERNAME = ''; // set before server.js loads .env, so this copy stays offline
process.env.PORT ||= '3001'; // runs alongside the real server on 3000
process.env.ROUND_SECONDS ||= '30';
process.env.VOTE_SECONDS ||= '6';
process.env.BONUS_SECONDS ||= '10';

await import('./server.js');

// server.js's /say turns a fake player's comment into a word claim while a round runs, or a goal vote between rounds
const say = (query) => fetch(`http://localhost:${process.env.PORT}/say?${query}`).then((r) => r.text()).catch(() => {});
setInterval(() => {
  const nick = `player${Math.floor(Math.random() * 20)}`; // /say's own 7 names are too few for All Hands
  say(`auto=1&nick=${nick}`);
  say(`word=${process.env.TEST_GOAL || 1 + Math.floor(Math.random() * 4)}&nick=${nick}`);
}, 400);
