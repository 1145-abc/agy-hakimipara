from __future__ import annotations

import json
import logging
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import wave
from pathlib import Path
from typing import Any

import mido

try:
    from mcp.server.mcpserver import MCPServer
except ImportError:  # pragma: no cover - fallback for mcp v1.x
    from mcp.server.fastmcp import FastMCP as MCPServer  # type: ignore[no-redef]


# Always log to stderr; stdout is reserved strictly for MCP JSON-RPC frames.
logging.basicConfig(
    stream=sys.stderr,
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
)
logger = logging.getLogger("fluidsynth-mcp")

BASE_DIR = Path(__file__).resolve().parent
BIN_DIR = Path(os.environ.get("FLUIDSYNTH_BIN_DIR") or (BASE_DIR / "bin" / "fluidsynth"))
SOUNDFONTS_DIR = Path(os.environ.get("FLUIDSYNTH_SOUNDFONTS_DIR") or (BASE_DIR / "soundfonts"))
OUTPUT_DIR = Path(os.environ.get("FLUIDSYNTH_OUTPUT_DIR") or (BASE_DIR / "output"))

SOUNDFONTS_DIR.mkdir(parents=True, exist_ok=True)
OUTPUT_DIR.mkdir(parents=True, exist_ok=True)


# Complete General MIDI Level 1 (GM1) instrument program map (0-127).
GM_CATEGORIES: list[tuple[str, list[str]]] = [
    (
        "Piano",
        [
            "Acoustic Grand Piano",
            "Bright Acoustic Piano",
            "Electric Grand Piano",
            "Honky-tonk Piano",
            "Electric Piano 1",
            "Electric Piano 2",
            "Harpsichord",
            "Clavinet",
        ],
    ),
    (
        "Chromatic Percussion",
        [
            "Celesta",
            "Glockenspiel",
            "Music Box",
            "Vibraphone",
            "Marimba",
            "Xylophone",
            "Tubular Bells",
            "Dulcimer",
        ],
    ),
    (
        "Organ",
        [
            "Drawbar Organ",
            "Percussive Organ",
            "Rock Organ",
            "Church Organ",
            "Reed Organ",
            "Accordion",
            "Harmonica",
            "Tango Accordion",
        ],
    ),
    (
        "Guitar",
        [
            "Acoustic Guitar (nylon)",
            "Acoustic Guitar (steel)",
            "Electric Guitar (jazz)",
            "Electric Guitar (clean)",
            "Electric Guitar (muted)",
            "Overdriven Guitar",
            "Distortion Guitar",
            "Guitar Harmonics",
        ],
    ),
    (
        "Bass",
        [
            "Acoustic Bass",
            "Electric Bass (finger)",
            "Electric Bass (pick)",
            "Fretless Bass",
            "Slap Bass 1",
            "Slap Bass 2",
            "Synth Bass 1",
            "Synth Bass 2",
        ],
    ),
    (
        "Strings",
        [
            "Violin",
            "Viola",
            "Cello",
            "Contrabass",
            "Tremolo Strings",
            "Pizzicato Strings",
            "Orchestral Harp",
            "Timpani",
        ],
    ),
    (
        "Ensemble",
        [
            "String Ensemble 1",
            "String Ensemble 2",
            "Synth Strings 1",
            "Synth Strings 2",
            "Choir Aahs",
            "Voice Oohs",
            "Synth Choir",
            "Orchestra Hit",
        ],
    ),
    (
        "Brass",
        [
            "Trumpet",
            "Trombone",
            "Tuba",
            "Muted Trumpet",
            "French Horn",
            "Brass Section",
            "Synth Brass 1",
            "Synth Brass 2",
        ],
    ),
    (
        "Reed",
        [
            "Soprano Sax",
            "Alto Sax",
            "Tenor Sax",
            "Baritone Sax",
            "Oboe",
            "English Horn",
            "Bassoon",
            "Clarinet",
        ],
    ),
    (
        "Pipe",
        [
            "Piccolo",
            "Flute",
            "Recorder",
            "Pan Flute",
            "Blown Bottle",
            "Shakuhachi",
            "Whistle",
            "Ocarina",
        ],
    ),
    (
        "Synth Lead",
        [
            "Lead 1 (square)",
            "Lead 2 (sawtooth)",
            "Lead 3 (calliope)",
            "Lead 4 (chiff)",
            "Lead 5 (charang)",
            "Lead 6 (voice)",
            "Lead 7 (fifths)",
            "Lead 8 (bass + lead)",
        ],
    ),
    (
        "Synth Pad",
        [
            "Pad 1 (new age)",
            "Pad 2 (warm)",
            "Pad 3 (polysynth)",
            "Pad 4 (choir)",
            "Pad 5 (bowed)",
            "Pad 6 (metallic)",
            "Pad 7 (halo)",
            "Pad 8 (sweep)",
        ],
    ),
    (
        "Synth Effects",
        [
            "FX 1 (rain)",
            "FX 2 (soundtrack)",
            "FX 3 (crystal)",
            "FX 4 (atmosphere)",
            "FX 5 (brightness)",
            "FX 6 (goblins)",
            "FX 7 (echoes)",
            "FX 8 (sci-fi)",
        ],
    ),
    (
        "Ethnic",
        [
            "Sitar",
            "Banjo",
            "Shamisen",
            "Koto",
            "Kalimba",
            "Bag pipe",
            "Fiddle",
            "Shanai",
        ],
    ),
    (
        "Percussive",
        [
            "Tinkle Bell",
            "Agogo",
            "Steel Drums",
            "Woodblock",
            "Taiko Drum",
            "Melodic Tom",
            "Synth Drum",
            "Reverse Cymbal",
        ],
    ),
    (
        "Sound Effects",
        [
            "Guitar Fret Noise",
            "Breath Noise",
            "Seashore",
            "Bird Tweet",
            "Telephone Ring",
            "Helicopter",
            "Applause",
            "Gunshot",
        ],
    ),
]

GM_INSTRUMENTS: list[dict[str, Any]] = [
    {"program": idx, "name": name, "category": category}
    for idx, (category, name) in enumerate(
        (cat, inst) for cat, names in GM_CATEGORIES for inst in names
    )
]

_NOTE_OFFSETS = {
    "C": 0,
    "D": 2,
    "E": 4,
    "F": 5,
    "G": 7,
    "A": 9,
    "B": 11,
}
_NOTE_RE = re.compile(r"^\s*([A-Ga-g])([#b]?)(-?\d+)\s*$")


def _clamp_int(val: int | float, low: int, high: int) -> int:
    return max(low, min(high, int(round(val))))


def _parse_pitch(pitch: int | str) -> int:
    """Convert an integer MIDI note (0-127) or note name (e.g. 'D4', 'F#4', 'Bb3') to MIDI note number."""
    if isinstance(pitch, (int, float)) and not isinstance(pitch, bool):
        note = int(round(pitch))
        if not 0 <= note <= 127:
            raise ValueError(f"MIDI pitch out of range (0-127): {pitch}")
        return note

    if isinstance(pitch, str):
        text = pitch.strip()
        if text.lstrip("-").isdigit():
            note = int(text)
            if not 0 <= note <= 127:
                raise ValueError(f"MIDI pitch out of range (0-127): {pitch}")
            return note
        match = _NOTE_RE.match(text)
        if not match:
            raise ValueError(f"Invalid note name: {pitch!r}")
        letter, accidental, octave_str = match.groups()
        semitone = _NOTE_OFFSETS[letter.upper()]
        if accidental == "#":
            semitone += 1
        elif accidental == "b":
            semitone -= 1
        octave = int(octave_str)
        # Standard scientific pitch notation: C4 = 60 -> (4 + 1) * 12 + 0 = 60
        midi_num = (octave + 1) * 12 + semitone
        if not 0 <= midi_num <= 127:
            raise ValueError(f"Note {pitch!r} resolves to MIDI {midi_num}, out of 0-127 range")
        return midi_num

    raise ValueError(f"Unsupported pitch type: {type(pitch).__name__}")


def _find_fluidsynth() -> Path | None:
    """Locate the local FluidSynth executable, falling back to PATH."""
    if BIN_DIR.exists():
        for exe_name in ("fluidsynth.exe", "fluidsynth"):
            matches = sorted(BIN_DIR.rglob(exe_name))
            if matches:
                return matches[0]
    system_bin = shutil.which("fluidsynth")
    return Path(system_bin) if system_bin else None


def _find_ffmpeg() -> tuple[Path | None, Path | None]:
    """Locate ffmpeg and ffprobe executables."""
    env_ffmpeg = os.environ.get("FLUIDSYNTH_FFMPEG_PATH", "").strip()
    ffmpeg_path = env_ffmpeg if (env_ffmpeg and Path(env_ffmpeg).exists()) else shutil.which("ffmpeg")

    ffprobe_path = shutil.which("ffprobe")
    if not ffprobe_path and ffmpeg_path:
        sibling = Path(ffmpeg_path).with_name(
            "ffprobe.exe" if sys.platform == "win32" else "ffprobe"
        )
        if sibling.exists():
            ffprobe_path = str(sibling)

    return (
        Path(ffmpeg_path) if ffmpeg_path else None,
        Path(ffprobe_path) if ffprobe_path else None,
    )


def _discover_soundfonts() -> list[dict[str, Any]]:
    """Return metadata for all .sf2 and .sf3 files inside SOUNDFONTS_DIR."""
    files = sorted(
        [
            p
            for p in SOUNDFONTS_DIR.iterdir()
            if p.is_file() and p.suffix.lower() in {".sf2", ".sf3"}
        ],
        key=lambda p: (
            0 if p.name.lower() == "musescore_general.sf2" else 1 if p.suffix.lower() == ".sf2" else 2,
            p.name.lower(),
        ),
    )
    return [
        {
            "name": p.name,
            "path": str(p),
            "format": p.suffix.lower().lstrip("."),
            "size_mb": round(p.stat().st_size / (1024 * 1024), 2),
        }
        for p in files
    ]


def _read_soundfont_presets(sf_path: Path) -> list[dict[str, Any]]:
    """Parse preset headers (bank, program, name) from a SoundFont RIFF pdta/phdr chunk."""
    with sf_path.open("rb") as f:
        header = f.read(12)
        if len(header) < 12 or header[:4] != b"RIFF" or header[8:12] != b"sfbk":
            raise ValueError(f"Not a valid SoundFont (.sf2/.sf3) RIFF file: {sf_path}")
        riff_end = 8 + struct.unpack_from("<I", header, 4)[0]

        while f.tell() + 8 <= riff_end:
            chunk_hdr = f.read(8)
            if len(chunk_hdr) < 8:
                break
            chunk_id = chunk_hdr[:4]
            chunk_size = struct.unpack_from("<I", chunk_hdr, 4)[0]
            chunk_start = f.tell()

            if chunk_id == b"LIST" and chunk_size >= 4:
                list_type = f.read(4)
                if list_type == b"pdta":
                    pdta_end = chunk_start + chunk_size
                    while f.tell() + 8 <= pdta_end:
                        sub_hdr = f.read(8)
                        if len(sub_hdr) < 8:
                            break
                        sub_id = sub_hdr[:4]
                        sub_size = struct.unpack_from("<I", sub_hdr, 4)[0]
                        if sub_id == b"phdr":
                            raw_phdr = f.read(sub_size)
                            presets: list[dict[str, Any]] = []
                            # Each SF2 preset header record is 38 bytes; final record is 'EOP'.
                            for offset in range(0, len(raw_phdr) - 37, 38):
                                raw_name, preset, bank = struct.unpack_from(
                                    "<20sHH", raw_phdr, offset
                                )
                                name = (
                                    raw_name.split(b"\x00", 1)[0]
                                    .decode("latin1", errors="replace")
                                    .strip()
                                )
                                if name and name != "EOP":
                                    presets.append(
                                        {
                                            "bank": int(bank),
                                            "program": int(preset),
                                            "name": name,
                                        }
                                    )
                            presets.sort(key=lambda item: (item["bank"], item["program"]))
                            return presets
                        f.seek(sub_size + (sub_size & 1), os.SEEK_CUR)
                    break

            f.seek(chunk_start + chunk_size + (chunk_size & 1), os.SEEK_SET)

    raise ValueError(f"Preset header chunk (pdta/phdr) not found in {sf_path}")


def _resolve_soundfont(soundfont: str) -> Path:
    """Resolve an explicit SoundFont path/name or pick the default SoundFont."""
    if soundfont:
        candidate = Path(soundfont)
        if candidate.is_file():
            return candidate
        in_dir = SOUNDFONTS_DIR / soundfont
        if in_dir.is_file():
            return in_dir
        # Case-insensitive stem/name match in SOUNDFONTS_DIR
        target = soundfont.lower()
        for sf in _discover_soundfonts():
            sf_path = Path(sf["path"])
            if sf_path.name.lower() == target or sf_path.stem.lower() == target:
                return sf_path
        raise FileNotFoundError(f"SoundFont not found: {soundfont}")

    available = _discover_soundfonts()
    if not available:
        raise FileNotFoundError(
            f"No .sf2 or .sf3 SoundFonts found in {SOUNDFONTS_DIR}"
        )
    return Path(available[0]["path"])


def _resolve_output_path(path_str: str, default_ext: str = "") -> Path:
    """Resolve relative paths inside OUTPUT_DIR and ensure parent directory exists."""
    p = Path(path_str)
    if not p.is_absolute():
        p = OUTPUT_DIR / p
    if default_ext and not p.suffix:
        p = p.with_suffix(default_ext)
    p.parent.mkdir(parents=True, exist_ok=True)
    return p


def _resolve_input_midi(path_str: str) -> Path:
    """Resolve an existing MIDI file path directly or under OUTPUT_DIR."""
    p = Path(path_str)
    if p.is_file():
        return p
    if not p.is_absolute():
        in_out = OUTPUT_DIR / p
        if in_out.is_file():
            return in_out
    raise FileNotFoundError(f"MIDI file not found: {path_str}")


def _estimate_duration_seconds(
    total_beats: float,
    initial_bpm: float,
    tempo_changes: list[tuple[float, float]],
) -> float:
    """Compute exact playback duration in seconds given beat-indexed tempo changes."""
    if total_beats <= 0:
        return 0.0
    changes = sorted((b, bpm) for b, bpm in tempo_changes if b < total_beats)
    cur_beat = 0.0
    cur_bpm = initial_bpm
    elapsed = 0.0
    for change_beat, new_bpm in changes:
        if change_beat <= cur_beat:
            cur_bpm = new_bpm
            continue
        elapsed += (change_beat - cur_beat) * (60.0 / cur_bpm)
        cur_beat = change_beat
        cur_bpm = new_bpm
    elapsed += (total_beats - cur_beat) * (60.0 / cur_bpm)
    return round(elapsed, 3)


def _probe_audio_info(
    audio_path: Path, ffprobe_exe: Path | None
) -> dict[str, Any]:
    """Get audio duration and stream info via ffprobe or wave fallback."""
    info: dict[str, Any] = {
        "size_bytes": audio_path.stat().st_size,
        "size_mb": round(audio_path.stat().st_size / (1024 * 1024), 3),
    }
    if ffprobe_exe:
        proc = subprocess.run(
            [
                str(ffprobe_exe),
                "-v",
                "error",
                "-show_entries",
                "format=duration,bit_rate:stream=sample_rate,channels,codec_name",
                "-of",
                "json",
                str(audio_path),
            ],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
        )
        if proc.returncode == 0 and (proc.stdout or "").strip():
            try:
                parsed = json.loads(proc.stdout)
                fmt = parsed.get("format", {})
                streams = parsed.get("streams", [])
                if "duration" in fmt:
                    info["duration_seconds"] = round(float(fmt["duration"]), 3)
                if streams:
                    s0 = streams[0]
                    info["sample_rate"] = int(s0.get("sample_rate", 0))
                    info["channels"] = int(s0.get("channels", 0))
                    info["codec"] = s0.get("codec_name")
                return info
            except (json.JSONDecodeError, ValueError, TypeError):
                pass

    if audio_path.suffix.lower() == ".wav":
        with wave.open(str(audio_path), "rb") as wf:
            frames = wf.getnframes()
            rate = wf.getframerate()
            info["duration_seconds"] = round(frames / float(rate), 3) if rate else 0.0
            info["sample_rate"] = rate
            info["channels"] = wf.getnchannels()
    return info


mcp = MCPServer("fluidsynth")


@mcp.tool()
def list_soundfonts() -> dict[str, Any]:
    """List all .sf2 and .sf3 SoundFont instrument libraries in the soundfonts directory."""
    soundfonts = _discover_soundfonts()
    fs_exe = _find_fluidsynth()
    ffmpeg_exe, _ = _find_ffmpeg()
    return {
        "soundfonts_dir": str(SOUNDFONTS_DIR),
        "default_soundfont": soundfonts[0]["name"] if soundfonts else None,
        "count": len(soundfonts),
        "soundfonts": soundfonts,
        "fluidsynth_path": str(fs_exe) if fs_exe else None,
        "ffmpeg_path": str(ffmpeg_exe) if ffmpeg_exe else None,
    }


@mcp.tool()
def list_gm_instruments(query: str = "") -> dict[str, Any]:
    """Search the 128 General MIDI Level 1 instrument programs (0-127) by name or category.

    Note: MIDI channel 9 (0-indexed) is reserved for General MIDI percussion/drum kits.
    """
    q = query.strip().lower()
    matches = [
        inst
        for inst in GM_INSTRUMENTS
        if not q or q in inst["name"].lower() or q in inst["category"].lower()
    ]
    return {
        "query": query,
        "count": len(matches),
        "drum_channel": 9,
        "instruments": matches,
    }


@mcp.tool()
def list_soundfont_presets(
    soundfont: str = "",
    query: str = "",
    bank: int | None = None,
) -> dict[str, Any]:
    """Inspect all available banks and presets inside a .sf2/.sf3 SoundFont file.

    Args:
        soundfont: SoundFont filename in soundfonts/ or full path (defaults to active SoundFont).
        query: Optional case-insensitive substring filter on preset name (e.g. 'Mellow', 'Brush', 'Expr').
        bank: Optional bank number filter (e.g. 0 for standard GM, 8/17/20 for extended banks, 128 for drum kits).
    """
    sf_path = _resolve_soundfont(soundfont)
    all_presets = _read_soundfont_presets(sf_path)
    available_banks = sorted({p["bank"] for p in all_presets})

    q = query.strip().lower()
    filtered = [
        p
        for p in all_presets
        if (bank is None or p["bank"] == bank) and (not q or q in p["name"].lower())
    ]
    return {
        "soundfont": sf_path.name,
        "soundfont_path": str(sf_path),
        "total_presets": len(all_presets),
        "available_banks": available_banks,
        "query": query,
        "bank_filter": bank,
        "count": len(filtered),
        "presets": filtered,
    }


@mcp.tool()
def compose_midi(
    output_path: str,
    tempo: float = 72.0,
    tracks: list[dict[str, Any]] | None = None,
    time_signature: list[int] | None = None,
    tempo_changes: list[dict[str, Any]] | None = None,
    ticks_per_beat: int = 480,
) -> dict[str, Any]:
    """Compose a multi-track Type-1 MIDI file with expressive control changes and tempo curves.

    Args:
        output_path: Output .mid file path (relative paths are placed inside output/).
        tempo: Initial tempo in BPM (default 72.0).
        tracks: List of track dicts. Each track supports:
            - name (str): Track label
            - channel (int): MIDI channel 0-15 (use 9 for percussion kits)
            - bank (int, default 0): SoundFont Bank Select MSB (0-127) for melodic channels
              (ignored on channel 9, which uses Bank 128 percussion kits via program)
            - program (int): Preset program 0-127 (or Bank 128 drum kit program on channel 9,
              e.g. 0=Standard, 25=TR-808, 32=Jazz, 40=Brush, 48=Orchestra Kit)
            - volume (int, default 100): Track volume CC7 (0-127)
            - pan (int, default 64): Stereo pan CC10 (0=left, 64=center, 127=right)
            - reverb_send (int, default 64): Reverb send CC91 (0-127)
            - chorus_send (int, default 20): Chorus send CC93 (0-127)
            - notes: List of {"pitch": int|str, "start_beat": float, "duration_beats": float, "velocity": int}
            - control_changes: Optional list of {"cc": int, "value": int, "beat": float}
        time_signature: [numerator, denominator], default [4, 4].
        tempo_changes: Optional list of {"beat": float, "bpm": float} for ritardando/accelerando.
        ticks_per_beat: MIDI PPQN resolution (default 480).
    """
    if not tracks:
        raise ValueError("tracks must be a non-empty list of track definitions")
    if tempo <= 0:
        raise ValueError(f"tempo must be positive, got {tempo}")
    if ticks_per_beat <= 0:
        raise ValueError(f"ticks_per_beat must be positive, got {ticks_per_beat}")

    ts = time_signature or [4, 4]
    if len(ts) != 2 or ts[0] <= 0 or ts[1] <= 0:
        raise ValueError(f"time_signature must be [numerator, denominator], got {ts}")

    midi_path = _resolve_output_path(output_path, default_ext=".mid")
    mid = mido.MidiFile(type=1, ticks_per_beat=ticks_per_beat)

    # Track 0: Conductor / Meta track (time signature and tempo map)
    conductor = mido.MidiTrack()
    mid.tracks.append(conductor)
    conductor_events: list[tuple[int, int, int, mido.MetaMessage]] = []
    seq = 0

    conductor_events.append((0, 0, seq, mido.MetaMessage("track_name", name="Conductor", time=0)))
    seq += 1
    conductor_events.append(
        (
            0,
            1,
            seq,
            mido.MetaMessage(
                "time_signature",
                numerator=int(ts[0]),
                denominator=int(ts[1]),
                clocks_per_click=24,
                notated_32nd_notes_per_beat=8,
                time=0,
            ),
        )
    )
    seq += 1

    parsed_tempo_changes: list[tuple[float, float]] = []
    initial_bpm = float(tempo)
    if tempo_changes:
        for tc in tempo_changes:
            b = float(tc["beat"])
            bpm = float(tc["bpm"])
            if b < 0 or bpm <= 0:
                raise ValueError(f"Invalid tempo change entry: {tc}")
            parsed_tempo_changes.append((b, bpm))

    # Only emit base tempo at beat 0 if no explicit beat-0 override exists
    has_beat_zero = any(b == 0.0 for b, _ in parsed_tempo_changes)
    if not has_beat_zero:
        conductor_events.append(
            (0, 2, seq, mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(initial_bpm), time=0))
        )
        seq += 1

    for b, bpm in sorted(parsed_tempo_changes, key=lambda x: x[0]):
        tick = max(0, int(round(b * ticks_per_beat)))
        conductor_events.append(
            (tick, 2, seq, mido.MetaMessage("set_tempo", tempo=mido.bpm2tempo(bpm), time=0))
        )
        seq += 1
        if b == 0.0:
            initial_bpm = bpm

    conductor_events.sort(key=lambda item: (item[0], item[1], item[2]))
    last_tick = 0
    for abs_tick, _, _, msg in conductor_events:
        conductor.append(msg.copy(time=abs_tick - last_tick))
        last_tick = abs_tick
    conductor.append(mido.MetaMessage("end_of_track", time=0))

    total_notes = 0
    max_beat = 0.0
    track_summaries: list[dict[str, Any]] = []

    for idx, tr_cfg in enumerate(tracks):
        track = mido.MidiTrack()
        mid.tracks.append(track)

        tr_name = str(tr_cfg.get("name") or f"Track {idx + 1}")
        channel = _clamp_int(tr_cfg.get("channel", idx % 16), 0, 15)
        bank = _clamp_int(tr_cfg.get("bank", 0), 0, 127)
        program = _clamp_int(tr_cfg.get("program", 0), 0, 127)
        volume = _clamp_int(tr_cfg.get("volume", 100), 0, 127)
        pan = _clamp_int(tr_cfg.get("pan", 64), 0, 127)
        reverb_send = _clamp_int(tr_cfg.get("reverb_send", 64), 0, 127)
        chorus_send = _clamp_int(tr_cfg.get("chorus_send", 20), 0, 127)

        events: list[tuple[int, int, int, mido.Message | mido.MetaMessage]] = []
        ev_seq = 0

        events.append((0, 0, ev_seq, mido.MetaMessage("track_name", name=tr_name, time=0)))
        ev_seq += 1
        if channel != 9:
            events.append(
                (0, 1, ev_seq, mido.Message("control_change", channel=channel, control=0, value=bank, time=0))
            )
            ev_seq += 1
            events.append(
                (0, 1, ev_seq, mido.Message("control_change", channel=channel, control=32, value=0, time=0))
            )
            ev_seq += 1
        events.append(
            (0, 1, ev_seq, mido.Message("program_change", channel=channel, program=program, time=0))
        )
        ev_seq += 1

        for cc_num, cc_val in (
            (7, volume),
            (10, pan),
            (91, reverb_send),
            (93, chorus_send),
        ):
            events.append(
                (
                    0,
                    2,
                    ev_seq,
                    mido.Message("control_change", channel=channel, control=cc_num, value=cc_val, time=0),
                )
            )
            ev_seq += 1

        for cc_item in tr_cfg.get("control_changes") or []:
            cc_beat = max(0.0, float(cc_item["beat"]))
            cc_tick = int(round(cc_beat * ticks_per_beat))
            cc_num = _clamp_int(cc_item["cc"], 0, 127)
            cc_val = _clamp_int(cc_item["value"], 0, 127)
            events.append(
                (
                    cc_tick,
                    4,
                    ev_seq,
                    mido.Message("control_change", channel=channel, control=cc_num, value=cc_val, time=0),
                )
            )
            ev_seq += 1

        track_note_count = 0
        for note_item in tr_cfg.get("notes") or []:
            pitch = _parse_pitch(note_item["pitch"])
            start_beat = max(0.0, float(note_item["start_beat"]))
            dur_beats = float(note_item["duration_beats"])
            if dur_beats <= 0:
                continue
            velocity = _clamp_int(note_item.get("velocity", 72), 1, 127)

            start_tick = int(round(start_beat * ticks_per_beat))
            dur_ticks = max(1, int(round(dur_beats * ticks_per_beat)))
            end_tick = start_tick + dur_ticks

            events.append(
                (
                    start_tick,
                    5,
                    ev_seq,
                    mido.Message("note_on", channel=channel, note=pitch, velocity=velocity, time=0),
                )
            )
            ev_seq += 1
            events.append(
                (
                    end_tick,
                    3,
                    ev_seq,
                    mido.Message("note_off", channel=channel, note=pitch, velocity=0, time=0),
                )
            )
            ev_seq += 1

            track_note_count += 1
            total_notes += 1
            max_beat = max(max_beat, start_beat + dur_beats)

        events.sort(key=lambda item: (item[0], item[1], item[2]))
        cur_tick = 0
        for abs_tick, _, _, msg in events:
            track.append(msg.copy(time=abs_tick - cur_tick))
            cur_tick = abs_tick
        track.append(mido.MetaMessage("end_of_track", time=0))

        track_summaries.append(
            {
                "name": tr_name,
                "channel": channel,
                "bank": 128 if channel == 9 else bank,
                "program": program,
                "instrument": (
                    f"Percussion Kit (Bank 128, Program {program})"
                    if channel == 9
                    else (
                        GM_INSTRUMENTS[program]["name"]
                        if bank == 0
                        else f"Bank {bank} Program {program}"
                    )
                ),
                "note_count": track_note_count,
            }
        )

    mid.save(str(midi_path))
    est_seconds = _estimate_duration_seconds(max_beat, initial_bpm, parsed_tempo_changes)

    return {
        "success": True,
        "midi_path": str(midi_path),
        "tempo": tempo,
        "time_signature": ts,
        "ticks_per_beat": ticks_per_beat,
        "total_beats": round(max_beat, 3),
        "estimated_duration_seconds": est_seconds,
        "total_notes": total_notes,
        "tracks": track_summaries,
    }


def _invoke_fluidsynth(
    fs_exe: Path,
    sf_path: Path,
    midi_file: Path,
    raw_wav: Path,
    sample_rate: int,
    gain: float,
    reverb: bool,
    reverb_room_size: float,
    reverb_damp: float,
    reverb_width: float,
    reverb_level: float,
    chorus: bool,
    chorus_level: float,
) -> None:
    """Invoke FluidSynth CLI in non-interactive fast-render mode to produce a raw WAV."""
    cmd = [
        str(fs_exe),
        "-n",
        "-i",
        "-q",
        "-T",
        "wav",
        "-F",
        str(raw_wav),
        "-r",
        str(int(sample_rate)),
        "-g",
        str(float(gain)),
        "-o",
        f"synth.reverb.active={1 if reverb else 0}",
        "-o",
        f"synth.reverb.room-size={float(reverb_room_size)}",
        "-o",
        f"synth.reverb.damp={float(reverb_damp)}",
        "-o",
        f"synth.reverb.width={float(reverb_width)}",
        "-o",
        f"synth.reverb.level={float(reverb_level)}",
        "-o",
        f"synth.chorus.active={1 if chorus else 0}",
        "-o",
        f"synth.chorus.level={float(chorus_level)}",
        str(sf_path),
        str(midi_file),
    ]
    logger.info("Rendering %s with %s", midi_file.name, sf_path.name)
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0 or not raw_wav.exists() or raw_wav.stat().st_size == 0:
        err_msg = (proc.stderr or "").strip() or (proc.stdout or "").strip()
        raise RuntimeError(
            f"FluidSynth render failed (code {proc.returncode}): {err_msg}"
        )


def _detect_trailing_trim_end(
    raw_wav: Path,
    raw_dur: float,
    ffmpeg_exe: Path,
    keep_tail_seconds: float = 2.0,
    noise_db: str = "-58dB",
) -> float | None:
    """Return a trimmed end timestamp if FluidSynth left >keep_tail_seconds of trailing silence."""
    proc = subprocess.run(
        [
            str(ffmpeg_exe),
            "-hide_banner",
            "-i",
            str(raw_wav),
            "-af",
            f"silencedetect=noise={noise_db}:d={keep_tail_seconds}",
            "-f",
            "null",
            "-",
        ],
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        return None

    stderr_text = proc.stderr or ""
    starts = [float(m) for m in re.findall(r"silence_start:\s*([0-9.]+)", stderr_text)]
    ends = [float(m) for m in re.findall(r"silence_end:\s*([0-9.]+)", stderr_text)]
    if not starts or not ends:
        return None

    last_start = starts[-1]
    last_end = ends[-1]
    # Only trim if the silence runs right up to the end of the file
    if raw_dur - last_end <= 0.25 and (last_end - last_start) > keep_tail_seconds:
        return min(raw_dur, last_start + keep_tail_seconds)
    return None


def _render_single_output(
    raw_wav: Path,
    final_path: Path,
    sample_rate: int,
    normalize: bool,
    tail_fade_seconds: float,
    ffmpeg_exe: Path | None,
    ffprobe_exe: Path | None,
) -> dict[str, Any]:
    """Post-process raw FluidSynth WAV (trim dead silence, loudnorm, fade out, encode)."""
    ext = final_path.suffix.lower()

    if not ffmpeg_exe:
        if ext != ".wav":
            raise RuntimeError(
                f"FFmpeg is required to export {ext}, but ffmpeg was not found."
            )
        shutil.copyfile(raw_wav, final_path)
        return _probe_audio_info(final_path, ffprobe_exe)

    with wave.open(str(raw_wav), "rb") as wf:
        raw_dur = wf.getnframes() / float(wf.getframerate())

    trim_end = _detect_trailing_trim_end(raw_wav, raw_dur, ffmpeg_exe) if normalize else None
    effective_dur = trim_end if trim_end is not None else raw_dur

    filters: list[str] = []
    if normalize:
        filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")

    if tail_fade_seconds > 0 and effective_dur > tail_fade_seconds + 0.5:
        fade_start = max(0.0, effective_dur - tail_fade_seconds)
        filters.append(f"afade=t=out:st={fade_start:.3f}:d={tail_fade_seconds:.3f}")

    cmd = [str(ffmpeg_exe), "-y", "-hide_banner", "-loglevel", "error", "-i", str(raw_wav)]
    if trim_end is not None:
        cmd.extend(["-t", f"{trim_end:.3f}"])
    if filters:
        cmd.extend(["-af", ",".join(filters)])
    cmd.extend(["-ar", str(sample_rate)])

    if ext == ".mp3":
        cmd.extend(["-c:a", "libmp3lame", "-b:a", "192k"])
    elif ext == ".wav":
        cmd.extend(["-c:a", "pcm_s16le"])

    cmd.append(str(final_path))
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"FFmpeg post-processing failed: {(proc.stderr or '').strip()}")

    return _probe_audio_info(final_path, ffprobe_exe)


@mcp.tool()
def render_midi_to_audio(
    midi_path: str,
    output_path: str,
    soundfont: str = "",
    sample_rate: int = 44100,
    gain: float = 0.65,
    reverb: bool = True,
    reverb_room_size: float = 0.72,
    reverb_damp: float = 0.45,
    reverb_width: float = 0.8,
    reverb_level: float = 0.55,
    chorus: bool = True,
    chorus_level: float = 0.35,
    normalize: bool = True,
    tail_fade_seconds: float = 2.0,
) -> dict[str, Any]:
    """Render a MIDI file to WAV or MP3 using FluidSynth and a SoundFont (.sf2/.sf3).

    Args:
        midi_path: Path to input .mid file (or relative filename inside output/).
        output_path: Output audio file (.wav or .mp3). Relative paths are placed in output/.
        soundfont: SoundFont filename in soundfonts/ or full path (defaults to MuseScore_General.sf2).
        sample_rate: Sample rate in Hz (default 44100).
        gain: FluidSynth master gain (default 0.65).
        reverb: Enable FluidSynth reverb engine.
        reverb_room_size: Reverb room size (0.0-1.0).
        reverb_damp: Reverb damping (0.0-1.0).
        reverb_width: Reverb stereo width (0.0-100.0).
        reverb_level: Reverb output level (0.0-1.0).
        chorus: Enable FluidSynth chorus engine.
        chorus_level: Chorus output level (0.0-10.0).
        normalize: Apply EBU R128 loudness normalization (-16 LUFS) via FFmpeg.
        tail_fade_seconds: Smooth fade-out applied to the end of the rendered audio.
    """
    fs_exe = _find_fluidsynth()
    if not fs_exe:
        raise RuntimeError(
            f"FluidSynth binary not found under {BIN_DIR} or in PATH."
        )

    midi_file = _resolve_input_midi(midi_path)
    sf_path = _resolve_soundfont(soundfont)
    final_path = _resolve_output_path(output_path, default_ext=".wav")
    ffmpeg_exe, ffprobe_exe = _find_ffmpeg()

    with tempfile.NamedTemporaryFile(
        prefix="fs_raw_", suffix=".wav", dir=str(final_path.parent), delete=False
    ) as tmp:
        raw_wav = Path(tmp.name)

    try:
        _invoke_fluidsynth(
            fs_exe=fs_exe,
            sf_path=sf_path,
            midi_file=midi_file,
            raw_wav=raw_wav,
            sample_rate=int(sample_rate),
            gain=float(gain),
            reverb=reverb,
            reverb_room_size=float(reverb_room_size),
            reverb_damp=float(reverb_damp),
            reverb_width=float(reverb_width),
            reverb_level=float(reverb_level),
            chorus=chorus,
            chorus_level=float(chorus_level),
        )

        audio_info = _render_single_output(
            raw_wav=raw_wav,
            final_path=final_path,
            sample_rate=int(sample_rate),
            normalize=normalize,
            tail_fade_seconds=float(tail_fade_seconds),
            ffmpeg_exe=ffmpeg_exe,
            ffprobe_exe=ffprobe_exe,
        )
    finally:
        if raw_wav.exists():
            raw_wav.unlink(missing_ok=True)

    return {
        "success": True,
        "midi_path": str(midi_file),
        "output_path": str(final_path),
        "soundfont": sf_path.name,
        "soundfont_path": str(sf_path),
        **audio_info,
    }


@mcp.tool()
def compose_and_render(
    name: str,
    tracks: list[dict[str, Any]],
    tempo: float = 72.0,
    time_signature: list[int] | None = None,
    tempo_changes: list[dict[str, Any]] | None = None,
    ticks_per_beat: int = 480,
    soundfont: str = "",
    export_wav: bool = True,
    export_mp3: bool = True,
    sample_rate: int = 44100,
    gain: float = 0.65,
    reverb: bool = True,
    reverb_room_size: float = 0.72,
    reverb_damp: float = 0.45,
    reverb_width: float = 0.8,
    reverb_level: float = 0.55,
    chorus: bool = True,
    chorus_level: float = 0.35,
    normalize: bool = True,
    tail_fade_seconds: float = 2.0,
) -> dict[str, Any]:
    """Compose a multi-track MIDI file and render it to WAV and/or MP3 in one step.

    Args:
        name: Base name or path prefix (e.g. 'moonlit_garden' -> output/moonlit_garden.mid, .wav, .mp3).
        tracks: Track definitions (same schema as compose_midi).
        tempo: Initial tempo in BPM.
        time_signature: [numerator, denominator], default [4, 4].
        tempo_changes: Optional list of {"beat": float, "bpm": float}.
        ticks_per_beat: MIDI PPQN resolution.
        soundfont: SoundFont name or path (defaults to MuseScore_General.sf2).
        export_wav: Whether to write a .wav output.
        export_mp3: Whether to write a .mp3 output (192 kbps).
        sample_rate: Output sample rate in Hz.
        gain: FluidSynth master gain.
        reverb: Enable FluidSynth reverb.
        reverb_room_size: Reverb room size (0.0-1.0).
        reverb_damp: Reverb damping (0.0-1.0).
        reverb_width: Reverb stereo width (0.0-100.0).
        reverb_level: Reverb output level (0.0-1.0).
        chorus: Enable FluidSynth chorus.
        chorus_level: Chorus output level.
        normalize: Apply loudness normalization via FFmpeg.
        tail_fade_seconds: Smooth fade-out at the end of rendered audio.
    """
    if not export_wav and not export_mp3:
        raise ValueError("At least one of export_wav or export_mp3 must be True")

    base_path = Path(name)
    if base_path.suffix.lower() in {".mid", ".midi", ".wav", ".mp3"}:
        base_path = base_path.with_suffix("")
    if not base_path.is_absolute():
        base_path = OUTPUT_DIR / base_path
    base_path.parent.mkdir(parents=True, exist_ok=True)

    midi_path = base_path.with_suffix(".mid")
    midi_result = compose_midi(
        output_path=str(midi_path),
        tempo=tempo,
        tracks=tracks,
        time_signature=time_signature,
        tempo_changes=tempo_changes,
        ticks_per_beat=ticks_per_beat,
    )

    fs_exe = _find_fluidsynth()
    if not fs_exe:
        raise RuntimeError(
            f"FluidSynth binary not found under {BIN_DIR} or in PATH."
        )
    sf_path = _resolve_soundfont(soundfont)
    ffmpeg_exe, ffprobe_exe = _find_ffmpeg()

    rendered: dict[str, Any] = {}
    with tempfile.NamedTemporaryFile(
        prefix="fs_raw_", suffix=".wav", dir=str(base_path.parent), delete=False
    ) as tmp:
        raw_wav = Path(tmp.name)

    try:
        _invoke_fluidsynth(
            fs_exe=fs_exe,
            sf_path=sf_path,
            midi_file=midi_path,
            raw_wav=raw_wav,
            sample_rate=int(sample_rate),
            gain=float(gain),
            reverb=reverb,
            reverb_room_size=float(reverb_room_size),
            reverb_damp=float(reverb_damp),
            reverb_width=float(reverb_width),
            reverb_level=float(reverb_level),
            chorus=chorus,
            chorus_level=float(chorus_level),
        )

        if export_wav:
            wav_path = base_path.with_suffix(".wav")
            wav_info = _render_single_output(
                raw_wav=raw_wav,
                final_path=wav_path,
                sample_rate=int(sample_rate),
                normalize=normalize,
                tail_fade_seconds=float(tail_fade_seconds),
                ffmpeg_exe=ffmpeg_exe,
                ffprobe_exe=ffprobe_exe,
            )
            rendered["wav"] = {"path": str(wav_path), **wav_info}

        if export_mp3:
            mp3_path = base_path.with_suffix(".mp3")
            mp3_info = _render_single_output(
                raw_wav=raw_wav,
                final_path=mp3_path,
                sample_rate=int(sample_rate),
                normalize=normalize,
                tail_fade_seconds=float(tail_fade_seconds),
                ffmpeg_exe=ffmpeg_exe,
                ffprobe_exe=ffprobe_exe,
            )
            rendered["mp3"] = {"path": str(mp3_path), **mp3_info}
    finally:
        if raw_wav.exists():
            raw_wav.unlink(missing_ok=True)

    return {
        "success": True,
        "midi": midi_result,
        "soundfont": sf_path.name,
        "soundfont_path": str(sf_path),
        "outputs": rendered,
    }


def main() -> None:
    """Run the FluidSynth MCP server over stdio."""
    os.chdir(BASE_DIR)
    logger.info("Starting FluidSynth MCP server (base=%s)", BASE_DIR)
    mcp.run(transport="stdio")


if __name__ == "__main__":
    main()
