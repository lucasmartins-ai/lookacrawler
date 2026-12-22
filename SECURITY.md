# Security policy

## Reporting a vulnerability

Email **lucas@lookadev.com** with the subject `lookacrawler security`. Please
include steps to reproduce and the version or commit. You will get a reply within
5 working days. Do not open a public issue for security reports.

## What runs where

- Extraction, crawling and the MCP server run on your machine. LookaCrawler sends
  no telemetry.
- Page fetches go to the sites you ask it to read. Some commands also query a
  service by name: `places`, `maps`, `gtm` and `intel` use Google Maps (the Maps
  engine also calls the Photon/OpenStreetMap geocoder); `leaders` sends the
  company name or number to Companies House, BrasilAPI or MinhaReceita;
  `seo vitals` sends the page address to Google PageSpeed; `social`,
  `social-lookup`, `intent-search`, `watch` and `tiktok` read the social network
  you name.
- **Optional AI judgments (Jev).** When a TypeSafe key is found
  (`TYPESAFE_API_KEY`, or the macOS Keychain item `typesafe`), `gtm`, `enrich`
  and `enrich-batch` send data to `https://api.typesafe.ai`: the niche and
  location you searched, lead names and categories, and the names of people found
  on a company's site with about 80 characters of page text around each one.
  Without a key nothing is sent. `LOOKACRAWLER_JEV=off` turns it off even with a
  key.
- Fetches to private, loopback and link-local addresses are blocked by default.
- Deep mode runs Chromium with its sandbox on. `LOOKACRAWLER_NO_SANDBOX=1` turns
  it off; the Docker image sets it, because Docker's default profile does not
  allow the sandbox, and runs as an unprivileged user.

## Supported versions

Only the latest release on `main` receives fixes.
