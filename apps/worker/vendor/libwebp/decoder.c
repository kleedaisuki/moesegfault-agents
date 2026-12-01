#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <webp/decode.h>
#include <webp/demux.h>

static int width;
static int height;
static int channels;

uint8_t* decode_image(const uint8_t* bytes, size_t length) {
  WebPData source = {bytes, length};
  WebPAnimDecoderOptions options;
  WebPAnimInfo info;
  WebPBitstreamFeatures features;
  uint8_t* frame;
  int timestamp;
  width = height = channels = 0;
  if (WebPGetFeatures(bytes, length, &features) != VP8_STATUS_OK ||
      !WebPAnimDecoderOptionsInit(&options)) return NULL;
  const int components = features.has_alpha ? 4 : 3;
  if (features.width <= 0 || features.height <= 0 || features.width > 8192 ||
      features.height > 8192 || (size_t)features.width * features.height >
      (16 * 1024 * 1024) / components) return NULL;
  if (!features.has_animation) {
    uint8_t* result = components == 4 ?
        WebPDecodeRGBA(bytes, length, &width, &height) :
        WebPDecodeRGB(bytes, length, &width, &height);
    if (result) channels = components;
    return result;
  }
  options.color_mode = MODE_RGBA;
  WebPAnimDecoder* decoder = WebPAnimDecoderNew(&source, &options);
  if (!decoder) return NULL;
  if (!WebPAnimDecoderGetInfo(decoder, &info) || !info.canvas_width ||
      !info.canvas_height || info.canvas_width > 8192 || info.canvas_height > 8192) {
    WebPAnimDecoderDelete(decoder);
    return NULL;
  }
  const size_t count = (size_t)info.canvas_width * info.canvas_height;
  if (count > (16 * 1024 * 1024) / components ||
      !WebPAnimDecoderGetNext(decoder, &frame, &timestamp)) {
    WebPAnimDecoderDelete(decoder);
    return NULL;
  }
  uint8_t* result = malloc(count * components);
  if (result) {
    if (components == 4) memcpy(result, frame, count * 4);
    else for (size_t index = 0; index < count; ++index)
      memcpy(result + index * 3, frame + index * 4, 3);
    width = info.canvas_width;
    height = info.canvas_height;
    channels = components;
  }
  WebPAnimDecoderDelete(decoder);
  return result;
}

int image_width(void) { return width; }
int image_height(void) { return height; }
int image_channels(void) { return channels; }
