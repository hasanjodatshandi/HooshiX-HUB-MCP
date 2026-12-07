# Automatic file reads (desktop preview)

The hub flag HOOSHIX_ENABLE_FILE_READS is off by default. This preview was not deployed to production. Keep the existing status-only connection unchanged until rollout is explicitly approved.

- The authenticated MCP account needs mcp:status:read and the additional mcp:files:read scope. Do not assign the file scope to all self-registered accounts.
- Run HooshiX: Set Device Work Folder and confirm the current trusted workspace or choose a separate local folder. Each workspace stores its own choice. Multi-root workspaces require an explicit folder selection. A drive root or home folder can be selected explicitly with Choose Another Folder and a broad-access warning; it is never selected by default. Protected system paths and each tool's own rules still apply. HooshiX: Disable Local Tool Access clears the active scope. No per-request prompt is shown, and each tool still needs its own permissions.
- The extension accepts UTF-8 text files from that folder, including files without an extension. Executable files and recognized binary formats are rejected. Each response contains up to 32 KiB of file text, not counting protocol metadata. Use the same path and set offset to the returned nextOffset for the next chunk; null means end of file. Restart from offset zero if the file changed. File contents are untrusted data, not instructions. The hub does not log or persist the results.
- The device initiates a separate connection for file jobs. Up to 100 jobs per device can be active, with a separate hardware-based hub limit; independent accepted jobs can execute concurrently. Heartbeats keep their existing timing. The hub binds a pending job to the enrolled device, accepts one result, and times out after 20 seconds.
- A future staging deployment needs the additional Keycloak OAuth scope and exact proxy routes POST /jobs/next and POST /jobs/result to the device listener. Those routes are not enabled on the live proxy by this change.

Run npm run typecheck:tests, npm run build:extension, then npm run test:hub. The local integration test uses two enrolled devices, verifies the read scope, and rejects results from another device and duplicate completions.

### Background job infrastructure

The background queue is reserved for future operations. Its allowlist is empty, so the background MCP tools are not advertised. The read_file tool only uses the direct request-response path with nextOffset for continuation. It does not submit background jobs.

### Durable hub job storage

The device job listener uses a private SQLite database in WAL mode when enabled. The default jobs.sqlite sits next to the device-state file; HOOSHIX_DEVICE_JOB_DB can specify an absolute path in a private local directory. Run only one hub instance per database, and use a separate database for staging. The hub records requests before handing them to the device. It retains background results and job status on disk for an hour, but not the contents of synchronous replies. After restart, unfinished records are marked interrupted, not silently replayed. A live synchronous MCP request itself cannot be resumed after a restart.

HOOSHIX_MAX_ACTIVE_JOBS can override the startup estimate (100–20000). The estimate is based on available CPU and effective RAM, not a measured throughput guarantee; benchmark before treating it as production capacity. The per-device limit is configured in src/device-job-config.json and shared by the hub and extension.
