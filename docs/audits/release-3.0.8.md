# Scholarium 3.0.8 release

Automated verification uses the locked production build, source tests, and frozen asset hashes. The release also checks the staged runtime on an Apple Silicon runner before uploading plugin assets.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `main.js` | 3709927 | `4FF2D2A765DEEC39AFEC16C63C58EA23081252A47CEA9C9C9F91F215B0B01F36` |
| `manifest.json` | 284 | `8EE6B8E32BF5A6742C8C65329AA012111C318DB71074ADD48EEE2833CED291BA` |
| `styles.css` | 622419 | `9612A6AC93E624040CE8297D29501EB47742C1D8D4E57B74E74BC3EE96372B5D` |

The Apple Silicon runtime is downloaded from the release or read from the offline incoming directory. The plugin pins the manifest SHA-256 and the installer verifies the archive size and SHA-256 before unpacking.

The persistence inventory was compared against the published 3.0.7 bundle. It decreased from 643 to 629 sites with no unclassified sites. Removing Ketcher also removes the stylesheet embedding write and changes generated variable names. The new build helper writes and copies temporary interpreter inputs and a manifest. The smoke test copies its inputs into a temporary installation and removes that test directory. These tools do not run inside the plugin. The runtime installer continues to write verified content under the runtime root and now restores executable permissions for validated archive entries on Unix.

The macOS runner verifies the native interpreters, runtime installation, Bridge health, Agent detection, and credential-status response. It does not run the Obsidian desktop UI. Marketplace status is recorded by Obsidian after the release is detected and scanned.
