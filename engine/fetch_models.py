"""Download pinned model files only during setup. Verify before replacing anything."""
from hashlib import file_digest
from pathlib import Path
from subprocess import run
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parent / "models"
WHISPER = "ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1"
VAD = "onnx-community/silero-vad/resolve/e71cae966052b992a7eca6b17738916ce0eca4ec"
SPEAKER = "onnx-community/wespeaker-voxceleb-resnet34-LM/resolve/6a61a1833ff2583aabeba044f5c8221f00b67ceb"
FILES = [
    ("large-q5.bin", f"{WHISPER}/ggml-large-v3-q5_0.bin", "d75795ecff3f83b5faa89d1900604ad8c780abd5739fae406de19f23ecd98ad1"),
    ("vad.onnx", f"{VAD}/onnx/model.onnx", "a4a068cd6cf1ea8355b84327595838ca748ec29a25bc91fc82e6c299ccdc5808"),
    ("speaker.onnx", f"{SPEAKER}/onnx/model.onnx", "3955447b0499dc9e0a4541a895df08b03c69098eba4e56c02b5603e9f7f4fcbb"),
]


def checksum(path):
    with path.open("rb") as source:
        return file_digest(source, "sha256").hexdigest()


def fetch(name, remote, digest):
    target = ROOT / name
    if target.is_file() and checksum(target) == digest:
        return
    target.parent.mkdir(parents=True, exist_ok=True)
    print(f"Downloading {name}", flush=True)
    with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
        partial = Path(tmp.name)
    try:
        run(["curl", "--fail", "--location", "--retry", "2", "--proto", "=https",
             "--output", str(partial), f"https://huggingface.co/{remote}"], check=True)
        if checksum(partial) != digest:
            raise ValueError(f"Checksum mismatch for {name}")
        partial.replace(target)
    finally:
        partial.unlink(missing_ok=True)


if __name__ == "__main__":
    for entry in FILES:
        fetch(*entry)
    print("All models verified.")
