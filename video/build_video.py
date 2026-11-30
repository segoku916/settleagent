#!/usr/bin/env python3
"""Build the SettleAgent demo video from a REAL settlement run.

Input: run-result.json — the structured result printed by the settlement
engine (`npm run settle` output's `[result]` JSON, or the POST /api/settle
response), saved next to this script. Terminal scenes replay the run's own
step log verbatim; the closing card shows whatever the run actually reached
(this script never upgrades a status — a failed/incomplete run renders as-is).

Renders title/explainer cards + terminal-replay scenes with PIL, then
assembles them with ffmpeg's concat demuxer. 1920x1080, silent.

Usage: python3 build_video.py [path-to-run-result.json]
"""
import json
import subprocess
import sys
import textwrap
from pathlib import Path

from PIL import Image, ImageDraw, ImageFont

HERE = Path(__file__).parent
FRAMES = HERE / "frames"
FRAMES.mkdir(exist_ok=True)
RESULT_PATH = Path(sys.argv[1]) if len(sys.argv) > 1 else HERE / "run-result.json"
OUT = HERE / "settleagent-demo.mp4"

W, H = 1920, 1080
BG = (11, 14, 20)
PANEL = (16, 21, 30)
TEXT = (230, 237, 243)
MUTED = (139, 148, 158)
GREEN = (63, 185, 80)
YELLOW = (210, 153, 34)
CYAN = (88, 166, 255)
RED = (248, 81, 73)
BORDER = (48, 54, 61)

F_TITLE = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 84)
F_SUB = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 40)
F_H = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 54)
F_BODY = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 36)
F_MONO = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 25)
F_MONO_SM = ImageFont.truetype("/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf", 23)

segments = []  # (png_path, duration_seconds)


def save(img, name, dur):
    p = FRAMES / name
    img.save(p)
    segments.append((p, dur))


def card(title, lines, dur, title_color=TEXT, title_font=F_H, y0=280):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([90, 90, W - 90, H - 90], radius=24, outline=BORDER, width=2)
    d.text((170, y0), title, font=title_font, fill=title_color)
    y = y0 + (110 if title_font is F_H else 150)
    for text, color, font in lines:
        d.text((170, y), text, font=font, fill=color)
        y += 58 if font is F_BODY else 50
    save(img, f"card_{len(segments)}.png", dur)


def term_frame(lines, header):
    img = Image.new("RGB", (W, H), BG)
    d = ImageDraw.Draw(img)
    d.rounded_rectangle([60, 60, W - 60, H - 60], radius=18, fill=PANEL, outline=BORDER, width=2)
    for i, c in enumerate([(255, 95, 86), (255, 189, 46), (39, 201, 63)]):
        d.ellipse([100 + i * 44, 92, 128 + i * 44, 120], fill=c)
    d.text((260, 88), header, font=F_MONO_SM, fill=MUTED)
    y = 170
    for text, color in lines:
        for chunk in textwrap.wrap(text, width=112) or [""]:
            d.text((110, y), chunk, font=F_MONO, fill=color)
            y += 36
        y += 8
    return img


def term_scene(scene_id, steps, header):
    shown = []
    for i, (new_lines, hold) in enumerate(steps):
        shown.extend(new_lines)
        save(term_frame(shown[-26:], header), f"term_{scene_id}_{i}.png", hold)


def step_color(step):
    if step in ("done",):
        return GREEN
    if step in ("error",):
        return RED
    if step in ("sign", "submit_payment", "finalize_payment"):
        return YELLOW
    if step.startswith("query"):
        return CYAN
    return TEXT


def main():
    if not RESULT_PATH.exists():
        sys.exit(f"missing {RESULT_PATH} — run a real settlement first and save its result JSON")
    r = json.loads(RESULT_PATH.read_text())
    steps = r.get("steps", [])
    if not steps:
        sys.exit("result has no steps — not a settlement-engine result")

    # 1. Title card
    card(
        "SettleAgent",
        [
            ("Pay-per-task agent-to-agent settlement", TEXT, F_SUB),
            ("via HSP Agentic Payment (HashKey Settlement Platform)", TEXT, F_SUB),
            ("", TEXT, F_SUB),
            ("HSK Chain testnet · chain 133 · sandbox USDC (EIP-3009)", MUTED, F_SUB),
            ("HSK Chain Horizon Hackathon — Track 2: Agent Payments & A2A Settlement", CYAN, F_SUB),
        ],
        5,
        title_font=F_TITLE,
        y0=240,
    )

    # 2. Explainer card
    card(
        "How it works",
        [
            ("1. A buyer agent hires a worker agent for one small task.", TEXT, F_BODY),
            ("2. On delivery, the buyer creates an HSP order (Cart Mandate,", TEXT, F_BODY),
            ("    worker = payee) through the HSP MCP gateway — no credentials.", TEXT, F_BODY),
            ("3. The gateway returns EIP-712 typed data; the agent VERIFIES it", TEXT, F_BODY),
            ("    (chain, token, payee, exact amount, validity) before signing.", TEXT, F_BODY),
            ("4. The buyer signs locally — the key never leaves the process.", TEXT, F_BODY),
            ("5. HSP broadcasts the transfer; both sides get an on-chain receipt.", TEXT, F_BODY),
        ],
        8,
    )

    # 3. Terminal replay of the REAL run, in three scenes by phase
    header = f"settleagent — LIVE run, HSK Chain testnet (chain 133), {r.get('startedAt', '')[:10]}"
    lines = [(f"[{s['step']}] {s['title']}", step_color(s["step"])) for s in steps]
    third = max(1, len(lines) // 3)
    scenes = [lines[:third], lines[third : 2 * third], lines[2 * third :]]
    for si, scene in enumerate(scenes):
        if not scene:
            continue
        term_scene(f"s{si}", [([ln], 1.6) for ln in scene], header)

    # 4. Closing card — strictly what the run reached
    ok = bool(r.get("ok"))
    status = r.get("finalStatus") or ("error" if r.get("error") else "incomplete")
    lines = [
        (f"Payment status: {status}", GREEN if ok else RED, F_BODY),
        (f"Amount: {r.get('amountUsd', '?')} USD  →  worker (payee)", TEXT, F_BODY),
        (f"Payment request: {r.get('paymentRequestId', '—')}", TEXT, F_BODY),
        (f"Flow: {r.get('flowId', '—')}", TEXT, F_BODY),
        (f"Attribution verified: {r.get('attributionVerified')}", TEXT, F_BODY),
        (f"Worker USDC: {r.get('workerUsdcBefore', '?')} → {r.get('workerUsdcAfter', '?')} (raw)", TEXT, F_BODY),
    ]
    if r.get("txHash"):
        lines.append((f"Tx: {r['txHash']}", CYAN, F_MONO))
        lines.append(("testnet-explorer.hskchain.net", MUTED, F_MONO))
    if r.get("error"):
        lines.append((f"Note: {r['error']}", RED, F_BODY))
    lines += [
        ("", TEXT, F_BODY),
        ("Repo: github.com/segoku916/settleagent", MUTED, F_BODY),
        ("Testnet only — no real funds.", MUTED, F_BODY),
    ]
    card("Settlement receipt" if ok else "Run result", lines, 9, title_color=GREEN if ok else TEXT)

    # Assemble
    concat = HERE / "concat.txt"
    with concat.open("w") as f:
        for p, dur in segments:
            f.write(f"file '{p}'\nduration {dur}\n")
        f.write(f"file '{segments[-1][0]}'\n")
    subprocess.run(
        ["ffmpeg", "-y", "-f", "concat", "-safe", "0", "-i", str(concat),
         "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-preset", "medium", str(OUT)],
        check=True,
    )
    total = sum(d for _, d in segments)
    print(f"wrote {OUT} ({total:.0f}s of segments, {len(segments)} frames)")


if __name__ == "__main__":
    main()
