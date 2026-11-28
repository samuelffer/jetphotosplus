# JetPhotos+ — Website (`docs/`)

Public landing page and donation page for the **JetPhotos+** browser extension, hosted on GitHub Pages.

## Design System
The site uses the **One UI Clean** visual language (`style.css`):
- Rounded surfaces (`32px` / `26px` cards and modals, `999px` pill actions)
- Rotating blurred aviation photo backdrop (`assets/photos.js`)
- Accent `#0381FE`, dark primary action `#141416`, neutral canvas `#F2F2F4`
- Dedicated `.png` icon assets in `assets/icons/`

## Localization
- **Default:** English (`en`)
- **Portuguese (`pt-BR`):** Automatically selected when `navigator.languages[0]` starts with `pt`, or toggled manually via the flag button (`EN` / `PT-BR`) in the top bar (persisted in `localStorage`).

## GitHub Releases Integration
`index.html` fetches the latest published release from `https://api.github.com/repos/samuelffer/jetphotosplus/releases/latest`:
- When a `.zip` release asset exists, the **Download** button links directly to it and displays the release version.
- Release notes are rendered in the **Release notes** modal (`marked` CDN).
- If the API is unreachable or no release is published, the page falls back cleanly to a neutral maintenance state.

## Pages & Tools
- `index.html` — Main landing page, installation guide modal, release notes modal, and FAQ
- `doar.html` — Donation page (PayPal + Pix QR Code modal)
- `build-photo-manifest.mjs` — Regenerates `assets/photos.js` from images in `assets/photos/` (`node build-photo-manifest.mjs`)
- `../scripts/build-site-zip.mjs` — Packages `docs/` into `zips/` for local testing

## Branding Note
JetPhotos+ is an independent, unofficial community extension and is not affiliated with, endorsed by, or connected to JetPhotos.com or Flightradar24.
