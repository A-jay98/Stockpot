# Third-party notices

## Barcode reader

The barcode scanner falls back to `zxing-wasm` 3.1.6 (MIT, Ze-Zheng Wu,
https://github.com/Sec-ant/zxing-wasm), a WebAssembly build of zxing-cpp (Apache-2.0,
https://github.com/zxing-cpp/zxing-cpp), on browsers without `BarcodeDetector`. Its `.wasm`
file is served by Stockpot itself, never from a CDN.

## Food icons

Sprites in `src/ui/food-icons/sprites/` are generated (`pnpm icons`) from these packages,
which are devDependencies only (nothing is fetched at runtime). The same notices ship with the
app at `/licenses.txt` (linked from the account sheet) and in each sprite's header comment.

| Package                                    | Version                      | Source                              | Licence |
| ------------------------------------------ | ---------------------------- | ----------------------------------- | ------- |
| `@iconify-json/fluent-emoji-high-contrast` | 1.2.6                        | Fluent Emoji, Microsoft Corporation | MIT     |
| `@iconify-json/fluent-emoji-flat`          | 1.2.6                        | Fluent Emoji, Microsoft Corporation | MIT     |
| `@iconify-json/tabler`                     | 1.2.47 (Tabler Icons 3.52.0) | Paweł Kuna                          | MIT     |

The iconify-json packages declare MIT in `info.json` (`license.spdx`). Licence texts below are
verbatim from the upstream repositories (`src/ui/food-icons/licenses/`).

### Fluent Emoji (https://github.com/microsoft/fluentui-emoji)

```text
    MIT License

    Copyright (c) Microsoft Corporation.

    Permission is hereby granted, free of charge, to any person obtaining a copy
    of this software and associated documentation files (the "Software"), to deal
    in the Software without restriction, including without limitation the rights
    to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
    copies of the Software, and to permit persons to whom the Software is
    furnished to do so, subject to the following conditions:

    The above copyright notice and this permission notice shall be included in all
    copies or substantial portions of the Software.

    THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
    IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
    FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
    AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
    LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
    OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
    SOFTWARE
```

### Tabler Icons (https://github.com/tabler/tabler-icons)

```text
MIT License

Copyright (c) 2020-2026 Paweł Kuna

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Store logos

`src/features/stores/marks.gen.ts` holds single-path logo glyphs copied from
[simple-icons](https://github.com/simple-icons/simple-icons) 16.38.1 (`icons/<slug>.svg`), whose
icon data is released under CC0-1.0. The logos are trademarks of their owners and are shown only
to identify a store the household named; stores without a glyph get a monogram in brand colours.

`src/features/stores/logos/*.svg` are full store logos (wordmarks) copied from Wikimedia Commons
with their viewBox cropped to the ink; `saveon.svg` and `tnt.svg` were also minified (comments,
editor metadata and an unused pattern removed; path numbers rounded). Logos Commons only has as
PNG (the `.png` files below) were cropped, scaled to at most 600 px wide and embedded unchanged
otherwise in a one-image SVG. Most are text logos that Commons hosts as
public domain (ineligible for copyright; each Commons file page states its licence); they remain trademarks of their owners and are shown only to
identify a store the household named.

| File               | Commons file                                                                |
| ------------------ | --------------------------------------------------------------------------- |
| `costco.svg`       | `File:Costco Wholesale logo 2010-10-26.svg`                                 |
| `walmart.svg`      | `File:Walmart logo (2025).svg`                                              |
| `saveon.svg`       | `File:Save On Foods Logo.svg`                                               |
| `tnt.svg`          | `File:T&T Supermarket Logo.svg`                                             |
| `sobeys.svg`       | `File:Sobeys logo.svg`                                                      |
| `kroger.svg`       | `File:Kroger logo (1961-2019).svg`                                          |
| `traderjoes.svg`   | `File:Trader Joes Logo.svg`                                                 |
| `safeway.svg`      | `File:Safeway logo.svg`                                                     |
| `wholefoods.svg`   | `File:Whole Foods Market logo.svg`                                          |
| `publix.svg`       | `File:Publix Logo.svg`                                                      |
| `metro.svg`        | `File:Metro Inc. logo.svg`                                                  |
| `sainsburys.svg`   | `File:Sainsbury's Logo.svg`                                                 |
| `amazon.svg`       | `File:Amazon 2024.svg`                                                      |
| `bestbuy.svg`      | `File:Best Buy logo 2018.svg`                                               |
| `bulkbarn.svg`     | `File:Bulk Barn Logo.svg`                                                   |
| `calgarycoop.svg`  | `File:2023-CgyCoop-MASTER-BRAND-Logo-Small-Icon-Vertical-Stacked-RGB-1.png` |
| `canadiantire.svg` | `File:Canadian Tire logo 2022 horizontal.svg`                               |
| `dollarama.svg`    | `File:Dollarama logo.svg`                                                   |
| `dollartree.svg`   | `File:Dollar Tree logo.svg`                                                 |
| `familiprix.svg`   | `File:Familiprix logo.svg`                                                  |
| `fortinos.svg`     | `File:Fortinos Logo 20070426.png`                                           |
| `freshco.svg`      | `File:FreshCo logo.svg`                                                     |
| `hmart.svg`        | `File:H Mart logo.svg`                                                      |
| `homedepot.svg`    | `File:The Home Depot logo.svg`                                              |
| `homesense.svg`    | `File:HomeSense Logo.svg`                                                   |
| `iga.svg`          | `File:IGA logo.svg`                                                         |
| `lcbo.svg`         | `File:Liquor Control Board of Ontario logo.svg`                             |
| `londondrugs.svg`  | `File:London Drugs Logo.svg`                                                |
| `lowes.svg`        | `File:Lowes Companies Logo.svg`                                             |
| `petsmart.svg`     | `File:PetSmart.svg`                                                         |
| `shoppers.svg`     | `File:Shoppers-Drug-Mart-Logo.svg`                                          |
| `superstore.svg`   | `File:Real Canadian Superstore logo.png`                                    |
| `wegmans.svg`      | `File:WegmansLogo.svg`                                                      |
| `zehrs.svg`        | `File:Zehrs logo.png`                                                       |
| `sportchek.svg`    | `File:SportChek logo.svg`                                                   |
| `waitrose.svg`     | `File:Waitrose & Partners logo.svg`                                         |
