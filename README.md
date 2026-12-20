# Surface Token Occlusion

[![Foundry VTT v14](https://img.shields.io/badge/Foundry%20VTT-v14-orange.svg)](https://foundryvtt.com)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Surface Token Occlusion** is a module for **Foundry VTT v14** that extends the native **Define Surface** Region Behavior so elevated surfaces (roofs, balconies, bridges, upper floors) can automatically hide or fade **Tokens above them** when occluded or hovered, and optionally hide and block interaction with **Tokens below them** when viewing an upper Level.

## Why Use This Module?

Foundry VTT v14's **Define Surface** Region Behavior natively occludes surface textures when a token moves beneath them or when the user hovers over them — but Tokens standing on or above that surface can remain visibly floating over the lower floor. Conversely, when viewing an upper Level, Tokens strictly below a solid floor can sometimes still be hovered or clicked through the floor.

**Surface Token Occlusion** solves both problems per-Region with fine-grained controls.

## Features

Adds four settings directly below **Cull Tokens** in any **Define Surface** Region Behavior sheet:

![Surface Token Occlusion options in Define Surface](assets/define-surface-config.jpg)

- **Occlude Tokens Above:** Hides or fades Tokens positioned on or above the surface whenever that surface is occluded for the client (requires native **Occlusion** to be enabled on the Define Surface behavior).
- **Occluded Token Alpha (`0.0` – `1.0`):** Controls the opacity applied to occluded Tokens above the surface. At `0`, Tokens are completely hidden and non-interactable; between `0` and `1`, Tokens smoothly fade to the chosen opacity.
- **Trigger on Hover:** Also applies the occlusion effect to Tokens above the surface when hovering the mouse over the Region from a lower elevation.
- **Hide & Block Tokens Below:** Hides and disables interaction (hover, borders, tooltips, and click/box-selection) for Tokens positioned strictly below this surface inside the Region whenever viewing a Level at or above the surface's elevation.

### Smart Details

- **Controlled Tokens are never hidden** by this module, so players and GMs never lose sight of their own selected Token.
- **Synchronized with Foundry's native occlusion mask** (token movement, Highlight Objects / `Alt`, layer switches, and Region edits).
- **Lightweight & throttled** mouse hover evaluation for smooth canvas performance.

## Installation

### Via Manifest URL (Recommended)

1. Open Foundry VTT and go to **Add-on Modules** → **Install Module**.
2. Paste the following **Manifest URL** at the bottom of the window:
   ```
   https://github.com/SuperNovaHori/surface-token-occlusion/releases/latest/download/module.json
   ```
3. Click **Install**, then enable **Surface Token Occlusion** in your World's **Manage Modules** settings.

## Usage

1. Create or edit a **Region** on your Scene with an appropriate elevation range.
2. Add a **Define Surface** Region Behavior.
3. Enable native **Occlusion** (required for *Occlude Tokens Above*).
4. Configure the options under **Cull Tokens**:
   - Enable **Occlude Tokens Above** and set **Occluded Token Alpha** (`0` to hide completely, or a value like `0.25` to fade).
   - Toggle **Trigger on Hover** depending on whether hovering from below should also hide/fade upper Tokens.
   - Enable **Hide & Block Tokens Below** if the surface represents a solid floor that should block lower-elevation Tokens from being seen or clicked when viewing upper Levels.

## Compatibility

- **Foundry VTT:** v14+ (verified on `14.370`)
- **System-agnostic:** Works with any game system.
- **[libWrapper](https://foundryvtt.com/packages/lib-wrapper) (Optional, Recommended):** Automatically integrates with `libWrapper` if installed and active; falls back cleanly to safe prototype wrapping otherwise.
- **Languages:** English (`en`), Português (Brasil) (`pt-BR`).

## Author & License

Created by **Nova527** ([GitHub](https://github.com/SuperNovaHori) · `nova527arc@gmail.com`).

Licensed under the [MIT License](LICENSE).
