"""uVM original geometric demo artwork. Project license not yet selected.

Regenerate the checked-in PNG source assets with Python's standard library.
The application loads only compiled pixels; this tool is never run by the VM.
"""

import math
from pathlib import Path
import struct
import zlib


class Drawing:
    def __init__(self, width, height):
        self.width, self.height = width, height
        self.pixels = bytearray(width * height * 4)

    def shape(self, bounds, distance, color):
        for y in range(max(0, int(bounds[1]) - 1), min(self.height, math.ceil(bounds[3]) + 1)):
            for x in range(max(0, int(bounds[0]) - 1), min(self.width, math.ceil(bounds[2]) + 1)):
                alpha = min(1, max(0, 0.5 - distance(x + 0.5, y + 0.5)))
                if not alpha:
                    continue
                index = (y * self.width + x) * 4
                old_alpha = self.pixels[index + 3] / 255
                combined = alpha + old_alpha * (1 - alpha)
                for channel in range(3):
                    self.pixels[index + channel] = round((color[channel] * alpha + self.pixels[index + channel] * old_alpha * (1 - alpha)) / combined)
                self.pixels[index + 3] = round(255 * combined)

    def circle(self, x, y, radius, color):
        self.shape((x - radius, y - radius, x + radius, y + radius), lambda px, py: math.hypot(px - x, py - y) - radius, color)

    def rect(self, x, y, width, height, radius, color):
        def distance(px, py):
            dx = abs(px - x - width / 2) - width / 2 + radius
            dy = abs(py - y - height / 2) - height / 2 + radius
            return math.hypot(max(dx, 0), max(dy, 0)) + min(max(dx, dy), 0) - radius
        self.shape((x, y, x + width, y + height), distance, color)

    def line(self, x1, y1, x2, y2, width, color):
        dx, dy = x2 - x1, y2 - y1
        def distance(px, py):
            along = max(0, min(1, ((px - x1) * dx + (py - y1) * dy) / (dx * dx + dy * dy)))
            return math.hypot(px - x1 - along * dx, py - y1 - along * dy) - width / 2
        self.shape((min(x1, x2) - width, min(y1, y2) - width, max(x1, x2) + width, max(y1, y2) + width), distance, color)

    def save(self, name):
        def chunk(kind, data):
            return struct.pack('>I', len(data)) + kind + data + struct.pack('>I', zlib.crc32(kind + data) & 0xFFFFFFFF)
        stride = self.width * 4
        rows = b''.join(b'\x00' + self.pixels[y * stride:(y + 1) * stride] for y in range(self.height))
        header = struct.pack('>IIBBBBB', self.width, self.height, 8, 6, 0, 0, 0)
        data = b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', header) + chunk(b'IDAT', zlib.compress(rows, 9)) + chunk(b'IEND', b'')
        Path(__file__).with_name(name + '.png').write_bytes(data)


cream, coral, green = (255, 231, 207), (239, 145, 104), (145, 215, 186)

ev = Drawing(64, 64)
ev.rect(9, 29, 45, 22, 5, cream)
ev.line(15, 29, 21, 17, 4, cream)
ev.line(21, 17, 43, 17, 4, cream)
ev.line(43, 17, 49, 29, 4, cream)
ev.circle(19, 52, 5, coral)
ev.circle(46, 52, 5, coral)
ev.line(34, 30, 27, 39, 3, (91, 54, 36))
ev.line(27, 39, 36, 39, 3, (91, 54, 36))
ev.line(36, 39, 29, 47, 3, (91, 54, 36))
ev.save('ev')

home = Drawing(64, 64)
home.line(8, 30, 32, 10, 5, cream)
home.line(32, 10, 56, 30, 5, cream)
home.line(16, 29, 16, 53, 4, cream)
home.line(48, 29, 48, 53, 4, cream)
home.line(16, 53, 48, 53, 4, cream)
home.rect(26, 35, 12, 18, 2, coral)
home.save('home')

energy = Drawing(64, 64)
energy.line(35, 7, 17, 35, 7, cream)
energy.line(17, 35, 42, 35, 7, cream)
energy.line(42, 35, 25, 57, 7, cream)
energy.save('energy')

climate = Drawing(64, 64)
climate.rect(25, 8, 14, 38, 7, cream)
climate.circle(32, 46, 14, cream)
climate.rect(29, 20, 6, 30, 3, coral)
climate.circle(32, 46, 8, coral)
climate.line(45, 17, 53, 17, 3, cream)
climate.line(45, 27, 50, 27, 3, cream)
climate.save('climate')

weather = Drawing(72, 72)
weather.circle(48, 23, 13, (242, 171, 95))
for angle in (0, 1, 2, 3, 4, 5, 6, 7):
    radians = angle * math.pi / 4
    weather.line(48 + 18 * math.cos(radians), 23 + 18 * math.sin(radians), 48 + 22 * math.cos(radians), 23 + 22 * math.sin(radians), 2, (242, 171, 95))
weather.circle(26, 39, 15, cream)
weather.circle(44, 43, 12, cream)
weather.rect(13, 40, 43, 16, 8, cream)
weather.save('weather')

for name, values in (
    ('today', [-20, -26, -24, -21, -17, -12, -4, 9, 20, 32, 40, 44, 41, 34, 28, 22, 15, 8, 2, -8, -18, -27, -32, -22]),
    ('week', [25, 36, 30, -12, 43, 32, 19]),
):
    chart = Drawing(486, 118)
    chart.line(0, 59, 485, 59, 1, (94, 80, 69))
    chart.line(0, 9, 485, 9, 1, (63, 52, 44))
    chart.line(0, 109, 485, 109, 1, (63, 52, 44))
    step = 470 / len(values)
    for index, value in enumerate(values):
        height = abs(value)
        chart.rect(8 + index * step + 2, 59 - value if value > 0 else 60, step - 5, height, min(3, height / 2), green if value > 0 else coral)
    chart.save(name)

print('Generated seven original Smart Hub PNG assets.')
