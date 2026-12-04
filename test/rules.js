// House-rule tests: one targeted check per rule, then a fuzz over random rule combinations. Run: node test/rules.js
'use strict';
const fs = require('fs');
const vm = require('vm');
const assert = require('assert');
const html = fs.readFileSync(require('path').join(__dirname, '..', 'index.html'), 'utf8');
const sandbox = {};
vm.runInNewContext(html.match(/<script id="engine">([\s\S]*?)<\/script>/)[1], sandbox);
const E = sandbox.LastCard;

let nextId = 1000;
const C = (color, kind, value) => ({ id: nextId++, color, kind, value });
const num = (color, v) => C(color, 'num', v);

/** A 3-player table with hands set by hand. Leftover cards go to the draw pile so the 108-card count holds. */
function table(rules, hands, opts = {}) {
  const n = hands.length;
  const s = E.newGame(Array.from({ length: n }, (_, i) => ({ name: 'P' + i, isBot: true })), { seed: 3, rules });
  const used = new Set();
  hands.flat().forEach(c => used.add(c.id));
  s.players.forEach((p, i) => { p.hand = hands[i]; });
  const topCard = opts.top || num('sun', 5);
  s.discard = [topCard];
  s.draw = E.buildDeck().map(c => ({ ...c, id: c.id + 5000 })).slice(0, opts.pile == null ? 40 : opts.pile);
  s.current = 0; s.direction = 1; s.phase = 'play'; s.pending = null; s.idle = 0;
  s.activeColor = opts.color || topCard.color || 'sun';
  return s;
}
const ok = r => { assert(r.ok, r.error); return r; };
const types = (s, p) => E.legalMoves(s, p).map(m => m.type);

// ---- rule normalising and presets ----
{
  const r = E.normalizeRules({ stack: 'bogus', handSize: 5, deflect: true });
  assert.strictEqual(r.stack, 'off'); assert.strictEqual(r.handSize, 5); assert.strictEqual(r.deflect, false, 'deflect needs stacking');
  assert.strictEqual(E.matchPreset({}), 'classic');
  for (const name of Object.keys(E.PRESETS)) assert.strictEqual(E.matchPreset(E.presetRules(name)), name, name);
  assert.strictEqual(E.matchPreset({ stack: 'same' }), null, 'custom');
  const s = E.newGame([{ name: 'a' }, { name: 'b' }], { seed: 1, rules: { handSize: 10 } });
  assert(s.players.every(p => p.hand.length >= 10), 'hand size 10');
  assert.strictEqual(E.newGame([{ name: 'a' }, { name: 'b' }], { seed: 1, callRule: false }).rules.callRule, false, 'legacy callRule');
}
// ---- opening card: number only ----
for (let seed = 0; seed < 300; seed++) {
  const s = E.newGame([{ name: 'a' }, { name: 'b' }, { name: 'c' }], { seed, rules: { opening: 'number' } });
  assert.strictEqual(s.discard[0].kind, 'num');
  assert.strictEqual(s.current, 0);
}
// ---- stacking: off ----
{
  const a = C('sun', 'draw2'), b = C('sun', 'draw2');
  const s = table({}, [[a, num('leaf', 1)], [b, num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert.strictEqual(s.players[1].hand.length, 4, 'victim drew 2 at once');
  assert.strictEqual(s.current, 2, 'victim skipped');
  assert.strictEqual(s.pending, null);
}
// ---- stacking: same ----
{
  const a = C('sun', 'draw2'), b = C('leaf', 'draw2'), w = C(null, 'wild4');
  const s = table({ stack: 'same' }, [[a, num('leaf', 1)], [b, w, num('leaf', 2)], [num('wave', 3), num('wave', 4)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert.deepStrictEqual(s.pending && s.pending.n, 2);
  assert.strictEqual(s.current, 1);
  assert(E.canPlay(s, 1, b), '+2 on +2 any colour');
  assert(!E.canPlay(s, 1, w), 'no +4 on +2 under same');
  assert(!E.canPlay(s, 1, s.players[1].hand[2]), 'ordinary card cannot answer a stack');
  assert.deepStrictEqual(types(s, 1).sort(), ['play', 'take']);
  ok(E.play(s, 1, b.id, null, true));
  assert.strictEqual(s.pending.n, 4); assert.strictEqual(s.current, 2);
  assert(!types(s, 2).includes('draw'), 'cannot just draw 1 under a stack');
  ok(E.take(s, 2));
  assert.strictEqual(s.players[2].hand.length, 6); assert.strictEqual(s.current, 0, 'taker loses turn'); assert.strictEqual(s.pending, null);
}
// ---- stacking: mixed (+2 on +4 must match the called colour) ----
{
  const w = C(null, 'wild4'), good = C('wave', 'draw2'), bad = C('leaf', 'draw2'), w2 = C(null, 'wild4');
  const s = table({ stack: 'mixed' }, [[w, num('sun', 1), num('sun', 2)], [good, bad, w2], [num('wave', 3)]], { color: 'leaf' });
  ok(E.play(s, 0, w.id, 'wave', true));
  assert(E.canPlay(s, 1, good), '+2 in called colour on +4');
  assert(!E.canPlay(s, 1, bad), '+2 in other colour on +4');
  assert(E.canPlay(s, 1, w2), '+4 on +4 even holding the colour');
  ok(E.play(s, 1, good.id, null, true));
  assert.strictEqual(s.pending.n, 6);
}
// ---- deflect: skip passes on, reverse bounces back ----
{
  const a = C('sun', 'draw2'), sk = C('sun', 'skip'), rv = C('sun', 'rev'), wrong = C('leaf', 'skip');
  const s = table({ stack: 'same', deflect: true }, [[a, num('leaf', 1)], [sk, wrong, num('leaf', 2)], [rv, num('wave', 3)], [num('wave', 4)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert(!E.canPlay(s, 1, wrong), 'deflect must match the active colour');
  ok(E.play(s, 1, sk.id, null, true));
  assert.strictEqual(s.current, 2); assert.strictEqual(s.pending.n, 2, 'skip does not add');
  ok(E.play(s, 2, rv.id, null, true));
  assert.strictEqual(s.direction, -1); assert.strictEqual(s.current, 1, 'reverse sends it back');
  ok(E.take(s, 1));
  assert.strictEqual(s.players[1].hand.length, 4);
}
{
  // Without a stack, skip/reverse act normally even with deflect on.
  const sk = C('sun', 'skip');
  const s = table({ stack: 'same', deflect: true }, [[sk, num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, sk.id, null, true));
  assert.strictEqual(s.current, 2);
}
// ---- Wild +4: anytime ----
{
  const w = C(null, 'wild4');
  const s = table({ wild4: 'anytime' }, [[w, num('sun', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  assert(E.canPlay(s, 0, w), 'anytime');
  const s2 = table({}, [[w, num('sun', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  assert(!E.canPlay(s2, 0, w), 'restricted');
}
// ---- Wild +4: challenge ----
{
  // Guilty: held the colour.
  const w = C(null, 'wild4');
  const s = table({ wild4: 'challenge' }, [[w, num('sun', 1), num('sun', 2)], [num('leaf', 2), num('leaf', 3)], [num('wave', 3)]]);
  ok(E.play(s, 0, w.id, 'leaf', true));
  assert.deepStrictEqual(types(s, 1).sort(), ['challenge', 'take']);
  const r = ok(E.challenge(s, 1));
  assert(r.guilty); assert.strictEqual(s.players[0].hand.length, 6, 'bluffer draws 4');
  assert.strictEqual(s.current, 1, 'challenger plays on'); assert.strictEqual(s.pending, null);
  ok(E.play(s, 1, s.players[1].hand[0].id, null, true));
}
{
  // Innocent: challenger draws 6 and loses the turn.
  const w = C(null, 'wild4');
  const s = table({ wild4: 'challenge' }, [[w, num('leaf', 1), num('leaf', 2)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, w.id, 'leaf', true));
  const r = ok(E.challenge(s, 1));
  assert(!r.guilty); assert.strictEqual(s.players[1].hand.length, 7); assert.strictEqual(s.current, 2);
}
{
  // Taking instead of challenging: draw 4 and lose the turn.
  const w = C(null, 'wild4');
  const s = table({ wild4: 'challenge' }, [[w, num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, w.id, 'leaf', true));
  ok(E.take(s, 1));
  assert.strictEqual(s.players[1].hand.length, 5); assert.strictEqual(s.current, 2);
}
{
  // A stacked +4 cannot be challenged.
  const w = C(null, 'wild4'), w2 = C(null, 'wild4');
  const s = table({ wild4: 'challenge', stack: 'same' }, [[w, num('leaf', 1)], [w2, num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, w.id, 'leaf', true));
  ok(E.play(s, 1, w2.id, 'wave', true));
  assert(!types(s, 2).includes('challenge'));
  assert.strictEqual(s.pending.n, 8);
}
// ---- drawing until playable ----
{
  const s = table({ drawMode: 'untilPlayable' }, [[num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]], { top: num('sun', 5) });
  s.draw = [num('sun', 9), num('leaf', 7), num('leaf', 8)]; // popped from the end
  const before = s.players[0].hand.length;
  const r = ok(E.draw(s, 0));
  assert.strictEqual(r.cards.length, 3); assert(r.playable);
  assert.strictEqual(s.players[0].hand.length, before + 3);
  assert.strictEqual(s.phase, 'drawn');
}
// ---- drawn card: forced / never ----
{
  const s = table({ drawnPlay: 'forced' }, [[num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  s.draw.push(num('sun', 7));
  ok(E.draw(s, 0));
  assert.deepStrictEqual(types(s, 0), ['play'], 'no pass when forced');
  assert(!E.pass(s, 0).ok);
  const t = table({ drawnPlay: 'never' }, [[num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  t.draw.push(num('sun', 7));
  const r = ok(E.draw(t, 0));
  assert(!r.playable); assert.strictEqual(t.current, 1, 'turn ends after drawing');
}
// ---- must play ----
{
  const s = table({ mustPlay: true }, [[num('sun', 1), num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  assert(!types(s, 0).includes('draw')); assert(!E.draw(s, 0).ok);
  const t = table({ mustPlay: true }, [[num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  assert(types(t, 0).includes('draw'));
}
// ---- finishing restrictions ----
{
  const w = C(null, 'wild'), sk = C('sun', 'skip');
  let s = table({ finish: 'noWild' }, [[w], [num('leaf', 2)], [num('wave', 3)]]);
  assert(!E.canPlay(s, 0, w), 'no wild as last card'); assert.deepStrictEqual(types(s, 0), ['draw']);
  s = table({ finish: 'noWild' }, [[sk], [num('leaf', 2)], [num('wave', 3)]]);
  assert(E.canPlay(s, 0, sk), 'action ok under noWild');
  s = table({ finish: 'noAction' }, [[sk], [num('leaf', 2)], [num('wave', 3)]]);
  assert(!E.canPlay(s, 0, sk), 'no action as last card');
  s = table({ finish: 'noAction' }, [[w, num('sun', 4)], [num('leaf', 2)], [num('wave', 3)]]);
  assert(E.canPlay(s, 0, w), 'wild fine when not last');
  // Applies to stacking cards too.
  const a = C('sun', 'draw2'), b = C('leaf', 'draw2');
  s = table({ finish: 'noAction', stack: 'same' }, [[a, num('leaf', 1)], [b], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert(!E.canPlay(s, 1, b), 'cannot finish on a stacked +2');
  assert.deepStrictEqual(types(s, 1), ['take']);
}
// ---- going out on a draw card still makes the next player draw ----
{
  const a = C('sun', 'draw2');
  const s = table({}, [[a], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert.strictEqual(s.phase, 'over'); assert.strictEqual(s.winner, 0);
  assert.strictEqual(s.players[1].hand.length, 3);
  assert.strictEqual(s.roundPoints, E.handPoints(s.players[1].hand) + E.handPoints(s.players[2].hand));
}
{
  // ...including the whole stack.
  const a = C('sun', 'draw2'), b = C('leaf', 'draw2');
  const s = table({ stack: 'same' }, [[a, num('leaf', 1)], [b], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  ok(E.play(s, 1, b.id, null, true));
  assert.strictEqual(s.winner, 1); assert.strictEqual(s.players[2].hand.length, 5);
}
// ---- 7-0 ----
{
  const seven = num('sun', 7);
  const s = table({ sevenZero: true }, [[seven, num('leaf', 1)], [num('leaf', 2), num('leaf', 3), num('leaf', 4)], [num('wave', 3)]]);
  const m = E.legalMoves(s, 0).find(x => x.cardId === seven.id);
  assert(m.needsTarget);
  assert(!E.play(s, 0, seven.id, null, true).ok, 'needs a target');
  assert(!E.play(s, 0, seven.id, null, true, 0).ok, 'not yourself');
  ok(E.play(s, 0, seven.id, null, true, 2));
  assert.strictEqual(s.players[0].hand.length, 1); assert.strictEqual(s.players[0].hand[0].value, 3);
  assert.strictEqual(s.players[2].hand[0].value, 1);
  assert.strictEqual(s.current, 1);
}
{
  const zero = num('sun', 0);
  const h1 = [num('leaf', 2)], h2 = [num('wave', 3), num('wave', 4)];
  const s = table({ sevenZero: true }, [[zero, num('leaf', 1)], h1, h2]);
  ok(E.play(s, 0, zero.id, null, true));
  assert.strictEqual(s.players[1].hand[0].value, 1, 'P0 hand moved to P1');
  assert.strictEqual(s.players[2].hand, h1);
  assert.strictEqual(s.players[0].hand, h2);
}
{
  // A 7 as the last card just wins.
  const seven = num('sun', 7);
  const s = table({ sevenZero: true }, [[seven], [num('leaf', 2)], [num('wave', 3)]]);
  assert(!E.legalMoves(s, 0)[0].needsTarget);
  ok(E.play(s, 0, seven.id, null, true));
  assert.strictEqual(s.winner, 0);
}
// ---- multiples ----
{
  const a = num('sun', 4), b = num('leaf', 4), c = num('wave', 4);
  const s = table({ multiples: true }, [[a, b, c, num('ember', 9)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  assert.strictEqual(s.phase, 'chain'); assert.strictEqual(s.current, 0);
  assert.deepStrictEqual(types(s, 0).sort(), ['endChain', 'play', 'play']);
  ok(E.play(s, 0, c.id, null, true));
  ok(E.endChain(s, 0));
  assert.strictEqual(s.activeColor, 'wave'); assert.strictEqual(s.current, 1);
  assert.strictEqual(s.players[0].hand.length, 2);
}
{
  // Chain runs out by itself.
  const a = num('sun', 4), b = num('leaf', 4);
  const s = table({ multiples: true }, [[a, b, num('ember', 9)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true));
  ok(E.play(s, 0, b.id, null, true));
  assert.strictEqual(s.current, 1); assert.strictEqual(s.phase, 'play');
}
{
  // 7s don't chain under 7-0.
  const a = num('sun', 7), b = num('leaf', 7);
  const s = table({ multiples: true, sevenZero: true }, [[a, b, num('ember', 9)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, a.id, null, true, 1));
  assert.notStrictEqual(s.phase, 'chain');
}
// ---- 2-player reverse ----
{
  const rv = C('sun', 'rev');
  const s = table({ rev2: 'reverse' }, [[rv, num('leaf', 1)], [num('leaf', 2)]]);
  ok(E.play(s, 0, rv.id, null, true));
  assert.strictEqual(s.current, 1, 'plain reverse in 2p');
}
// ---- call rule off ----
{
  const s = table({ callRule: false }, [[num('sun', 1), num('leaf', 1)], [num('leaf', 2)], [num('wave', 3)]]);
  ok(E.play(s, 0, s.players[0].hand[0].id, null, false));
  assert.strictEqual(s.players[0].hand.length, 1);
}
// ---- stalemate ----
{
  // Only wilds left, wilds can't finish, and nothing to draw.
  const s = table({ finish: 'noWild' }, [[C(null, 'wild')], [C(null, 'wild4')], [C(null, 'wild')]], { pile: 0 });
  let steps = 0;
  while (s.phase !== 'over') { ok(E.applyMove(s, s.current, E.botMove(s, s.current))); assert(++steps < 50); }
  assert.strictEqual(s.endReason, 'stalemate');
}

// ---- online views: a seat sees its own hand and the table, nothing that identifies a hidden card ----
const strip = o => JSON.parse(JSON.stringify(o));
function checkViews(s) {
  s.players.forEach((pl, seat) => {
    const v = E.viewFor(s, seat);
    const json = JSON.stringify(v);
    assert.deepStrictEqual(strip(E.legalMoves(v, seat)), strip(E.legalMoves(s, seat)), 'view gives the same legal moves');
    assert.deepStrictEqual(strip(v.players[seat].hand), strip(pl.hand), 'own hand intact');
    assert.strictEqual(v.draw.length, s.draw.length);
    s.players.forEach((q, i) => assert.strictEqual(v.players[i].hand.length, q.hand.length));
    assert.strictEqual(E.top(v).id, E.top(s).id);
    if (s.phase !== 'over') {
      const hidden = new Set(s.draw.concat(...s.players.filter((_, i) => i !== seat).map(q => q.hand)).map(c => c.id));
      for (const m of json.matchAll(/"(?:id|cardId|drawnCardId)":(\d+)/g)) assert(!hidden.has(+m[1]), 'view leaks hidden card ' + m[1]);
    }
    assert(!('seed' in v) && !(v.pending && 'illegal' in v.pending), 'no seed or bluff flag');
  });
}
{
  // The round-over view shows every hand for scoring.
  const s = table({}, [[num('sun', 1)], [num('leaf', 2), num('leaf', 3)], [num('wave', 4)]]);
  ok(E.play(s, 0, s.players[0].hand[0].id));
  assert.strictEqual(s.phase, 'over');
  assert.deepStrictEqual(strip(E.viewFor(s, 0).players[1].hand), strip(s.players[1].hand));
  // A pending +4's bluff flag and the drawn card id stay with the host.
  const t = table({ wild4: 'challenge' }, [[C(null, 'wild4'), num('sun', 2)], [num('leaf', 2)], [num('wave', 4)]]);
  ok(E.play(t, 0, t.players[0].hand[0].id, 'leaf'));
  assert.strictEqual(t.pending.illegal, true);
  assert.strictEqual(E.viewFor(t, 1).pending.illegal, undefined);
  checkViews(t);
}

{
  // Online moves come from other people's pages: a swap target must be a real seat number.
  const t = table({ sevenZero: true }, [[num('sun', 7), num('sun', 2)], [num('leaf', 2)], [num('wave', 4)]]);
  for (const bad of [NaN, 1.5, '1', null, Infinity]) {
    const r = E.play(t, 0, t.players[0].hand[0].id, null, false, bad);
    assert(!r.ok, 'refuses swap target ' + bad);
    assert.strictEqual(t.players[0].hand.length, 2, 'nothing played for target ' + bad);
  }
  ok(E.play(t, 0, t.players[0].hand[0].id, null, false, 1));
}

// ---- fuzz: random rule sets, bots only; invariants and legalMoves agreement ----
function rng(seed) { return () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296); }
const R = rng(42);
const keys = Object.keys(E.RULE_OPTIONS);
let fuzzGames = 0, stalemates = 0, maxSteps = 0;
const seenMoves = {};
for (let g = 0; g < 3000; g++) {
  const rules = {};
  keys.forEach(k => { const o = E.RULE_OPTIONS[k]; rules[k] = o[Math.floor(R() * o.length)]; });
  const n = 2 + Math.floor(R() * 5);
  const s = E.newGame(Array.from({ length: n }, (_, i) => ({ name: 'B' + i, isBot: true })), { seed: g, rules });
  let steps = 0;
  while (s.phase !== 'over') {
    const p = s.current;
    const legal = E.legalMoves(s, p);
    assert(legal.length, 'some legal move');
    const mv = E.botMove(s, p);
    assert(legal.some(m => m.type === mv.type && (mv.type !== 'play' || m.cardId === mv.cardId)), 'bot move is legal: ' + JSON.stringify(mv));
    seenMoves[mv.type] = (seenMoves[mv.type] || 0) + 1;
    if (g % 10 === 0) checkViews(s);
    ok(E.applyMove(s, p, mv));
    assert.strictEqual(E.totalCards(s), E.DECK_SIZE);
    const ids = new Set();
    [s.draw, s.discard, ...s.players.map(x => x.hand)].forEach(pile => pile.forEach(c => { assert(!ids.has(c.id)); ids.add(c.id); }));
    assert(E.COLORS.includes(s.activeColor));
    assert(++steps < 20000, 'terminates ' + JSON.stringify(rules));
  }
  if (s.endReason === 'stalemate') stalemates++;
  else assert.strictEqual(s.players[s.winner].hand.length, 0);
  assert(s.roundPoints >= 0);
  maxSteps = Math.max(maxSteps, steps);
  fuzzGames++;
}
['play', 'draw', 'pass', 'take', 'challenge'].forEach(t => assert(seenMoves[t], 'fuzz exercised ' + t));
console.log(`OK: rule checks passed; fuzz ${fuzzGames} games, ${stalemates} stalemates, max ${maxSteps} steps, moves ${JSON.stringify(seenMoves)}`);
