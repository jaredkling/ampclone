# ChatGPT plan access (preview)

See the [host setup guide](../web/public/chatgpt-plan.txt) for the local OAuth,
SSH transfer, protected storage, configuration, smoke check, and disconnect
instructions. The same guide is linked from Klamp Settings.

This opt-in provider uses OpenAI's official public Responses API. It keeps
credential storage and token refresh on the host running Klamp. It does not
use a Codex CLI token, a browser login cookie, or internal ChatGPT endpoints.
It does not change Klamp's existing VM or application authorization.

See [OpenAI's preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations).
