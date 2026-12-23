# Bundled local OCR engine

Windows build assets for the "local OCR first" image policy (see
`docs/spec/03-runtime/local-image-ocr.md`).

| File | Source | License |
|---|---|---|
| `rusto.exe` | `cargo install rusto-rs --locked` (rusto-rs 0.4.1, https://github.com/byrizki/rusto-rs) | MIT |
| `models/det.rten`, `models/rec.rten`, `models/dict.txt` | PP-OCRv6 Tiny from https://hf-mirror.com/byrizki/rusto-models | Apache-2.0 |

The three model files total 6.39 MB. They are read in place; no download happens
at runtime. The engine writes its scratch image under `<dataDir>/tmp` and
removes it after each call.
