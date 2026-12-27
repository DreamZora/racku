/*
 * thumb.c: thumbnails of PPM images.
 *
 *   int thumb(const unsigned char *image, int length, int size, unsigned char *out, int capacity);
 *
 *   image, length   a binary PPM image, which starts with P6, and its length in bytes
 *   size            the most pixels of the thumbnail's width, and of its height
 *   out, capacity   where the thumbnail goes, a binary PPM image too, and how many bytes fit there;
 *                   size * size * 3 + 32 bytes always do
 *
 * It returns the thumbnail's length in bytes, or -1 when image isn't a binary PPM image, or when
 * the thumbnail doesn't fit.
 *
 * It includes no header and needs no other library.
 */

static int number(const unsigned char *image, int length, int *at) {
  int value = 0;
  int digits = 0;
  while (*at < length && (image[*at] == ' ' || (image[*at] >= '\t' && image[*at] <= '\r'))) (*at)++;
  while (*at < length && image[*at] >= '0' && image[*at] <= '9') {
    value = value * 10 + (image[*at] - '0');
    digits++;
    (*at)++;
  }
  return digits == 0 ? -1 : value;
}

static int put(unsigned char *out, int at, int value, char after) {
  char digits[12];
  int count = 0;
  do {
    digits[count++] = (char)('0' + value % 10);
    value /= 10;
  } while (value > 0);
  while (count > 0) out[at++] = (unsigned char)digits[--count];
  out[at++] = (unsigned char)after;
  return at;
}

int thumb(const unsigned char *image, int length, int size, unsigned char *out, int capacity) {
  static unsigned char full[256];
  const unsigned char *levels = 0;
  int at = 2, step = 1, end = 0;
  int width, height, most, wide, high, x, y, channel;

  if (length < 2 || image[0] != 'P' || image[1] != '6') return -1;
  width = number(image, length, &at);
  height = number(image, length, &at);
  most = number(image, length, &at);
  if (width < 0 || height < 0 || most < 1) return -1;
  at++;
  if (length - at < width * height * 3) return -1;

  if (most == 255) {
    for (x = 0; x < 256; x++) full[x] = (unsigned char)x;
    levels = full;
  }

  /* Every step-th pixel of every step-th row, so that the longer side fits. */
  while (step * size < (width > height ? width : height)) step *= 2;
  wide = (width + step - 1) / step;
  high = (height + step - 1) / step;
  if (wide == 0 || high == 0 || capacity < wide * high * 3 + 32) return -1;

  out[end++] = 'P';
  out[end++] = '6';
  out[end++] = '\n';
  end = put(out, end, wide, ' ');
  end = put(out, end, high, '\n');
  end = put(out, end, 255, '\n');
  for (y = 0; y < high; y++) {
    for (x = 0; x < wide; x++) {
      const unsigned char *pixel = image + at + ((long)y * step * width + (long)x * step) * 3;
      for (channel = 0; channel < 3; channel++) out[end++] = levels[pixel[channel]];
    }
  }
  return end;
}
