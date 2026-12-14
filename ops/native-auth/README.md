# Native identity: production configuration

The public browser and email links use `https://hub.hooshix.com`. The MCP server URL is
`https://hub.hooshix.com/mcp`, and the OAuth issuer is `https://hub.hooshix.com/oauth`.
An HTTP bind to loopback is an internal upstream only; it is not a public URL.
Developer previews may use an explicitly local origin and should not be exposed publicly.

- Set `HOOSHIX_NATIVE_AUTH_MODE=production` and the explicit HTTPS origin for production.
- Keep the private mail credentials in an administrator-protected service environment file;
  do not commit them. For Resend, use a send-only credential for the verified sending domain.
- Use fresh dedicated identity and Hub data paths for a clean start. Set the identity device
  state path to the same owned private file used by the Hub. Never point a release at QA data.
- Preserve the previous proxy configuration and database for rollback. Validate the public
  OAuth metadata, registration, login and password recovery links after switching, before
  retiring the old service.
