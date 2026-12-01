# Decoder-only libwebp 1.6.0

`decoder.wasm` is a standalone image codec built from Google's upstream libwebp
1.6.0 and the small `decoder.c` ABI wrapper here. It contains no application,
agent, account, inference, persistence, or other archived backend logic. Only
WebP decoding, first animated-frame composition, and allocation are exported.

The TypeScript Worker statically imports this compiled module. Its only import
is `env.emscripten_notify_memory_growth`, a notification no-op; it has no WASI,
filesystem, network, generated JavaScript, dynamic evaluation, or runtime
compilation dependency. The Wasm instance is initialized lazily and its scratch
allocations are freed after each synchronous decode. PNG/JPEG/GIF decoding,
Triangle resizing, EXIF handling, and output PNG encoding remain JavaScript or
TypeScript. Existing 8192-pixel edge and 16-MiB native-channel decode limits apply.

`manifest.json` records the upstream tarball SHA-256, toolchain revision, wrapper
hash, and generated binary hash. Rebuild with:

```sh
python3 scripts/build-webp-codec.py
python3 scripts/build-webp-codec.py --check
```

The build script downloads verified sources and pinned Emscripten 3.1.69 into the
project's `.temp` directory. An existing checkout can be supplied with `--emsdk`.
Normal Worker builds use the checked-in module and need no C toolchain, Rust,
Python codec builder, or upstream network access. The artifact was reproduced
byte-identically from the pinned recipe. Upstream's BSD license and additional
patent grant are preserved in `COPYING` and `PATENTS`.

## Compatibility and measurements

The source behavior is the archived `image` 0.25.10 low-detail compactor:
resize stored pixels into a 512-by-512 box using the Triangle filter with f32
weights/accumulation, then apply EXIF orientation to the small raster. The native
Worker tests use that exact Rust library only as an offline fixture generator;
production never loads it.

`tests/worker-typescript/media.test.mjs` exercises real workerd imports and PNG,
JPEG, GIF, and WebP images, including grayscale 1/8/16-bit PNG, transparency,
palettes, all eight JPEG EXIF orientations, WebP lossless/lossy alpha, animated
first frames, and WebP EXIF. PNG, GIF and every WebP fixture are pixel-exact after
normalization. JPEG decoder rounding differs by at most 2/255 per color channel
(mean 0.444/255 in the patterned corpus); grayscale differs by at most 1/255.
Dimensions and orientation are exact. Test tolerances record these measured
codec differences rather than treating the JPEG decoders as bit-identical.

For the 640-by-321 corpus, measured workerd round trips including TypeScript
sampling, PNG encoding, fixture transport, and assertion-side decode were about
60–690 ms (first PNG cold); JPEG cases about 247–313 ms and WebP cases about
86–287 ms. These are fixture round-trip observations, not a claimed benchmark
against a live Rust Worker. Isolated native-Node libwebp decoding took 11–48 ms,
with all six WebP variants bit-exact against Pillow/libwebp 1.6.0.

Two rejected alternatives informed the implementation: current jSquash and
Discourse WebP wrappers both bundled libwebp 1.1.0; a pure-TypeScript WebP package
failed ordinary lossless fixtures. `fast-png` 8.0.0 also truncated a valid 256-KiB
IDAT stream to 128 KiB in its streaming inflater, so the Worker pins 7.0.1's pako
path, which decoded the full original corpus.
