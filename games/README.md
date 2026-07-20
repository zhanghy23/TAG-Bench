# Stored Game Sources

Each game is stored as a source-only snapshot under `games/<game-id>/source/`.
Repository metadata, installed dependencies, generated distributions, release
archives, and replay artifacts are intentionally excluded.

| Game ID | Game | Genre | Renderer | Source revision | License |
| --- | --- | --- | --- | --- | --- |
| `catculus` | Catculus | Arithmetic puzzle | HTML5 Canvas 2D | Existing local snapshot | MIT |
| `radius-raid` | Radius Raid | 2D arena shoot 'em up | HTML5 Canvas 2D | [`361ab51`](https://github.com/jackrugile/radius-raid-js13k/commit/361ab5166570cfc8a29a4fc15c9afba566117b66) | MIT |
| `q1k3` | Q1K3 | 3D first-person shooter | WebGL Canvas | [`8ee9348`](https://github.com/phoboslab/q1k3/commit/8ee934856c3f5de3c584724b9dd554314a911694) | MIT; bundled Sonant-X code is zlib licensed |
| `island-not-found` | Island Not Found | 3D exploration and puzzle | WebGL2 Canvas | [`d2c6612`](https://github.com/SalvatorePreviti/js13k-2020/commit/d2c661232cfb56f8e794898b5184346256fb9318) | MIT |
| `stolen-sword` | Stolen Sword | One-button action platformer | HTML5 Canvas 2D | [`e8dc98d`](https://github.com/chiaogu/stolen-sword/commit/e8dc98d5a7e628196a2e860d80e3e2228b561306) | MIT |

## Development Entry Points

- `radius-raid`: serve `source/` as static files and open `/index.html`.
- `q1k3`: run `./build.sh` before serving `source/`; the readable development
  entry point still loads generated map/model containers from `source/build/`.
  The original build requires GCC, PHP, UglifyJS, Roadroller, zip, and advzip.
- `island-not-found`: run `npm install`, then `npm run dev` in `source/`.
  The original project documents Node.js 14.8.0 and an early Vite release.
- `stolen-sword`: run `npm install`, then `npm run serve` in `source/`.
  The snapshot is pinned to the final 2020 js13k-era commit instead of the
  repository's later README-only mobile-game updates.

Original license files are retained in every snapshot, together with README
files where they existed at the pinned revision.
