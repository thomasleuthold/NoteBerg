# NoteBerg justfile - Task runner commands
#
# Cross-platform: bash on Linux/macOS, PowerShell on Windows. Recipes that only
# need npm/node/podman/just run unchanged on both. Recipes that need shell-specific
# syntax exist twice, tagged [windows] / [unix]. Publishing to the Dist share leans
# on scripts/*.ps1, so it is [windows]-only. GitHub publish has both:
# publish-github.ps1 / publish-github.sh.
# On Linux, `just build-w` builds the MSI on a Windows VM over SSH (see the
# "Build — Windows VM" section).
set shell := ["bash", "-cu"]
set windows-shell := ["powershell.exe", "-c"]
version := `node -p "require('./package.json').version"`
build := `node -p "require('./package.json').build"`
dist := "C:\\Users\\ThL\\Nextcloud\\DEV\\NoteBerg\\Dist"
# Windows build VM for the [unix] build-w: an ~/.ssh/config Host alias or user@host
win_host := env("NOTEBERG_WIN_HOST", "win-build")

# Default recipe (show available commands, in semantic source order)
default:
    @just --list --unsorted

# ===========================================================================
# Development
# ===========================================================================

# Run the Tauri desktop app in dev mode (Rust in release profile — see dev-debug for the debug profile)
[windows]
dev:
    # Nearly all day-to-day iteration is JS via Vite HMR, unaffected by the Rust
    # profile — so this reuses build-w's `release` target tree instead of also
    # maintaining a separate multi-GB `debug` tree. Switch to `just dev-debug`
    # when actually debugging Rust code (debug assertions, better backtraces).
    Get-Process -Name "NoteBerg.Recognition" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*src-tauri*" } | Stop-Process -Force -ErrorAction SilentlyContinue; $true
    just package-sidecar
    npm run tauri dev -- --release

# Run the Tauri desktop app in dev mode (Rust in release profile — see dev-debug for the debug profile)
[unix]
dev:
    # No recognition sidecar here: it is a Windows-only .NET build (package-sidecar).
    npm run tauri dev -- --release

# Run the Tauri desktop app in dev mode with Rust in debug profile (costs a separate ~15GB target tree)
[windows]
dev-debug:
    Get-Process -Name "NoteBerg.Recognition" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*src-tauri*" } | Stop-Process -Force -ErrorAction SilentlyContinue; $true
    just package-sidecar
    npm run tauri dev

# Run the Tauri desktop app in dev mode with Rust in debug profile (costs a separate ~15GB target tree)
[unix]
dev-debug:
    npm run tauri dev

# Preview the built frontend (vite preview)
preview:
    npm run preview

# ===========================================================================
# Build — desktop & mobile
# ===========================================================================

# Build the frontend only (vite build)
build:
    npm run build

# Build the Windows desktop app (MSI) and copy to the Dist share
[windows]
build-w:
    just sync-version
    if (Test-Path "src-tauri\target\release\bundle\msi\") { Remove-Item -Path "src-tauri\target\release\bundle\msi\*" -Force -Recurse -ErrorAction SilentlyContinue }
    Get-Process -Name "NoteBerg.Recognition" -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "*src-tauri*" } | Stop-Process -Force -ErrorAction SilentlyContinue; $true
    just package-sidecar
    npm run tauri build
    New-Item -ItemType Directory -Force -Path dist | Out-Null
    $msi = Get-ChildItem -Path "src-tauri\target\release\bundle\msi" -Filter "*.msi" -ErrorAction SilentlyContinue | Sort-Object LastWriteTime | Select-Object -Last 1; if (-not $msi) { Write-Error "No MSI found in src-tauri\target\release\bundle\msi — did 'npm run tauri build' produce an MSI target?"; exit 1 }; powershell -File scripts/publish-artifact.ps1 -Source $msi.FullName -Destination "{{dist}}\noteberg_windows-{{version}}.{{build}}.msi"

# Needs the Tauri Linux prerequisites (Ubuntu/Debian): sudo apt install libwebkit2gtk-4.1-dev
# build-essential curl wget file libxdo-dev libssl-dev libayatana-appindicator3-dev librsvg2-dev patchelf
# libasound2-dev
# Build the Linux desktop app (.deb, .rpm, .AppImage) and collect them in builds/linux
[unix]
build-l:
    #!/usr/bin/env bash
    set -euo pipefail
    just sync-version
    rm -rf src-tauri/target/release/bundle/deb src-tauri/target/release/bundle/rpm src-tauri/target/release/bundle/appimage
    # NO_STRIP: linuxdeploy's bundled strip chokes on newer .relr.dyn ELF sections (Ubuntu 24.04+)
    # The rpm carries the build number as its release, so a newer build upgrades an older one
    NO_STRIP=true npm run tauri build -- --config '{"bundle":{"linux":{"rpm":{"release":"{{build}}"}}}}'
    mkdir -p builds/linux
    for f in src-tauri/target/release/bundle/deb/*.deb; do
        arch="${f##*_}"; arch="${arch%.deb}"
        # Tauri's DebConfig has no version/revision field, so DEBIAN/control stays at
        # {{version}} and Ubuntu App Center refuses to upgrade an existing install of
        # the same base version. Stamp {{version}}-{{build}} into control and repack.
        tmp=$(mktemp -d); chmod 755 "$tmp"
        dpkg-deb -R "$f" "$tmp"
        sed -i -E "s/^Version:.*/Version: {{version}}-{{build}}/" "$tmp/DEBIAN/control"
        dpkg-deb --root-owner-group -b "$tmp" "builds/linux/noteberg_linux-{{version}}.{{build}}-${arch}.deb"
        rm -rf "$tmp" "$f"
    done
    for f in src-tauri/target/release/bundle/rpm/*.rpm; do
        base="${f%.rpm}"; arch="${base##*.}"
        mv -f "$f" "builds/linux/noteberg_linux-{{version}}.{{build}}-${arch}.rpm"
    done
    for f in src-tauri/target/release/bundle/appimage/*.AppImage; do
        arch="${f##*_}"; arch="${arch%.AppImage}"
        mv -f "$f" "builds/linux/noteberg_linux-{{version}}.{{build}}-${arch}.AppImage"
    done
    echo "Installers in builds/linux:" && ls -lh builds/linux

# Build the Android app (APK) and copy to the Dist share
[windows]
build-a:
    just sync-version
    if (Test-Path "src-tauri\gen\android\app\build\outputs\apk\universal\release\") { Remove-Item -Path "src-tauri\gen\android\app\build\outputs\apk\universal\release\*" -Force -Recurse -ErrorAction SilentlyContinue }
    just patch-android
    npm run tauri android build -- --apk
    New-Item -ItemType Directory -Force -Path builds | Out-Null
    powershell -File scripts/publish-artifact.ps1 -Source "src-tauri\gen\android\app\build\outputs\apk\universal\release\app-universal-release.apk" -Destination "{{dist}}\noteberg_android-{{version}}.{{build}}-universal.apk"

# Build the Android app bundle (AAB) and copy to the Dist share
[windows]
build-aab:
    just sync-version
    if (Test-Path "src-tauri\gen\android\app\build\outputs\bundle\universalRelease\") { Remove-Item -Path "src-tauri\gen\android\app\build\outputs\bundle\universalRelease\*" -Force -Recurse -ErrorAction SilentlyContinue }
    just patch-android
    npm run tauri android build -- --aab
    New-Item -ItemType Directory -Force -Path builds | Out-Null
    powershell -File scripts/publish-artifact.ps1 -Source "src-tauri\gen\android\app\build\outputs\bundle\universalRelease\app-universal-release.aab" -Destination "{{dist}}\noteberg_android-{{version}}.{{build}}.aab"

# Build all targets: Windows, Android APK, Android AAB, and Nextcloud app
[windows]
build-all:
    just build-w
    just build-a
    just build-aab
    just build-nc

# Patch auto-generated Android files that cannot be modified in source
[windows]
patch-android:
    $f = "src-tauri\gen\android\app\src\main\java\eu\noteberg\app\generated\RustWebChromeClient.kt"; $content = Get-Content $f -Raw; $patched = $content -replace '(?m)^\s*permissionList\.add\(Manifest\.permission\.MODIFY_AUDIO_SETTINGS\)\r?\n', ''; Set-Content $f $patched -NoNewline; Write-Host "patch-android: done"

# Patch auto-generated Android files that cannot be modified in source
[unix]
patch-android:
    #!/usr/bin/env bash
    set -euo pipefail
    f="src-tauri/gen/android/app/src/main/java/eu/noteberg/app/generated/RustWebChromeClient.kt"
    # The file is generated by the first Android build (wry's build script), so a
    # fresh checkout does not have it yet; _android re-patches after that build.
    if [ ! -f "$f" ]; then echo "patch-android: $f not generated yet - skipped"; exit 0; fi
    sed -i -E '/^[[:space:]]*permissionList\.add\(Manifest\.permission\.MODIFY_AUDIO_SETTINGS\)\r?$/d' "$f"
    echo "patch-android: done"

# Shared Android build step: `just _android --apk` or `just _android --aab`
[private]
[unix]
_android kind:
    #!/usr/bin/env bash
    set -euo pipefail
    just sync-version
    f="src-tauri/gen/android/app/src/main/java/eu/noteberg/app/generated/RustWebChromeClient.kt"
    fresh=0; [ -f "$f" ] || fresh=1
    just patch-android
    npm run tauri android build -- {{kind}}
    if [ "$fresh" = 1 ]; then
        echo "First Android build generated $f - patching it and rebuilding"
        just patch-android
        npm run tauri android build -- {{kind}}
    fi

# Build the Android app (APK) into builds/android
[unix]
build-a:
    rm -rf src-tauri/gen/android/app/build/outputs/apk/universal/release
    just _android --apk
    mkdir -p builds/android
    mv -f src-tauri/gen/android/app/build/outputs/apk/universal/release/app-universal-release.apk "builds/android/noteberg_android-{{version}}.{{build}}-universal.apk"
    @ls -lh builds/android

# Build the Android app bundle (AAB) into builds/android
[unix]
build-aab:
    rm -rf src-tauri/gen/android/app/build/outputs/bundle/universalRelease
    just _android --aab
    mkdir -p builds/android
    mv -f src-tauri/gen/android/app/build/outputs/bundle/universalRelease/app-universal-release.aab "builds/android/noteberg_android-{{version}}.{{build}}.aab"
    @ls -lh builds/android

# ---------------------------------------------------------------------------
# Android emulator (Linux, KVM)
# ---------------------------------------------------------------------------
# One-time: `just emu-setup` (downloads the emulator and a Google Play system
# image, about 2 GB). Then `just emu-run` installs the newest APK from
# builds/android and starts it, booting the emulator first if none is running;
# `just emu-run play` installs it as if from Google Play.
# The Play image has the Play Store, so "Rate this app" opens a real store page.

android_sdk := env("ANDROID_HOME", env("HOME", "") / "Android/Sdk")
emu_avd := "noteberg"
emu_image := "system-images;android-35;google_apis_playstore;x86_64"
# avdmanager and the emulator do not agree on a default folder for virtual devices
# (~/.config/.android/avd vs ~/.android/avd, depending on their versions): name one.
emu_avd_home := env("ANDROID_AVD_HOME", env("HOME", "") / ".android/avd")

# Install the Android emulator and create the "noteberg" virtual device (one-time)
[unix]
emu-setup:
    #!/usr/bin/env bash
    set -euo pipefail
    export ANDROID_AVD_HOME="{{emu_avd_home}}"
    mkdir -p "$ANDROID_AVD_HOME"
    sdk="{{android_sdk}}"
    yes | "$sdk/cmdline-tools/latest/bin/sdkmanager" --licenses > /dev/null || true
    "$sdk/cmdline-tools/latest/bin/sdkmanager" --install emulator platform-tools "{{emu_image}}"
    if "$sdk/emulator/emulator" -list-avds | grep -qx "{{emu_avd}}"; then
        echo "emu-setup: virtual device '{{emu_avd}}' already exists"
    else
        echo no | "$sdk/cmdline-tools/latest/bin/avdmanager" create avd \
            --name "{{emu_avd}}" --package "{{emu_image}}" --device pixel_7
        echo "emu-setup: created virtual device '{{emu_avd}}'"
    fi
    # avdmanager leaves the computer's keyboard switched off: turn it on
    config="$ANDROID_AVD_HOME/{{emu_avd}}.avd/config.ini"
    if grep -q "^hw.keyboard *=" "$config"; then
        sed -i 's/^hw.keyboard *=.*/hw.keyboard = yes/' "$config"
    else
        echo "hw.keyboard = yes" >> "$config"
    fi
    [ -w /dev/kvm ] || echo "emu-setup: warning: /dev/kvm is not writable, the emulator will be very slow (add yourself to the kvm group)"

# Boot the emulator if no device is connected, and wait until Android is ready
[unix]
emu-start:
    #!/usr/bin/env bash
    set -euo pipefail
    export ANDROID_AVD_HOME="{{emu_avd_home}}"
    mkdir -p "$ANDROID_AVD_HOME"
    sdk="{{android_sdk}}"
    adb="$sdk/platform-tools/adb"
    if "$adb" devices | grep -q "^emulator-.*device$"; then
        echo "emu-start: emulator already running"
        exit 0
    fi
    [ -x "$sdk/emulator/emulator" ] || { echo "emu-start: no emulator installed, run 'just emu-setup' first"; exit 1; }
    echo "emu-start: booting '{{emu_avd}}' (log: /tmp/noteberg-emulator.log)"
    nohup "$sdk/emulator/emulator" -avd "{{emu_avd}}" -no-snapshot-save -no-boot-anim > /tmp/noteberg-emulator.log 2>&1 &
    "$adb" wait-for-device
    until [ "$("$adb" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r')" = "1" ]; do sleep 2; done
    # Gboard shows only its stylus handwriting bar (backspace, return) instead of the
    # keyboard while handwriting input is on; keep the on-screen keyboard available
    # next to the computer's keyboard too.
    "$adb" -e shell settings put secure stylus_handwriting_enabled 0 || true
    "$adb" -e shell settings put secure show_ime_with_hard_keyboard 1 || true
    echo "emu-start: ready"

# Install an APK on the emulator and start it: `just emu-run [path.apk] [play]` (default: newest APK in builds/android; "play" makes it look installed from Google Play)
[unix]
emu-run *args:
    #!/usr/bin/env bash
    set -euo pipefail
    adb="{{android_sdk}}/platform-tools/adb"
    apk=""
    installer=""
    # Android records which app installed this one; "play" pretends it was Google Play
    # (what appRating.js checks), so the rating request and About button show up.
    for arg in {{args}}; do
        case "$arg" in
            play) installer=com.android.vending ;;
            *.apk) apk="$arg" ;;
            *) echo "emu-run: unknown argument '$arg' (expected a .apk path or 'play')"; exit 1 ;;
        esac
    done
    if [ -z "$apk" ]; then
        apk="$(ls -t builds/android/*.apk 2>/dev/null | head -1 || true)"
        [ -n "$apk" ] || { echo "emu-run: no APK in builds/android, run 'just build-a' first"; exit 1; }
    fi
    just emu-start
    args=(install -r)
    [ -n "$installer" ] && args+=(-i "$installer")
    echo "emu-run: installing $apk"
    if ! "$adb" -e "${args[@]}" "$apk"; then
        echo "emu-run: install failed. If the installed app has another signature (debug vs release),"
        echo "         remove it first: $adb -e uninstall eu.noteberg.app  (this deletes its notes)"
        exit 1
    fi
    "$adb" -e shell monkey -p eu.noteberg.app -c android.intent.category.LAUNCHER 1 > /dev/null 2>&1
    echo "emu-run: started eu.noteberg.app"

# Build all targets: Linux, Windows (VM), Android APK, Android AAB, and Nextcloud app
[unix]
build-all:
    just build-l
    just build-w
    just build-a
    just build-aab
    just build-nc

# Build the recognition sidecar (.exe) into src-tauri/binaries for Tauri bundling
[windows]
package-sidecar:
    dotnet publish src-recognition-backend -c Release -r win-x64 --self-contained true -o src-tauri/binaries/temp
    Copy-Item "src-tauri/binaries/temp/NoteBerg.Recognition.exe" -Destination "src-tauri/binaries/NoteBerg.Recognition-x86_64-pc-windows-gnu.exe" -Force
    Copy-Item "src-tauri/binaries/temp/NoteBerg.Recognition.exe" -Destination "src-tauri/binaries/NoteBerg.Recognition-x86_64-pc-windows-msvc.exe" -Force
    Copy-Item "src-tauri/binaries/temp/appsettings.json" -Destination "src-tauri/binaries/appsettings.json" -Force
    Remove-Item -Recurse -Force "src-tauri/binaries/temp"

# ===========================================================================
# Build — Windows VM (from Linux)
# ===========================================================================
#
# The MSI needs Windows (WiX), so Linux drives a Windows VM over SSH:
#   1. HEAD goes over as a git bundle (scp) - nothing is pushed, the VM needs no
#      repo credentials, and exactly the committed state is built.
#   2. scripts/win-remote-build.ps1 checks it out in the VM's own clone
#      (C:\src\noteberg; node_modules and target are kept for incremental builds)
#      and runs the regular [windows] build-w with dist pointed at C:\noteberg-build\out.
#   3. The MSI is copied back into builds/windows.
#
# One-time VM setup: `just win-setup-serve`, then follow what it prints.
# From a terminal, `ssh -tt` gives the build a real console (live cargo progress,
# colours). Without a local terminal (scripts, agents) -tt must NOT be used: the
# remote command then never runs and ssh still exits 0. Plain ssh is fine there.

# Build the Windows desktop app (MSI) on the Windows VM over SSH, into builds/windows
[unix]
build-w allow_dirty="false":
    #!/usr/bin/env bash
    set -euo pipefail
    host="{{win_host}}"
    stage="C:/noteberg-build"
    if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
        if [ "{{allow_dirty}}" = "true" ] || [ "{{allow_dirty}}" = "1" ]; then
            echo "WARNING: uncommitted changes are NOT built - building HEAD $(git rev-parse --short HEAD) only." >&2
        else
            echo "Refusing to build: working tree has uncommitted changes (build-w builds HEAD $(git rev-parse --short HEAD) only)." >&2
            echo "  Commit your changes first, or override with: just build-w true" >&2
            exit 1
        fi
    fi
    if ! err=$(ssh -o ConnectTimeout=5 -o BatchMode=yes "$host" exit 2>&1 >/dev/null); then
        echo "Cannot reach the Windows build VM '$host' over SSH (key login):" >&2
        { echo "$err" | grep -v -e 'post-quantum' -e 'store now, decrypt later' -e 'openssh.com/pq' -e 'may need to be upgraded' || true; } | sed 's/^/  ssh: /' >&2
        echo "  Running?  virsh -c qemu:///system start win11" >&2
        echo "  Set up?   just win-setup-serve   (one-time; adds the ~/.ssh/config entry hint)" >&2
        exit 1
    fi
    sha=$(git rev-parse HEAD)
    ver=$(git show HEAD:package.json | node -e 'const p=JSON.parse(require("fs").readFileSync(0,"utf8")); console.log(p.version+"."+p.build)')
    msi="noteberg_windows-$ver.msi"
    tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
    git bundle create --quiet "$tmp/noteberg.bundle" HEAD
    echo "Uploading $(git rev-parse --short HEAD) to $host ..."
    scp -q "$tmp/noteberg.bundle" scripts/win-remote-build.ps1 "$host:$stage/"
    tty=(); [ -t 0 ] && [ -t 1 ] && tty=(-tt)
    ssh ${tty[@]+"${tty[@]}"} "$host" "powershell -NoProfile -ExecutionPolicy Bypass -File $stage/win-remote-build.ps1 -Sha $sha"
    mkdir -p builds/windows
    scp -q "$host:$stage/out/$msi" builds/windows/
    echo "Installer in builds/windows:" && ls -lh "builds/windows/$msi"

# One-time Windows VM setup: serve scripts/setup-windows-vm.ps1 + your SSH public key to the VM (Ctrl+C when done)
[unix]
win-setup-serve key="~/.ssh/id_ed25519.pub" port="8000":
    #!/usr/bin/env bash
    set -euo pipefail
    key='{{key}}'; key="${key/#\~/$HOME}"
    [ -f "$key" ] || { echo "No public key at $key - create one with: ssh-keygen -t ed25519" >&2; exit 1; }
    ip=$(ip -4 -o addr show virbr0 2>/dev/null | awk '{print $4}' | cut -d/ -f1 | head -n1)
    [ -n "$ip" ] || { echo "No virbr0 address - is libvirt's default network up?" >&2; exit 1; }
    # Serve a temp dir with ONLY the script and the key - never the repo (secrets/, keystore).
    dir=$(mktemp -d); trap 'rm -rf "$dir"' EXIT
    cp scripts/setup-windows-vm.ps1 "$dir/"; cp "$key" "$dir/id.pub.txt"   # .txt: served as text/plain
    echo "In the VM, open PowerShell AS ADMINISTRATOR and run:"
    echo
    echo "  iwr http://$ip:{{port}}/setup-windows-vm.ps1 -UseBasicParsing -OutFile \$env:TEMP\\setup-windows-vm.ps1; powershell -ExecutionPolicy Bypass -File \$env:TEMP\\setup-windows-vm.ps1 -PublicKeyUrl http://$ip:{{port}}/id.pub.txt"
    echo
    echo "Serving on http://$ip:{{port}}/ - press Ctrl+C once the script has downloaded the key."
    python3 -m http.server {{port}} --bind "$ip" --directory "$dir"

# ===========================================================================
# Build — Nextcloud app
# ===========================================================================

# Requires: noteberg.key + noteberg.crt in repo root, and `just nc-up` running for signing
# Output: builds/noteberg_nextcloud-<version>.tar.gz + builds/noteberg_nextcloud-<version>.tar.gz.sig
# Build, code-sign, and package the Nextcloud app release (tar.gz + .sig)
[windows]
build-nc:
    # 0. Sync the info.xml <version> BASE from package.json (keeps NC in lockstep).
    #    Any hand-set pre-release suffix ("-rc.2") in info.xml is preserved — that
    #    is the only place RC stages live. Check the printed version before shipping.
    just sync-version

    # 1. Build JS/CSS for Nextcloud (NC version = appinfo/info.xml, base now synced)
    # Wipe js/ and css/ first: outDir is the repo root with emptyOutDir=false, so
    # Vite never cleans them. Stale chunks from an earlier build otherwise survive,
    # get copied into the tarball, and shadow fresh ones at runtime (mangled export
    # names are not stable across builds -> "doesn't provide an export named 'n'").
    if (Test-Path "js")  { Remove-Item -Recurse -Force "js" }
    if (Test-Path "css") { Remove-Item -Recurse -Force "css" }
    # No VITE_NC_BASE: the default relative base makes chunk URLs resolve against
    # the importing module, so the build works on any webroot (/, /nextcloud/, ...).
    npm run build:nextcloud

    # 1b. Copy the hand-written admin-settings script into the built js/.
    #     It lives outside js/ because step 1 wipes that directory, and it is
    #     not part of the Vite bundle: the app entry boots the whole note
    #     editor, which has no business loading on a settings page. Served via
    #     Util::addScript so Nextcloud applies its CSP nonce.
    Copy-Item "js-admin\admin.js" "js\noteberg-admin.js"

    # 2. Assemble app into a clean temp directory
    if (Test-Path "build-nc-tmp") { Remove-Item -Recurse -Force "build-nc-tmp" }
    New-Item -ItemType Directory -Force -Path "build-nc-tmp\noteberg" | Out-Null
    Copy-Item -Recurse "appinfo"   "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "lib"       "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "templates" "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "img"       "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "js"        "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "css"       "build-nc-tmp\noteberg\"
    Copy-Item -Recurse "assets"    "build-nc-tmp\noteberg\" -ErrorAction SilentlyContinue
    # pdfjs-wasm holds the JBig2/JPX decoders pdf.js fetches at runtime from
    # apps/noteberg/pdfjs-wasm/. Omitting it 404s those fetches, and a PDF whose
    # pages ARE JBig2 scans (the common case for scanned books) then renders as
    # blank white pages — pdf.js logs "ignoring XObject" and returns an empty
    # operator list, so nothing surfaces as an error to catch.
    Copy-Item -Recurse "pdfjs-wasm" "build-nc-tmp\noteberg\"

    # 2b. Stage the changelog as CHANGELOG.md at the app root — that is where
    # the NC App Store reads release notes from (<app_id>/CHANGELOG.md). For
    # stable releases an [Unreleased] top heading is rewritten to the info.xml
    # version; for pre-releases (-beta.1, -rc.1) it is kept as [Unreleased],
    # which the store parses for pre-releases. The repo's CHANGELOG.md is not modified.
    powershell -File scripts/stage-nc-changelog.ps1 -Destination "build-nc-tmp\noteberg\CHANGELOG.md"

    # 3. Code-sign via occ in the Nextcloud dev container (must be running: just nc-up)
    Write-Host "Code-signing app via occ in Nextcloud container..."
    podman exec noteberg-nc bash -c "php /var/www/html/occ integrity:sign-app --privateKey=/var/www/html/apps-extra/noteberg/noteberg.key --certificate=/var/www/html/apps-extra/noteberg/noteberg.crt --path=/var/www/html/apps-extra/noteberg/build-nc-tmp/noteberg"

    # 4+5. Package tar.gz and sign (version read from info.xml inside script)
    powershell -File scripts/package-nc-release.ps1

    # 6. Copy the packaged tarball (+ signature) to the Dist share, like the other build-* recipes
    # The published name carries the build number; any -rc.N suffix stays last, so
    # "0.5.40-rc.2" build 7 publishes as "noteberg_nextcloud-0.5.40.7-rc.2.tar.gz".
    $ncver = (Select-Xml -Path appinfo/info.xml -XPath "//version").Node.InnerText; $m = [regex]::Match($ncver, '^(\d+\.\d+\.\d+)(.*)$'); $ncname = $m.Groups[1].Value + ".{{build}}" + $m.Groups[2].Value; powershell -File scripts/publish-artifact.ps1 -Source "builds\noteberg_nextcloud-$ncver.tar.gz" -Destination "{{dist}}\noteberg_nextcloud-$ncname.tar.gz"; powershell -File scripts/publish-artifact.ps1 -Source "builds\noteberg_nextcloud-$ncver.tar.gz.sig" -Destination "{{dist}}\noteberg_nextcloud-$ncname.tar.gz.sig"

    # 7. Cleanup temp dir
    Remove-Item -Recurse -Force "build-nc-tmp"

# Requires: noteberg.key + noteberg.crt in repo root, and `just nc-up` running for signing
# Output: builds/nextcloud/noteberg_nextcloud-<version>.<build>.tar.gz + .sig (overwritten on each run)
# Build, code-sign, and package the Nextcloud app release (tar.gz + .sig)
[unix]
build-nc:
    #!/usr/bin/env bash
    set -euo pipefail

    # Signing needs php/occ, which only lives in the dev container.
    podman exec noteberg-nc true 2>/dev/null || { echo "Container noteberg-nc is not running - start it with: just nc-up"; exit 1; }

    # 0. Sync the info.xml <version> BASE from package.json (keeps NC in lockstep).
    #    A hand-set pre-release suffix ("-rc.2") in info.xml is preserved.
    just sync-version

    # 1. Build JS/CSS. Wipe js/ and css/ first: outDir is the repo root with
    #    emptyOutDir=false, so stale chunks would otherwise end up in the tarball.
    rm -rf js css
    npm run build:nextcloud

    # 1b. Hand-written admin-settings script (not part of the Vite bundle).
    cp js-admin/admin.js js/noteberg-admin.js

    # 2. Assemble app into a clean temp directory
    rm -rf build-nc-tmp
    mkdir -p build-nc-tmp/noteberg
    cp -r appinfo lib templates img js css pdfjs-wasm build-nc-tmp/noteberg/
    [ -d assets ] && cp -r assets build-nc-tmp/noteberg/ || true

    # 2b. Stage the changelog at the app root (<app_id>/CHANGELOG.md)
    node scripts/stage-nc-changelog.mjs build-nc-tmp/noteberg/CHANGELOG.md

    # 3. Code-sign via occ in the Nextcloud dev container
    echo "Code-signing app via occ in Nextcloud container..."
    podman exec noteberg-nc bash -c "php /var/www/html/occ integrity:sign-app --privateKey=/var/www/html/apps-extra/noteberg/noteberg.key --certificate=/var/www/html/apps-extra/noteberg/noteberg.crt --path=/var/www/html/apps-extra/noteberg/build-nc-tmp/noteberg"

    # 4+5. Package tar.gz and sign it. The archive FILENAME carries the platform,
    #      but the inner top-level folder MUST stay "noteberg" (the App Store reads
    #      the app id from it).
    ncver=$(grep -m1 -oP '(?<=<version>)[^<]+' appinfo/info.xml)
    echo "NC version: $ncver"
    # Published name carries the build number; any -rc.N suffix stays last:
    # "0.5.40-rc.2" build 7 -> "noteberg_nextcloud-0.5.40.7-rc.2.tar.gz"
    [[ "$ncver" =~ ^([0-9]+\.[0-9]+\.[0-9]+)(.*)$ ]]
    ncname="${BASH_REMATCH[1]}.{{build}}${BASH_REMATCH[2]}"
    out="builds/nextcloud/noteberg_nextcloud-$ncname.tar.gz"
    mkdir -p builds/nextcloud
    tar --owner=0 --group=0 --numeric-owner -czf "$out" -C build-nc-tmp noteberg
    openssl dgst -sha512 -sign noteberg.key "$out" | openssl base64 -A > "$out.sig"

    # 7. Cleanup temp dir
    rm -rf build-nc-tmp
    ls -lh builds/nextcloud

# ===========================================================================
# Nextcloud dev & test environments (Podman)
# ===========================================================================

# How container ports reach Windows (and the LAN)
#
# This podman machine is ROOTFUL, so a container's published port is bound by
# conmon directly in the WSL distro's ROOT network namespace. WSL2 forwards
# Windows' localhost to that automatically — no relay, no configuration, no
# admin rights. `http://localhost:8080` therefore just works.
#
# There used to be a `wsl-relay.py` socket forwarder here, bridging a second
# port into the root namespace. That was needed only while podman ran ROOTLESS,
# where the container listens in podman's own namespace that WSL cannot see.
# Under a rootful machine it forwarded a port to itself and was pure overhead,
# so it is gone. If this machine is ever switched back to rootless
# (`podman machine set --rootful=false`), localhost:8080 will go dark and the
# relay — see git history for scripts/wsl-relay.py — becomes relevant again.
#
# LAN access is a SEPARATE problem the relay never solved. WSL binds its
# forwarded ports to 127.0.0.1 ONLY, so a phone on the same network cannot
# reach :8080 no matter what the firewall says — nothing listens on the LAN
# interface. Bridging that needs a listener bound to 0.0.0.0, which is what
# `netsh portproxy` provides: 8180 -> 127.0.0.1:8080. It costs one ELEVATED
# command per port, but it survives reboots and does not care about the VM's IP.
#
# Ports: dev 8080 (LAN 8180), nc-test 8081, nc-test33 8082.
# Only the dev container has a LAN mapping; run `just nc-lan` to (re)create it.

# LAN access needs TWO one-time elevated steps, and missing either one fails
# silently in a different way:
#   1. netsh portproxy  - without it nothing listens on the LAN interface
#                         (connection refused), because WSL binds 127.0.0.1 only
#   2. firewall rule     - without it Windows drops the SYN (connection times out)
# Both are persistent and machine-wide, so this only REPORTS what is missing
# rather than attempting them on every `just nc-up`.
#
# NOTE: testing http://<lan-ip>:8180 from this machine does NOT prove it works —
# loopback bypasses the firewall. Verify from the phone.
#
# Show/verify the LAN (phone) prerequisites for the dev container
[windows]
nc-lan:
    #!powershell.exe
    $ErrorActionPreference = 'Continue'
    $missing = $false
    # 1. portproxy: binds 0.0.0.0:8180 -> WSL's loopback 8080
    $existing = (netsh interface portproxy show all | Select-String -Pattern '\s8180\s')
    if ($existing) {
        Write-Host "[ok] portproxy: $($existing.Line.Trim())" -ForegroundColor Green
    } else {
        $missing = $true
        Write-Host "[--] portproxy missing. Run ONCE in an ELEVATED shell:" -ForegroundColor Yellow
        Write-Host "     netsh interface portproxy add v4tov4 listenaddress=0.0.0.0 listenport=8180 connectaddress=127.0.0.1 connectport=8080"
    }
    # 2. firewall: without an inbound allow, the SYN is dropped and the phone
    #    just times out. Queried via netsh, NOT Get-NetFirewallRule: the cmdlet
    #    returns an empty result (no error) in a non-elevated shell, which made
    #    this report a present rule as missing.
    $fwOut = (netsh advfirewall firewall show rule name="NoteBerg NC dev (LAN 8180)" 2>&1) -join "`n"
    if ($LASTEXITCODE -eq 0 -and $fwOut -match '8180') {
        Write-Host "[ok] firewall rule present (inbound allow, Private, 8180)" -ForegroundColor Green
    } else {
        $missing = $true
        Write-Host "[--] firewall rule missing. Run ONCE in an ELEVATED shell:" -ForegroundColor Yellow
        Write-Host "     New-NetFirewallRule -DisplayName 'NoteBerg NC dev (LAN 8180)' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8180 -Profile Private -Edge Block"
        Write-Host "     (Private profile only: the port stays shut on public Wi-Fi.)" -ForegroundColor DarkGray
    }
    Write-Host ""
    if ($missing) {
        Write-Host "LAN access is NOT ready. Apply the step(s) above, then re-run 'just nc-lan'." -ForegroundColor Yellow
    } else {
        Write-Host "LAN access ready - open http://<this-machine-lan-ip>:8180 on the phone." -ForegroundColor Green
        Write-Host "'just nc-up' adds the current LAN IP to trusted_domains."
    }
    exit 0

# Start the NC dev container (port 8080, repo volume-mounted at /apps-extra/noteberg)
[windows]
nc-up:
    podman run --rm --name noteberg-nc -d -p 8080:80 -v "${PWD}:/var/www/html/apps-extra/noteberg" ghcr.io/juliusknorr/nextcloud-dev-php84:latest
    just _trust-lan-ip noteberg-nc 8180
    Write-Host "Run 'npm run dev:nextcloud' in a separate terminal for watch mode"

# Start the NC dev container (port 8080, repo volume-mounted at /apps-extra/noteberg)
[unix]
nc-up:
    podman run --rm --name noteberg-nc -d -p 8080:80 -v "$PWD:/var/www/html/apps-extra/noteberg" ghcr.io/juliusknorr/nextcloud-dev-php84:latest
    just _trust-lan-ip noteberg-nc 8080
    echo "Run 'npm run dev:nextcloud' in a separate terminal for watch mode"

# Add this machine's LAN IP to the container's trusted_domains, so the instance
# can be opened from a phone on the same network (http://<lan-ip>:8180) instead
# of only from localhost. Without it Nextcloud refuses the host outright with
# "Access through untrusted domain".
#
# The IP is detected at run time rather than hardcoded: it comes from DHCP, so it
# changes between networks and machines. The adapter is chosen by preferring one
# with a default gateway and skipping WSL's virtual adapter, link-local
# addresses, and loopback — on this setup the raw list also contains a WSL
# adapter (172.20.x) and a WireGuard interface, neither of which a phone can
# reach.
#
# Containers run with --rm, so this is lost on nc-down and has to run on every
# start. Non-fatal: a failure here only costs LAN access, not the container —
# but it is REPORTED rather than swallowed. A silent failure here is exactly
# what makes the phone show a bare "400 Bad Request" with no hint why, so the
# recipe reads the value back and says plainly whether it took.
#
# occ writes "Profiler output available at ..." to stderr on this dev image;
# PowerShell turns any stderr from a native command into an error record, so
# output is merged with 2>&1 and the RESULT is checked instead of the stream.
[private]
[windows]
_trust-lan-ip container listen:
    #!powershell.exe
    $ErrorActionPreference = 'Continue'
    $ip = (Get-NetIPConfiguration | Where-Object { $_.NetAdapter.Status -eq 'Up' -and $_.IPv4Address -and $_.InterfaceAlias -notlike '*WSL*' -and $_.InterfaceAlias -notlike '*Loopback*' -and $_.IPv4Address.IPAddress -notlike '169.254.*' } | Sort-Object { $_.IPv4DefaultGateway -eq $null } | Select-Object -First 1).IPv4Address.IPAddress
    if (-not $ip) { Write-Host "No LAN IP found - skipping trusted_domains (localhost still works)" -ForegroundColor Yellow; exit 0 }
    # `podman run -d` returns as soon as the container exists, but this image
    # then unpacks Nextcloud and installs the DB — ~40s, during which occ is not
    # even on disk. Writing trusted_domains before that is a no-op, which is how
    # LAN access silently stayed broken across restarts. Wait for occ to answer.
    Write-Host "Waiting for Nextcloud to finish installing..." -ForegroundColor DarkGray
    $deadline = (Get-Date).AddMinutes(4)
    while ((Get-Date) -lt $deadline) {
        $st = (podman exec {{container}} //bin/sh -c "test -f /var/www/html/occ && php /var/www/html/occ status --output=json 2>/dev/null" 2>$null) -join ""
        if ($st -match '"installed":\s*true') { break }
        Start-Sleep -Seconds 3
    }
    # //bin/sh rather than bash: the stock nextcloud:*-apache image (nc-test33)
    # has no bash. The doubled slash stops Git Bash / MSYS rewriting the path.
    podman exec {{container}} //bin/sh -c "php /var/www/html/occ config:system:set trusted_domains 4 --value=$ip" 2>&1 | Out-Null
    # Read back: the write above can fail (container still booting, occ error)
    # without a non-zero exit, so trust the stored value, not the command.
    $domains = (podman exec {{container}} //bin/sh -c "php /var/www/html/occ config:system:get trusted_domains" 2>&1) -join "`n"
    if ($domains -match [regex]::Escape($ip)) {
        Write-Host "Reachable on this network at http://${ip}:{{listen}}" -ForegroundColor Green
    } else {
        Write-Host "WARNING: could not add $ip to trusted_domains - LAN access will return 400." -ForegroundColor Red
        Write-Host "  Retry once the container is up:" -ForegroundColor Red
        Write-Host "    podman exec {{container}} //bin/sh -c 'php /var/www/html/occ config:system:set trusted_domains 4 --value=$ip'"
    }
    exit 0

# Linux/macOS variant of the above. Native podman publishes -p 8080:80 on all
# interfaces, so there is no portproxy/firewall step: the phone uses the same port
# (8080). The LAN IP is the source address of the default route.
[private]
[unix]
_trust-lan-ip container listen:
    #!/usr/bin/env bash
    ip=$(ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1)
    if [ -z "$ip" ]; then echo "No LAN IP found - skipping trusted_domains (localhost still works)"; exit 0; fi
    echo "Waiting for Nextcloud to finish installing..."
    for _ in $(seq 1 80); do
        if podman exec {{container}} sh -c "test -f /var/www/html/occ && php /var/www/html/occ status --output=json 2>/dev/null" 2>/dev/null | grep -q '"installed":[[:space:]]*true'; then break; fi
        sleep 3
    done
    podman exec {{container}} sh -c "php /var/www/html/occ config:system:set trusted_domains 4 --value=$ip" >/dev/null 2>&1 || true
    # Read back: the write can fail without a non-zero exit, so trust the stored value.
    if podman exec {{container}} sh -c "php /var/www/html/occ config:system:get trusted_domains" 2>&1 | grep -qF "$ip"; then
        echo "Reachable on this network at http://$ip:{{listen}}"
    else
        echo "WARNING: could not add $ip to trusted_domains - LAN access will return 400."
        echo "  Retry once the container is up:"
        echo "    podman exec {{container}} sh -c 'php /var/www/html/occ config:system:set trusted_domains 4 --value=$ip'"
    fi

# The LAN portproxy is persistent and machine-wide, so it is intentionally left
# in place on shutdown; see `just nc-lan`.
#
# Stop the NC dev container (port 8080)
nc-down:
    podman stop noteberg-nc

# Rebuild JS/CSS into the dev container (8080) — hard reload after. Requires: just nc-up
[windows]
nc-dev-push:
    npm run build:nextcloud
    # The admin-settings script is not part of the bundle; see build-nc step 1b.
    Copy-Item "js-admin\admin.js" "js\noteberg-admin.js"
    Write-Host "Built for nc-up — hard reload http://localhost:8080"

# Rebuild JS/CSS into the dev container (8080) — hard reload after. Requires: just nc-up
[unix]
nc-dev-push:
    npm run build:nextcloud
    # The admin-settings script is not part of the bundle; see build-nc step 1b.
    cp js-admin/admin.js js/noteberg-admin.js
    echo "Built for nc-up — hard reload http://localhost:8080"

# Tests the published package as a real user would — no volume mount, no cache tricks
# php=84 (default, NC 34+) or php=81 (NC 33)
# Spin up a clean NC instance (8081) and install NoteBerg from the App Store (beta channel)
[windows]
nc-test php="84":
    podman stop noteberg-nc-test 2>&1 | Out-Null; $true
    podman run --rm --name noteberg-nc-test -d -p 8081:80 ghcr.io/juliusknorr/nextcloud-dev-php{{php}}:latest
    Write-Host "Waiting for Nextcloud to initialize..."
    Start-Sleep -Seconds 15
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ config:system:set updater.release.channel --value=beta"
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ config:app:delete core lastupdatedat"
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ app:install --allow-unstable noteberg"
    Write-Host "NoteBerg installed from App Store. Open http://localhost:8081 (admin/admin) to test."
    Write-Host "Run 'just nc-test-down' when done."

# Spin up a clean NC instance (8081) and install NoteBerg from the App Store (beta channel)
[unix]
nc-test php="84":
    -podman stop noteberg-nc-test
    podman run --rm --name noteberg-nc-test -d -p 8081:80 ghcr.io/juliusknorr/nextcloud-dev-php{{php}}:latest
    echo "Waiting for Nextcloud to initialize..."
    sleep 15
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ config:system:set updater.release.channel --value=beta"
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ config:app:delete core lastupdatedat"
    podman exec noteberg-nc-test bash -c "php /var/www/html/occ app:install --allow-unstable noteberg"
    echo "NoteBerg installed from App Store. Open http://localhost:8081 (admin/admin) to test."
    echo "Run 'just nc-test-down' when done."

# Stop the App Store test container (port 8081)
nc-test-down:
    podman stop noteberg-nc-test

# Requires: just nc-test container running
# Rebuild and push local assets into the running nc-test container for rapid CSS iteration
[windows]
nc-test-push:
    # Wipe js/ and css/ first — see the note in build-nc. Stale chunks otherwise linger.
    if (Test-Path "js")  { Remove-Item -Recurse -Force "js" }
    if (Test-Path "css") { Remove-Item -Recurse -Force "css" }
    npm run build:nextcloud
    # Copy the whole js/ dir, not just the entry: chunks carry content hashes, so
    # their filenames change between builds and must be replaced wholesale.
    podman exec noteberg-nc-test rm -rf /var/www/html/apps-writable/noteberg/js
    podman cp js noteberg-nc-test:/var/www/html/apps-writable/noteberg/
    podman cp css/noteberg-styles.css noteberg-nc-test:/var/www/html/apps-writable/noteberg/css/noteberg-styles.css
    podman cp templates/index.php noteberg-nc-test:/var/www/html/apps-writable/noteberg/templates/index.php
    podman cp img noteberg-nc-test:/var/www/html/apps-writable/noteberg/
    Write-Host "Assets pushed — hard reload the browser (Ctrl+Shift+R)."

# Rebuild and push local assets into the running nc-test container for rapid CSS iteration
[unix]
nc-test-push:
    # Wipe js/ and css/ first — see the note in build-nc. Stale chunks otherwise linger.
    rm -rf js css
    npm run build:nextcloud
    # Copy the whole js/ dir, not just the entry: chunks carry content hashes.
    podman exec noteberg-nc-test rm -rf /var/www/html/apps-writable/noteberg/js
    podman cp js noteberg-nc-test:/var/www/html/apps-writable/noteberg/
    podman cp css/noteberg-styles.css noteberg-nc-test:/var/www/html/apps-writable/noteberg/css/noteberg-styles.css
    podman cp templates/index.php noteberg-nc-test:/var/www/html/apps-writable/noteberg/templates/index.php
    podman cp img noteberg-nc-test:/var/www/html/apps-writable/noteberg/
    echo "Assets pushed — hard reload the browser (Ctrl+Shift+R)."

# Uses official nextcloud:33-apache image (self-contained, no occ pre-setup needed)
# First run: complete the NC web installer at http://localhost:8082 (set admin/admin)
# Spin up a stock Nextcloud 33 (Apache) instance (8082) with NoteBerg volume-mounted
[windows]
nc-test33:
    podman stop noteberg-nc-test33 2>&1 | Out-Null; $true
    podman run --rm --name noteberg-nc-test33 -d -p 8082:80 -v "${PWD}:/var/www/html/custom_apps/noteberg" nextcloud:33-apache
    Write-Host "Waiting for Nextcloud to initialize..."
    Start-Sleep -Seconds 20
    podman exec noteberg-nc-test33 //bin/sh -c "php /var/www/html/occ app:enable noteberg 2>&1"
    Write-Host "Nextcloud 33 running at http://localhost:8082 (admin/admin)"
    Write-Host "Run 'just nc-test33-push' to deploy local build. Run 'just nc-test33-down' when done."

# Spin up a stock Nextcloud 33 (Apache) instance (8082) with NoteBerg volume-mounted
[unix]
nc-test33:
    -podman stop noteberg-nc-test33
    podman run --rm --name noteberg-nc-test33 -d -p 8082:80 -v "$PWD:/var/www/html/custom_apps/noteberg" nextcloud:33-apache
    echo "Waiting for Nextcloud to initialize..."
    sleep 20
    podman exec noteberg-nc-test33 sh -c "php /var/www/html/occ app:enable noteberg 2>&1"
    echo "Nextcloud 33 running at http://localhost:8082 (admin/admin)"
    echo "Run 'just nc-test33-push' to deploy local build. Run 'just nc-test33-down' when done."

# Stop the Nextcloud 33 test container (port 8082)
nc-test33-down:
    podman stop noteberg-nc-test33

# Rebuild JS/CSS into the NC33 test container (8082) — hard reload after. Requires: just nc-test33
nc-test33-push:
    npm run build:nextcloud
    echo "Built for nc-test33 — hard reload http://localhost:8082"

# Restart the Podman machine when it gets into a broken state
[windows]
podman-restart:
    wsl --terminate podman-machine-default 2>&1 | Out-Null; $true
    Start-Sleep -Seconds 2
    podman machine start
    Write-Host "Podman machine restarted."

# ===========================================================================
# Code quality
# ===========================================================================

# Lint, check, and format the frontend (biome), then audit the locales
check:
    npm run lint
    npm run check
    npm run format
    just check-i18n

# Audit the locale files: key parity, placeholder parity, untranslated strings.
#
# Deliberately has no "short strings are probably brand names" shortcut — that
# heuristic hid real gaps ("AI Access", "Provider", "Status") for a long time.
# Anything genuinely identical across languages is listed explicitly in the
# script's ALLOWED_IDENTICAL, where the decision can be reviewed.
check-i18n:
    node scripts/check-i18n.mjs

# Format the frontend (biome)
format:
    npm run format

# Run all tests (native + Nextcloud)
test:
    npm run test
    npm run test:nextcloud

# Rust unit tests of the desktop app (MCP server, audio, backup, ...).
# --manifest-path instead of cd: the same line works in bash and PowerShell.
test-rust:
    cargo test --lib --manifest-path src-tauri/Cargo.toml

# JVM unit tests of the Android app (src-tauri/gen/android/app/src/test, e.g. the
# Kotlin audio gain chain that must match src-tauri/src/audio_dsp.rs). No device
# or Rust build needed; needs a JDK and the Android SDK, as the Android builds do.
# --rerun: Gradle would skip an up-to-date test task and print no result.
[windows]
test-android:
    src-tauri\gen\android\gradlew.bat -p src-tauri\gen\android --console=plain -q :app:testUniversalDebugUnitTest --rerun

[unix]
test-android:
    src-tauri/gen/android/gradlew -p src-tauri/gen/android --console=plain -q :app:testUniversalDebugUnitTest --rerun

# Lint and test the Nextcloud PHP, inside the dev container.
#
# The app ships no composer dependencies, so there is no local PHP toolchain —
# the dev container is the PHP. It boots Nextcloud, so OCP interfaces under test
# are the real ones rather than stubs of our own invention.
#
# Requires `just nc-up`.
test-php:
    @echo "Linting PHP..."
    podman exec noteberg-nc bash -c 'for f in /var/www/html/apps-extra/noteberg/lib/*.php /var/www/html/apps-extra/noteberg/lib/Controller/*.php /var/www/html/apps-extra/noteberg/lib/AppInfo/*.php /var/www/html/apps-extra/noteberg/lib/Migration/*.php /var/www/html/apps-extra/noteberg/lib/Settings/*.php /var/www/html/apps-extra/noteberg/appinfo/*.php /var/www/html/apps-extra/noteberg/templates/*.php; do php -l "$f" || exit 1; done'
    @echo "Running PHP tests..."
    podman exec noteberg-nc php /var/www/html/apps-extra/noteberg/scripts/test-php.php

# Browser e2e (Playwright, Tauri runtime mocked) — builds and serves the frontend itself.
# Edge on Windows, Chromium on Linux. Part of `just fct`
test-e2e:
    npm run test:e2e

# The security and privacy tests alone (documentation/security_tests.md)
test-privacy:
    npm test -- privacy storage.encryption localEncryption pdfText settingsMode.encryption mcpAuditLog
    just test-privacy-browser

# Their browser part: what is stored and sent, seen from outside. `just fct` runs it
# with the rest of the e2e tests. Edge on Windows, Chromium on Linux.
test-privacy-browser:
    npx playwright test --project=app privacy security

# Optional mutation check: takes each fix out of the code and expects a test to fail.
# Slow (minutes), edits files in place while it runs; not part of `just fct`.
# Pass ids or `--area <name>` to run part of it, `--list` to see them. See scripts/mutation/README.md
test-mutation *args:
    node scripts/mutation/run.mjs {{args}}

# Format, check, and test — the full pre-commit sweep. Runs every step even after
# one failed, then prints a summary; the steps are listed in scripts/fct.mjs.
fct:
    node scripts/fct.mjs

# ===========================================================================
# Version / release management
# ===========================================================================
# package.json.version = plain semver, no pre-release label (npm-managed).
# package.json.build   = monotonic build counter (moved ONLY by `just bump-build`).
# None of the recipes below touch git: they rewrite package.json and regenerate the
# derived files (tauri.conf.json, Cargo.toml, Cargo.lock, info.xml), nothing more. No commit,
# no tag, no clean-tree requirement — so they can be run with work in flight.
# Commit and tag yourself when the tree is ready:
#
#   git commit -am "0.5.39" && git tag v0.5.39
#
#   0.5.33  -- just bump        --> 0.5.34  (next patch)
#   0.5.33  -- just bump-minor  --> 0.6.0
#   0.5.33  -- just bump-major  --> 1.0.0
#
# RC / pre-release stages are Nextcloud-only and are NOT managed here. Edit
# appinfo/info.xml by hand:
#
#   <version>0.5.33-rc.2</version>
#
# `just sync-version` keeps the base (0.5.33) in lockstep with package.json and
# preserves the "-rc.2" suffix, so a manual stage survives every build. Remove the
# suffix by hand to publish a final release to the NC store.

# Print the current version state (semver, build, versionCode, wix, NC version); no writes
version-info:
    node sync-version.js --info

# Regenerate derived files (tauri.conf.json, Cargo.toml, Cargo.lock, info.xml) from package.json; no counter/semver change
sync-version:
    node sync-version.js

# Increment the monotonic build counter (package.json.build += 1) and regenerate derived files; no commit
bump-build:
    node sync-version.js --bump-build

# Bump patch and sync: 0.5.33 -> 0.5.34 (any info.xml RC suffix is preserved)
bump:
    npm version patch --no-git-tag-version
    node sync-version.js

# Bump minor and sync: 0.5.33 -> 0.6.0
bump-minor:
    npm version minor --no-git-tag-version
    node sync-version.js

# Bump major and sync: 0.5.33 -> 1.0.0
bump-major:
    npm version major --no-git-tag-version
    node sync-version.js

# ===========================================================================
# GitHub publishing (squashed mirror)
# ===========================================================================
# GitHub is a *published-release* mirror, not a working remote. `origin`
# (the private working remote) keeps the real per-commit history; GitHub only ever receives one
# squashed commit per publish, so the day-to-day working rhythm — when a
# feature was started, how often it was amended, when comments were written —
# never leaves the private remote.
#
# Mirroring is branch-to-branch: `main` publishes to github/main,
# `AI_recognition` publishes to github/AI_recognition. Branch names and publish
# cadence are therefore visible on GitHub — only the per-commit history is not.
# PRs keep working, because the branches exist.
#
# The squash is built with plumbing (`git commit-tree` on the source branch's
# tree), so it never checks anything out: publishing works with edits in flight
# and leaves the working tree untouched.
#
#   just publish-gh "Release 0.6.0"                    # main -> github/main
#   just publish-gh "AI recognition" AI_recognition    # -> github/AI_recognition
#
# The commit's own timestamp is the moment you publish (release cadence only).
# What GitHub has seen per branch is tracked in refs/github-mirror/<branch>
# (a private ref namespace — these deliberately do not show up in `git branch`).
# Never merge a mirror ref back into your work.
#
# On the FIRST publish of a branch that already exists on GitHub with real
# history, the squash is parented onto the existing remote tip so the push
# fast-forwards; the old per-commit history stays below it. Use
# `just publish-gh-reset <branch>` to instead cut it loose as a fresh root
# (force-push, discards that branch's published history).

# List the GitHub mirror state: what each branch last published, and whether it is current
[windows]
publish-gh-status:
    powershell -File scripts/publish-github.ps1 -Status

# List the GitHub mirror state: what each branch last published, and whether it is current
[unix]
publish-gh-status:
    scripts/publish-github.sh status

# Show what `just publish-gh` would send to GitHub: the file diff vs that branch's last publish
[windows]
publish-gh-preview branch="main":
    powershell -File scripts/publish-github.ps1 -Preview -Branch "{{branch}}"

# Show what `just publish-gh` would send to GitHub: the file diff vs that branch's last publish
[unix]
publish-gh-preview branch="main":
    scripts/publish-github.sh preview "{{branch}}"

# Publish the current state of a branch to GitHub as ONE squashed commit on the same branch name
[windows]
publish-gh message branch="main":
    powershell -File scripts/publish-github.ps1 -Message "{{message}}" -Branch "{{branch}}"

# Publish the current state of a branch to GitHub as ONE squashed commit on the same branch name
[unix]
publish-gh message branch="main":
    scripts/publish-github.sh publish "{{message}}" "{{branch}}"

# Cut a branch loose from its published history: next publish becomes a fresh root (FORCE-PUSH)
[windows]
publish-gh-reset branch message="Import":
    powershell -File scripts/publish-github.ps1 -Reset -Branch "{{branch}}" -Message "{{message}}"

# Cut a branch loose from its published history: next publish becomes a fresh root (FORCE-PUSH)
[unix]
publish-gh-reset branch message="Import":
    scripts/publish-github.sh reset "{{branch}}" "{{message}}"

# ===========================================================================
# Utilities
# ===========================================================================

# Remove build artifacts and node_modules
[windows]
clean:
    Remove-Item -Recurse -Force dist, node_modules -ErrorAction SilentlyContinue

# Remove build artifacts and node_modules
[unix]
clean:
    rm -rf dist node_modules

# Install npm dependencies
install:
    npm install
