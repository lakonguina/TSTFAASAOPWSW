# Device Owner enrollment (QR provisioning)

Turns a **factory-reset** phone into a Device Owner install with no `adb` and no Google
account — the frictionless alternative to `dpm set-device-owner`. The setup wizard downloads
the signed release APK, verifies its signing certificate against the checksum below, installs
it, and makes it Device Owner.

## Flow

1. Factory-reset the phone (or start from the very first **Hi there / Welcome** screen).
2. Tap the welcome screen **6 times** on the same spot. A QR scanner opens (it may first ask
   to connect to Wi-Fi and download the scanner).
3. Connect to Wi-Fi when asked (needed to fetch the APK).
4. Scan the QR code built from [`provisioning.json`](provisioning.json).
5. The wizard installs the app and provisions it as Device Owner; `AdminReceiver`
   `onProfileProvisioningComplete` then runs `PolicyManager.reconcile`.

## Building the QR

The QR is just the JSON in `provisioning.json`, encoded as a QR code. Any encoder works, e.g.:

```sh
# needs: qrencode
python3 -c 'import json;print(json.dumps(json.load(open("provisioning/provisioning.json"))))' \
  | qrencode -o provisioning/qr.png
```

Print or display `qr.png` for step 4.

## Fields

- `PROVISIONING_DEVICE_ADMIN_COMPONENT_NAME` — `com.tstfaasaopwsw/.AdminReceiver`.
- `PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM` — base64url (no padding) SHA-256 of the
  **release signing certificate**. The wizard refuses the APK unless its signature matches.
- `PROVISIONING_DEVICE_ADMIN_PACKAGE_DOWNLOAD_LOCATION` — the latest signed release APK
  (`app-release.apk`), published by `.github/workflows/release.yml` on a `vN` tag.
- `PROVISIONING_LEAVE_ALL_SYSTEM_APPS_ENABLED` — keep the stock apps (browser, settings…).
- `PROVISIONING_SKIP_ENCRYPTION` — keep device encryption on.

## When the signing key changes

The checksum is tied to the **release** keystore (debug builds use a different key and cannot
be provisioned this way). If the release key changes, recompute it:

```sh
JH=/opt/android-studio/android-studio/jbr   # or any JDK
SF=$(grep '^storeFile='    keystore.properties | cut -d= -f2-)
SP=$(grep '^storePassword=' keystore.properties | cut -d= -f2-)
KA=$(grep '^keyAlias='      keystore.properties | cut -d= -f2-)
$JH/bin/keytool -exportcert -keystore "$SF" -alias "$KA" -storepass "$SP" \
  | openssl dgst -sha256 -binary | openssl base64 -A | tr '+/' '-_' | tr -d '='
```

Paste the result into `PROVISIONING_DEVICE_ADMIN_SIGNATURE_CHECKSUM` and rebuild the QR.

> Not validated end-to-end here: QR enrollment needs a real factory-reset device. The APK URL
> must point to a published signed release before the first `vN` tag exists.
