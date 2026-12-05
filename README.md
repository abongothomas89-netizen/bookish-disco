# OTHUOMA BOT

OTHUOMA BOT is a WhatsApp Multi-Device bot. It keeps the original plugin system as the primary command layer and bundles the SILAC command and library sources locally as a fallback layer.

## What changed

- WolfSocket is the single WhatsApp socket implementation.
- The original SILA plugins remain authoritative.
- SILAC commands are bundled under `fallback/commands/` and loaded locally; there is no runtime command download.
- If a SILAC command or alias duplicates an original SILA command, the original SILA command wins.
- Non-duplicate SILAC commands are registered as fallbacks.
- WolfSocket interactive/native-flow button responses are parsed by the main dispatcher and route back to command IDs.
- The SILAC menu family is included, including the five menu styles and menu navigation commands. The original SILA `menu` remains the primary `menu` command.
- All fallback libraries are stored under `fallback/lib/` so their relative imports remain self-contained.

## Setup

1. Install Node.js 22 or newer.
2. Copy `.Env.example` to `.Env`.
3. Set a valid session and, if desired, customize the displayed name with `BOTNAME` in `.Env`:

```env
SESSION="OTHUOMA BOT:~YOUR_SESSION_VALUE"
BOTNAME="OTHUOMA BOT"
```

4. Install packages:

```bash
npm install
```

5. Start the bot:

```bash
npm start
```

The `.Env` file, WhatsApp credentials, session files, and generated runtime data must never be committed.

## OTHUOMA BOT natural-language assistant

Users can call the assistant without a prefix by beginning a message with `OTHUOMA`, `OTHUOMA BOT`, or the legacy `SILA` alias. The assistant is a thin router over the live native and fallback command registries; it does not replace prefix commands.

```text
OTHUOMA
OTHUOMA help me
OTHUOMA show the menu
OTHUOMA set my bot private
OTHUOMA set my profile picture
OTHUOMA block this number
OTHUOMA show statuses not yet viewed
```

Existing commands remain unchanged, including custom prefixes such as `.`, `!`, or any prefix configured by the owner. Owner-only actions continue to be authorized by their original plugins. The agent keeps bounded clarification and compact message context for twenty minutes per chat/user; it does not persist full WhatsApp conversations or media. This lets a user answer “Which number?” with a number, answer “Which picture?” with a short clarification, or ask what happened in the recent chat.

The assistant sends the current request and a compact, locally retrieved command catalog to the configured endpoint. The LLM returns a structured intent (`execute`, `clarify`, or `reply`), and OTHUOMA BOT validates the selected command against the live registry before invoking the existing handler. It never executes arbitrary code and does not expose another provider’s name in user-facing replies.

The public assistant endpoint is configured in `lib/silaAgent.js`, so no extra endpoint variable is required in `.Env`. OTHUOMA BOT can recover from ordinary routing failures by asking for missing information or explaining the error, but it cannot execute arbitrary shell/eval/self-update code, rewrite its own source, or alter logs. Simple actions are performed through the existing allowlisted commands and their original permission checks.

The older private-chat GPTDM auto-responder is disabled by default because it answered every ordinary message and could create repeated replies. The legacy block remains available only when both the existing `gptdm` setting and `LEGACY_GPTDM=on` are deliberately enabled.

When a user invokes an action with natural language, such as `OTHUOMA play a song`, the assistant keeps the command's real action and media result but suppresses the plugin's standalone progress/status text and captions. OTHUOMA BOT then sends one natural response, rewriting useful command output when available. Prefix invocations such as `.play` or `.menu` intentionally bypass this wrapper and retain their original coded replies, captions, names, and branding.

## Command priority

The dispatcher checks native SILA plugins first. Only an unmatched command reaches the SILAC fallback registry. This prevents the fallback bundle from replacing a tested SILA implementation while still providing the additional command families.

## Fallback bundle

The repository contains the complete uploaded SILAC `commands/` and `lib/` trees. These files are kept locally and are not fetched from another repository during startup.

## License

See [LICENSE](LICENSE). The original project license is preserved.

## Environment configuration

Set `DEV` to the bot owner's WhatsApp number(s), digits only; separate multiple numbers with commas. Optional integrations read API credentials from `YOUTUBE_API_KEY`, `GOOGLE_CSE_API_KEY` plus `GOOGLE_CSE_CX`, `GOOGLE_SPEECH_API_KEY`, `TENOR_API_KEY`, and `TELEGRAM_BOT_TOKEN`. Keep real credentials in your deployment environment or local `.Env` file; never commit them. See `.Env.example` for the variable names.
