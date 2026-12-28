# pi-session-autoname

Names each [Pi](https://pi.dev) session from its first prompt, so you can find it again in `/resume`.

## Install

From the root of a `pi-extensions` clone:

```bash
pi install "$PWD/pi-session-autoname"
```

## How it works

There is nothing to configure. When you send the first prompt:

1. The session is named right away, after the first 10 words of the prompt.
2. In the background, a small model writes a better title of 3 to 10 words, in the language of your
   prompt. If that fails or takes over 20 seconds, the first name stays.

Want another name? Use `/name <text>`. The extension never overwrites a name you chose.

The title comes from a small model of the provider you already use, at the same endpoint (`baseUrl`):
the first one with `haiku`, `mini`, `flash`, `nano` or `lite` in its ID. If there is none, your
current model writes it.

## Privacy and cost

- Up to the first 4,000 characters of your prompt go to the provider and endpoint the session already uses.
- Each new session, including subagent sessions, costs one small request of at most 40 output tokens.
- `PI_OFFLINE=1` turns the request off and keeps the first name.

## Known limits

- In print mode (`pi -p`), Pi may exit before the better title arrives.
- Prompts that contain only an image get no name. Shell commands (`!cmd`) and input from other
  extensions are skipped.
- The prompt can influence its own title.
