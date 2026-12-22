# The iPhone app

A remote control for the [web UI](ui.md): your papers, the Claude of each one, and its PDF, from your
phone. Claude, git, LaTeX and the files stay on your computer. The app is in [`ios/`](../ios) and you
install it yourself with Xcode: it is not on the App Store. The original version-1 pairing below
provides those screens; a separate version-2 pairing opens the smaller direct-MCP preview described
under [Direct-MCP preview](#direct-mcp-preview).

With it you can:

- see your papers, with what each Claude is doing, and **pull** one from its remote;
- talk to a paper's Claude, and choose its model, effort and permission mode;
- answer its permission requests, its questions and its plans;
- read the PDF, which follows each compile, select text, comment on it and send the comment to Claude.

Adding, removing and grouping papers stays on the computer. The app sends no notifications: it shows
that Claude waits for you only while it is open.

## What you need

- An iPhone on **iOS 17 or later** (an iPhone XR or XS, or newer).
- A Mac with Xcode, to install the app: version 16 at least, the first that opens the project (it has
  been built with Xcode 27 only). The computer that runs the web UI can be another one, on Linux or
  Windows too.
- The phone and that computer on the same Wi-Fi, or both on your [Tailscale](https://tailscale.com)
  network to use it from anywhere.

## Install it

1. Open `ios/WebLatexMCP.xcodeproj` in Xcode.
2. In **Xcode → Settings → Accounts**, add your Apple ID. A free one is enough.
3. Select the **WebLatexMCP** target, then **Signing & Capabilities**, and choose your team. If Xcode
   says the bundle identifier is not available, put one of your own (`com.example.weblatexmcp`).
4. Plug the iPhone in, unlock it and trust the Mac. Turn on **Settings → Privacy & Security →
   Developer Mode** on the phone, which restarts it.
5. Choose the iPhone at the top of Xcode's window and press **Run** (⌘R).
6. The first time, the phone refuses to open the app. Allow it in **Settings → General → VPN & Device
   Management**, under your Apple ID.

**With a free Apple ID the app stops opening after 7 days.** Press Run again to renew it: the phone
stays paired. A paid developer account makes that a year.

## Pair it

On the computer:

```bash
npx web-latex-mcp ui --remote
```

It prints a QR code while no phone is paired. Later, the page shows one in **⚙ → iPhone → Pair a
phone**. In the app, press **Scan the code**, check that the name is your computer's, then **Pair**.
iOS asks whether the app may find devices on your local network: allow it, or it reaches nothing.

A code works once, for 10 minutes. The phone stays paired when you stop the UI or restart either side.

| Option               | What                                                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--remote`           | Let paired phones in, at every private address this computer has when the UI starts: the local network's and Tailscale's. Restart it after changing network. |
| `--remote <address>` | At this address alone, for example your Tailscale one.                                                                                                       |
| `--remote-port <n>`  | Another port than 7797.                                                                                                                                      |

The computer has to be awake. `caffeinate -is npx web-latex-mcp ui --remote` keeps a plugged-in Mac
from falling asleep by itself; closing the lid still does it.

## Security

A version-1 paired phone can have Claude run commands on your computer, so the way in is narrow
(the version-2 preview instead exposes only its three read tools):

- **Off by default.** Without `--remote` the UI listens on `127.0.0.1` only, as before.
- **Private addresses only.** A public address is refused, and so is "every address". Do not forward
  the port on your router: use Tailscale to reach it from outside.
- **Encrypted, and to your computer alone.** The connection is HTTPS with a certificate made on your
  computer. The QR code carries its fingerprint, and the app accepts no other: somebody on the same
  Wi-Fi can neither read it nor pose as your computer.
- **One token per phone**, given in exchange for the code and kept in the iPhone's Keychain, on that
  device only. The computer keeps a hash of it.
- **A short list of calls.** A phone can do what is listed at the top of this page. It cannot add or
  remove papers, open a paper's source files itself, pair another phone, or reach the dev chat.
- **A browser cannot use it**: a request that comes from a web page is refused.

**Lost your phone?** Press **Remove** beside it in **⚙ → iPhone**: it is refused from its next
request on. **Unpair this phone**, in the app, only forgets the computer on the phone's side.

The computer keeps `<workspace>/.ui/remote/identity.pem` (the certificate and its key) and
`devices.json` (the phones' names and hashes), both readable by you alone. Deleting the folder while
the UI is stopped removes every phone and makes a new certificate, so each one must be paired again.

## Direct-MCP preview

Version 2 is an opt-in, read-only vertical slice for iterating on a daemon-owned iOS connection. It
does not replace the version-1 papers, chat, permission, or PDF screens yet.

On the computer, start the shared daemon with a second listener on its Tailscale IPv4 address:

```bash
npx web-latex-mcp serve --tailscale
# Or name the address and port explicitly:
npx web-latex-mcp serve --tailscale 100.64.0.1 --tailscale-port 7798
```

The command discovers the address with `tailscale status --json` when it is omitted, implies
`--keep-alive`, and prints a version-2 QR link when no phone is paired. Scan it in the app, or run
`npx web-latex-mcp daemon pair` later. `npx web-latex-mcp daemon devices` lists the paired device ids;
`npx web-latex-mcp daemon unpair <device-id>` revokes one, including its open daemon sessions. These
commands administer the daemon over loopback, not from the phone.

The preview calls only `server_info`, `list_projects`, and the lazy `chat_snapshot` tool, and
advertises no instructions, resources, or prompts outside that boundary. It does not send chat
messages, answer permission cards, stream transcripts, or provide the PDF/comments UI. Provider
credentials and the rest of the assistant migration are still future work.

This listener is deliberately **Tailscale-only**: it refuses LAN and public bind addresses and uses
plain HTTP only inside Tailscale's encrypted WireGuard tunnel (loopback is a test/simulator seam).
Do not forward port 7798 or expose it through a public proxy. Its pairing file is
`<workspace>/.daemon/remote/devices.json`, separate from the UI's `.ui/remote/devices.json`; a UI
pairing never grants daemon authority. The phone still keeps its own token in the Keychain, and the
computer stores only its hash.

Revocation is visible in memory immediately, and active streams and daemon sessions are closed
before waiting for disk. It is write-ahead journaled in
`<workspace>/.daemon/remote/revocations.json`. If updating `devices.json` fails, the running daemon
and any later daemon that loads the journal refuse the old token, and the same
`daemon unpair <device-id>` can be retried. Pairing new phones is refused while a revocation is
pending. If the journal write fails, the daemon still attempts the `devices.json` removal; either
successful write is enough to keep the token revoked after a restart. **If neither file records the
removal** (for example, both writes fail), the intent is not durable: repair the storage error and
retry the unpair **before restarting the daemon**. If a restart is unavoidable first, stop the daemon and remove
`.daemon/remote/devices.json` to revoke every direct-MCP phone rather than risk reloading the old
pairing. This is a preview limitation, not a guarantee against arbitrary disk failure.

The automated live path is a simulator using the daemon's test-only loopback seam and MCP
2025-11-25. A physical phone still needs an on-device Tailscale/ATS and local-network check. The
daemon's custom protocol-2026 `/hold` liveness is not forwarded by this listener; modern remote
discovery obeys the same tool and quota boundary, but hold/reconnect liveness remains future work.

## When it does not connect

- **"… does not answer"**: is `ui --remote` running, is the computer awake, and are both on the same
  network? On the phone, check **Settings → Privacy & Security → Local Network → WebLatexMCP**.
- **On a Mac with its firewall on**, macOS asks once whether `node` may accept incoming connections:
  allow it. **System Settings → Network → Firewall → Options** changes the answer.
- **Some Wi-Fi networks keep devices apart** (hotels, campuses, guest networks). Use Tailscale there.
- **The computer's address changed.** The app also looks for a Mac by its Bonjour name
  (`my-mac.local`), which follows it. Otherwise restart the UI and pair again.
- **"This phone was removed on the computer"**: pair it again.
- **"Another computer answered in place of …"**: something else is at that address now, or the folder
  above was deleted. Nothing was sent to it. If it is your computer, pair again.

## Working on the app

It is SwiftUI. The version-1 REST path is dependency-free and speaks to `UiServer.handleRemote`
(`src/ui/uiServer.ts`); the version-2 preview uses the Swift MCP SDK pinned to 0.12.1 (iOS 17 and
MCP 2025-11-25 support). CI does not build it, so run its tests after a change to it, or to what a
phone may call. Any simulator you have does; `xcrun simctl list devices available` names them:

```bash
xcodebuild test -project ios/WebLatexMCP.xcodeproj -scheme WebLatexMCP -destination 'platform=iOS Simulator,name=iPhone 17'
```

A simulator has no camera: press **Copy the link instead** under the QR code, then **Paste the
link** in the app. For version 1, `--remote 127.0.0.1` is enough and opens nothing to the network.
The version-2 CLI intentionally refuses loopback; its automated live test uses the daemon's
separate test-only seam.
