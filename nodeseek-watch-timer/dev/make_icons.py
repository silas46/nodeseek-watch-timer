"""生成 NodeSeek 计时扩展图标（绿色圆角方块 + 白色时钟）。"""

import os

from PIL import Image, ImageDraw

OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "icons")
os.makedirs(OUT, exist_ok=True)

TOP = (94, 209, 158)
BOTTOM = (46, 184, 114)
SS = 8  # 超采样倍数


def make(size: int) -> Image.Image:
    S = size * SS
    canvas = Image.new("RGBA", (S, S), (0, 0, 0, 0))

    # 渐变底
    grad = Image.new("RGBA", (S, S))
    gd = ImageDraw.Draw(grad)
    for y in range(S):
        t = y / (S - 1)
        color = tuple(int(TOP[i] + (BOTTOM[i] - TOP[i]) * t) for i in range(3)) + (255,)
        gd.line([(0, y), (S, y)], fill=color)

    # 圆角遮罩
    mask = Image.new("L", (S, S), 0)
    ImageDraw.Draw(mask).rounded_rectangle(
        [0, 0, S - 1, S - 1], radius=int(S * 0.235), fill=255
    )
    canvas.paste(grad, (0, 0), mask)

    # 顶部柔和高光
    gloss = Image.new("RGBA", (S, S), (0, 0, 0, 0))
    gd2 = ImageDraw.Draw(gloss)
    for y in range(S):
        a = int(30 * max(0.0, 1 - y / (S * 0.62)))
        if a > 0:
            gd2.line([(0, y), (S, y)], fill=(255, 255, 255, a))
    canvas = Image.alpha_composite(
        canvas,
        Image.composite(gloss, Image.new("RGBA", (S, S), (0, 0, 0, 0)), mask),
    )

    # 白色表盘 + 指针（12 点 / 3 点方向，小尺寸下最容易辨认）
    d = ImageDraw.Draw(canvas)
    cx = cy = S / 2
    r = S * 0.30
    ring = max(2, int(S * 0.072))
    white = (255, 255, 255, 255)

    d.ellipse([cx - r, cy - r, cx + r, cy + r], outline=white, width=ring)

    hand = max(2, int(S * 0.072))
    d.line([(cx, cy), (cx, cy - r * 0.55)], fill=white, width=hand)
    d.line([(cx, cy), (cx + r * 0.42, cy)], fill=white, width=hand)
    dot = max(1.5, S * 0.048)
    d.ellipse([cx - dot, cy - dot, cx + dot, cy + dot], fill=white)

    return canvas.resize((size, size), Image.LANCZOS)


for size in (16, 32, 48, 128):
    path = os.path.join(OUT, f"icon{size}.png")
    make(size).save(path, "PNG")
    print("wrote", path)
