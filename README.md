# keepwarm

A small command that keeps the Claude prompt cache of your [T3 Code](https://github.com/pingdotgg/t3code) threads warm while you take a break. Made for Claude **API keys** with the one-hour cache. Using this app with a **Claude subscription** is a **grey area** in Anthropic’s terms (see more below).

With an API key you pay for every token. If you come back after the cache has expired, your next message writes the whole conversation into the cache again. keepwarm sends a tiny message after 50 idle minutes, which restarts the hour. Anthropic's [API docs](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) describe the same idea: scheduled requests that keep the cache warm.

For a 300k-token thread on Claude Opus 5.6 (December 2026):

|                             | Cost  |
| --------------------------- | ----- |
| Coming back to a cold cache | $2.40 |
| One ping (every 50 minutes) | $0.06 |

It only reduces the cost if you really come back.

> [!WARNING]
> **With a Claude subscription (Pro, Max, etc), this is a grey area in Anthropic's terms.** Read [Subscriptions](#subscriptions) before you use it that way. You are responsible for how you use keepwarm.

This is an unofficial project, not affiliated with Anthropic or T3 Tools.

## Setup

You need T3 Code with Claude Code 2.1.242 or newer, and Node.js 22.13 or newer. Works on Windows, macOS and Linux.

1. Install keepwarm:

   ```
   npm install -g --allow-git=all github:loopstacker/keepwarm
   ```

2. In T3 Code, go to Settings > Providers and add a Claude provider with these environment variables for API keys.

   | Name                           | Value                             |
   | ------------------------------ | --------------------------------- |
   | `ANTHROPIC_API_KEY`            | your API key, marked as sensitive |
   | `CLAUDE_CODE_PROMPT_CACHE_TTL` | `1h`                              |

3. Use that provider in a thread, and run `keepwarm add`.

Without the second variable, Claude Code uses the 5-minute cache with an API key, and keepwarm refuses the thread. The one-hour cache costs more to write (2x the input price instead of 1.25x), so it's only worth it if you often take breaks longer than 5 minutes.

## Usage

```
keepwarm add               pick threads from a menu and put them on the list
keepwarm                   show the list, with the next pings
keepwarm rm 1              take thread 1 off the list
keepwarm ping 1            ping now and show if it hit the cache
keepwarm log               what happened, why a thread left the list, etc
keepwarm set hours 3       set a setting to a value
keepwarm autostart on      continue with the list after you log in
keepwarm help              ALL commands and options
```

A background process sends the pings, and exits when the list is empty. For a button in T3 Code, add a project script with `keepwarm add --here --default`.

A thread leaves the list when:

- you haven't used it for 6 hours (`--hours` changes this for one thread, `keepwarm set hours` for threads you add later)
- its last API call was 59 minutes ago or more, so its cache is probably gone
- a ping missed the cache
- pinging it failed three times in a row
- you archived it, or it switched to the 5-minute cache

## Subscriptions

keepwarm also works with a Claude subscription, and you don't need the environment variables for that. But it's a grey area:

- Anthropic's [Consumer Terms](https://www.anthropic.com/legal/consumer-terms) don't allow access through a bot or script, unless you use an API key or Anthropic explicitly permits it. Every ping is an automatic message from your account.
- The terms don't mention pings like these, and neither do the Claude Code docs about [prompt caching](https://code.claude.com/docs/en/prompt-caching) (December 2026).
- Using T3 Code itself with a subscription is a separate question. Anthropic's [Help Center](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) says: "For now, nothing has changed: Claude Agent SDK, `claude -p`, and third-party app usage still draw from your subscription limits." It doesn't name T3 Code or mention pings (December 2026).
- Anthropic could limit or suspend your account.
- The terms can change, so read the current version yourself.

keepwarm also shows a short version of this, once, the first time you run it.

## Good to know

- The pings are visible in your thread, as a short message and an "OK". A thread that waits for your answer is never pinged.
- If T3 Code is closed, keepwarm starts its server for a few seconds to send the ping. `keepwarm set server off` turns this off.
- keepwarm reads T3 Code's internal files, so an update of T3 Code can break it.
- Settings and the log are in `~/.keepwarm`.
- There is no warranty, see the [license](LICENSE). You are responsible for your own account and costs.
