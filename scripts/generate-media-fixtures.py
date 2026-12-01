"""Generate deterministic media inputs and the archived image-rs normalization oracle."""
from __future__ import annotations

import array
import json
from pathlib import Path
import subprocess
from typing import Any

from PIL import Image

ROOT: Path = Path(__file__).resolve().parents[1]
OUTPUT: Path = ROOT / "tests/fixtures/media"
REFERENCE: Path = ROOT / ".temp/media/reference"
WIDTH: int = 640
HEIGHT: int = 321
RUST: str = r'''
use image::{ImageDecoder, ImageFormat, ImageReader, imageops::FilterType};
use std::{fs,io::Cursor,path::Path};
fn main() -> Result<(),Box<dyn std::error::Error>> {
    let arguments:Vec<_>=std::env::args().collect();
    for entry in fs::read_dir(&arguments[1])? {
        let path=entry?.path(); if !path.is_file() || path.extension().is_some_and(|value|value=="json") { continue; }
        let bytes=fs::read(&path)?;
        let reader=ImageReader::new(Cursor::new(bytes)).with_guessed_format()?;
        let mut decoder=reader.into_decoder()?;
        let orientation=decoder.orientation()?;
        let decoded=image::DynamicImage::from_decoder(decoder)?;
        let mut resized=decoded.resize(512,512,FilterType::Triangle);
        resized.apply_orientation(orientation);
        let output=Path::new(&arguments[2]).join(format!("{}.png",path.file_name().unwrap().to_string_lossy()));
        resized.save_with_format(output,ImageFormat::Png)?;
    }
    Ok(())
}
'''


def fixtures() -> list[dict[str, Any]]:
    OUTPUT.mkdir(parents=True, exist_ok=True)
    rgb: Image.Image = Image.new("RGB", (WIDTH, HEIGHT))
    rgb.putdata([((x * 7 + y * 3) % 256, (x * 13 + y * 5) % 256, (x + y * 11) % 256)
                 for y in range(HEIGHT) for x in range(WIDTH)])
    rgba: Image.Image = Image.new("RGBA", (WIDTH, HEIGHT))
    rgba.putdata([(*rgb.getpixel((x, y)), (x * 3 + y * 7) % 256)
                  for y in range(HEIGHT) for x in range(WIDTH)])
    records: list[dict[str, Any]] = []

    def save(image: Image.Image, name: str, mime: str, *, tolerance: int = 0, **options: Any) -> None:
        image.save(OUTPUT / name, **options)
        records.append({"input": name, "mime": mime, "reference": f"reference/{name}.png", "max_difference": tolerance})

    save(rgb, "rgb.png", "image/png")
    save(rgba, "rgba.png", "image/png")
    gray: Image.Image = Image.new("L", (WIDTH, HEIGHT))
    gray.putdata([(x * 7 + y * 3) % 256 for y in range(HEIGHT) for x in range(WIDTH)])
    save(gray, "gray.png", "image/png")
    samples: array.array[int] = array.array("H", [(x * 173 + y * 257) % 65536 for y in range(HEIGHT) for x in range(WIDTH)])
    gray16: Image.Image = Image.frombytes("I;16", (WIDTH, HEIGHT), samples.tobytes())
    save(gray16, "gray16.png", "image/png")
    palette: Image.Image = Image.new("P", (WIDTH, HEIGHT))
    palette.putdata([(x // 13 + y // 17) % 256 for y in range(HEIGHT) for x in range(WIDTH)])
    palette.putpalette([component for value in range(256) for component in ((value * 5) % 256, (value * 7) % 256, (value * 11) % 256)])
    save(palette, "palette.png", "image/png", transparency=bytes(range(256)))
    save(gray.convert("1"), "gray1.png", "image/png")
    for orientation in (1, 2, 3, 4, 5, 6, 7, 8):
        exif: Image.Exif = Image.Exif()
        exif[274] = orientation
        save(rgb, f"orientation-{orientation}.jpg", "image/jpeg", tolerance=0, quality=88, subsampling=0, exif=exif)
    save(gray, "gray.jpg", "image/jpeg", tolerance=0, quality=88)
    save(palette, "palette.gif", "image/gif", transparency=0)
    for alpha in (False, True):
        for lossless in (False, True):
            save(rgba if alpha else rgb, f"{'alpha' if alpha else 'rgb'}-{'lossless' if lossless else 'lossy'}.webp", "image/webp", tolerance=0, lossless=lossless, quality=73)
    frames: list[Image.Image] = [Image.new("RGBA", (WIDTH, HEIGHT), (255, 0, 0, 255)), Image.new("RGBA", (WIDTH, HEIGHT), (0, 255, 0, 128))]
    for lossless in (False, True):
        save(frames[0], f"animated-{'lossless' if lossless else 'lossy'}.webp", "image/webp", tolerance=0, lossless=lossless, save_all=True, append_images=frames[1:], duration=[200, 200])
    exif = Image.Exif()
    exif[274] = 6
    save(rgb, "orientation.webp", "image/webp", lossless=True, exif=exif)
    return records


def main() -> None:
    records: list[dict[str, Any]] = fixtures()
    (REFERENCE / "src").mkdir(parents=True, exist_ok=True)
    (OUTPUT / "reference").mkdir(exist_ok=True)
    (REFERENCE / "Cargo.toml").write_text('[package]\nname="media-reference"\nversion="0.0.0"\nedition="2024"\n[workspace]\n[dependencies]\nimage={version="=0.25.10",default-features=false,features=["png","jpeg","gif","webp"]}\n', encoding="utf-8")
    (REFERENCE / "src/main.rs").write_text(RUST, encoding="utf-8")
    subprocess.run(["cargo", "+stable", "run", "--release", "--manifest-path", str(REFERENCE / "Cargo.toml"), "--", str(OUTPUT), str(OUTPUT / "reference")], cwd=ROOT, check=True)
    for path in (OUTPUT / "reference").glob("*.png"):
        with Image.open(path) as image:
            image.save(path, optimize=True, compress_level=9)
    (OUTPUT / "manifest.json").write_text(json.dumps({"oracle": "image-rs 0.25.10 Triangle + EXIF after resize", "fixtures": records}, indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    main()
