# Create-only file writing

This branch adds an optional `write_file` MCP tool. It is not enabled on the live hub. Local/staging experiments require `HOOSHIX_ENABLE_FILE_WRITES=1` and the separate OAuth scope `mcp:files:write` in addition to the base status scope. Read access is not write access. Keep the scope opt-in; no write approval dialog or overwrite capability is included.

The extension uses the existing user-approved local work folder. The first implementation creates new regular UTF-8 text files only, up to 4,096 bytes, in existing directories. Existing entries (including links) are not overwritten. System, sensitive, hidden and executable destinations are not supported. Linux uses directory handles through `/proc/self/fd`. macOS and Windows require a platform-specific native helper packaged in the extension. The helper opens directories relative to directory handles without following symbolic links and only publishes complete files. If the helper is missing or the filesystem does not support hard links, writing fails without falling back to unsafe path-based writes.

To test a macOS or Windows candidate, run `npm run build:extension`, then `npm run build:native-writer` on that platform (requires Rust), and run `node --test tests/extension/native-file-write-bridge.test.ts`. Check that the native test ran, rather than being skipped. Include the helper under `out/extension/native/` in each platform-specific VSIX; do not ship the Cargo build directory.

For larger text files, `write_file_transfer` accepts ordered 4,096-byte UTF-8 chunks up to a total of 100 MiB. Begin with the total byte size and optional SHA-256, append at the next offset, and finish only once. Unfinished transfers expire after 10 minutes without a new chunk or can be cancelled. There is one active transfer per account and at most eight in the hub, with a shared 128 MiB budget for reserved payload bytes. A download reserves the full file limit before starting. The hub holds chunks temporarily in memory; the device receives and atomically publishes only the completed file. A hub restart loses incomplete transfers.

If ChatGPT supplies a user attachment, `write_uploaded_file` downloads it from an allowed OpenAI HTTPS file host without redirects, up to 100 MiB. It accepts UTF-8 text, not arbitrary binaries or URLs. The attachment path has been verified end to end using the ChatGPT connector. See the host settings below.

The SQLite job journal does not retain write paths or file contents. A device timeout may occur after a create succeeds, so verify the result before retrying. The hub never automatically replays writes.

## Allowed attachment download hosts

Set the optional `uploadDownloadHosts` array in the hub runtime JSON
(`HOOSHIX_HUB_CONFIG_FILE`). Entries are lowercase hostnames, not URLs,
ports, IP addresses, or wildcards. A specific subdomain matches only that
hostname. The explicit entry `oaiusercontent.com` permits both the root and
all of its subdomains. This is broader than trusting known file download
hosts; prefer exact entries when that broader coverage is not needed.
If omitted, the hub uses its separate default file,
`src/server/attachment-download-config.json`. The hub build includes a copy
of that JSON beside the compiled config loader:

```json
{
  "uploadDownloadHosts": [
    "files.oaiusercontent.com",
    "sdmntprnortheu.oaiusercontent.com"
  ]
}
```

This is a fragment to add to the existing settings, not a complete config.
An explicit list replaces the defaults; an empty list disables attachment
downloads but does not disable ordinary writes. The hub reads settings at
startup, so changing the list requires a hub restart, not a rebuild.
HTTPS-only, no redirects and the existing file size limits still apply.
