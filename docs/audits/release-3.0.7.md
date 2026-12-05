# Scholarium 3.0.7 candidate

Automated verification uses the locked production build and the regression suite. The build enforces the Obsidian static-style rule that blocked 3.0.5. Release automation verifies all three asset hashes from a clean checkout and attests the uploaded files.

| File | Bytes | SHA-256 |
| --- | ---: | --- |
| `main.js` | 45144828 | `F6488D0B345E4C6CCF19F974CE0101C2A43FEBFFED383A0631FC87CBD412B19D` |
| `manifest.json` | 284 | `951D494A9C82F2EFB76E47381CF14BC06A3A828B6BDC3A157EE16997B31D598E` |
| `styles.css` | 803905 | `E2CA085ABFFC36690BD52D428FCE28641EE2B88FA3390386973883A175019A96` |

The persistence inventory was compared with the actual 3.0.6 release. The count changed from 622 to 643 and all sites are classified. Changes cover creation of a Pipeline run directory, the local CLI verification profile, idea notes and relation metadata, the Vault download destination, and explicit plot/report exports and library registration. Bundled copies of the corresponding source changes are counted separately.

Marketplace status is recorded by Obsidian after the release is detected and scanned.
