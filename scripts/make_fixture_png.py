"""生成合成样例的无文字插图（仅用标准库）。用法: python scripts/make_fixture_png.py <输出路径>"""
import struct, sys, zlib

def png(path, w=240, h=160):
    colors = [(66, 133, 244), (219, 68, 55), (244, 180, 0), (15, 157, 88)]
    rows = []
    for y in range(h):
        row = bytearray([0])
        for x in range(w):
            row += bytes(colors[(x * 2 // w) + 2 * (y * 2 // h)])
        rows.append(bytes(row))
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    data = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) \
        + chunk(b"IDAT", zlib.compress(b"".join(rows), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(data)

if __name__ == "__main__":
    png(sys.argv[1])
