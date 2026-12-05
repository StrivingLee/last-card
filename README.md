# Last Card

A shedding card game for the browser: be the first to play out your hand. Play against bots, pass one phone around, or play online with friends anywhere.

**Play:** https://strivinglee.github.io/last-card/

The whole game is one file, [`index.html`](index.html), with no build step and no install. It works on phones and desktops, in English, French and Simplified Chinese.

## How to play

Match the top card by colour or by number/symbol.

- **Skip** skips the next player.
- **Reverse** changes direction. With two players it acts as a Skip.
- **+2** makes the next player draw 2 and miss their turn.
- **Wild** picks a new colour.
- **Wild +4** picks a colour and makes the next player draw 4. It's only allowed when you hold nothing of the current colour.

If you can't play, draw a card. When you're down to one card, tap **Last card!** or you draw 2.

## Ways to play

The setup screen has two entry points: **Host a room** (in the highlighted *Play online* panel) starts an online room, and **Deal on this device** (under *Play on this device*) starts an offline game on this device only.

- **Against bots.** Add bots under *Players on this device* and tap **Deal on this device**.
- **Pass and play.** Several people share one device. The game hides each hand until the next player taps to reveal theirs.
- **Bot autopilot on this device.** In a solo game against bots, tap **Bot play** next to **Menu** to hand your turns to a bot and tap it again to take them back. In pass and play, **Bot play** appears once a player reveals their hand, and **Menu** (when no pass-the-device screen is open) lists every person with a **Bot play** switch so anyone can turn autopilot on or off. Autopilot carries over to the next round and is cleared when you go back to setup.
- **Watch bots play.** Every seat is a bot, hands are face up, and rounds deal themselves.
- **Online.** Everyone plays on their own device, from anywhere. See below.

## Playing online

1. One person opens the game, enters a name and taps **Host a room**. They get a 5-character room code.
2. They send the code, or tap **Share invite link** to send a link that fills the code in.
3. Friends enter their name and the code, then tap **Join**.
4. In the lobby, the host can add bots to fill seats (up to 6 in total), remove players and set the house rules. The host taps **Deal** when everyone is in.

The game runs on the host's device, so **the host should keep the page open and the screen on.** Closing the host's page ends the game for everyone, and the page asks before it closes. If the host's phone locks, the game may pause until it wakes.

If a guest loses their connection, the game carries on: the host shows them as *Offline* and a bot plays their turns until they're back. A guest who reloads the page rejoins their own seat. New players can't join a round that has already started.

### Bot autopilot

A bot can play for any person at the table, not only for someone who dropped out.

- **Host controls.** In the lobby, and under **Menu** during a game, the host can switch **Bot play** on or off for any person, including themselves. The host also has a **Bot play** button next to **Menu**.
- **Per-player permission.** Guests can't switch on bot play for themselves until the host taps **Can self-auto** on their row. A guest with that permission gets their own **Bot play** button. The host can take the permission away at any time. A guest the host put on autopilot without **Can self-auto** permission sees a locked **Bot play** indicator and can't turn it off.
- **Hidden or public.** By default bot play is **Hidden**: only the host and the player concerned know a bot is playing for them, and everyone else sees an ordinary turn. If the host switches to **Public**, everyone sees an *Auto* tag on that seat. The host's page enforces this, so in hidden mode other guests never receive anyone else's autopilot status or permission.

These settings carry over to the next round, through reconnects and back to the lobby. A seat on autopilot can't send moves of its own. Switching autopilot off on your turn hands the turn back to you at once.

Online play needs access to the relay on TCP port 8443. If your network blocks that connection, try another network, such as mobile data.

### How it works

The [GitHub Pages game](https://strivinglee.github.io/last-card/) uses the WebSocket relay at `wss://204.141.204.32:8443/ws` by default. The relay forwards messages between the host and guests. If you publish a copy with no configured relay, online play uses peer-to-peer WebRTC via [PeerJS](https://peerjs.com/). Games on one device work offline.

The host's browser holds the real game. It checks every move a guest sends and sends each seat only what that seat may see: their own hand, the table and everyone's card counts. Other hands, the draw pile, the shuffle seed and whether a +4 was a bluff never leave the host. All hands are revealed only when the round ends, for scoring. This filtering is `viewFor` in the rules engine.

### Self-hosted WebSocket relay

For networks where direct WebRTC connections are unreliable, run `node relay/server.js` and open `http://localhost:8765/` for local testing. The relay serves the game and forwards messages over WebSocket while the host's browser still runs the game. If the host loses its relay connection, guests have a 20-second grace period for the host to reconnect.

You can also open the [game served by the relay](https://204.141.204.32:8443/). To run your own relay, follow the [Debian deployment guide](deploy/setup-debian.md), then use the page it serves or set `?relay=wss%3A%2F%2Fyour-host%3A8443%2Fws` on a separately hosted copy. The host and guests need the same relay. The share button passes along an explicit relay URL.

## House rules

Pick a preset or customise each rule before you deal:

| Preset | What changes |
|---|---|
| Classic | Standard play: nothing stacks, +4 only when you have no matching colour. |
| Tournament | Classic, but any +4 can be challenged, and the match goes to the first to 500 points. |
| Party | Stack +2 and +4 and dodge them with Skip or Reverse, draw until you can play, 7 swaps and 0 rotates, play doubles, finish on a number. |
| Chaos | Everything on: stacking, dodging, +4 any time, forced plays, 7-0, doubles, no finishing on a wild, 10 cards each. |

You can customise stacking, deflecting, +4 challenges, draw modes, which cards you may finish on, 7-0 swaps, playing multiples, opening card, hand size, match target and the "Last card!" call. The in-game menu shows the rules in play.

## Development

Open `index.html` in a browser, or serve the folder:

```bash
python3 -m http.server 8000
```

Online play needs the page served over `http://localhost` or `https://`, since browsers restrict WebRTC on `file://` pages.

The file holds three scripts: the rules engine (`<script id="engine">`, no DOM, also runs in Node), the translations (`<script id="i18n">`), and the UI with online play. Run the tests with Node:

```bash
node test/rules.js
```

```bash
node test/soak.js
```

```bash
node test/relay.js
```

- **`test/rules.js`** checks each house rule. It then fuzzes 3,000 games with random rule sets, checking legal moves at every step. In 300 of those games it also checks that no player's online view reveals hidden cards.
- **`test/soak.js`** plays 5,000 bot games. It also checks that every language has the same text keys.
- **`test/relay.js`** checks the HTTP and WebSocket endpoints, room lifecycle, reconnect behavior, and browser networking scripts. With OpenSSL installed, it also checks TLS certificate reload.

GitHub Pages serves the site from `main`, so pushing to `main` publishes it.
