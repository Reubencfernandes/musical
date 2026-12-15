"""Download the audio of every song in all_songs.csv, with a live dashboard in the terminal.

Stop whenever you like: press Q, press Ctrl+C, or close the window.
Run it again and it carries on. Finished songs are skipped and half-done ones continue.

usage: python -I download_audio.py [--csv FILE] [--out DIR] [--workers N] [--limit N] [--plain]
"""
import argparse
import collections
import csv
import ctypes
import json
import math
import msvcrt
import os
import random
import re
import shutil
import subprocess
import sys
import threading
import time
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
DEFAULT_CSV = os.path.join(HERE, "all_songs.csv")
DEFAULT_OUT = r"E:\ScoreStudio_audio"

TYPICAL_BYTES_PER_SECOND = 15_400  # measured on 40 random songs, used until real files are in
PAUSE_BETWEEN_SONGS = (1.5, 4.0)
MAX_ATTEMPTS = 3
COOLDOWNS = (300, 900, 1800)
ERRORS_BEFORE_COOLDOWN = 12  # this many failures in a row means something bigger is wrong, like no internet

FINAL_FILE = re.compile(r"\[([\w-]{11})\]\.(?:webm|m4a|opus|ogg|mp3|mp4)$")
ILLEGAL_IN_NAME = re.compile(r'[<>:"/\\|?*\x00-\x1f]')
BLOCKED = re.compile(r"\b429\b|too many requests|not a bot|rate.?limit|try again later", re.I)
GONE = re.compile(
    r"video unavailable|private video|has been removed|members.only|not available in your country|"
    r"confirm your age|terminated|blocked it",
    re.I,
)
PROGRESS = (
    "download:@@%(progress.downloaded_bytes)s|"
    "%(progress.total_bytes,progress.total_bytes_estimate)s|%(progress.speed)s"
)
CHILD_ENV = dict(os.environ, PYTHONUTF8="1")


# ---------------------------------------------------------------- small helpers


def human_size(n):
    n = float(n)
    if n >= 1e9:
        return f"{n / 1e9:.2f} GB"
    if n >= 1e6:
        return f"{n / 1e6:.1f} MB"
    return f"{n / 1e3:.0f} KB"


def human_rate(n):
    return f"{human_size(n)}/s" if n > 0 else "-"


def human_time(secs):
    secs = int(secs)
    hours, minutes = secs // 3600, (secs % 3600) // 60
    if hours:
        return f"{hours}h {minutes:02d}m"
    if minutes:
        return f"{minutes}m {secs % 60:02d}s"
    return f"{secs}s"


def clock(secs):
    secs = int(secs)
    return f"{secs // 3600}:{(secs % 3600) // 60:02d}:{secs % 60:02d}"


def number(text):
    try:
        return float(text)
    except ValueError:
        return 0.0


def cells(ch):
    """How many terminal columns a character takes. Japanese text takes two."""
    if unicodedata.category(ch) in ("Mn", "Me", "Cf"):
        return 0
    return 2 if unicodedata.east_asian_width(ch) in "WF" else 1


def display_width(text):
    return sum(cells(ch) for ch in text)


def fit(text, room):
    if room <= 0:
        return ""
    if display_width(text) <= room:
        return text
    used, kept = 0, []
    for ch in text:
        if used + cells(ch) > room - 1:
            break
        kept.append(ch)
        used += cells(ch)
    return "".join(kept) + "…"


def safe_title(title):
    cleaned = " ".join(ILLEGAL_IN_NAME.sub(" ", title).split()).strip(" .")
    return cleaned[:80].strip(" .") or "song"


def short_error(line):
    return re.sub(r"^ERROR:\s*(\[[^\]]+\]\s*[\w-]{11}:\s*)?", "", line).strip()[:200]


def scan_finished(out):
    """The files on disk are the record of what is done, so a crash can never lose track."""
    found = {}
    for root, _dirs, names in os.walk(out):
        for name in names:
            match = FINAL_FILE.search(name)
            if match:
                size = os.path.getsize(os.path.join(root, name))
                if size:
                    found[match.group(1)] = size
    return found


def finished_file(folder, vid):
    for name in os.listdir(folder):
        match = FINAL_FILE.search(name)
        if match and match.group(1) == vid:
            return os.path.join(folder, name)
    return None


def command_for(song, folder):
    name = safe_title(song.title).replace("%", "%%")
    return [
        "yt-dlp", "--no-playlist", "-f", "bestaudio", "--newline", "--no-warnings", "--encoding", "utf-8",
        "--continue", "--retries", "5", "--socket-timeout", "30", "--progress-template", PROGRESS,
        "-P", folder, "-o", f"{name} [%(id)s].%(ext)s", song.url,
    ]


def kill_tree(proc):
    if proc is not None and proc.poll() is None:
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


# ---------------------------------------------------------------- the downloader


class Song:
    __slots__ = ("url", "label", "title", "vid", "secs", "attempts")

    def __init__(self, row):
        self.url, self.label, self.title, self.vid = row["url"], row["label"], row["title"], row["video_id"]
        self.secs, self.attempts = int(row["duration_seconds"]), 0


class Slot:
    """One of the parallel downloads."""

    def __init__(self):
        self.proc = None
        self.clear()

    def clear(self, phase="resting"):
        self.song, self.phase, self.down, self.total, self.speed = None, phase, 0.0, 0.0, 0.0


class Engine:
    def __init__(self, songs, out, workers, limit=None):
        self.songs, self.out = songs, out
        wanted = {s.vid for s in songs}
        self.sizes = {vid: size for vid, size in scan_finished(out).items() if vid in wanted}
        pending = [s for s in songs if s.vid not in self.sizes]
        self.queue = collections.deque(pending[:limit] if limit else pending)
        self.slots = [Slot() for _ in range(workers)]
        self.lock = threading.Lock()
        self.halt = threading.Event()
        self.failed = {}
        self.recent = collections.deque(maxlen=6)
        self.busy = self.strikes = self.errors_in_row = 0
        self.cool_until = 0.0
        self.gave_up = self.ended = False
        self.speed = 0.0
        self.started = time.time()
        self.secs_at_start = sum(s.secs for s in songs if s.vid in self.sizes)
        self.threads = []

    def start(self):
        for index, slot in enumerate(self.slots):
            thread = threading.Thread(target=self.work, args=(index, slot), daemon=True)
            thread.start()
            self.threads.append(thread)

    def alive(self):
        return any(t.is_alive() for t in self.threads)

    def request_stop(self):
        self.halt.set()
        for slot in self.slots:
            kill_tree(slot.proc)

    def finish(self):
        self.ended = True
        self.save_failed()

    def work(self, index, slot):
        self.halt.wait(index * 0.7)
        while not self.halt.is_set():
            wait = self.cool_until - time.time()
            if wait > 0:
                slot.phase = "cooling"
                self.halt.wait(min(wait, 1.0))
                continue
            with self.lock:
                song = self.queue.popleft() if self.queue else None
                if song:
                    self.busy += 1
                    slot.song, slot.phase, slot.down, slot.total, slot.speed = song, "fetching", 0.0, 0.0, 0.0
                elif not self.busy:
                    slot.clear("idle")
                    return
            if song is None:
                self.halt.wait(0.5)
                continue
            outcome, detail = self.fetch(song, slot)
            self.settle(song, slot, outcome, detail)
            self.halt.wait(random.uniform(*PAUSE_BETWEEN_SONGS))

    def fetch(self, song, slot):
        folder = os.path.join(self.out, song.label)
        os.makedirs(folder, exist_ok=True)
        try:
            slot.proc = subprocess.Popen(command_for(song, folder), stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                         stderr=subprocess.STDOUT, cwd=HERE, env=CHILD_ENV)
        except OSError as error:
            return "error", str(error)
        if self.halt.is_set():
            kill_tree(slot.proc)
        errors = []
        for raw in slot.proc.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if line.startswith("@@"):
                self.note_progress(slot, line[2:])
            elif line.startswith("ERROR"):
                errors.append(line)
        code = slot.proc.wait()
        slot.proc = None
        path = finished_file(folder, song.vid)
        if code == 0 and path:
            return "ok", path
        if self.halt.is_set():
            return "stopped", ""
        message = short_error(errors[-1]) if errors else f"yt-dlp stopped with code {code}"
        if BLOCKED.search(message):
            return "blocked", message
        return ("gone" if GONE.search(message) else "error"), message

    @staticmethod
    def note_progress(slot, text):
        parts = text.split("|")
        if len(parts) == 3:
            down, total, speed = (number(p) for p in parts)
            slot.phase = "downloading"
            slot.down, slot.total, slot.speed = down or slot.down, total or slot.total, speed

    def settle(self, song, slot, outcome, detail):
        with self.lock:
            self.busy -= 1
            slot.clear()
            if outcome == "ok":
                size = os.path.getsize(detail)
                self.sizes[song.vid] = size
                self.recent.appendleft((True, song.label, song.title, human_size(size)))
                self.strikes = self.errors_in_row = 0
            elif outcome == "blocked":
                self.queue.appendleft(song)
                self.back_off()
            elif outcome == "error" and song.attempts + 1 < MAX_ATTEMPTS:
                song.attempts += 1
                self.queue.append(song)
                self.errors_in_row += 1
                if self.errors_in_row >= ERRORS_BEFORE_COOLDOWN:
                    self.errors_in_row = 0
                    self.back_off()
            elif outcome in ("error", "gone"):
                self.failed[song.vid] = (song, detail)
                self.recent.appendleft((False, song.label, song.title, detail))
                self.save_failed()

    def back_off(self):
        now = time.time()
        if now < self.cool_until:
            return
        if self.strikes >= len(COOLDOWNS):
            self.gave_up = True
            return
        self.cool_until = now + COOLDOWNS[self.strikes]
        self.strikes += 1

    def save_failed(self):
        path = os.path.join(self.out, "_failed.csv")
        try:
            if not self.failed:
                if os.path.exists(path):
                    os.remove(path)
                return
            with open(path, "w", encoding="utf-8-sig", newline="") as f:
                writer = csv.writer(f)
                writer.writerow(["label", "video_id", "url", "title", "error"])
                for song, detail in self.failed.values():
                    writer.writerow([song.label, song.vid, song.url, song.title, detail])
        except OSError:
            pass

    def state(self, now):
        if self.ended:
            if self.gave_up:
                return "refused"
            return "stopped" if self.halt.is_set() else "done"
        if self.halt.is_set():
            return "stopping"
        return "cooling" if self.cool_until > now else "running"

    def snapshot(self):
        with self.lock:
            now = time.time()
            secs_finished = sum(s.secs for s in self.songs if s.vid in self.sizes)
            bytes_finished = sum(self.sizes.values())
            slots, active_secs, active_bytes, speed, active_labels = [], 0.0, 0.0, 0.0, set()
            for slot in self.slots:
                song = slot.song
                share = min(slot.down / slot.total, 1.0) if slot.total else 0.0
                if song:
                    active_secs += share * song.secs
                    active_bytes += slot.down
                    speed += slot.speed
                    active_labels.add(song.label)
                slots.append({"label": song.label if song else "", "title": song.title if song else "",
                              "phase": slot.phase, "share": share, "speed": slot.speed})
            self.speed = self.speed * 0.8 + speed * 0.2
            secs_total = sum(s.secs for s in self.songs)
            per_second = bytes_finished / secs_finished if secs_finished > 600 else TYPICAL_BYTES_PER_SECOND
            secs_done = secs_finished + active_secs
            gained, elapsed = secs_done - self.secs_at_start, now - self.started
            eta = (secs_total - secs_done) * elapsed / gained if gained > 120 and elapsed > 20 else None

            totals, finished, failed = collections.Counter(), collections.Counter(), collections.Counter()
            for s in self.songs:
                totals[s.label] += 1
                finished[s.label] += s.vid in self.sizes
                failed[s.label] += s.vid in self.failed
            artists = [(label, finished[label], total, failed[label], label in active_labels)
                       for label, total in totals.items()]
            return {
                "state": self.state(now), "cool_left": max(0.0, self.cool_until - now),
                "songs_done": len(self.sizes), "songs_total": len(self.songs), "failed": len(self.failed),
                "secs_done": secs_done, "secs_total": secs_total,
                "bytes_done": bytes_finished + active_bytes, "bytes_est": per_second * secs_total,
                "speed": self.speed, "eta": eta, "elapsed": elapsed,
                "slots": slots, "artists": artists, "recent": list(self.recent), "out": self.out,
            }

    def write_status(self, snap):
        path = os.path.join(self.out, "_status.json")
        keep = ("state", "songs_done", "songs_total", "failed", "secs_done", "secs_total",
                "bytes_done", "bytes_est", "speed", "eta", "elapsed")
        try:
            with open(path + ".tmp", "w", encoding="utf-8") as f:
                json.dump({k: snap[k] for k in keep}, f)
            os.replace(path + ".tmp", path)
        except OSError:
            pass

    def stop_file_appeared(self):
        path = os.path.join(self.out, "STOP")
        if os.path.exists(path):
            os.remove(path)
            return True
        return False


# ---------------------------------------------------------------- how it looks


BACKDROP = (13, 14, 22)
TEXT = (234, 236, 246)
SOFT = (160, 165, 188)
DIM = (96, 101, 126)
TRACK = (38, 40, 56)
LINE = (60, 63, 88)
GREEN = (116, 235, 170)
RED = (255, 112, 128)
AMBER = (255, 200, 110)
WHITE = (255, 255, 255)
STOPS = ((255, 92, 168), (176, 108, 255), (84, 196, 255))
SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
EIGHTHS = "▏▎▍▌▋▊▉"
BOLD = "\x1b[1m"


def fg(color):
    return "\x1b[38;2;%d;%d;%dm" % color


def bg(color):
    return "\x1b[48;2;%d;%d;%dm" % color


PLAIN = "\x1b[0m" + bg(BACKDROP)
PILLS = {
    "running": ("● DOWNLOADING", GREEN), "cooling": ("◌ WAITING", AMBER), "stopping": ("■ STOPPING", AMBER),
    "stopped": ("■ STOPPED", SOFT), "refused": ("■ STOPPED", RED), "done": ("✓ FINISHED", GREEN),
}


def mix(a, b, t):
    return tuple(round(a[k] + (b[k] - a[k]) * t) for k in range(3))


def gradient(t):
    t = max(0.0, min(1.0, t)) * (len(STOPS) - 1)
    index = min(int(t), len(STOPS) - 2)
    return mix(STOPS[index], STOPS[index + 1], t - index)


def big_bar(share, width, tick):
    share = max(0.0, min(1.0, share))
    filled = share * width
    whole = int(filled)
    glint = (tick * 1.1) % (whole + 16) - 8
    out = []
    for i in range(whole):
        color = gradient(i / max(whole - 1, 1))
        distance = abs(i - glint)
        if distance < 7:
            color = mix(color, WHITE, 0.5 * (1 - distance / 7))
        out.append(fg(color) + "█")
    if whole < width:
        eighths = int((filled - whole) * 8)
        rest = width - whole
        if eighths:
            out.append(fg(gradient(1.0)) + bg(TRACK) + EIGHTHS[eighths - 1] + PLAIN)
            rest -= 1
        out.append(fg(TRACK) + "█" * rest)
    return "".join(out) + PLAIN


def slim_bar(share, width, start=None, end=None):
    filled = round(max(0.0, min(1.0, share)) * width)
    out = []
    for i in range(filled):
        t = i / max(width - 1, 1)
        out.append(fg(mix(start, end, t) if start else gradient(t)) + "━")
    return "".join(out) + fg(TRACK) + "━" * (width - filled) + PLAIN


class Frame:
    MAX_WIDTH = 116

    def __init__(self, term_w):
        self.width = min(term_w - 2, self.MAX_WIDTH)
        self.left = max(0, (term_w - self.width) // 2)
        self.inner = self.width - 6
        self.lines = []

    def col(self, x):
        return "\x1b[%dG" % (self.left + 4 + x)

    def add(self, content=""):
        self.lines.append(
            PLAIN + " " * self.left + fg(LINE) + "│" + PLAIN + self.col(0) + content + PLAIN
            + "\x1b[%dG" % (self.left + self.width) + fg(LINE) + "│" + PLAIN
        )

    def rule(self, title="", title_color=DIM, right="", right_color=DIM, corners="├┤"):
        left_part = f"─ {title} " if title else ""
        right_part = f" {right} ─" if right else ""
        dashes = "─" * max(0, self.width - 2 - display_width(left_part) - display_width(right_part))
        row = PLAIN + " " * self.left + fg(LINE) + corners[0]
        if title:
            row += "─ " + BOLD + fg(title_color) + title + PLAIN + fg(LINE) + " "
        row += dashes
        if right:
            row += " " + BOLD + fg(right_color) + right + PLAIN + fg(LINE) + " ─"
        self.lines.append(row + corners[1] + PLAIN)


def note_for(s):
    state = s["state"]
    if state == "cooling":
        return AMBER, f"YouTube asked to slow down. Trying again in {clock(s['cool_left'])[2:]}."
    if state == "stopping":
        return AMBER, "Stopping. Finished songs are safe."
    if state == "stopped":
        return SOFT, "Stopped. Run download_audio.cmd to carry on from here."
    if state == "refused":
        return RED, "YouTube kept refusing or the internet is down. Try again in about an hour."
    if state == "done":
        if s["failed"]:
            return AMBER, f"Done, but {s['failed']} songs could not be downloaded. They are listed in _failed.csv."
        return GREEN, "Everything is downloaded."
    return DIM, ""


def worker_row(f, slot, tick):
    if not slot["title"]:
        message = {"cooling": "waiting for YouTube", "idle": "nothing left for this slot"}.get(
            slot["phase"], "next song in a moment")
        return fg(DIM) + "·" + f.col(2) + message
    wide = f.inner >= 84
    name_w = 20 if wide else 0
    bar_w = 16 if wide else 10
    right = bar_w + 17
    title_x = 2 + name_w + (1 if wide else 0)
    spin = SPINNER[tick % len(SPINNER)]
    row = fg(gradient((tick % 40) / 39)) + spin + f.col(2)
    if wide:
        row += fg(SOFT) + fit(slot["label"], name_w) + f.col(title_x)
    row += fg(TEXT) + fit(slot["title"], f.inner - title_x - right - 1) + f.col(f.inner - right)
    if slot["phase"] == "downloading":
        row += slim_bar(slot["share"], bar_w) + f.col(f.inner - 16) + fg(TEXT) + f"{slot['share'] * 100:3.0f}%"
        row += f.col(f.inner - 10) + fg(SOFT) + human_rate(slot["speed"])
    else:
        row += fg(DIM) + "getting link…"
    return row


def artist_cell(f, x, width, artist, tick):
    label, done, total, failed, active = artist
    name_w = min(26, width - 20)
    bar_w = width - name_w - 13
    complete = done + failed >= total
    if complete and failed:
        mark, color = "!", RED
    elif complete:
        mark, color = "✓", GREEN
    elif active:
        mark, color = SPINNER[tick % len(SPINNER)], gradient((tick % 40) / 39)
    else:
        mark, color = "·", DIM
    name_color = TEXT if active else (SOFT if done else DIM)
    bar = slim_bar(done / total, bar_w, GREEN, GREEN) if complete else slim_bar(done / total, bar_w)
    return (f.col(x) + fg(color) + mark + f.col(x + 2) + fg(name_color) + fit(label, name_w)
            + f.col(x + 3 + name_w) + bar + f.col(x + width - 9) + fg(SOFT if done else DIM)
            + f"{done}/{total}".rjust(9))


def recent_row(f, item):
    ok, label, title, info = item
    name_w = 20 if f.inner >= 84 else 0
    right = 9 if ok else min(46, f.inner // 2)
    title_x = 2 + name_w + (1 if name_w else 0)
    row = fg(GREEN if ok else RED) + ("✓" if ok else "✗") + f.col(2)
    if name_w:
        row += fg(DIM) + fit(label, name_w) + f.col(title_x)
    row += fg(SOFT) + fit(title, f.inner - title_x - right - 1) + f.col(f.inner - right)
    if ok:
        return row + fg(DIM) + info.rjust(right)
    return row + fg(RED) + fit(info, right)


def render(s, term_w, term_h, tick):
    f = Frame(term_w)
    n_artists = len(s["artists"])
    columns = 2 if f.inner >= 88 else 1
    grid_rows = math.ceil(n_artists / columns)

    room = term_h - (12 + len(s["slots"]))  # everything that is always shown
    artist_rows = recent_rows = 0
    thick = False
    if room >= 2:
        artist_rows = min(grid_rows, room - 1)
        room -= artist_rows + 1
    if room >= 2:
        recent_rows = min(5, room - 1)
        room -= recent_rows + 1
    if room >= 1:
        thick = True

    pill, pill_color = PILLS[s["state"]]
    if s["state"] == "running":
        pill_color = mix(GREEN, DIM, 0.28 - 0.28 * math.sin(tick / 3))
    f.rule("♫  AUDIO DOWNLOAD", TEXT, pill, pill_color, "╭╮")
    f.add()

    share = s["secs_done"] / s["secs_total"] if s["secs_total"] else 0.0
    if s["songs_done"] < s["songs_total"]:
        share = min(share, 0.999)
    bar_width = f.inner - 8
    for row in range(2 if thick else 1):
        percent = f.col(bar_width + 2) + BOLD + fg(gradient(1.0)) + f"{share * 100:5.1f}%" if row == 0 else ""
        f.add(big_bar(share, bar_width, tick) + percent)

    color, note = note_for(s)
    f.add(fg(color) + fit(note, f.inner))

    spots = (0, 0.20, 0.46, 0.63, 0.84) if f.inner >= 96 else (0, 0.27, 0.64, 0.84)
    xs = [int(f.inner * p) for p in spots]
    failed_text = f"  {s['failed']} failed" if s["failed"] else ""
    if 5 + len(failed_text) >= xs[1]:
        failed_text = f" {s['failed']}!" if s["failed"] else ""
    tiles = [
        (fg(DIM) + "SONGS" + fg(RED) + failed_text, f"{s['songs_done']:,} / {s['songs_total']:,}"),
        (fg(DIM) + "SAVED", f"{human_size(s['bytes_done'])} of ~{human_size(s['bytes_est'])}"),
        (fg(DIM) + "SPEED", human_rate(s["speed"])),
        (fg(DIM) + "TIME LEFT", human_time(s["eta"]) if s["eta"] is not None else "estimating"),
        (fg(DIM) + "RUNNING FOR", clock(s["elapsed"])),
    ]
    tiles = tiles[:len(xs)]
    f.add("".join(f.col(x) + label for x, (label, _) in zip(xs, tiles)))
    f.add("".join(f.col(x) + BOLD + fg(TEXT) + value + PLAIN for x, (_, value) in zip(xs, tiles)))

    f.rule("NOW DOWNLOADING", SOFT)
    for slot in s["slots"]:
        f.add(worker_row(f, slot, tick))

    if artist_rows:
        f.rule("ARTISTS", SOFT)
        capacity = artist_rows * columns
        first_open = next((i for i, a in enumerate(s["artists"]) if a[1] + a[3] < a[2]), 0)
        start = min(first_open, max(0, n_artists - capacity)) if capacity < n_artists else 0
        shown = s["artists"][start:start + capacity]
        gap = 4
        cell = (f.inner - gap * (columns - 1)) // columns
        for r in range(artist_rows):
            row = ""
            for c in range(columns):
                index = r + c * artist_rows
                if index < len(shown):
                    row += artist_cell(f, c * (cell + gap), cell, shown[index], tick)
            f.add(row)

    if recent_rows:
        f.rule("JUST FINISHED", SOFT)
        items = s["recent"][:recent_rows]
        for item in items:
            f.add(recent_row(f, item))
        for _ in range(recent_rows - len(items)):
            f.add()

    f.rule()
    if s["state"] in ("stopped", "refused", "done"):
        keys = bg(LINE) + fg(TEXT) + BOLD + " any key " + PLAIN + fg(SOFT) + " close this window"
    else:
        keys = bg(LINE) + fg(TEXT) + BOLD + " Q " + PLAIN + fg(SOFT) + " stop safely"
        if f.inner >= 60:
            keys += fg(DIM) + "   run it again later to carry on"
    if f.inner >= 96:
        path = fit(s["out"], 40)
        keys += f.col(f.inner - display_width(path)) + fg(DIM) + path
    f.add(keys)
    f.rule(corners="╰╯")
    return f.lines[:term_h]


# ---------------------------------------------------------------- running it


def enable_terminal():
    kernel = ctypes.windll.kernel32
    handle = kernel.GetStdHandle(-11)
    mode = ctypes.c_ulong()
    if kernel.GetConsoleMode(handle, ctypes.byref(mode)):
        kernel.SetConsoleMode(handle, mode.value | 4)
    kernel.SetConsoleOutputCP(65001)
    kernel.SetConsoleTitleW("Audio download")


def draw(engine, tick, last_size):
    width, height = shutil.get_terminal_size((120, 38))
    snap = engine.snapshot()
    # Columns are placed by jumping the cursor, which skips over old text, so each row is wiped before it is redrawn.
    body = "\n".join(PLAIN + "\x1b[2K" + line for line in render(snap, width, height, tick))
    clear = "\x1b[2J" if (width, height) != last_size else ""
    sys.stdout.write("\x1b[?2026h" + PLAIN + clear + "\x1b[H" + body + "\x1b[J\x1b[?2026l")
    sys.stdout.flush()
    return (width, height), snap


def read_key():
    if not msvcrt.kbhit():
        return ""
    key = msvcrt.getwch()
    if key in ("\x00", "\xe0"):
        msvcrt.getwch()
        return ""
    return key


def dashboard(engine):
    enable_terminal()
    sys.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?7l" + PLAIN + "\x1b[2J")
    size, tick, last_save = None, 0, 0.0
    try:
        while engine.alive():
            try:
                if read_key() in ("q", "Q") or engine.gave_up or engine.stop_file_appeared():
                    engine.request_stop()
                size, snap = draw(engine, tick, size)
                if time.time() - last_save > 2:
                    engine.write_status(snap)
                    last_save = time.time()
                time.sleep(0.1)
                tick += 1
            except KeyboardInterrupt:
                engine.request_stop()
        engine.finish()
        try:
            while not read_key():
                size, snap = draw(engine, tick, size)
                engine.write_status(snap)
                time.sleep(0.2)
                tick += 1
        except KeyboardInterrupt:
            pass
    finally:
        sys.stdout.write("\x1b[0m\x1b[?7h\x1b[?25h\x1b[?1049l")
        sys.stdout.flush()


def plain(engine):
    seen, last_save = None, 0.0
    while engine.alive():
        try:
            if engine.gave_up or engine.stop_file_appeared():
                engine.request_stop()
            snap = engine.snapshot()
            now = (snap["songs_done"], snap["failed"], snap["state"])
            if now != seen:
                print(f"{snap['songs_done']}/{snap['songs_total']} songs, {human_size(snap['bytes_done'])}, "
                      f"failed {snap['failed']}, {snap['state']}", flush=True)
                seen = now
            if time.time() - last_save > 2:
                engine.write_status(snap)
                last_save = time.time()
            time.sleep(0.5)
        except KeyboardInterrupt:
            engine.request_stop()
    engine.finish()
    snap = engine.snapshot()
    engine.write_status(snap)
    print(f"end: {snap['state']}, {snap['songs_done']}/{snap['songs_total']} songs, failed {snap['failed']}", flush=True)


def take_lock(out):
    handle = open(os.path.join(out, "_lock"), "a+")
    try:
        msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
    except OSError:
        handle.close()
        return None
    return handle


def main():
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    parser = argparse.ArgumentParser(description="Download the audio of every song in the dataset.")
    parser.add_argument("--csv", default=DEFAULT_CSV)
    parser.add_argument("--out", default=DEFAULT_OUT)
    parser.add_argument("--workers", type=int, default=3)
    parser.add_argument("--limit", type=int, help="only start this many songs")
    parser.add_argument("--plain", action="store_true", help="print plain lines instead of the dashboard")
    args = parser.parse_args()

    os.makedirs(args.out, exist_ok=True)
    lock = take_lock(args.out)
    if lock is None:
        print("The download is already running in another window.")
        return 1
    stop_file = os.path.join(args.out, "STOP")
    if os.path.exists(stop_file):
        os.remove(stop_file)

    with open(args.csv, encoding="utf-8-sig", newline="") as f:
        songs = [Song(row) for row in csv.DictReader(f)]
    engine = Engine(songs, args.out, args.workers, args.limit)
    engine.start()
    if args.plain or not sys.stdout.isatty():
        plain(engine)
    else:
        dashboard(engine)
        snap = engine.snapshot()
        print(f"{snap['songs_done']:,} of {snap['songs_total']:,} songs are in {args.out}.")
    lock.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
