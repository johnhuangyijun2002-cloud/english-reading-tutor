#!/bin/sh
# 打一个能直接装的正式版 APK(不经过 Google Play)。密钥不在仓库里，自己保管：
#   KEYSTORE=/path/contextia-release.jks KEYSTORE_PASSWORD=... ANDROID_HOME=... sh scripts/sign-apk.sh
# 每次发新包前先把 android/app/build.gradle 的 versionCode 加 1，并且必须用同一个密钥，
# 否则手机会拒绝覆盖安装。
set -e
cd "$(dirname "$0")/.."
npm run sync:android
(cd android && ./gradlew assembleRelease --no-daemon)
OUT=android/app/build/outputs/apk/release
TOOLS="$ANDROID_HOME/build-tools/36.0.0"
"$TOOLS/zipalign" -f -p 4 "$OUT/app-release-unsigned.apk" "$OUT/contextia.apk"
"$TOOLS/apksigner" sign --ks "$KEYSTORE" --ks-pass env:KEYSTORE_PASSWORD "$OUT/contextia.apk"
"$TOOLS/apksigner" verify --print-certs "$OUT/contextia.apk"
# 网站首页的下载按钮(/download/contextia.apk)用的就是这份，提交并部署后生效
mkdir -p ../downloads && cp "$OUT/contextia.apk" ../downloads/contextia.apk
echo "OK: downloads/contextia.apk"
