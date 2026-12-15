# Moinen's GM Console (Tablet Hotbar)

[![Foundry VTT v13-v14](https://img.shields.io/badge/Foundry_VTT-v13--v14-f06a2f)](https://foundryvtt.com)
[![Latest release](https://img.shields.io/github/v/release/Hexnen/gm-console?label=release)](https://github.com/Hexnen/gm-console/releases/latest)

Turn a tablet into a macro console for the GM. The tablet shows a board of your macros; a tap runs the macro in your
own Foundry session and the tile reports what happened (roll totals, chat output or the error). No Foundry login on
the tablet: a small relay you run yourself passes the taps along.

![The tablet console with a board of macros](docs/images/console.webp)
<sub>The tablet page, served by the relay. The board starts as a copy of your hotbar and is edited on the tablet.</sub>

## Features

| | |
|---|---|
| **Board of macros** | Groups of tiles with the macro's art, sizes 1x1, 2x1 and 2x2; any macro you can run, not only the hotbar |
| **Real results** | A tile pulses while it runs, then turns green or red; a toast shows what the macro did |
| **Guarded tiles** | A locked tile needs a 650 ms hold, so a brush of the screen fires nothing |
| **Edited on the tablet** | Add, resize, lock and reorder tiles; the layout is saved on your GM user and follows you |
| **Pairing by QR code** | No passwords to type: a one-time code pairs each tablet with its own revocable token |
| **Roles** | `console` tablets fire macros, `viewer` tablets only watch |
| **Survives drops** | When the GM tab drops, taps queue and run when it is back |

## How it works

![Diagram: tablet, relay and the GM's Foundry tab](docs/images/how-it-works.webp)
<sub>Foundry has no server-side code for modules, so the GM's browser tab runs the macros. The relay is a small Node.js server that only passes messages.</sub>

## Pairing

![The pairing window with a QR code and the paired devices](docs/images/pairing.webp)
<sub>Tablet pairing: a QR code and a six-character code, both single use and valid for three minutes, plus the list of paired devices.</sub>

The pairing window and the tablet page are in Polish only for now; the module settings are in English and Polish.

## Installation

In Foundry: **Add-on Modules → Install Module**, paste this manifest URL and click **Install**:

```
https://github.com/Hexnen/gm-console/releases/latest/download/module.json
```

Then enable **Moinen's GM Console (Tablet Hotbar)** in your world.

**Requirements**

- Foundry VTT **v13** or **v14**, as GM. The module does nothing for players.
- **Node.js 18+** on a machine that both the GM's browser and the tablet can reach. The relay ships in the module's
  `relay/` folder and needs no `npm install`.
- HTTPS (for example behind a reverse proxy) if the relay is reachable from outside your home network.

## Getting started

1. Start the relay: `node relay/server.mjs` (port 8765). On the first start it prints a one-time **bootstrap code**.
2. In Foundry, **Configure Settings → Moinen's GM Console**: set **Relay URL** (for example `http://192.168.0.10:8765`)
   and turn on **Enable console link**. These settings are per browser: set them where you GM.
3. Click **Pair a tablet** and enter the bootstrap code. The relay hands back a master token that the module keeps.
4. Scan the QR code with the tablet (or open the relay URL there and type the code). Your hotbar appears as a board.

## Security

- Macros run arbitrary code in the GM's session, so the master token is a full key to your game. It is generated,
  never typed, and can be rotated from the pairing window.
- Every tablet has its own token; revoke a lost tablet from the pairing window. Hand players a `viewer` tablet.
- Do not expose the relay to the internet without HTTPS and an access layer in front (for example Cloudflare Access
  or Tailscale). Details in the relay's [security notes](relay/README.md#security).

## For module developers

The relay is plain HTTP plus Server-Sent Events, so anything that can send a POST (Touch Portal, a Shortcuts widget, a
hardware button) can fire a macro with a device token. Endpoints, roles, the action log and deployment (Windows,
systemd, Tailscale) are documented in [relay/README.md](relay/README.md).

## Credits

QR codes: QR Code Generator for JavaScript by Kazuhiko Arase (MIT); the tablet's glass look: LiquidGlassSkill
stylesheet by stormaref (MIT). See [VENDOR.md](VENDOR.md) and the [relay README](relay/README.md#look--liquid-glass).
Made by Hexnen. Bugs and ideas: [issues](https://github.com/Hexnen/gm-console/issues).
