#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "$0")/.."
export PATH="$HOME/.cargo/bin:$PWD/.runtime-node/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"

echo "▶ 1/3 构建前端 dist/..."
npm run build

echo "▶ 2/3 编译 Rust + Tauri 2 Release 二进制..."
(cd src-tauri && cargo build --release)

echo "▶ 3/3 组装 macOS 独立应用 砚台.app..."
mkdir -p dist-app
STAGE="$(mktemp -d dist-app/.build.XXXXXX)"
trap 'if [[ ! -e "$STAGE/previous.app" ]]; then rm -rf "$STAGE"; fi' EXIT
APP_DIR="$STAGE/砚台.app"
DEST="dist-app/砚台.app"
mkdir -p "$APP_DIR/Contents/MacOS" "$APP_DIR/Contents/Resources/dist"

cp src-tauri/target/release/yantai-latex "$APP_DIR/Contents/MacOS/yantai-latex"
chmod +x "$APP_DIR/Contents/MacOS/yantai-latex"
cp -R dist/. "$APP_DIR/Contents/Resources/dist/"
cp src-tauri/icons/icon.png "$APP_DIR/Contents/Resources/icon.png"

cat > "$APP_DIR/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>zh_CN</string>
  <key>CFBundleDisplayName</key>
  <string>砚台</string>
  <key>CFBundleExecutable</key>
  <string>yantai-latex</string>
  <key>CFBundleIconFile</key>
  <string>icon.png</string>
  <key>CFBundleIdentifier</key>
  <string>com.yantai.latex</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>砚台</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.2.0</string>
  <key>CFBundleVersion</key>
  <string>0.2.0</string>
  <key>LSMinimumSystemVersion</key>
  <string>12.0</string>
  <key>NSHighResolutionCapable</key>
  <true/>
</dict>
</plist>
PLIST

plutil -lint "$APP_DIR/Contents/Info.plist"
for asset in index.html pdfjs/cmaps pdfjs/standard_fonts pdfjs/wasm; do
  test -e "$APP_DIR/Contents/Resources/dist/$asset"
done
codesign --force --sign - "$APP_DIR"
codesign --verify --strict "$APP_DIR"

# Keep the previous bundle available until the replacement passes validation.
if [[ -d "$DEST" ]]; then
  mv "$DEST" "$STAGE/previous.app"
fi
if ! mv "$APP_DIR" "$DEST"; then
  if [[ -d "$STAGE/previous.app" ]]; then mv "$STAGE/previous.app" "$DEST"; fi
  exit 1
fi
rm -rf "$STAGE/previous.app"
rmdir "$STAGE"
echo "✔ 打包完成：$(pwd)/$DEST"
du -sh "$DEST"
