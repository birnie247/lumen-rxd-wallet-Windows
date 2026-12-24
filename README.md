<p align="center">
  <img src="src/assets/radiant-mark.png" alt="Radiant" width="112" height="112" />
</p>

<h1 align="center">Lumen RXD Wallet</h1>

A non-custodial desktop wallet for the [Radiant](https://radiantcore.org) (RXD)
blockchain, built with **Tauri 2 + React/TypeScript** on top of the official
[`@radiant-core/sdk`](https://www.npmjs.com/package/@radiant-core/sdk).

Keys are generated and used entirely on your machine. The app talks to
ElectrumX servers and, for `.rxd` names, two name lookup servers; it never
uploads your seed, and the webview is locked down with a strict CSP.

> **Status: early development, unaudited.** Test with small amounts first.

---

## Features

**Wallets**
- Create a new wallet (fresh 12-word BIP-39 phrase) or restore from an existing one
- Derivation `m/44'/512'/0'/{0,1}/x` (SLIP-0044 coin type 512) across both the
  external (receive) and internal (change) chains; legacy coin type `0` restores
  are supported
- Multiple receive addresses, with a dedicated **Addresses** tab listing every
  derived address, its balance, transaction count and derivation path
- Password-protected vault: PBKDF2-SHA256 (600,000 iterations) → AES-256-GCM,
  stored locally; auto-lock after a configurable idle period, and always when
  the computer goes to sleep, its screen is locked or you switch users
- Password policy follows **NIST SP 800-63B**: ≥12 characters (above the
  8-character NIST floor), no forced character classes, blocked
  common/breached/pattern passwords, and rate-limited unlock attempts — with
  a reveal toggle and guidance in the UI
- Reveal recovery phrase (password-gated), change password, erase wallet

**Sending & receiving**
- QR code + copy for any receive address
- Send RXD to an address, a `.rxd` name or a `radiant:` link. A name is looked up at two servers. When they disagree the name is not used; when only one answers, the wallet says so and asks before it uses that answer.
- Read a payment QR code from a picture: choose an image file, or paste a screenshot into the recipient field.
- Shows the `.rxd` names your wallet holds, as a way to be paid.
- Every RXD or token payment is reviewed, then confirmed with the wallet password
- Ref-safe UTXO selection — token-bearing UTXOs are never spent as funding,
  so Glyph assets cannot be burned by accident
- Multi-address signing (per-input keys); change returns to your latest
  receive address
- Fee set from the *measured* signed transaction size at the network floor
  (10,000 photons/byte on mainnet), with a built-in sanity ceiling

**Insight**
- Live balances and history per address via ElectrumX subscriptions
- History survives mempool/unconfirmed transactions and server quirks
  (see [Implementation notes](#implementation-notes))
- Glyph **FT/NFT discovery** and token transfers, reviewed before they are sent
- A pulse on the balance when a payment arrives, and, if you turn it on, a notification that says only "New activity in your wallet".
- Checks for itself that its server's chain is the real one: block headers with proof of work from a block pinned in the build, a proof for each of your newest payments, and a second operator's word on the chain tip.
- Deep links to [rxdexplorer.com](https://rxdexplorer.com) for every
  transaction and address

**Platform**
- macOS (`.app` / `.dmg`, full multi-size `.icns`) and Windows
  (NSIS/MSI installers + portable `.exe`)
- Mainnet/testnet switch, plus a custom ElectrumX endpoint (testnet needs your
  own testnet server: the default server is on mainnet)

---

## Screenshots

<p align="center">
  <img src="screenshots/fresh.png" alt="First launch: create a new wallet or restore from a recovery phrase" width="760" />
</p>

<p align="center">
  <img src="screenshots/new_wallet.png" alt="Wallet overview: balance, receive address, send panel and recent activity" width="760" />
</p>

---

## Requirements

| | |
|---|---|
| Node.js | 20.19+ or 22+ (the SDK needs `require(ESM)` support) |
| Rust | stable toolchain (`cargo`) |
| macOS | **13.3 Ventura or newer** (see note below) |
| Windows | 10/11 with the MSVC build tools + WebView2 runtime |

> **Why macOS 13.3?** The UI is styled with Tailwind CSS v4, whose output uses
> modern CSS (`@property`, `color-mix()`, `oklch()`) that requires WebKit 16.4
> — first shipped with macOS 13.3. BigInt (ES2020, needed for photon amounts)
> additionally rules out anything below macOS 11. The app's `Info.plist`
> declares `LSMinimumSystemVersion 13.3` so older systems refuse to launch it
> rather than render a broken interface.

Platform prerequisites are documented at
<https://tauri.app/start/prerequisites/>.

## Getting started

```sh
npm install

npm run tauri dev     # run the app with live reload
npm run typecheck     # tsc --noEmit
npm run build         # production webview bundle (dist/)
npm run icons         # regenerate the app icon set
```

### Build a macOS app

```sh
npm run tauri build   # → src-tauri/target/release/bundle/{macos,dmg}
```

The `.dmg` step drives Finder via AppleScript; if your terminal has not been
granted *System Settings → Privacy & Security → Automation → Finder*, the
`.app` is still produced and you can ship that, or grant the permission.

### Build for Windows

Tauri cannot cross-compile to Windows from macOS. Use either
- the bundled GitHub Actions workflow (`.github/workflows/build.yml`), which
  builds Windows + macOS on every `v*` tag and when it is run by hand, or
- a Windows machine: see **[BUILDING-WINDOWS.md](./BUILDING-WINDOWS.md)**.

### Icons

The app icon is the official Radiant "R" mark (`src-tauri/icons/radiant-mark.png`,
from radiantcore.org), tinted with the ecosystem's sky-blue gradient. `npm run icons`
redraws the artwork at the reference 78% canvas ratio and regenerates every
format — including a full 16→1024 px `.icns` via Apple's `iconutil` (macOS only)
and the in-app `src/assets/radiant-mark.png`.

---

## Architecture

```
 React UI (webview)                     Rust host (Tauri)
 ─────────────────────                  ────────────────────────────
 views/ + state/AppContext ───invoke─►  storage.rs (4 named keys)
         │                                └─ wallet.json (encrypted vault)
         ▼                              tauri-plugin-opener
 lib/walletService.ts                     └─ opens explorer links
   ├─ HD derivation (m/44'/512'/…)      tauri-plugin-notification
   ├─ ref-safe funding selection          └─ one fixed text (announce_arrival)
   ├─ tx build + signing (SIGHASH_ALL|FORKID)
   └─ ElectrumX client ───────wss──────►  wss://rxdexplorer.com
                                          https://rxdexplorer.com/api (names)
                                          https://radiantcore.org/api (names)
```

- **All key material and signing happen in the webview** using the Radiant SDK
  (`@radiant-core/radiantjs` under the hood). Rust never sees the seed; it
  persists the encrypted vault and the settings, opens URLs and shows the
  arrival notification.
- The Rust side is deliberately thin: `src-tauri/src/lib.rs` registers the
  opener, notification and single-instance plugins and a navigation guard, and
  holds the `announce_arrival` command, whose notification text is fixed there,
  `src-tauri/src/storage.rs` reads and writes `wallet.json`, and
  `src-tauri/src/lock_signal.rs` tells the page when the computer goes to
  sleep, locks or switches users. Only that last part and the click on a
  notification (on Windows the app brings its window forward, on a Mac the
  system decides) differ between macOS and Windows; the rest of the
  security-critical surface is the same code.
- `src/shims.ts` must stay the first import — it installs the `Buffer`,
  `process` and `global` shims that radiantjs expects in a browser context.

### Unlock / sync flow

1. Password → PBKDF2 → AES-GCM decrypt → mnemonic (memory only).
2. `HDWallet.fromMnemonic` derives addresses `0..receiveIndex`.
3. First scan fetches balance, UTXOs and history per address (8-way
   concurrency). A one-shot, gap-limit discovery scan then re-discovers funds
   on receive addresses beyond `receiveIndex` (e.g. after a restore): it probes
   forward in windows of 20 until 20 consecutive addresses come back empty
   (capped at 200 addresses total).
4. ElectrumX subscriptions trigger debounced rescans, so incoming payments
   appear without manual refresh.

## Project layout

```
src/
  shims.ts                 # Buffer/process/global shims — imported first
  main.tsx  App.tsx        # entry + phase router (setup / unlock / ready)
  components/ui.tsx        # buttons, modal, icons, RadiantMark
  lib/
    crypto.ts              # WebCrypto vault (PBKDF2 + AES-256-GCM)
    store.ts               # wallet.json keys, through the Rust storage commands
    walletService.ts       # HD wallet, scans, funding, signing, tokens
    explorer.ts            # explorer deep links (rxdexplorer.com)
    format.ts              # RXD/photon formatting, dates, truncation
  state/AppContext.tsx     # app phase, settings, live scan state, actions
  views/
    LoadingSplash  SetupView  UnlockView      # onboarding & lock screen
    MainLayout                                # sidebar + tab router
    OverviewView  SendPanel  QrModal          # balance, send, receive QR
    HistoryView  TokensView  AddressesView    # activity, Glyph, all addresses
    SettingsView                              # network, security, about
src-tauri/
  src/lib.rs               # Tauri entry (opener, single instance, navigation guard, notification)
  src/storage.rs           # wallet.json: fixed path, named keys, atomic saves
  src/lock_signal.rs       # sleep, screen lock and user switch: tells the page
  tauri.conf.json          # window, CSP, bundle metadata
  icons/                   # radiant mark + generated icon sets
scripts/make-icons.mjs     # icon pipeline (sharp + iconutil)
scripts/checkpoint.mjs     # a new pinned block for spv.ts, read from two operators (npm run checkpoint)
scripts/check-chain.mjs    # the chain check against the real servers, read only (npm run check:chain)
scripts/checkpoint-age.mjs # release guard: the pinned block is at most 90 days old
.github/workflows/build.yml# CI: Windows + macOS installers
BUILDING-WINDOWS.md        # local Windows build guide
```

## Data on disk & security model

Everything lives in one file, `wallet.json`, in the app data directory. Only
the app's own Rust code (`src-tauri/src/storage.rs`) touches it: the webview
reads and writes four named keys and never names a file. A save goes to a
temporary file, flushed to disk, which then replaces the old one in a single
rename, so a crash or a full disk leaves the previous file whole. A file that
exists but can't be read is never treated as "no wallet" and never overwritten:
the app stops on an error instead. Only one copy of the app runs at a time; a
second launch focuses the first window.

| OS | Path |
|---|---|
| macOS | `~/Library/Application Support/org.lumenwallet.lumen-wallet/wallet.json` |
| Windows | `%APPDATA%\org.lumenwallet.lumen-wallet\wallet.json` |

Keys inside it:

- `vault` — `{ v, salt, iterations, iv, ciphertext }`: the BIP-39 mnemonic and
  coin type, encrypted with a key derived from your password
  (PBKDF2-SHA256, 600,000 iterations, AES-256-GCM with a random IV)
- `settings` — network, custom endpoint, current receive index, auto-lock,
  name lookups, "Show my names", arrival notifications
- `unsettledPayment` — per wallet and chain, the payments sent with no clear
  answer yet: the wallet's first receive address, the payment IDs and the coin
  they spend. It is not encrypted: all of it is public on the chain, but it
  ties this file to that address

Properties:

- The mnemonic exists in plaintext **only in memory while unlocked**; a wrong
  password fails GCM authentication.
- Signing uses derived WIF keys in-process; nothing is sent to any server
  except the signed transaction when you broadcast.
- Webview CSP: `default-src 'self'`, `script-src 'self'`, no remote code.
  Connections are limited to `wss://` servers, `ws://` on this computer and
  `https://rxdexplorer.com` and `https://radiantcore.org` (the name lookups);
  navigation away from the app is refused.
- Every server is asked which chain it serves (its genesis block) before it
  is used, so a testnet server can never show coins as RXD, nor a mainnet
  server show real RXD in testnet mode.
- Every transaction body read from a server must hash to its txid before its amounts, sender or tokens are used.
- **Proven:** the chain of block headers from a block pinned in the build to the tip, with each header's proof of work, and the place in its block of each of the newest 8 confirmed payments that the wallet could read in full.
- **Compared:** the chain's tip, with a second operator.
- **Still the server's word:** the balance. A server can leave a payment out. Tokens are not proven.
- While a recovery phrase is shown or typed, the window is hidden from screen
  capture (Windows: `WDA_EXCLUDEFROMCAPTURE`; macOS: `NSWindowSharingNone`,
  which recent macOS screen-capture tools can ignore), and the phrase cannot be
  selected or copied. A new wallet is saved only after three of its words are
  typed back.

**When a payment arrives.** While the wallet is open and unlocked, the balance pulses once when RXD or a token comes in. In Settings you can also turn on a notification: when the wallet's window is not in front, the taskbar button flashes (on a Mac the Dock icon bounces) and your computer shows "New activity in your wallet", with no amount, address or name. Nothing is sent anywhere for this. On Windows the notification works best with the installed version; the portable file alone may not show it. A missing notification does not mean no payment: open the wallet to be sure. A locked or closed wallet does not watch for payments.

**The default server is the maintainer's own.** `rxdexplorer.com` is run by the author of this wallet. A wallet on the default server shows that server its addresses and its IP address, as any ElectrumX server sees them. If you would rather use another operator, enter its server in Settings, under Network & server.

**A second operator is asked for the chain tip.** On mainnet, while the wallet is unlocked, it keeps a second connection to another operator and asks it for the chain tip: after unlocking, when you press Refresh, and at new blocks (at most about every five minutes while the check passes, at most once a minute while it does not). Rarely it also asks when one of your own payments confirms and its last answer is too old to use, which can show that operator that the wallet had a payment in that block. With the default server that operator is radiant4people.com, and radiantcore.org when that does not answer; with a server of one of those two it is the other one; rxdexplorer.com is never asked when you chose another server. This cannot be switched off, and a wallet on your own node does it too. That operator is sent nothing about the wallet. It sees the computer's IP address, when the wallet is open and when you press Refresh.

Known limits of the chain proof:

- The difficulty rule is not checked. Each block of a forged stretch needs at least half the pinned block's work, so a long forged chain is out of reach; but one or two forged blocks at the tip are within reach of a large miner who also controls the wallet's server. A payment only a block or two deep is therefore proven weakly: for a large payment, wait for more blocks. The other side of that bound: if real hash rate collapsed, honest headers would fall outside it and the wallet would show "Not verified" until a new checkpoint ships.
- Payments in blocks older than the pinned block cannot be proven and are not marked.
- Only the newest 8 confirmed payments are proven on each check.
- With no second operator reachable, nothing is shown as verified.
- Tokens are not proven.
- A payment whose earlier transactions the server does not hand over cannot be checked; it is marked "not checked".
- A payment the server lists in a block above the chain it handed over cannot be checked until the chain reaches that block; it is marked "not checked".

A `.rxd` name you type, paste or read from a QR code is looked up at both `rxdexplorer.com` and `radiantcore.org`. Each sees the name and your computer's IP address. Nothing else about your wallet is sent with the lookup. Turning off name lookups in Settings stops this.

**QR codes from pictures.** A QR code is read from a picture on this computer. PNG, JPEG, WebP, GIF and BMP pictures are read, up to 40 MB and 50 million pixels. The picture is not uploaded and not stored. A screenshot or a saved picture of a code reads reliably; a photograph of a screen or of paper may not. What the code says is checked exactly like text you type, and you see the full address before you pay.

**The names your wallet holds.** With "Show my names" on, the wallet asks `rxdexplorer.com`, after unlocking and again from time to time while you use it, which names your used addresses and your current receive address hold, so that server sees those addresses together. Each name found is then checked with `rxdexplorer.com` and `radiantcore.org`, so both see which names your wallet holds. It is on from the start only when the wallet already uses the `rxdexplorer.com` server; on any other server it is off until you turn it on. Nothing about names is saved on this computer.

Known limits: at most 100 addresses are asked about and at most 20 names are confirmed each time. An address that has never received anything except a name, and is not the current receive address, may not be asked. Anyone can send a name to your wallet, and it is then listed: hand out only a name you registered yourself. A recovery phrase can be opened under two address sets (coin type 512 or 0); only the set the wallet uses is checked.

**A payment with no clear answer.** Every payment is written down before it is sent and kept until the wallet knows what became of it. When the server never answers, a later "never seen" is not taken at its word: the next payment has to spend the same coin, so only one of the two can ever confirm. While the wallet cannot tell which of them the network took, or the server does not know that coin yet, it asks you to wait and try again. If the server still does not know the coin after a day, the wallet lets the earlier payment go.

### Password policy (NIST SP 800-63B §5.1.1)

Implemented in `src/lib/password.ts` and enforced in the context layer, so no
UI path can bypass it:

| NIST requirement | Implementation |
|---|---|
| ≥12 characters required (NIST floor is 8) | `MIN_PASSWORD_LENGTH = 12`; 16+ recommended in the UI |
| Accept ≥64 characters, never truncate | up to 1024 characters, counted in code points (Unicode/emoji safe) |
| No composition rules | none enforced — guidance only |
| Blocklist of common/breached/expected secrets | ~90 entry local list + app/coin vocabulary, repeated characters, simple sequences & keyboard walks |
| Offer guidance, allow paste | live checklist and suggestions; paste and password managers work normally |
| Limit failed attempts (§5.1.1.2) | three free tries, then 30 s doubling to 15 min; stored with the wallet, so restarting does not reset it; covers unlock, sending, reveal phrase and change password |
| Adequate KDF work factor | PBKDF2-SHA256 @ 600,000 iterations, unique salt, AES-256-GCM |

Vaults created by older builds keep working: each vault stores the iteration
count it was encrypted with.

---

## Configuration defaults

| Setting | Default |
|---|---|
| Network | mainnet (testnet available; expects your own ElectrumX) |
| ElectrumX endpoint | `wss://rxdexplorer.com` |
| WAVE resolution API | `https://rxdexplorer.com/api` and `https://radiantcore.org/api`; two answers must agree, a lone answer needs your confirmation |
| Block explorer | `https://rxdexplorer.com` (`/tx/<id>`, `/address/<addr>`) |
| HD coin type | `512` (SLIP-0044); `0` for legacy restores |
| Base unit | photon — 1 RXD = 100,000,000 photons |
| Min relay fee | 10,000 photons/byte (network floor, used as the fee rate) |

All amounts are handled as `BigInt` photons internally and converted to a
fixed-point RXD string only at the UI boundary — never with floats.

## Implementation notes

Radiant's ecosystem has a few sharp edges that this wallet handles explicitly:

- **Verbose transaction values are decimal RXD**, not integer satoshis, on the
  public ElectrumX server (`blockchain.transaction.get …, true`). Values are
  converted with a rounding-safe helper; feeding them straight into `BigInt()`
  would throw on fractional amounts and skew every figure by 10⁸.
- **Address history carries no amounts** (`{tx_hash, height}` only). When a
  transaction cannot be fetched (mempool, transient error), the row is
  synthesized from history metadata — labelled *unconfirmed* — and replaced by
  the full details on a later scan once the transaction is mineable/indexed.
- **Unconfirmed transactions return `null`** from `transaction.get`, so the
  history view never silently loses a pending payment.
- **Token UTXOs are keyed by `scriptHash(zeroRefs(script))`**, so each
  address has one NFT and one FT index to ask, whatever the token; that finds
  tokens sent to a fresh address too. Each listed output is read from its own
  transaction (whose bytes must hash to its txid), and token outputs are never
  used as RXD funding. Transfers sign every input with its own key.
- **Restores probe extra addresses**: on unlock the wallet runs a gap-limit
  discovery scan across the receive and change chains and extends them if it
  finds activity — a restore can never hide funds on a previously used address.
- **The fee is measured, not estimated**: the transaction is serialized with
  its real signatures, then the fee is set to `(size + 20) × feeRate`, with a
  sanity ceiling that refuses obviously wrong fees.

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Blank window in `tauri dev` | `src/shims.ts` must be the first import in `main.tsx`; it installs `global`/`Buffer`/`process` for radiantjs |
| `Port 1420 is already in use` | A previous dev server is still running — kill it, then rerun |
| Icon changes not visible in dev | The icon is embedded in the binary at compile time: `touch src-tauri/build.rs && cargo build` |
| Icon looks stale in the Dock | macOS caches it — `killall Dock` |
| `tauri build` fails at the DMG step | Terminal lacks Finder automation permission (Big Sur+); grant it in *Privacy & Security → Automation*, or use the produced `.app` |
| Restored wallet shows a wrong/zero balance | Confirm the same network (mainnet/testnet) and that the seed matches; the unlock probe searches the next 10 addresses automatically |
| macOS: "…app is damaged and can't be opened" | Gatekeeper, not corruption — the build is ad-hoc signed, not notarized. Strip the quarantine flag (note below) |

### macOS: "app is damaged and can't be opened" (Gatekeeper)

This is **not corruption** — it's macOS **Gatekeeper**. The release builds are
**ad-hoc signed and not notarized** (the CI has no Apple Developer ID), so when
you download the app macOS tags it `com.apple.quarantine` and, being unable to
verify a trusted signature, reports it as "damaged."

To open a downloaded build, clear the quarantine flag in **Terminal** (move the
app to `/Applications` first, then):

```sh
sudo xattr -dr com.apple.quarantine "/Applications/Lumen RXD Wallet.app"
```

Launch it normally. If it still refuses, strip all flags and re-apply the ad-hoc
signature:

```sh
sudo xattr -cr "/Applications/Lumen RXD Wallet.app"
sudo codesign --force --deep -s - "/Applications/Lumen RXD Wallet.app"
```

You only need to do this **once per download**. The permanent fix is to sign
with a **Developer ID** certificate and **notarize** in CI — see
[Limitations](#limitations).

## Before a release

- `npm run checkpoint`: move the pinned block near the tip. It reads the block 200 below the tip from two operators, which must give the same header. Paste what it prints into `CHECKPOINT` in `src/lib/spv.ts` and into `src/test/pinned.json`, then run `npm test`. The Build workflow refuses a release tag whose pinned block is more than 90 days old.
- `npm run check:chain` (Node 22.18 or newer): against the real servers, read only, it checks the header chain from the pinned block to the tip, another operator's tip, and the proof of one real transaction.
- In the built app, with a test wallet on the public test phrase: Overview says "Chain verified to block" and a number. Nothing is sent.
- In the release notes: say what is proven, what is compared and what is still the server's word, name the second connection, and list the known limits above. If no real payment was proven in the app, say that the marks on rows were checked against stand-in servers only.

## Limitations

- Not audited; no hardware-wallet support yet
- Single account (`m/44'/512'/0'`); change output reuses your latest receive address
- Glyph support covers discovery and transfers — no minting UI yet
- No RBF/CPFP controls; the fee follows the network floor
- Builds are unsigned (macOS: ad-hoc; Windows: SmartScreen warning) —
  add signing identities before distributing
- Automated tests: `npm test` (Vitest) covers payments, tokens, scanning,
  live updates, locking and the setup and unlock screens; they run offline
  against stubbed servers

## Credits

- [Radiant Core](https://radiantcore.org) — protocol, `@radiant-core/sdk`,
  `@radiant-core/radiantjs`, WAVE/Glyph specs, design tokens
- The official Radiant "R" mark (radiantcore.org) is used for the app icon
- [Photonic Wallet](https://github.com/Radiant-Core/Photonic-Wallet) and
  Electron-Radiant for reference wallet behaviour
- [rxdexplorer.com](https://rxdexplorer.com) for block-explorer deep links

## License

MIT — see [LICENSE](./LICENSE).

Copyright (c) 2026 Lumen RXD Wallet contributors.


