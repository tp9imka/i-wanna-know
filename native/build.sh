#!/bin/sh
# Builds native/build/IWannaKnow.app (ad hoc signed) for this Mac's architecture.
set -eu
cd "$(dirname "$0")"

APP=build/IWannaKnow.app
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS"
cp Info.plist "$APP/Contents/Info.plist"

xcrun swiftc -O -swift-version 5 -target "$(uname -m)-apple-macos13.0" \
    -framework AppKit -framework AVFoundation -framework Carbon -framework CoreAudio -framework AudioToolbox \
    Sources/*.swift -o "$APP/Contents/MacOS/IWannaKnow"

codesign --force --sign - "$APP"
codesign --verify --strict "$APP"
echo "built $(pwd)/$APP"
