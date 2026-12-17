# Changelog

All notable changes to this project are documented in this file.
The format is based on [Keep a Changelog](https://keepachangelog.com/), and this project uses
[Semantic Versioning](https://semver.org/).

## [0.35.0] – 2026-12-17

### Added

- New built-in plugin **Resources for agents** (off by default): AI agents report what they are working on and lock
  projects, hosts or services so no other agent interferes – with purpose, holder, expiry, a fair waiting queue and a
  history. Available through an MCP server at `/mcp/resources` (Streamable HTTP, API token), the REST API under
  `/api/v1/resources` and the page “Resources” in the sidebar, where people can also claim something themselves or lift
  claims of others.
- Plugin SDK: `registerNav` accepts `scope: 'global'` to link a global page (`/p/<path>`).

## [0.34.0] – 2026-12-09

### Changed

- Importing a document as a sheet no longer creates a separate note with the extracted text: the note is named after
  the thing described (e.g. the character), the original file is linked at the bottom. Fields from the sheet are set
  directly instead of as proposals.
- Importing a sheet again rebuilds the note from scratch: old sheets and details filed earlier are removed, session
  entries and your own text stay. A former document note is renamed and its raw text removed.
- PDFs are read by position on the page, so forms such as character sheets keep each value next to its label and tables
  stay in rows. Before, values of the official D&D sheet ended up detached at the end and were assigned wrongly.
- Sheets are built in several smaller steps, so long ones are no longer cut off; sections the model skipped are asked
  for once more, and parts repeated in several sections are kept only where they belong.

### Fixed

- Text in German quotation marks („…“) no longer cuts off the backstory of a sheet.
- The curator no longer sets a status such as “alive” from unrelated text (e.g. a spell description).

## [0.33.0] – 2026-12-09

### Added

- Sheets: when a text essentially describes one thing – a character sheet, a recipe, a data sheet – the curator builds a
  complete sheet from it instead of a list of facts: all properties and every section of the type's template, numbers
  as tables, enumerations as lists. Detected automatically; the new checkbox “Import as sheet” in the inbox and the
  document upload (API: `sheet: true`) forces it. Importing the same sheet again replaces the old one.
- D&D plugin: character template with sections for attributes, combat values, skills & saving throws, attacks &
  spells, equipment, features, backstory, personality and relations, and the fields level, background and alignment;
  NPCs get “Werte” (stats) and “Beziehungen” (relations). Unchanged old templates are updated, customised ones are kept.

### Changed

- The curator files lasting details into the matching section of the note's template and events from sessions under
  “Aus den Sessions” instead of putting everything into one list.
- The curator no longer adds details a note or its properties already state, and drops empty template placeholders in
  new notes.

### Fixed

- The curator no longer guesses a status (e.g. “alive”) that the text does not mention, and numeric fields such as the
  level are stored as numbers.

## [0.32.0] – 2026-12-09

### Added

- Export events as a calendar file (.ics) to import them into any calendar app: a single event from the note menu
  (“Download as calendar file (.ics)”) or many from the calendar page (“Export (.ics)”: shown period or all upcoming
  events). Recurring events stay a series and the note text becomes the description.
- Plugin SDK: `registerNoteAction` adds entries to the note menu.
- Rearrange a note with AI (note menu “Rearrange with AI …” or chat → Edit → “Rearrange”): the AI only proposes an
  outline, the note is put together from the original text blocks – including the items in curator sections –, so
  nothing is reworded or lost. DM-only content stays in DM sections. Empty properties are filled from the text, e.g.
  race and class of a character.

### Fixed

- The curator now knows which properties each type has (e.g. player, class and race of a character) and fills them in
  when the text says so; before, they stayed empty.

## [0.31.0] – 2026-12-06

### Added

- Merge two notes with AI (chat → Edit → “+ Merge with …”): the AI combines both texts into the note that stays; the
  other note's title becomes an alias, links to it are changed, its properties are taken over and it goes to the
  trash – all only after you apply the proposal. Notes too long for the model are merged without AI instead.

### Changed

- Graph: it is arranged once (with progress) and then stays still instead of moving all the time; the arrangement is
  remembered, so it opens instantly the next time. It is only redrawn when something changes, which makes it smooth on
  phones and with large notebooks.
- Graph: colour by type or by folder (folder is preselected for notebooks with a single type, e.g. a rulebook); each
  colour gets its own area. Dense areas no longer blur into a bright spot.
- Graph on phones: the first tap highlights a note and names its neighbours, the second tap opens it.
- The travelling pulses only run on computers and for graphs up to 400 notes.

## [0.30.0] – 2026-12-06

### Added

- Chat modes **Notes | Help | Edit** at the top of the Ask page.
- **Help:** questions about using BasaltNotes are answered from the bundled manual (German or English, following the
  interface language); the matching manual sections are linked below the answer.
- **Edit:** let the AI improve a note (also from the note menu: “Improve with AI …”). It first shows a proposal with
  every change as before/after; nothing is saved until you apply it, and you can ask for a revised proposal by simply
  writing what should be different. Sections managed by the curator or plugins are never touched, and a proposal can
  no longer be applied once the note has changed.
- The manual has a new chapter on everyday use.

### Changed

- The graph has a new look: glowing nodes in a dark space, curved connections in the colours of their notes, small
  pulses travelling along the connections, a calmer and denser layout that adapts to the window, and labels that no
  longer overlap. Hovering a note highlights its connections. Zooming follows the mouse pointer.

## [0.29.1] – 2026-11-30

### Fixed

- Single sign-on when BasaltNotes was opened under a different address than `BASE_URL` (IP address, another host
  name): the sign-in failed with “expired or started in another browser” and the page you wanted was lost. The
  sign-in page now switches to the `BASE_URL` address first and continues there, back to the same page.

## [0.29.0] – 2026-11-28

### Added

- Single sign-on via OpenID Connect (Authentik, Keycloak, Authelia, Zitadel …): “Sign in with …” on the sign-in
  page, connecting existing accounts under Settings, optional account creation at the first sign-in and admin role
  from a group. Configured with `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and further `OIDC_*` variables.
  Password sign-in and API tokens keep working.
- Android app: single sign-on through the phone's browser (Custom Tab); the sign-in returns to the app via
  `basaltnotes://sso` with a one-time code that only the app that started it can redeem.

## [0.28.1] – 2026-11-12

### Changed

- Phone: the sidebar has two tabs, Files and Menu, so the file tree gets the full height. Folders have a folder icon
  and bold names, nested folders are indented more clearly.

### Fixed

- Phone: the footer stays at the bottom of the menu, and a tapped tree row no longer stays highlighted.

## [0.28.0] – 2026-11-02

### Added

- Thinking mode "Unlimited": no token limit for thinking, only a time limit. The limit can be set under Settings → LLM
  or with `LLM_THINK_LIMIT_MIN` (default 15 minutes, 0 = none) and applies to all thinking modes. It never cuts off the
  answer itself.

### Changed

- If thinking reaches the time limit or uses up the tokens, the model now answers once without thinking instead of the
  run failing. The curator notes this as a warning in the run.
- The curator now tells the model the required date format and today's date for appointments.

### Fixed

- Appointments created by the curator were missing from the calendar when the date was not in the exact format. Dates
  like "Tue, 03.11.2026" or "3 November" written in German are now converted, a missing start is taken from the
  appointment's text, and dated entries in a "## Termine" section of a source become appointments even if the model
  skips them.
- Appointments on different days could be merged into one because of similar or equal names, which would have changed
  the date. They now stay separate notes.

## [0.27.1] – 2026-11-02

### Changed

- README: the quick start now explains where to download the Android app.

## [0.27.0] – 2026-11-02

### Added

- Android app (`android/`): shows the interface of your own server including all plugins, with sharing from other
  apps, file picker, downloads, back button and updates from GitHub releases.
- Share page (`/p/share`), also as a share target of the installed PWA.
- Touch: editor toolbar above the keyboard, ⋮ actions and moving notes in the file tree, pinch zoom in the graph.
- Plugin SDK: `platform` (`web` or `android`).

### Fixed

- A page opened directly while signed out opens again after signing in.

## [0.26.0] – 2026-11-01

### Added

- Overview page at the start of the app: all vaults you can access with template, number of notes and last change,
  plus the most recently changed notes across them. Player accounts with a single vault still go straight to it. The
  BasaltNotes logo in the sidebar leads here.

### Fixed

- Deleting a vault failed when `/data/vaults` is a separate mount, as in the recommended setup. The folder is now
  copied to `data/deleted-vaults` in that case, including its history. If copying fails, the vault stays untouched.
- A failed vault deletion now shows an error message instead of doing nothing, and no longer stops the vault's file
  watcher.

## [0.25.0] – 2026-11-01

### Added

- Plugin catalog, similar to HACS in Home Assistant: under Settings → Plugins, browse, install, update and remove
  plugins from GitHub releases. The official repo [BasaltNotes-Plug](https://github.com/Poldion/BasaltNotes-Plug) is
  preconfigured; any other GitHub repo can be added by URL. Updates are shown, a warning appears before installing, and
  plugins with a server part ask for a server restart. Packages are not reviewed or signed.
- New plugin interfaces: `presets` (templates for new vaults), `profiles` (rules for curator, inbox and chat), `roles`
  (account roles) and `registerHomeSection` (sections on a notebook's home page). `GET /presets` lists the templates.

### Changed

- BasaltNotes is now universal: everything specific to D&D moved into the built-in plugin "D&D": campaigns with home
  page and timeline, the player view and player accounts, the D&D template, the curator's rules and the example vault.
- New installations start with one vault "Notizen" and the D&D plugin switched off. The example vault is only offered
  while a plugin provides one.
- Existing D&D vaults keep working without any step: the plugin switches itself on while a vault uses the `dnd`
  template. Notes, API paths and the `campaign` and `visibility` fields stay the same.
- Managing plugins now requires server admin rights; an admin level on a single notebook is no longer enough.

## [0.24.0] – 2026-11-01

### Added

- New token scope `create_vault`: other projects can create their own vaults through the API and have all rights in
  them, and only there (up to 20 per token).
- Token permissions can be changed afterwards (name, expiry, permissions) without changing the token value.

### Changed

- One permission system: tokens get one level per notebook (`read`, `inbox`, `read_inbox`, `curate`, `write`,
  `write_curate`, `admin`, also for all notebooks with `*`). Existing tokens keep working.
- User accounts use the same levels: the new role `member` gets one level per notebook, optionally limited to an area.
  The roles `editor` and `viewer` keep working and become members when edited.
- The web interface shows actions according to the rights in the open vault. Vault settings are available to anyone
  with `admin` in that vault.
- The file tree is now available to access limited to an area and shows only notes in that area.

### Security

- A token with `admin` for individual vaults can no longer manage the server (users, tokens, webhooks). That now
  requires `admin` for all vaults.

## [0.23.1] – 2026-10-29

### Fixed

- The rate limit now applies to the API only. Pages and scripts of the web interface are never blocked, so the app no
  longer shows a JSON error page instead of the interface.
- Adding a large folder at once (e.g. hundreds of files) no longer floods the server: live updates are bundled and the
  interface reloads once instead of once per file.
- Graph view with many notes: from 150 notes the layout settles before it is shown, movements are damped more strongly,
  unconnected notes drift gently to the centre and the view follows smoothly instead of jumping.

## [0.23.0] – 2026-10-28

### Added

- Initial public release.
- Vaults of Markdown notes with YAML frontmatter, `[[wiki links]]`, backlinks, properties and full-text search; every
  vault is a plain folder with git history that can also be opened in Obsidian.
- Free vaults and template vaults for D&D and everyday life, your own note types, an example vault with a fictional
  campaign.
- Editor with live preview, link autocomplete, image paste, autosave and conflict detection; graph view and quick
  switcher.
- Optional AI curator (local LLM via Ollama) that files inbox content and uploaded documents into notes, with proposals,
  dry runs and undo; “link mentions” without AI.
- Chat with your notes, with pre-selection of matching entries without the LLM – built for small local models.
- Campaign pages, player view, roles and per-vault API tokens with area grants.
- Plugin interface; built-in Calendar & CalDAV plugin (also for Home Assistant).
- REST API with OpenAPI, server-sent events, signed webhooks, iframe embeds and a JS SDK.
- User interface in English and German; API error messages in both languages; template folder names follow the
  language a vault is created in.

[0.26.0]: https://github.com/Poldion/BasaltNotes/releases/tag/v0.26.0
[0.25.0]: https://github.com/Poldion/BasaltNotes/releases/tag/v0.25.0
[0.24.0]: https://github.com/Poldion/BasaltNotes/releases/tag/v0.24.0
[0.23.0]: https://github.com/Poldion/BasaltNotes/releases/tag/v0.23.0
