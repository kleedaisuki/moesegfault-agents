# Native media normalization

`apps/worker/src/media.ts` owns low-detail media normalization, f32 image-rs
Triangle resize, EXIF orientation, and PNG output. Images no larger than 512px
retain their original bytes. The application is TypeScript; isolated pinned
libwebp and Zune JPEG static codecs provide only raster decoding.

## JPEG fidelity and measured trade-off

The previous `jpeg-js` 0.4.4 path differed from the archived image-rs 0.25.10
oracle by up to two channel levels for RGB JPEG and one for grayscale. The
replacement pins the archived dependency versions, zune-jpeg 0.5.15 and
zune-core 0.5.3, using the same non-strict/output-color-space options. This removes
the decoder algorithm discrepancy rather than compensating downstream.

`node --test tests/worker-typescript/media.test.mjs` now requires zero raster
error for every corpus case: 9 JPEGs (all 8 EXIF orientations and grayscale),
6 PNG variants, GIF and 7 WebP variants, plus unchanged small-media pass-through.
The 25 test assertions pass in real workerd. This establishes the corpus result,
not a proof about every possible malformed JPEG. Fixtures retain the archived
image-rs reference PNGs; JPEG tolerances in the manifest and generator are zero.

Measurements on the same development host (Node 26.13.0, existing 640x321 RGB and
640x321 grayscale fixtures):

| Path | RGB decode | Grayscale decode |
| --- | ---: | ---: |
| jpeg-js, 8 warm-ups + 40 iterations | 58.86 ms | 15.99 ms |
| Zune WASM, same allocations/copies/iterations | 11.37 ms | 2.55 ms |

A full workerd normalization run, including transport, resize and PNG encode,
measured RGB orientation cases 277–320ms before and 215–284ms after; grayscale
105ms before and 57ms after. These are single-run latency observations, not
controlled percentile claims. Resize/PNG work remains unchanged.

The isolated media fixture's bundled JS shrank from 269,282 to 203,429 bytes
(53,959 to 41,770 gzip bytes, Node zlib defaults). The JPEG WASM adds 188,108 bytes
(61,600 gzip bytes), so combined uncompressed size grows 122,255 bytes and gzip
size grows 49,411 bytes. Existing WebP/static assets are unchanged. The measured
CPU improvement and exact JPEG pixels justify this bounded size trade-off.

Rebuild instructions, dependency boundary, licenses and pinned artifact hashes
live in `apps/worker/vendor/zune-jpeg/`. `scripts/build-jpeg-codec.py` is the typed
Python reproducible builder; `--check` needs no compiler or network.
