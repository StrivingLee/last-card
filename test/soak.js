// Headless soak test: thousands of bot-only games. Run: node test/soak.js
'use strict';
const fs = require('fs');
const vm = require('vm');
// The engine lives inline in index.html (single-file game); pull it out and run it here.
const html = fs.readFileSync(require('path').join(__dirname, '..', 'index.html'), 'utf8');
const src = html.match(/<script id="engine">([\s\S]*?)<\/script>/)[1];
const sandbox = {};
vm.runInNewContext(src, sandbox);
const E = sandbox.LastCard;
const assert = require('assert');

function checkInvariants(s) {
  assert.strictEqual(E.totalCards(s), E.DECK_SIZE, 'card count conserved');
  const ids = new Set();
  [s.draw, s.discard, ...s.players.map(p => p.hand)].forEach(pile => pile.forEach(c => {
    assert(!ids.has(c.id), 'duplicate card ' + c.id);
    ids.add(c.id);
  }));
  assert(E.COLORS.includes(s.activeColor), 'active colour valid');
}

let games = 0, reshuffleGames = 0, maxTurns = 0, penalties = 0, totalTurns = 0;
const actionSeen = {};
const wins = {};
for (let n = 2; n <= 6; n++) {
  for (let g = 0; g < 1000; g++) {
    const specs = Array.from({ length: n }, (_, i) => ({ name: 'B' + i, isBot: true }));
    const s = E.newGame(specs, { seed: n * 100000 + g });
    checkInvariants(s);
    let steps = 0;
    while (s.phase !== 'over') {
      const p = s.current;
      const mv = E.botMove(s, p);
      if (mv.type === 'play') {
        const card = s.players[p].hand.find(c => c.id === mv.cardId);
        assert(card && E.canPlay(s, p, card), 'bot chose a legal card');
        actionSeen[card.kind] = true;
      }
      const r = E.applyMove(s, p, mv);
      assert(r.ok, 'move ok: ' + r.error);
      if (s.lastEvent && s.lastEvent.penalty) penalties++;
      checkInvariants(s);
      assert(++steps < 5000, 'game terminates');
    }
    assert.strictEqual(s.players[s.winner].hand.length, 0, 'winner has empty hand');
    wins[n + 'p seat ' + s.winner] = (wins[n + 'p seat ' + s.winner] || 0) + 1;
    games++; totalTurns += s.turn; maxTurns = Math.max(maxTurns, s.turn);
    if (s.reshuffles) reshuffleGames++;
  }
}

// Targeted rule checks.
{
  const s = E.newGame([{ name: 'A' }, { name: 'B' }], { seed: 1 });
  s.phase = 'play'; s.current = 0; s.direction = 1;
  // Reverse in 2-player acts as skip.
  s.players[0].hand = [{ id: 900, color: 'sun', kind: 'rev' }, { id: 901, color: 'sun', kind: 'num', value: 3 }];
  s.activeColor = 'sun';
  assert(E.play(s, 0, 900, null, true).ok);
  assert.strictEqual(s.current, 0, '2p reverse = skip');
  // Wild needs a colour unless it is the last card.
  s.players[0].hand = [{ id: 902, color: null, kind: 'wild' }, { id: 903, color: 'leaf', kind: 'num', value: 1 }];
  assert(!E.play(s, 0, 902, null, true).ok, 'wild without colour rejected');
  assert(E.play(s, 0, 902, 'leaf', true).ok);
  assert.strictEqual(s.activeColor, 'leaf');
  // Wild +4 not allowed while holding the active colour.
  s.current = 0; s.activeColor = 'wave';
  s.players[0].hand = [{ id: 904, color: null, kind: 'wild4' }, { id: 905, color: 'wave', kind: 'num', value: 2 }];
  assert(!E.canPlay(s, 0, s.players[0].hand[0]), 'wild4 blocked when holding colour');
  // Forgetting the call costs 2.
  s.players[0].hand = [{ id: 906, color: 'wave', kind: 'num', value: 5 }, { id: 907, color: 'sun', kind: 'num', value: 1 }];
  assert(E.play(s, 0, 906, null, false).ok);
  assert.strictEqual(s.players[0].hand.length, 3, 'penalty draw 2');
}
{
  // Empty draw + 1-card discard: drawing passes without crashing.
  const s = E.newGame([{ name: 'A' }, { name: 'B' }, { name: 'C' }], { seed: 7 });
  s.phase = 'play'; s.current = 0;
  s.players[1].hand.push(...s.draw.splice(0));
  const r = E.draw(s, 0);
  assert(r.ok && r.card === null && s.current === E.nextIdx(s, 0, 1), 'empty piles pass the turn');
}

// Translations: same keys everywhere, every engine event has text, every function runs.
{
  const isrc = html.match(/<script id="i18n">([\s\S]*?)<\/script>/)[1];
  const box = {};
  vm.runInNewContext(isrc, box);
  const L = box.LastCardI18n;
  const shape = (o, pre = '') => Object.keys(o).sort().flatMap(k =>
    o[k] && typeof o[k] === 'object' && !Array.isArray(o[k]) ? shape(o[k], pre + k + '.') : [pre + k + ':' + typeof o[k]]);
  const en = shape(L.en);
  for (const l of ['fr', 'zh']) assert.deepStrictEqual(shape(L[l]), en, l + ' has the same keys and types as en');
  const events = [...src.matchAll(/log\(state, '(\w+)'/g)].map(m => m[1]);
  assert(events.length >= 10, 'found engine events');
  const sample = { name: 'X', name2: 'W', card: 'Y', color: 'Z', n: 2 };
  for (const l of ['en', 'fr', 'zh']) {
    for (const ev of events) assert.strictEqual(typeof L[l].log[ev], 'function', l + ' log.' + ev);
    for (const [k, v] of Object.entries(L[l])) {
      if (typeof v === 'function') assert(typeof v(1, 1) === 'string', l + '.' + k);
      if (typeof v === 'string') assert(v.length > 0, l + '.' + k + ' empty');
    }
    for (const f of Object.values(L[l].log)) assert(typeof f(sample) === 'string');
  }
  const htmlKeys = [...html.matchAll(/data-i18n(?:-html|-aria)?="(\w+)"/g)].map(m => m[1]);
  for (const k of htmlKeys) assert(k in L.en, 'page uses missing key ' + k);
}

assert(reshuffleGames > 0, 'reshuffle path exercised');
['num', 'skip', 'rev', 'draw2', 'wild', 'wild4'].forEach(k => assert(actionSeen[k], 'bots played ' + k));
console.log(`OK: ${games} games, avg ${(totalTurns / games).toFixed(1)} turns, max ${maxTurns}, ` +
  `${reshuffleGames} with reshuffles, ${penalties} forgotten calls`);
