# png-squeeze-01 entry
Lossless PNG compressor for make.fun bounty `png-squeeze-01-run-20261127`.

Entrypoint: `node /bot/main.ts` (Node 22, standard library only). Reads `/input/<id>/image.png` (stored RGBA PNG), writes `/output/<id>/image.png` as small as possible while decoding back to exactly the same RGBA pixels.

Strategy: colour-form choice (palette <=256 colours, grey/grey+alpha, RGB/RGBA, tRNS transparency key), per-row PNG filter search (minsum heuristic plus brute force with 32 KiB preceding context), zlib level 9 across several strategies/memLevels, emitting only IHDR/PLTE/tRNS/IDAT/IEND. Deterministic; no network; one 60 s wall budget across all 8 instances.
