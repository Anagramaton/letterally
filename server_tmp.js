// Test copy: the real server and overlay, played by fake players. No TikTok connection,
// short rounds, and fake players never touch the saved daily leaderboard.
//   node server_tmp.js            then open http://localhost:3001
//   ROUND_SECONDS=30 (env var)    for longer rounds
process.env.TEST_MODE = '1';
process.env.TIKTOK_USERNAME = ''; // set before server.js loads .env, so this copy stays offline
process.env.PORT ||= '3001'; // runs alongside the real server on 3000
process.env.ROUND_SECONDS ||= '12';

await import('./server.js');

// server.js's /say makes a random fake player claim one word; it is ignored between rounds
setInterval(() => {
  fetch(`http://localhost:${process.env.PORT}/say?auto=1`).then((r) => r.text()).catch(() => {});
}, 400);
