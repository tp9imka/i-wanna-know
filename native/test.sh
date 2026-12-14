#!/bin/sh
# Builds the app and runs the headless test (fake engine, synthetic audio, no mic, no window).
set -eu
cd "$(dirname "$0")"
./build.sh
python3 -I tests/headless_test.py build/IWannaKnow.app
