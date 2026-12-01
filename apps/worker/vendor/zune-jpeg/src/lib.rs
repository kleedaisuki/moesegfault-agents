use std::{mem, slice};
use zune_core::{bytestream::ZCursor, colorspace::ColorSpace, options::DecoderOptions};
use zune_jpeg::JpegDecoder;

const MAX_INPUT: usize = 16 * 1024 * 1024;
const MAX_OUTPUT: usize = 16 * 1024 * 1024;
static mut WIDTH: u32 = 0;
static mut HEIGHT: u32 = 0;
static mut CHANNELS: u32 = 0;

#[unsafe(no_mangle)]
pub extern "C" fn jpeg_alloc(length: usize) -> *mut u8 {
    if length == 0 || length > MAX_INPUT { return std::ptr::null_mut(); }
    let mut bytes = Vec::new();
    if bytes.try_reserve_exact(length).is_err() { return std::ptr::null_mut(); }
    bytes.resize(length, 0);
    let mut allocation = bytes.into_boxed_slice();
    let pointer = allocation.as_mut_ptr();
    mem::forget(allocation);
    pointer
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn jpeg_free(pointer: *mut u8, length: usize) {
    if !pointer.is_null() && length != 0 {
        unsafe { drop(Box::from_raw(slice::from_raw_parts_mut(pointer, length))); }
    }
}

#[unsafe(no_mangle)]
pub unsafe extern "C" fn jpeg_decode(pointer: *const u8, length: usize) -> *mut u8 {
    unsafe { WIDTH = 0; HEIGHT = 0; CHANNELS = 0; }
    if pointer.is_null() || length == 0 || length > MAX_INPUT { return std::ptr::null_mut(); }
    let input = unsafe { slice::from_raw_parts(pointer, length) };
    let options = DecoderOptions::default().set_strict_mode(false).set_max_width(8192).set_max_height(8192);
    let mut decoder = JpegDecoder::new_with_options(ZCursor::new(input), options);
    if decoder.decode_headers().is_err() { return std::ptr::null_mut(); }
    let (width, height) = match decoder.dimensions() { Some(value) => value, None => return std::ptr::null_mut() };
    let colorspace = match decoder.input_colorspace() {
        Some(value @ (ColorSpace::RGB | ColorSpace::RGBA | ColorSpace::Luma | ColorSpace::LumaA)) => value,
        Some(_) => ColorSpace::RGB,
        None => return std::ptr::null_mut(),
    };
    let channels = colorspace.num_components();
    let size = match width.checked_mul(height).and_then(|pixels| pixels.checked_mul(channels)) {
        Some(value) if value > 0 && value <= MAX_OUTPUT => value,
        _ => return std::ptr::null_mut(),
    };
    decoder.set_options(decoder.options().jpeg_set_out_colorspace(colorspace));
    let mut output = vec![0; size].into_boxed_slice();
    if decoder.decode_into(&mut output).is_err() { return std::ptr::null_mut(); }
    unsafe { WIDTH = width as u32; HEIGHT = height as u32; CHANNELS = channels as u32; }
    let pointer = output.as_mut_ptr();
    mem::forget(output);
    pointer
}

#[unsafe(no_mangle)]
pub extern "C" fn jpeg_width() -> u32 { unsafe { WIDTH } }
#[unsafe(no_mangle)]
pub extern "C" fn jpeg_height() -> u32 { unsafe { HEIGHT } }
#[unsafe(no_mangle)]
pub extern "C" fn jpeg_channels() -> u32 { unsafe { CHANNELS } }
