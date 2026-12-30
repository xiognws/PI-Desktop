# Optional Composer Text Actions

## 1. Scope

Composer text transforms are opt-in plugin contributions. The host ships no
built-in prompt-enhancement action or settings card, and does not install the
prompt-enhancement plugin by default. Users install that plugin explicitly
from its separate repository or a configured plugin catalog.

A plugin declares one or more `contributes.composerTransforms` entries and the
`composer.transform` permission. Each entry supplies the action label and
optional undo label. The host shows actions only while the plugin is enabled,
loaded, and granted that permission. The plugin owns its transformation,
settings, and any model request it chooses to make.

## 2. Invocation and data boundary

The action appears in the Composer toolbar after the model selector. The host
invokes the declared plugin callback only after a user selects that action. The
callback receives `{ id, text, modelKey? }`: the draft text and, when available,
the current Composer model key. It receives no conversation history, session
identifier, attachment, or file path. The host strips inline file-reference
tokens before the call and restores those references after a successful result.

The transform is not an Agent turn: it does not send a message, run tools, or
write a transcript row. The callback must return a string. The host caps input
and output at 100,000 characters, applies the plugin-call timeout, checks the
permission and manifest declaration on every invocation, and audits success
and failure. A missing plugin, undeclared action, revoked permission, invalid
result, timeout, or unload leaves the draft unchanged.

On success, the returned text replaces the draft and the caret moves to its
end. One undo action restores the exact prior draft. Editing, sending, or
changing sessions invalidates the pending result and undo state. Unloading the
plugin invalidates a pending result. A late result cannot overwrite a newer
draft or another session's draft.

## 3. Prompt-enhancement plugin and settings migration

The standalone `pi.prompt-enhancement` plugin contributes the former
enhancement action. Its implementation and settings live in the plugin
repository; the host provides only the generic Composer transform contract.
Installing and granting the plugin is required before the action appears.

The app ships no copy of `pi.prompt-enhancement`: its transform registered the same
`enhance` id and the same `增强提示词` label as the bundled
`pi.official-enhancements` plugin, which would have given the Composer a duplicate
action.

The former first-load migration that copied legacy host preferences into this
plugin's private settings is removed. Electron neither seeds nor rewrites those
settings. The legacy model, thinking level, and enabled custom template keys stay in
the host settings record for rollback and downgrade compatibility only; they are not
read by Composer or Settings.

When the user installs the plugin from its own repository or a configured catalog,
the plugin is the only owner of its model, thinking level, and template settings.
