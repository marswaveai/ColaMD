# ColaMD for iOS

ColaMD opens and edits Markdown in place on iPhone and iPad. It uses the shared desktop editor and themes in a native SwiftUI app.

## First build

Use Node.js 22 and Xcode. From a clean checkout, run these commands at the repository root before opening `mobile/ios/ColaMDReader.xcodeproj`.

```sh
npm ci
npm run build:ios
```

Run `npm run build:ios` again after changing the iOS web entry, shared editor or themes, Vite configuration, or lockfile. The build generates the ignored `EditorWeb/` folder. Xcode checks the source and resource SHA-256 hashes before copying it into the app. CI builds the bundle from the lockfile on Linux and builds the unsigned simulator app on macOS using that artifact.

```sh
xcodebuild -project mobile/ios/ColaMDReader.xcodeproj \
  -scheme ColaMDReader -destination 'generic/platform=iOS Simulator' \
  CODE_SIGNING_ALLOWED=NO build
```

The app deployment target is iOS 16.0 and the embedded web build targets Safari 16. The XCTest targets require iOS 17 or later.

## Device signing

Create `mobile/ios/Signing.local.xcconfig` to use a personal team and a unique Bundle ID. Git ignores this file.

```xcconfig
DEVELOPMENT_TEAM = YOUR_TEAM_ID
COLAMD_BUNDLE_IDENTIFIER = your.unique.colamd.bundleid
```

## Recovery copies

Open the Files app and find ColaMD’s folder under On My iPhone or On My iPad. Open `Recovered` to view, copy, or share recovery files. Conflict resolution preserves the discarded version there before replacing a file or editor buffer.

See [ThirdPartyNotices.md](ThirdPartyNotices.md) for the web bundle’s dependency notices.
