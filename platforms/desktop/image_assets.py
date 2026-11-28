"""uVM embedded RGBA images. Project license not yet selected."""

import base64
import binascii
import struct
import zlib


MAX_ASSETS = 128
MAX_IMAGE_SIDE = 1024
MAX_ASSET_BYTES = 4 * 1024 * 1024
MAX_RENDER_BYTES = 16 * 1024 * 1024
IMAGE_STYLES = {"width", "height", "backgroundColor"}
IMAGE_FITS = {"contain", "cover", "stretch"}


def validate_manifest(records):
    """Return normalized metadata before allocating or decoding image data."""
    if not isinstance(records, list) or len(records) > MAX_ASSETS:
        raise ValueError("Invalid embedded image manifest")
    result = []
    total = 0
    for identifier, record in enumerate(records):
        if not isinstance(record, dict):
            raise ValueError("Invalid embedded image record")
        if type(record.get("id")) is not int or record["id"] != identifier or record.get("kind") != "rgba8":
            raise ValueError("Invalid embedded image ID or pixel format")
        width, height, length = (record.get(key) for key in ("width", "height", "byteLength"))
        if any(type(side) is not int or not 1 <= side <= MAX_IMAGE_SIDE for side in (width, height)):
            raise ValueError("Embedded image dimensions must be 1–1024 pixels")
        if type(length) is not int or length != width * height * 4:
            raise ValueError("Embedded image byte length does not match dimensions")
        total += length
        if total > MAX_ASSET_BYTES:
            raise ValueError("Embedded images exceed 4 MiB")
        result.append({"id": identifier, "kind": "rgba8", "width": width, "height": height, "byteLength": length})
    return result


def decode_assets(reply, manifest):
    if not isinstance(reply, dict) or reply.get("type") != "assets":
        raise ValueError("Runtime did not return embedded image data")
    records = reply.get("assets")
    if validate_manifest(records) != manifest:
        raise ValueError("Embedded image data does not match package metadata")
    assets = {}
    for record, metadata in zip(records, manifest):
        encoded = record.get("data")
        expected = metadata["byteLength"]
        if not isinstance(encoded, str) or len(encoded) != 4 * ((expected + 2) // 3):
            raise ValueError("Invalid embedded image base64 length")
        try:
            pixels = base64.b64decode(encoded, validate=True)
        except (ValueError, binascii.Error) as error:
            raise ValueError("Invalid embedded image base64 data") from error
        if len(pixels) != expected or base64.b64encode(pixels).decode("ascii") != encoded:
            raise ValueError("Invalid embedded image pixel data")
        assets[metadata["id"]] = {**metadata, "pixels": pixels}
    return assets


def image_size(asset, style):
    if set(style) - IMAGE_STYLES:
        raise ValueError("Image styles support only width, height and backgroundColor")
    width, height = style.get("width"), style.get("height")
    for side in (width, height):
        if side is not None and (type(side) is not int or not 1 <= side <= MAX_IMAGE_SIDE):
            raise ValueError("Image dimensions must be integer pixels between 1 and 1024")
    if width is None and height is None:
        width, height = asset["width"], asset["height"]
    elif width is None:
        width = max(1, (height * asset["width"] * 2 + asset["height"]) // (asset["height"] * 2))
    elif height is None:
        height = max(1, (width * asset["height"] * 2 + asset["width"]) // (asset["width"] * 2))
    if width > MAX_IMAGE_SIDE or height > MAX_IMAGE_SIDE:
        raise ValueError("Inferred Image dimensions exceed 1024 pixels; set both dimensions")
    return width, height


def rasterize(asset, width, height, fit):
    """Fit straight-alpha RGBA pixels in a fixed box using nearest neighbors."""
    if fit not in IMAGE_FITS or not 1 <= width <= MAX_IMAGE_SIDE or not 1 <= height <= MAX_IMAGE_SIDE:
        raise ValueError("Invalid Image fit or dimensions")
    source_width, source_height = asset["width"], asset["height"]
    pixels = asset["pixels"]
    if (width, height) == (source_width, source_height):
        return pixels
    if fit == "stretch":
        scaled_width, scaled_height = width, height
    else:
        scale = (min if fit == "contain" else max)(width / source_width, height / source_height)
        scaled_width = max(1, int(source_width * scale + 0.5))
        scaled_height = max(1, int(source_height * scale + 0.5))
    left, top = (width - scaled_width) // 2, (height - scaled_height) // 2
    start_x, end_x = max(0, left), min(width, left + scaled_width)
    start_y, end_y = max(0, top), min(height, top + scaled_height)
    columns = [min(source_width - 1, (x - left) * source_width // scaled_width) * 4 for x in range(start_x, end_x)]
    output = bytearray(width * height * 4)
    # Build each source row once per destination run; repeated rows are common
    # when showing small icons. No oversized intermediate cover image is made.
    previous_y, row = None, b""
    for y in range(start_y, end_y):
        source_y = min(source_height - 1, (y - top) * source_height // scaled_height)
        if source_y != previous_y:
            offset = source_y * source_width * 4
            row = b"".join(pixels[offset + x:offset + x + 4] for x in columns)
            previous_y = source_y
        offset = (y * width + start_x) * 4
        output[offset:offset + len(row)] = row
    return bytes(output)


def png_for_tk(pixels, width, height):
    """Encode only validated, bounded RGBA bytes for Tk's native photo API."""
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    stride = width * 4
    rows = b"".join(b"\x00" + pixels[y * stride:(y + 1) * stride] for y in range(height))
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header) + chunk(b"IDAT", zlib.compress(rows)) + chunk(b"IEND", b"")
