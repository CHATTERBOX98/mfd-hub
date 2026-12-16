"""MFD Hub - map pictures for the MAP page (RMWS v0.14 map capture).

RMWS (!RMWS mapcapture, or the game started with -rmwsMapCapture) saves screenshots of a world's map in
  <game profile>/RMWS/mapcapture/<map key>/  : t_<col>_<row>.bmp and capture.txt (world area of each shot).
build() stitches them into one picture and cuts it into 512 x 512 PNG tiles at several zoom levels:
  <maps dir>/<map key>/meta.json  and  <maps dir>/<map key>/<level>/<col>_<row>.png
Level 0 is the capture's own scale (1 m per pixel, 2 m on maps over 8 km); each next level halves it.
Pixel (u, v) of level L covers world x = ox + u * mpp, z = oz + sz - v * mpp (v grows southwards), mpp = mpp0 * 2^L.

Standard library only (no Pillow), so it runs wherever the hub runs.
"""

import json
import math
import os
import struct
import zlib

TILE = 512
VERSION = 1


def default_capture_root():
    """<Documents>/My Games/ArmaReforger/profile/RMWS/mapcapture (Documents found the Windows way when possible)."""
    docs = None
    if os.name == "nt":
        try:
            import ctypes
            from ctypes import wintypes
            buf = ctypes.create_unicode_buffer(wintypes.MAX_PATH)
            # CSIDL_PERSONAL = 5 (Documents, follows OneDrive / moved folders)
            if ctypes.windll.shell32.SHGetFolderPathW(None, 5, None, 0, buf) == 0:
                docs = buf.value
        except Exception:
            docs = None
    if not docs:
        docs = os.path.join(os.path.expanduser("~"), "Documents")
    return os.path.join(docs, "My Games", "ArmaReforger", "profile", "RMWS", "mapcapture")


def safe_key(key):
    return "".join(ch for ch in str(key) if ch.isalnum() or ch in "_-")[:120]


# ---------------------------------------------------------------- reading the capture

def read_capture(folder):
    info = {"shots": []}
    path = os.path.join(folder, "capture.txt")
    with open(path, "r", encoding="utf-8", errors="replace") as f:
        for line in f:
            p = line.split()
            if not p:
                continue
            if p[0] == "key":
                info["key"] = p[1]
            elif p[0] == "size":
                info["sx"], info["sz"] = float(p[1]), float(p[2])
            elif p[0] == "offset":
                info["ox"], info["oz"] = float(p[1]), float(p[2])
            elif p[0] == "mpp":
                info["mpp"] = float(p[1])
            elif p[0] == "shot" and len(p) >= 10:
                info["shots"].append({"file": p[1], "x0": int(p[2]), "y0": int(p[3]), "x1": int(p[4]), "y1": int(p[5]),
                                      "wx0": float(p[6]), "wz0": float(p[7]), "wx1": float(p[8]), "wz1": float(p[9])})
            elif p[0] == "done":
                info["done"] = True
    return info


def capture_complete(folder):
    try:
        info = read_capture(folder)
    except OSError:
        return False
    return bool(info.get("done")) and bool(info["shots"])


def shot_path(folder, name):
    p = os.path.join(folder, name)
    if os.path.exists(p):
        return p
    if os.path.exists(p + ".bmp"):               # older captures were saved as t_0_0.bmp.bmp
        return p + ".bmp"
    return None


class Bmp:
    """Uncompressed 24 / 32-bit BMP, rows read on demand (top row = 0)."""

    def __init__(self, path):
        self.f = open(path, "rb")
        head = self.f.read(54)
        if head[:2] != b"BM":
            raise ValueError("not a BMP: %s" % path)
        self.data_off = struct.unpack_from("<I", head, 10)[0]
        self.w, h, _, self.bpp, comp = struct.unpack_from("<iiHHI", head, 18)
        if comp not in (0, 3) or self.bpp not in (24, 32):
            raise ValueError("unsupported BMP %s (bpp %d, compression %d)" % (path, self.bpp, comp))
        self.bottom_up = h > 0
        self.h = abs(h)
        self.bytes_pp = self.bpp // 8
        self.stride = (self.w * self.bytes_pp + 3) & ~3

    def row_bgr(self, y):
        """Row y (0 = top) as BGR bytes."""
        fy = self.h - 1 - y if self.bottom_up else y
        self.f.seek(self.data_off + fy * self.stride)
        raw = self.f.read(self.w * self.bytes_pp)
        if self.bytes_pp == 3:
            return raw
        out = bytearray(self.w * 3)
        out[0::3] = raw[0::4]
        out[1::3] = raw[1::4]
        out[2::3] = raw[2::4]
        return bytes(out)

    def close(self):
        self.f.close()


# ---------------------------------------------------------------- image helpers (RGB / BGR byte rows)

def avg_bytes(a, b):
    """Per-byte floor average of two equal-length byte strings, done on big integers (fast in pure Python)."""
    n = len(a)
    ia = int.from_bytes(a, "little")
    ib = int.from_bytes(b, "little")
    mask = int.from_bytes(b"\xfe" * n, "little")
    return ((ia & ib) + (((ia ^ ib) & mask) >> 1)).to_bytes(n, "little")


def half_row(row, w):
    """Pixels 0,2,4.. averaged with 1,3,5.. (w even)."""
    h = w // 2
    e = bytearray(h * 3)
    o = bytearray(h * 3)
    for c in range(3):
        e[c::3] = row[c:h * 6:6]
        o[c::3] = row[3 + c:h * 6:6]
    return avg_bytes(bytes(e), bytes(o))


def png_bytes(rows, w, h):
    """RGB rows (bytes, length w*3) -> PNG file bytes (filter 0)."""
    raw = bytearray()
    for r in rows:
        raw += b"\x00"
        raw += r
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) +
            chunk(b"IDAT", zlib.compress(bytes(raw), 6)) + chunk(b"IEND", b""))


def bgr_to_rgb(row):
    r = bytearray(row)
    r[0::3], r[2::3] = row[2::3], row[0::3]
    return r


# ---------------------------------------------------------------- build

def build(capture_folder, maps_root, log=print):
    """Stitch one capture into <maps_root>/<key>/. Returns the meta dict, or None."""
    info = read_capture(capture_folder)
    if not info.get("done") or not info["shots"]:
        log("map %s: capture not finished" % capture_folder)
        return None

    key = safe_key(info.get("key") or os.path.basename(capture_folder.rstrip("/\\")))
    mpp = info.get("mpp", 1.0) or 1.0
    sx, sz = info["sx"], info["sz"]
    ox, oz = info.get("ox", 0.0), info.get("oz", 0.0)
    W = int(math.ceil(sx / mpp))
    H = int(math.ceil(sz / mpp))
    W += W % 2
    H += H % 2
    log("map %s: stitching %d shots into %d x %d (%g m per pixel)" % (key, len(info["shots"]), W, H, mpp))

    canvas = [None] * H                          # BGR rows, filled from the shots
    blank = bytes(W * 3)

    for shot in info["shots"]:
        path = shot_path(capture_folder, shot["file"])
        if not path:
            log("map %s: %s missing" % (key, shot["file"]))
            continue
        bmp = Bmp(path)
        try:
            # destination rectangle in canvas pixels
            u0 = (shot["wx0"] - ox) / mpp
            u1 = (shot["wx1"] - ox) / mpp
            v0 = (oz + sz - shot["wz0"]) / mpp
            v1 = (oz + sz - shot["wz1"]) / mpp
            if u1 <= u0 or v1 <= v0:
                continue
            sxs = (shot["x1"] - shot["x0"]) / (u1 - u0)    # screen px per canvas px
            sys_ = (shot["y1"] - shot["y0"]) / (v1 - v0)
            cu0, cu1 = max(0, int(math.ceil(u0))), min(W, int(math.floor(u1)))
            cv0, cv1 = max(0, int(math.ceil(v0))), min(H, int(math.floor(v1)))
            if cu1 <= cu0 or cv1 <= cv0:
                continue
            same_scale = abs(sxs - 1) < 0.002
            if not same_scale:
                cols = [min(bmp.w - 1, int(shot["x0"] + (u - u0) * sxs)) for u in range(cu0, cu1)]
            for v in range(cv0, cv1):
                y = int(shot["y0"] + (v - v0) * sys_)
                if y < 0 or y >= bmp.h:
                    continue
                src = bmp.row_bgr(y)
                if same_scale:
                    xs = int(round(shot["x0"] + (cu0 - u0)))
                    xs = max(0, min(bmp.w - (cu1 - cu0), xs))
                    piece = src[xs * 3:(xs + cu1 - cu0) * 3]
                else:
                    piece = bytearray((cu1 - cu0) * 3)
                    for i, x in enumerate(cols):
                        piece[i * 3:i * 3 + 3] = src[x * 3:x * 3 + 3]
                row = canvas[v]
                if row is None:
                    row = canvas[v] = bytearray(blank)
                row[cu0 * 3:cu1 * 3] = piece
        finally:
            bmp.close()

    for v in range(H):
        canvas[v] = bgr_to_rgb(canvas[v] if canvas[v] is not None else blank)

    out = os.path.join(maps_root, key)
    os.makedirs(out, exist_ok=True)
    levels = []
    level = 0
    rows = canvas
    w, h = W, H
    while True:
        cols_n = (w + TILE - 1) // TILE
        rows_n = (h + TILE - 1) // TILE
        ldir = os.path.join(out, str(level))
        os.makedirs(ldir, exist_ok=True)
        for ty in range(rows_n):
            y0 = ty * TILE
            y1 = min(h, y0 + TILE)
            for tx in range(cols_n):
                x0 = tx * TILE
                x1 = min(w, x0 + TILE)
                tile_rows = [bytes(rows[y][x0 * 3:x1 * 3]) for y in range(y0, y1)]
                with open(os.path.join(ldir, "%d_%d.png" % (tx, ty)), "wb") as f:
                    f.write(png_bytes(tile_rows, x1 - x0, y1 - y0))
        levels.append({"level": level, "mpp": mpp * (2 ** level), "w": w, "h": h, "cols": cols_n, "rows": rows_n})
        if max(w, h) <= TILE or w < 2 or h < 2:
            break
        # next level: 2 x 2 average
        nw, nh = w // 2, h // 2
        nrows = []
        for y in range(nh):
            a, b = rows[2 * y], rows[2 * y + 1]
            pair = avg_bytes(bytes(a[:nw * 6]), bytes(b[:nw * 6]))
            nrows.append(half_row(pair, nw * 2))
        rows, w, h = nrows, nw, nh
        level += 1

    meta = {"version": VERSION, "key": key, "sx": sx, "sz": sz, "ox": ox, "oz": oz, "mpp": mpp, "tile": TILE,
            "w": W, "h": H, "levels": levels, "world": info.get("world", "")}
    with open(os.path.join(out, "meta.json"), "w", encoding="utf-8") as f:
        json.dump(meta, f)
    log("map %s: %d levels written to %s" % (key, len(levels), out))
    return meta


def needs_build(capture_folder, maps_root):
    """True when the capture is finished and newer than the built picture (or there is none)."""
    try:
        info = read_capture(capture_folder)
    except OSError:
        return False
    if not info.get("done"):
        return False
    key = safe_key(info.get("key") or os.path.basename(capture_folder.rstrip("/\\")))
    meta = os.path.join(maps_root, key, "meta.json")
    if not os.path.exists(meta):
        return True
    return os.path.getmtime(os.path.join(capture_folder, "capture.txt")) > os.path.getmtime(meta)


def build_all(capture_root, maps_root, log=print):
    built = []
    if not os.path.isdir(capture_root):
        return built
    for name in sorted(os.listdir(capture_root)):
        folder = os.path.join(capture_root, name)
        if os.path.isdir(folder) and needs_build(folder, maps_root):
            try:
                if build(folder, maps_root, log):
                    built.append(name)
            except Exception as e:                 # a bad capture must not stop the hub
                log("map %s: build failed: %s" % (name, e))
    return built


if __name__ == "__main__":
    import sys
    cap = sys.argv[1] if len(sys.argv) > 1 else default_capture_root()
    out = sys.argv[2] if len(sys.argv) > 2 else os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "maps")
    if os.path.exists(os.path.join(cap, "capture.txt")):
        build(cap, out)
    else:
        print(build_all(cap, out) or "nothing to build")
