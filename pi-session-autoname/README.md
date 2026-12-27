# pi-session-autoname

Names each Pi session from its first prompt, so `/resume` shows a short title.

## Install

```bash
pi install /path/to/pi-extensions/pi-session-autoname
```

There is nothing to configure. Use `/name <text>` to pick another name; an existing name is never
overwritten.

## Behavior

1. **Immediate name:** the first 10 words of the prompt, without a leading `/` or trailing punctuation.
2. **Better title, in the background:** a small model writes a title of 3 to 10 words in the prompt's
   language. It replaces the immediate name only if you have not renamed the session meanwhile. On
   failure, after 20 seconds, or if the reply is a single word, the immediate name stays.

The title model is the first one from the active provider whose ID contains `haiku`, `mini`, `flash`,
`nano` or `lite`. If there is none, the active model is used.

Shell escapes (`!cmd`), empty input and input from other extensions are skipped. Prompts are never
changed or blocked.

## Privacy and cost

- Up to the first 4,000 characters of the prompt go to the provider the session already uses.
- Each new session costs one small request (at most 40 output tokens).
- `PI_OFFLINE=1` turns the request off and keeps the immediate name.

## Known limits

- In print mode (`pi -p`), Pi may exit before the title arrives.
- Prompts that contain only an image get no name.
- Subagent sessions are named too, at one small request each.
- A prompt can still influence its own title.
