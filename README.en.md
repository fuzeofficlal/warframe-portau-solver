# Warframe Portau Solver

[简体中文](README.md) | English

A local solver for the [Portau minigame on the official Warframe website](https://www.warframe.com/en/tau/fornax#portau). It includes a **standalone offline page**, a **live Chrome / Edge overlay**, and an **offline policy model**.

The solver runs offline. It uses the visible board, your own hand, scores, and known discards. It does not inject into the Warframe game process. As a precaution against possible misidentification of Python or Node.js inference processes by Warframe, fully close the extension when you are done and restart your computer before launching the game.

## Get started

Download the files from [Releases](https://github.com/fuzeofficlal/warframe-portau-solver/releases/latest).

- **Offline page (`portau.html`)**. Open the downloaded file in a browser, then enter the board and your hand to get a suggested move.
- **Live browser overlay (`portau-chrome.zip`)**. Unzip it and load the folder in Chrome or Edge with Developer mode enabled. Click the extension icon at the official Portau table to see suggestions that update as you play. See the [extension setup guide](extension/README.md#english).
- **Source and build files (`portau-release.zip`)**. Includes the solver, extension source, and exported policy weights.

Choose **中文** or **English** in the language menu on either interface. The initial language follows the browser. The offline page remembers your choice, and **Open full solver** carries the overlay language and current round into the full view.

## Solver modes

- **Fast / High precision**. Sample hidden cards and the draw pile with Monte Carlo simulations to estimate each move's chance of winning the round.
- **Tree search**. Search several moves ahead from the visible position in sampled worlds, with upper-bound pruning and cached endgame results.
- **Policy model**. A small pretrained network gives instant recommendations offline. The model is bundled in both the standalone page and the extension. See the [training and command-line inference guide](rl/README.md).

## Build and test locally

Requires Node.js 18 or later.

```bash
# Run the rules and solver tests
node --test model.test.cjs

# Build portau.html and the portau-chrome/ extension folder
node build.cjs
```

## Project layout

- `index.html` / `app.js` / `style.css` / `i18n.js` — Interface, interactions, and translations
- `model.js` / `solver.js` / `policy.js` / `worker-handler.js` — Portau rules, Monte Carlo and tree search, and offline policy inference
- `build.cjs` — Builds the standalone page and extension with the appropriate CSP hashes
- `extension/` — Chrome / Edge live overlay source
- `rl/` — Batch simulation environment, policy training, export scripts, and pretrained weights

## Disclaimer

A community project with no affiliation with Digital Extremes or Warframe. The project does not interact with Warframe accounts or ban systems. The code is available under the [MIT License](LICENSE).