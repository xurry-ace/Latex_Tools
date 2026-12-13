#!/usr/bin/env bash
# Explicit distribution command. Local builds never send anything to Apple.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${YANTAI_SIGN_IDENTITY:?需要 Developer ID Application 证书名称}"
: "${YANTAI_NOTARY_PROFILE:?需要预先配置的 notarytool 钥匙串配置名称}"
[[ "$YANTAI_SIGN_IDENTITY" == "Developer ID Application: "* ]] || {
  echo "请指定 Developer ID Application 身份" >&2
  exit 1
}
security find-identity -v -p codesigning | grep -F "\"$YANTAI_SIGN_IDENTITY\"" >/dev/null || {
  echo "当前钥匙串中没有指定的有效签名身份" >&2
  exit 1
}
xcrun notarytool history --keychain-profile "$YANTAI_NOTARY_PROFILE" >/dev/null
bash scripts/build-macos-app.sh
stage="$(mktemp -d dist-app/.release.XXXXXX)"
trap 'rm -rf "$stage"' EXIT
app="$stage/砚台.app"
ditto dist-app/砚台.app "$app"
codesign --force --options runtime --timestamp --sign "$YANTAI_SIGN_IDENTITY" "$app"
codesign --verify --strict --verbose=2 "$app"
ditto -c -k --keepParent "$app" "$stage/submit.zip"
xcrun notarytool submit "$stage/submit.zip" --keychain-profile "$YANTAI_NOTARY_PROFILE" --wait
xcrun stapler staple "$app"
xcrun stapler validate "$app"
spctl --assess --type execute --verbose "$app"
ditto -c -k --keepParent "$app" "$stage/砚台.zip"
mv "$stage/砚台.zip" dist-app/砚台.zip
echo "公证版已生成 dist-app/砚台.zip"
