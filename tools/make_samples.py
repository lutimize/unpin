"""Build the synthetic sample photos used by the demo and the tests.

Every sample is drawn here: no real photos, people, homes or accounts.
The location in the first sample is a public park (Busan Citizens Park), the names
and the parcel address are invented, and the "motion clip" is a placeholder block of bytes.

Run:  python -I tools/make_samples.py      (needs Pillow)
Writes samples/*.jpg|png and samples.js (the same files as base64 for the page).
"""
import base64
import io
import json
import os
import struct

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
OUT = os.path.join(APP, "samples")


def font(size, bold=False):
    for name in (["arialbd.ttf", "segoeuib.ttf"] if bold else ["arial.ttf", "segoeui.ttf"]):
        try:
            return ImageFont.truetype(name, size)
        except OSError:
            pass
    return ImageFont.load_default()


# ---------- TIFF / EXIF writer (little endian) ----------
ASCII, SHORT, LONG, RATIONAL, UNDEFINED, BYTE = 2, 3, 4, 5, 7, 1


def enc(typ, val):
    if typ == ASCII:
        return val.encode("utf-8") + b"\0", len(val.encode("utf-8")) + 1
    if typ == SHORT:
        v = val if isinstance(val, list) else [val]
        return b"".join(struct.pack("<H", x) for x in v), len(v)
    if typ == LONG:
        v = val if isinstance(val, list) else [val]
        return b"".join(struct.pack("<I", x) for x in v), len(v)
    if typ == RATIONAL:
        return b"".join(struct.pack("<II", n, d) for n, d in val), len(val)
    if typ in (UNDEFINED, BYTE):
        return bytes(val), len(val)
    raise ValueError(typ)


def ifd_size(entries):
    size = 2 + 12 * len(entries) + 4
    for tag, typ, val in entries:
        data, _ = enc(typ, val)
        if len(data) > 4:
            size += len(data) + (len(data) % 2)
    return size


def write_ifd(entries, offset, next_offset):
    entries = sorted(entries, key=lambda e: e[0])
    head = struct.pack("<H", len(entries))
    data_area = b""
    data_off = offset + 2 + 12 * len(entries) + 4
    for tag, typ, val in entries:
        data, count = enc(typ, val)
        if len(data) <= 4:
            head += struct.pack("<HHI", tag, typ, count) + data.ljust(4, b"\0")
        else:
            head += struct.pack("<HHII", tag, typ, count, data_off + len(data_area))
            data_area += data + (b"\0" if len(data) % 2 else b"")
    head += struct.pack("<I", next_offset)
    return head + data_area


def build_exif(ifd0, exif=None, gps=None, thumb=None):
    """Return an APP1 payload: b'Exif\\0\\0' + TIFF."""
    ifd0 = list(ifd0)
    if exif:
        ifd0.append((0x8769, LONG, 0))
    if gps:
        ifd0.append((0x8825, LONG, 0))
    off0 = 8
    off_exif = off0 + ifd_size(ifd0)
    off_gps = off_exif + (ifd_size(exif) if exif else 0)
    off_ifd1 = off_gps + (ifd_size(gps) if gps else 0)
    ifd1 = None
    if thumb:
        ifd1 = [(0x0103, SHORT, 6), (0x0201, LONG, 0), (0x0202, LONG, len(thumb))]
        off_thumb = off_ifd1 + ifd_size(ifd1)
        ifd1 = [(0x0103, SHORT, 6), (0x0201, LONG, off_thumb), (0x0202, LONG, len(thumb))]
    ifd0 = [(t, ty, (off_exif if t == 0x8769 else off_gps if t == 0x8825 else v)) for t, ty, v in ifd0]
    tiff = b"II*\0" + struct.pack("<I", off0)
    tiff += write_ifd(ifd0, off0, off_ifd1 if thumb else 0)
    if exif:
        tiff += write_ifd(exif, off_exif, 0)
    if gps:
        tiff += write_ifd(gps, off_gps, 0)
    if thumb:
        tiff += write_ifd(ifd1, off_ifd1, 0)
        tiff += thumb
    return b"Exif\0\0" + tiff


def dms(deg):
    d = int(deg)
    m_full = (deg - d) * 60
    m = int(m_full)
    s = round((m_full - m) * 60 * 10000)
    return [(d, 1), (m, 1), (s, 10000)]


def jpeg_bytes(img, quality=88):
    buf = io.BytesIO()
    img.convert("RGB").save(buf, "JPEG", quality=quality)
    return buf.getvalue()


def insert_segments(jpeg, segments):
    """Insert APPn segments right after SOI (and after Pillow's JFIF APP0)."""
    assert jpeg[:2] == b"\xff\xd8"
    pos = 2
    if jpeg[2:4] == b"\xff\xe0":
        pos = 4 + struct.unpack(">H", jpeg[4:6])[0]
    out = jpeg[:pos]
    for marker, payload in segments:
        out += bytes([0xFF, marker]) + struct.pack(">H", len(payload) + 2) + payload
    return out + jpeg[pos:]


def xmp_packet(body):
    return (b"http://ns.adobe.com/xap/1.0/\0" + (
        '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>'
        '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">'
        + body + '</rdf:RDF></x:xmpmeta><?xpacket end="w"?>').encode("utf-8"))


# ---------- scenes ----------
def scene_sneakers():
    """A listing photo: a pair of sneakers on a wooden floor (1200x900)."""
    W, H = 1200, 900
    im = Image.new("RGB", (W, H), (214, 196, 170))
    d = ImageDraw.Draw(im)
    for i in range(0, W, 150):  # floor boards
        d.rectangle([i, 0, i + 148, H], fill=(206 + (i // 150 % 2) * 10, 186 + (i // 150 % 3) * 6, 158))
        d.line([i, 0, i, H], fill=(170, 150, 122), width=3)
    d.rectangle([0, 0, W, 210], fill=(236, 232, 224))  # wall
    d.rectangle([0, 200, W, 214], fill=(250, 248, 244))  # skirting
    for k, x0 in enumerate((250, 640)):  # two shoes
        y0 = 470 + k * 40
        d.ellipse([x0 - 10, y0 + 120, x0 + 330, y0 + 200], fill=(150, 132, 108))  # shadow
        d.rounded_rectangle([x0, y0 + 40, x0 + 320, y0 + 170], radius=60, fill=(246, 246, 244), outline=(90, 90, 96), width=5)
        d.rounded_rectangle([x0 + 20, y0, x0 + 170, y0 + 120], radius=50, fill=(246, 246, 244), outline=(90, 90, 96), width=5)
        d.rectangle([x0, y0 + 150, x0 + 320, y0 + 172], fill=(52, 58, 72))  # sole
        for j in range(4):
            d.line([x0 + 60 + j * 22, y0 + 40, x0 + 90 + j * 22, y0 + 70], fill=(52, 58, 72), width=5)
        d.arc([x0 + 150, y0 + 70, x0 + 290, y0 + 150], 200, 340, fill=(60, 110, 160), width=12)
    d.text((40, 840), "SAMPLE PHOTO  -  synthetic image for the Unpin demo", font=font(26, True), fill=(90, 70, 50))
    return im


def scene_desk(full=True):
    """A desk lamp for sale. The full scene shows a parcel label; the posted version is cropped."""
    W, H = 1600, 1000
    im = Image.new("RGB", (W, H), (226, 222, 214))
    d = ImageDraw.Draw(im)
    d.rectangle([0, 620, W, H], fill=(150, 112, 78))  # desk
    d.rectangle([0, 600, W, 630], fill=(128, 94, 64))
    # lamp (the item for sale), left part of the scene
    d.ellipse([220, 560, 520, 640], fill=(40, 44, 52))
    d.line([370, 600, 330, 330], fill=(40, 44, 52), width=18)
    d.line([330, 330, 520, 230], fill=(40, 44, 52), width=18)
    d.polygon([(480, 170), (640, 260), (560, 330), (440, 250)], fill=(220, 120, 60))
    d.ellipse([560, 250, 640, 330], fill=(255, 236, 170))
    # parcel with a shipping label, right part of the scene
    d.rectangle([1020, 360, 1520, 640], fill=(196, 160, 112), outline=(120, 92, 60), width=6)
    d.rectangle([1080, 400, 1460, 600], fill=(252, 252, 250), outline=(80, 80, 80), width=3)
    lf = font(30, True)
    sf = font(26)
    d.text((1100, 415), "TO: Dana Seo", font=lf, fill=(20, 20, 20))
    d.text((1100, 465), "12 Sample-ro 34-gil, Apt 1203", font=sf, fill=(20, 20, 20))
    d.text((1100, 505), "Example-dong, Busan 48000", font=sf, fill=(20, 20, 20))
    d.text((1100, 545), "TEL 010-0000-0000 (fictional)", font=sf, fill=(20, 20, 20))
    d.text((40, 950), "SAMPLE PHOTO  -  synthetic image, invented name and address", font=font(26, True), fill=(250, 246, 236))
    return im


def scene_screenshot():
    W, H = 900, 600
    im = Image.new("RGB", (W, H), (247, 246, 243))
    d = ImageDraw.Draw(im)
    d.rectangle([40, 40, 860, 110], fill=(255, 255, 255), outline=(234, 234, 234), width=2)
    d.text((64, 60), "Bus 1003  -  next arrival in 4 min", font=font(30, True), fill=(47, 52, 55))
    for i in range(4):
        y = 140 + i * 100
        d.rectangle([40, y, 860, y + 80], fill=(255, 255, 255), outline=(234, 234, 234), width=2)
        d.text((64, y + 24), f"Stop {i + 1}   Sample Station {chr(65 + i)}", font=font(26), fill=(120, 119, 116))
    d.text((40, 560), "SAMPLE SCREENSHOT  -  synthetic", font=font(22, True), fill=(120, 119, 116))
    return im


def main():
    os.makedirs(OUT, exist_ok=True)
    files = {}

    # 1. Motion photo of sneakers for a marketplace listing: GPS, time, owner, serial, preview, clip.
    shown = scene_sneakers()
    stored = shown.rotate(90, expand=True)  # pixels stored sideways; Orientation 6 turns them upright
    thumb = jpeg_bytes(shown.resize((160, 120)), 80)
    lat, lon = 35.16856, 129.05771  # Busan Citizens Park (public place)
    app1 = build_exif(
        ifd0=[(0x010F, ASCII, "Google"), (0x0110, ASCII, "Pixel 8"), (0x0112, SHORT, 6),
              (0x0131, ASCII, "HDR+ 1.0.0 (sample)"), (0x0132, ASCII, "2026:11:17 07:42:15")],
        exif=[(0x9003, ASCII, "2026:11:17 07:42:15"), (0x9011, ASCII, "+09:00"),
              (0xA430, ASCII, "Dana Seo"), (0xA431, ASCII, "SAMPLE-0042-7731"),
              (0xA420, ASCII, "5a4d2e10c0ffee00sample0000000001")],
        gps=[(0x0000, BYTE, [2, 3, 0, 0]), (0x0001, ASCII, "N"), (0x0002, RATIONAL, dms(lat)),
             (0x0003, ASCII, "E"), (0x0004, RATIONAL, dms(lon)), (0x0005, BYTE, [0]),
             (0x0006, RATIONAL, [(31, 1)]), (0x001F, RATIONAL, [(8, 1)])],
        thumb=thumb,
    )
    xmp = xmp_packet(
        '<rdf:Description xmlns:GCamera="http://ns.google.com/photos/1.0/camera/" '
        'xmlns:Container="http://ns.google.com/photos/1.0/container/" GCamera:MotionPhoto="1" GCamera:MotionPhotoVersion="1">'
        '<Container:Directory><rdf:Seq><rdf:li rdf:parseType="Resource"/></rdf:Seq></Container:Directory></rdf:Description>')
    jpg = insert_segments(jpeg_bytes(stored), [(0xE1, app1), (0xE1, xmp)])
    clip = b"\0\0\0\x18ftypmp42\0\0\0\0mp42isom" + (b"SAMPLE MOTION CLIP PLACEHOLDER - NOT A REAL VIDEO. " * 600)
    files["PXL_20261117_074215123.MP.jpg"] = jpg + clip

    # 2. Cropped listing photo: no location, but the hidden preview still shows the parcel label.
    full = scene_desk()
    cropped = full.crop((0, 0, 900, 1000))
    app1 = build_exif(
        ifd0=[(0x010F, ASCII, "Samsung"), (0x0110, ASCII, "Galaxy A35"), (0x0131, ASCII, "Sample Photo Editor 2.1"),
              (0x0132, ASCII, "2026:11:20 21:05:40")],
        exif=[(0x9003, ASCII, "2026:11:20 21:03:12")],
        thumb=jpeg_bytes(full.resize((320, 200)), 85),
    )
    xmp = xmp_packet(
        '<rdf:Description xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/" '
        'xmp:CreatorTool="Sample Photo Editor 2.1"><xmpMM:History><rdf:Seq><rdf:li xmpMM:action="cropped"/></rdf:Seq></xmpMM:History></rdf:Description>')
    files["desk-lamp-listing.jpg"] = insert_segments(jpeg_bytes(cropped), [(0xE1, app1), (0xE1, xmp)])

    # 3. A screenshot with nothing hidden in it (the "nothing to remove" case).
    buf = io.BytesIO()
    scene_screenshot().save(buf, "PNG", optimize=True)
    files["bus-times-screenshot.png"] = buf.getvalue()

    # 4. A damaged download: the first sample cut off halfway through the picture data.
    files["damaged-download.jpg"] = files["PXL_20261117_074215123.MP.jpg"][: len(jpg) // 2]

    for name, data in files.items():
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(data)
        print(name, len(data))

    notes = {
        "PXL_20261117_074215123.MP.jpg": "Motion photo of sneakers for a resale listing: location, time, owner name, serial number, hidden preview and a clip after the picture.",
        "desk-lamp-listing.jpg": "Cropped listing photo with location turned off. The hidden preview still shows the uncropped scene with a parcel label.",
        "bus-times-screenshot.png": "A screenshot with nothing hidden in it.",
        "damaged-download.jpg": "A photo cut off during download. Unpin should refuse it safely.",
    }
    order = list(files)
    js = "/* Generated by tools/make_samples.py. Synthetic sample photos (no real people, places of residence or accounts). */\n"
    js += "window.UNPIN_SAMPLES = " + json.dumps(
        [{"name": n, "note": notes[n], "b64": base64.b64encode(files[n]).decode()} for n in order], indent=0) + ";\n"
    with open(os.path.join(APP, "samples.js"), "w", encoding="utf-8", newline="\n") as f:
        f.write(js)
    print("samples.js", len(js))


if __name__ == "__main__":
    main()
